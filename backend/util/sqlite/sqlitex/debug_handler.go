package sqlitex

import (
	"fmt"
	"html/template"
	"io"
	"net/http"
	"runtime"
	"sort"
	"strconv"
	"time"

	"seed/backend/util/sqlite"
)

// DebugHandler returns an HTML handler that renders per-caller statistics for
// write transactions opened through WithTx. Modeled on the /debug/network
// page in backend/hmnet/http_debug_network.go.
func DebugHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")

		if err := WriteDebugPage(w); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
	})
}

// WriteDebugPage renders the /debug/sqlite page as it would look right now.
// It lets a caller keep a copy of the page, which otherwise lives only in
// memory and is lost when the process restarts.
func WriteDebugPage(w io.Writer) error {
	return sqliteTpl.Execute(w, buildSQLitePage())
}

type sqlitePage struct {
	GeneratedAt string
	// Uptime is how long the process has been running, and Runtime the
	// platform it runs on. A saved page is read by somebody who was not
	// there, so it has to say both.
	Uptime  string
	Runtime string
	// Episode is what performance-episode detection has seen and measured.
	Episode episodeView
	// Sections are the parts contributed through RegisterDebugSection.
	Sections []sectionView
	// Memory is SQLite's heap across every connection in the process, its
	// peak, the soft limit, and each pooled connection's page cache as
	// sampled the last time it came back to its pool.
	Memory memoryView
	Active []activeRow
	// BeginContending is the live snapshot of goroutines currently inside
	// Exec("BEGIN IMMEDIATE ...") at the moment of the page fetch. Under
	// steady state it is normally empty; during a contention storm it
	// lights up with several rows (most often all from the same caller),
	// giving the operator an at-a-glance "this is happening right now"
	// view that complements the post-hoc per-event detail under each
	// begin_busy row.
	BeginContending []beginContendingRow
	WriteAggregate  []aggregateRow
	BusyAttribution []aggregateBusyRow
	WriteCallers    []callerRow
	ReadCallers     []readCallerRow
	RecentWrite     []recentRow
	RecentBusy      []recentRow
	RecentRead      []recentRow
	RecentWriteCap  int
	RecentBusyCap   int
	RecentReadCap   int
	BusyEventsCount int
	// LeakedTxRepairs is the number of open transactions Pool.Put found on
	// returned connections and rolled back. Anything non-zero means a code
	// path is leaking transactions into the pool; before this repair existed,
	// such a leak silently converted later commits into savepoints and
	// discarded them wholesale (2026-07-24 prod data loss).
	LeakedTxRepairs uint64
	// LeakedTxRepairFailures is the number of leaked transactions Put could
	// not roll back. Unlike LeakedTxRepairs this is not contained: the
	// connection re-entered the pool with its transaction still open. Check
	// the SQLiteLeakedTxRepairFailed logs for the offending caller, and treat
	// acknowledged writes on this daemon as suspect until it is understood.
	LeakedTxRepairFailures uint64
}

// memoryView renders the Memory section. Sizes are in MiB.
type memoryView struct {
	UsedMB      float64
	HighwaterMB float64
	// SoftLimitMB is zero when no limit is set.
	SoftLimitMB float64
	Conns       []connMemoryRow
}

// connMemoryRow is one pooled connection's page cache as of its last return
// to the pool.
type connMemoryRow struct {
	Role    string
	CacheMB float64
	Hits    int64
	Misses  int64
	// HitPct is Hits/(Hits+Misses). A low value on a reader says the private
	// cache rarely serves a page twice, so its cache_size budget mostly pays
	// for memory the kernel's page cache would serve just as well.
	HitPct float64
	// Sampled says how long ago the connection last came back to the pool,
	// or "never".
	Sampled string
}

// allConnCacheStats gathers ConnCacheStats across every open pool.
func allConnCacheStats() []ConnCacheStats {
	var out []ConnCacheStats

	openPools.Range(func(key, _ any) bool {
		out = append(out, key.(*Pool).ConnCacheStats()...)
		return true
	})

	return out
}

// aggregateRow renders one entry on the "Aggregate writer-slot utilization"
// section. The Σ-hold view surfaces callers whose individual transactions
// never trip the slow ring's 100ms threshold but collectively saturate the
// writer slot. Read alongside p99 hold: high Σ + low p99 = death-by-a-
// thousand-short-writes; high Σ + high p99 = a single bad tx is also
// happening.
type aggregateRow struct {
	Caller         string
	Count          uint64
	TotalHoldMs    float64
	TotalHoldClass string
	SharePct       float64
	ShareClass     string
}

// aggregateBusyRow is the per-caller projection of the "Begin-busy
// attribution" section. Built by walking every begin_busy event in
// recentBusy and bucketing the holders that finished during its wait
// (DrainedDuringWait), the holder active at timeout (HeldBy), and any
// caller that was ALSO stuck in BEGIN IMMEDIATE at the timeout instant
// (BeginContenders). High HeldDuringWaitMs identifies the holder-class
// offender; high ContenderEvents with low HeldDuringWaitMs identifies
// the storm-class offender (many short BEGIN IMMEDIATE attempts from
// one caller saturating the busy_handler retry loop, none individually
// holding the writer mutex for long enough to appear in held-by).
type aggregateBusyRow struct {
	Caller              string
	Events              uint64  // distinct begin_busy events this caller appeared in (as holder or drainer)
	HeldDuringWaitMs    float64 // Σ ms this caller held the writer slot inside begin_busy wait windows
	HeldDuringWaitClass string
	AvgPerEventMs       float64 // HeldDuringWaitMs / Events
	// ContenderEvents is the distinct count of begin_busy events where
	// this caller appeared in the BeginContenders snapshot — i.e., it
	// was ALSO stuck in BEGIN IMMEDIATE's busy_handler retry loop at the
	// moment the victim timed out. The storm dimension that's invisible
	// to HeldDuringWaitMs (which only counts callers that completed a
	// writer-slot hold during the wait window).
	ContenderEvents      uint64
	ContenderEventsClass string
}

// beginContendingRow is one entry on the live "Currently in BEGIN
// IMMEDIATE" table — a goroutine stuck inside Exec("BEGIN IMMEDIATE ...")
// at the moment of the page fetch. Same shape as activeRow; renders
// separately to keep the two distinct (active = post-BEGIN, in the user
// fn; contending = pre-BEGIN-success, in the busy_handler retry loop).
type beginContendingRow struct {
	Caller    string
	StartedAt string
	AgeMs     float64
	AgeClass  string
}

type activeRow struct {
	Caller    string
	StartedAt string
	AgeMs     float64
	AgeClass  string
}

type callerRow struct {
	Caller           string
	Count            uint64
	Commits          uint64
	Rollbacks        uint64
	BusyCount        uint64
	BusyClass        string
	TotalHoldMs      float64
	TotalHoldClass   string
	SharePct         float64
	ShareClass       string
	TotalP10Ms       float64
	TotalP50Ms       float64
	TotalP90Ms       float64
	TotalP99Ms       float64
	TotalP99Class    string
	TotalMaxMs       float64
	TotalMaxClass    string
	PoolWaitP10Ms    float64
	PoolWaitP50Ms    float64
	PoolWaitP90Ms    float64
	PoolWaitP99Ms    float64
	PoolWaitP99Class string
	HoldP10Ms        float64
	HoldP50Ms        float64
	HoldP90Ms        float64
	HoldP99Ms        float64
	HoldP99Class     string
	HoldMaxMs        float64
	HoldMaxClass     string
	WaitP10Ms        float64
	WaitP50Ms        float64
	WaitP90Ms        float64
	WaitP99Ms        float64
	WaitP99Class     string
}

// readCallerRow is the page-render form of a read-only Save caller. Reads
// never own the writer slot, so there's no wait/busy/rollback dimension —
// just count + hold percentiles for SHARED-lock hold time.
type readCallerRow struct {
	Caller       string
	Count        uint64
	HoldP10Ms    float64
	HoldP50Ms    float64
	HoldP90Ms    float64
	HoldP99Ms    float64
	HoldP99Class string
	HoldMaxMs    float64
	HoldMaxClass string
}

type recentRow struct {
	When      string
	Caller    string
	HoldMs    float64
	HoldClass string
	WaitMs    float64
	WaitClass string
	// WaitNA renders the begin_wait cell as "—" instead of a number for
	// outcomes where begin_wait is not a writer-mutex wait — currently
	// just savepoint_top, whose begin_wait is the SAVEPOINT statement
	// duration (microseconds) and not the actual lock acquisition (which
	// happens lazily inside the first DML and lands in hold).
	WaitNA        bool
	PoolWaitMs    float64
	PoolWaitClass string
	Outcome       string
	OutClass      string
	// ErrMsg is the captured sqlite3_errmsg for begin_busy-class rows
	// (typically "database is locked", but the rare exceptions are
	// diagnostic). Empty for all non-busy outcomes.
	ErrMsg string
	Stmts  []recentStmt
	// Measured says at least one statement carries the breakdown of a
	// performance episode's detail window, which adds columns to the
	// statements table.
	Measured bool
	// HeldBy is populated for begin_busy rows: each entry is the caller +
	// how long it had been holding the writer slot at the moment this row's
	// BEGIN IMMEDIATE timed out.
	HeldBy []heldByEntry
	// DrainedDuringWait is populated for begin_busy rows with the lineup
	// of writer-slot holders that finished while this caller was waiting.
	// Complements HeldBy: HeldBy is whoever happens to be on the slot at
	// timeout (often the next caller in the queue, not the offender);
	// DrainedDuringWait is the actual sequence of holders that consumed
	// the 10 s wait.
	DrainedDuringWait []drainedEntry
	// BeginContenders is populated for begin_busy rows: each entry is
	// another caller that was ALSO stuck inside Exec("BEGIN IMMEDIATE ...")
	// at the moment this row's BEGIN IMMEDIATE timed out. Sorted by
	// "stuck for" descending so the longest-waiting contender renders
	// first. A row whose BeginContenders is dominated by a single caller
	// (especially when HeldBy is empty) is the storm-pattern signature
	// that used to require expanding the now-removed goroutine dump.
	BeginContenders []contenderEntry
}

// contenderEntry is one goroutine that was stuck in BEGIN IMMEDIATE's
// busy_handler retry loop at the moment a begin_busy victim timed out.
// Rendered under the row in the "also stuck in BEGIN IMMEDIATE" details
// block. PoolWait carries forward the pool-acquire wait this contender
// already paid before reaching BEGIN IMMEDIATE — surfaced because a
// caller that's already starved on conn-acquire is a different shape
// of contention than one that grabbed a conn instantly and then queued
// on the writer mutex.
type contenderEntry struct {
	Caller        string
	StuckForMs    float64
	StuckClass    string
	PoolWaitMs    float64
	PoolWaitClass string
}

// recentStmt is the page-render form of capturedStmt: pre-computed duration
// in ms and the colour class, so the template doesn't need to do unit math.
type recentStmt struct {
	SQL      string
	Args     string
	DurMs    float64
	DurClass string
	// Measured says the breakdown below is filled; see stmtDetail.
	Measured bool
	detailView
}

// detailView is the page-render form of stmtDetail.
type detailView struct {
	// StepMs is the wall time inside SQLite, CPUMs the part of it spent on
	// the CPU, and OffCPUMs the rest: disk, locks, or waiting to be
	// scheduled. GoMs is the caller-visible time outside SQLite.
	StepMs        float64
	CPUMs         float64
	OffCPUMs      float64
	OffCPUClass   string
	GoMs          float64
	Steps         int64
	CacheMisses   int64
	VMSteps       int64
	FullScanSteps int64
	Sorts         int64
	AutoIndexRows int64
}

func newDetailView(dur time.Duration, d stmtDetail) detailView {
	ms := func(v time.Duration) float64 { return float64(v) / float64(time.Millisecond) }
	off := max(d.StepWall-d.StepCPU, 0)
	return detailView{
		StepMs:        ms(d.StepWall),
		CPUMs:         ms(d.StepCPU),
		OffCPUMs:      ms(off),
		OffCPUClass:   classForHoldMs(ms(off)),
		GoMs:          ms(max(dur-d.StepWall, 0)),
		Steps:         d.Steps,
		CacheMisses:   d.CacheMisses,
		VMSteps:       d.VMSteps,
		FullScanSteps: d.FullScanSteps,
		Sorts:         d.Sorts,
		AutoIndexRows: d.AutoIndexRows,
	}
}

// episodeView is the page-render form of episodeSnapshot.
type episodeView struct {
	// Enabled is false when detection is switched off.
	Enabled     bool
	ThresholdMs float64
	Count       int
	LastWhen    string
	LastCaller  string
	LastHoldMs  float64
	// DetailActive says the detail window is open right now, and
	// DetailUntil when it closes.
	DetailActive bool
	DetailUntil  string
	BySQL        []stmtAggregateView
	Slowest      []recentRow
}

type stmtAggregateView struct {
	SQL   string
	Count int64
	DurMs float64
	detailView
}

type sectionView struct {
	Title string
	Body  template.HTML
}

type heldByEntry struct {
	Caller    string
	HeldForMs float64
	Class     string
}

// drainedEntry is one writer-slot holder that finished while a begin_busy
// victim was waiting. Rendered in chronological (commit) order, oldest
// first, so the operator reads the contention chain top-to-bottom.
type drainedEntry struct {
	When      string
	Caller    string
	HoldMs    float64
	HoldClass string
	Outcome   string
	OutClass  string
}

func buildSQLitePage() sqlitePage {
	snap := tracker.snapshot()
	now := time.Now()

	page := sqlitePage{
		GeneratedAt:            now.Format(time.RFC3339),
		Uptime:                 now.Sub(snap.TrackerStart).Truncate(time.Second).String(),
		Runtime:                fmt.Sprintf("%s/%s, %d CPUs, %s", runtime.GOOS, runtime.GOARCH, runtime.NumCPU(), runtime.Version()),
		Episode:                buildEpisodeView(now),
		LeakedTxRepairs:        LeakedTxRepairs(),
		LeakedTxRepairFailures: LeakedTxRepairFailures(),
		Memory: memoryView{
			UsedMB:      float64(sqlite.MemoryUsed()) / (1 << 20),
			HighwaterMB: float64(sqlite.MemoryHighwater(false)) / (1 << 20),
			SoftLimitMB: float64(sqlite.SoftHeapLimit()) / (1 << 20),
		},
	}
	for _, sec := range snapshotDebugSections() {
		page.Sections = append(page.Sections, sectionView{Title: sec.Title, Body: sec.Render()})
	}

	for _, c := range allConnCacheStats() {
		row := connMemoryRow{
			Role:    c.Role,
			CacheMB: float64(c.Stats.UsedBytes) / (1 << 20),
			Hits:    c.Stats.Hits,
			Misses:  c.Stats.Misses,
			Sampled: "never",
		}
		if total := c.Stats.Hits + c.Stats.Misses; total > 0 {
			row.HitPct = 100 * float64(c.Stats.Hits) / float64(total)
		}

		if !c.SampledAt.IsZero() {
			row.Sampled = now.Sub(c.SampledAt).Truncate(time.Second).String() + " ago"
		}

		page.Memory.Conns = append(page.Memory.Conns, row)
	}

	// Writer first, then the readers holding the most.
	sort.Slice(page.Memory.Conns, func(i, j int) bool {
		a, b := page.Memory.Conns[i], page.Memory.Conns[j]
		if a.Role != b.Role {
			return a.Role == "write"
		}

		return a.CacheMB > b.CacheMB
	})

	for _, a := range snap.Active {
		age := now.Sub(a.StartedAt)
		ms := float64(age) / float64(time.Millisecond)
		page.Active = append(page.Active, activeRow{
			Caller:    a.Caller,
			StartedAt: a.StartedAt.Format(time.RFC3339),
			AgeMs:     ms,
			AgeClass:  classForHoldMs(ms),
		})
	}
	sort.Slice(page.Active, func(i, j int) bool {
		return page.Active[i].AgeMs > page.Active[j].AgeMs
	})

	for name, s := range snap.WriteCallers {
		row := callerRow{
			Caller:           name,
			Count:            s.Count,
			Commits:          s.Commits,
			Rollbacks:        s.Rollbacks,
			BusyCount:        s.BusyCount,
			BusyClass:        classForBusy(s.BusyCount),
			TotalHoldMs:      s.TotalHoldMs,
			TotalHoldClass:   classForHoldMs(s.TotalHoldMs),
			SharePct:         s.SharePct,
			ShareClass:       classForSharePct(s.SharePct),
			TotalP10Ms:       s.TotalP10Ms,
			TotalP50Ms:       s.TotalP50Ms,
			TotalP90Ms:       s.TotalP90Ms,
			TotalP99Ms:       s.TotalP99Ms,
			TotalP99Class:    classForHoldMs(s.TotalP99Ms),
			TotalMaxMs:       s.TotalMaxMs,
			TotalMaxClass:    classForHoldMs(s.TotalMaxMs),
			PoolWaitP10Ms:    s.PoolWaitP10Ms,
			PoolWaitP50Ms:    s.PoolWaitP50Ms,
			PoolWaitP90Ms:    s.PoolWaitP90Ms,
			PoolWaitP99Ms:    s.PoolWaitP99Ms,
			PoolWaitP99Class: classForHoldMs(s.PoolWaitP99Ms),
			HoldP10Ms:        s.HoldP10Ms,
			HoldP50Ms:        s.HoldP50Ms,
			HoldP90Ms:        s.HoldP90Ms,
			HoldP99Ms:        s.HoldP99Ms,
			HoldP99Class:     classForHoldMs(s.HoldP99Ms),
			HoldMaxMs:        s.HoldMaxMs,
			HoldMaxClass:     classForHoldMs(s.HoldMaxMs),
			WaitP10Ms:        s.WaitP10Ms,
			WaitP50Ms:        s.WaitP50Ms,
			WaitP90Ms:        s.WaitP90Ms,
			WaitP99Ms:        s.WaitP99Ms,
			WaitP99Class:     classForHoldMs(s.WaitP99Ms),
		}
		page.WriteCallers = append(page.WriteCallers, row)

		// Aggregate-utilization table is a focused view of the same data:
		// drop callers with no writer-slot hold (begin_busy-only victims,
		// rollbacks of empty bodies) so the table stays a clean list of
		// real lock holders sortable by Σ hold.
		if s.TotalHoldMs > 0 {
			page.WriteAggregate = append(page.WriteAggregate, aggregateRow{
				Caller:         name,
				Count:          s.Count,
				TotalHoldMs:    s.TotalHoldMs,
				TotalHoldClass: classForHoldMs(s.TotalHoldMs),
				SharePct:       s.SharePct,
				ShareClass:     classForSharePct(s.SharePct),
			})
		}
	}
	// Sort by total p99 desc so the slowest caller-visible latency is on
	// top. Operators triage starting from "who's slow" rather than "who
	// holds the lock long" — the total view captures pool wait + writer-
	// mutex wait + actual hold, so a caller bottlenecked on the pool
	// surfaces here even if its hold p99 is small.
	sort.Slice(page.WriteCallers, func(i, j int) bool {
		return page.WriteCallers[i].TotalP99Ms > page.WriteCallers[j].TotalP99Ms
	})
	// Aggregate view sorted by Σ hold desc — the actual offender ordering
	// when the contention shape is volume rather than long individual holds.
	sort.Slice(page.WriteAggregate, func(i, j int) bool {
		return page.WriteAggregate[i].TotalHoldMs > page.WriteAggregate[j].TotalHoldMs
	})

	for name, s := range snap.ReadCallers {
		page.ReadCallers = append(page.ReadCallers, readCallerRow{
			Caller:       name,
			Count:        s.Count,
			HoldP10Ms:    s.HoldP10Ms,
			HoldP50Ms:    s.HoldP50Ms,
			HoldP90Ms:    s.HoldP90Ms,
			HoldP99Ms:    s.HoldP99Ms,
			HoldP99Class: classForHoldMs(s.HoldP99Ms),
			HoldMaxMs:    s.HoldMaxMs,
			HoldMaxClass: classForHoldMs(s.HoldMaxMs),
		})
	}
	sort.Slice(page.ReadCallers, func(i, j int) bool {
		return page.ReadCallers[i].HoldP99Ms > page.ReadCallers[j].HoldP99Ms
	})

	// Begin-busy attribution: aggregate across all begin_busy events in
	// recentBusy. For each event, walk three signals:
	//   - DrainedDuringWait — holders that finished a writer-slot hold
	//     during the wait window. Real culprits of past contention.
	//   - HeldBy — holder still on the slot at the moment of timeout.
	//   - BeginContenders — other goroutines ALSO stuck in BEGIN IMMEDIATE
	//     at the moment of timeout. The storm dimension: a caller dominating
	//     this column is the source of the contention even when individual
	//     hold-times are small.
	// Events = distinct begin_busy events this caller appeared in as a
	// holder/drainer. ContenderEvents = distinct events where it appeared
	// as a fellow contender. The two are tracked separately because a
	// holder-class offender is a different fix than a storm-class offender.
	type busyBucket struct {
		events           map[*txSample]struct{} // set semantics: don't double-count if a caller appears twice in one event's drained list
		contenderEvents  map[*txSample]struct{}
		heldDuringWaitNs uint64
	}
	buckets := make(map[string]*busyBucket)
	getBucket := func(caller string) *busyBucket {
		b, ok := buckets[caller]
		if !ok {
			b = &busyBucket{
				events:          make(map[*txSample]struct{}),
				contenderEvents: make(map[*txSample]struct{}),
			}
			buckets[caller] = b
		}
		return b
	}
	for i := range snap.RecentBusy {
		ev := &snap.RecentBusy[i]
		for _, d := range ev.DrainedDuringWait {
			b := getBucket(d.Caller)
			b.events[ev] = struct{}{}
			b.heldDuringWaitNs += uint64(d.Hold)
		}
		for _, h := range ev.HeldBy {
			// HeldBy carries the time the holder had been holding at the
			// moment of timeout (from StartedAt to ev.When). Treat that as
			// the hold contribution into the wait window — same semantics
			// as DrainedDuringWait entries.
			heldFor := ev.When.Sub(h.StartedAt)
			if heldFor < 0 {
				heldFor = 0
			}
			b := getBucket(h.Caller)
			b.events[ev] = struct{}{}
			b.heldDuringWaitNs += uint64(heldFor)
		}
		for _, c := range ev.BeginContenders {
			// One distinct event per caller — set semantics ensures we
			// don't count two contender goroutines from the same caller
			// in the same event twice.
			getBucket(c.Caller).contenderEvents[ev] = struct{}{}
		}
	}
	for caller, b := range buckets {
		events := uint64(len(b.events))
		contenderEvents := uint64(len(b.contenderEvents))
		held := float64(b.heldDuringWaitNs) / float64(time.Millisecond)
		var avg float64
		if events > 0 {
			avg = held / float64(events)
		}
		page.BusyAttribution = append(page.BusyAttribution, aggregateBusyRow{
			Caller:               caller,
			Events:               events,
			HeldDuringWaitMs:     held,
			HeldDuringWaitClass:  classForHoldMs(held),
			AvgPerEventMs:        avg,
			ContenderEvents:      contenderEvents,
			ContenderEventsClass: classForContenderEvents(contenderEvents),
		})
	}
	// Sort: ContenderEvents desc first (storm offenders surface at the
	// top — the dimension that was previously invisible), then
	// HeldDuringWaitMs desc as a tiebreak so holder-class offenders
	// still order sensibly among themselves.
	sort.Slice(page.BusyAttribution, func(i, j int) bool {
		if page.BusyAttribution[i].ContenderEvents != page.BusyAttribution[j].ContenderEvents {
			return page.BusyAttribution[i].ContenderEvents > page.BusyAttribution[j].ContenderEvents
		}
		return page.BusyAttribution[i].HeldDuringWaitMs > page.BusyAttribution[j].HeldDuringWaitMs
	})
	if len(page.BusyAttribution) > 10 {
		page.BusyAttribution = page.BusyAttribution[:10]
	}
	page.BusyEventsCount = len(snap.RecentBusy)

	// Live "Currently in BEGIN IMMEDIATE" view: goroutines stuck inside
	// Exec("BEGIN IMMEDIATE ...") at the moment of the page fetch. Empty
	// under steady state; lights up during a contention storm episode so
	// the operator can catch it red-handed by refreshing the page.
	for _, a := range snap.BeginAttempts {
		age := now.Sub(a.StartedAt)
		ms := float64(age) / float64(time.Millisecond)
		page.BeginContending = append(page.BeginContending, beginContendingRow{
			Caller:    a.Caller,
			StartedAt: a.StartedAt.Format(time.RFC3339),
			AgeMs:     ms,
			AgeClass:  classForHoldMs(ms),
		})
	}
	sort.Slice(page.BeginContending, func(i, j int) bool {
		return page.BeginContending[i].AgeMs > page.BeginContending[j].AgeMs
	})

	page.RecentWrite = renderRecent(snap.RecentWrite)
	page.RecentBusy = renderRecent(snap.RecentBusy)
	page.RecentRead = renderRecent(snap.RecentRead)
	page.RecentWriteCap = recentWriteCap
	page.RecentBusyCap = recentBusyCap
	page.RecentReadCap = recentReadCap

	return page
}

// renderRecent converts a slice of raw tracker samples into the
// HTML-render shape. Output is sorted by hold duration descending so the
// worst outlier renders at the top within a kind-bucket. The caller
// (buildSQLitePage) hands in a copy of the tracker's ring, so this
// function is free to sort in place.
func renderRecent(samples []txSample) []recentRow {
	if len(samples) == 0 {
		return nil
	}
	cp := make([]txSample, len(samples))
	copy(cp, samples)
	sort.Slice(cp, func(i, j int) bool { return cp[i].Hold > cp[j].Hold })
	out := make([]recentRow, 0, len(cp))
	for _, s := range cp {
		ms := float64(s.Hold) / float64(time.Millisecond)
		waitMs := float64(s.BeginWait) / float64(time.Millisecond)
		poolWaitMs := float64(s.PoolWait) / float64(time.Millisecond)
		var held []heldByEntry
		for _, a := range s.HeldBy {
			ageMs := float64(s.When.Sub(a.StartedAt)) / float64(time.Millisecond)
			held = append(held, heldByEntry{
				Caller:    a.Caller,
				HeldForMs: ageMs,
				Class:     classForHoldMs(ageMs),
			})
		}
		measured := false
		stmts := make([]recentStmt, len(s.Stmts))
		for i, cs := range s.Stmts {
			d := float64(cs.Duration) / float64(time.Millisecond)
			stmts[i] = recentStmt{
				SQL:      cs.SQL,
				Args:     cs.Args,
				DurMs:    d,
				DurClass: classForHoldMs(d),
				Measured: cs.Measured,
			}
			if cs.Measured {
				measured = true
				stmts[i].detailView = newDetailView(cs.Duration, cs.stmtDetail)
			}
		}
		var drained []drainedEntry
		for _, d := range s.DrainedDuringWait {
			hms := float64(d.Hold) / float64(time.Millisecond)
			drained = append(drained, drainedEntry{
				When:      d.When.Format("15:04:05.000"),
				Caller:    d.Caller,
				HoldMs:    hms,
				HoldClass: classForHoldMs(hms),
				Outcome:   string(d.Outcome),
				OutClass:  classForOutcome(d.Outcome),
			})
		}
		var contenders []contenderEntry
		for _, c := range s.BeginContenders {
			stuckMs := float64(s.When.Sub(c.StartedAt)) / float64(time.Millisecond)
			pwMs := float64(c.PoolWait) / float64(time.Millisecond)
			contenders = append(contenders, contenderEntry{
				Caller:        c.Caller,
				StuckForMs:    stuckMs,
				StuckClass:    classForHoldMs(stuckMs),
				PoolWaitMs:    pwMs,
				PoolWaitClass: classForHoldMs(pwMs),
			})
		}
		// Sort so the longest-stuck contender renders first — that's
		// usually the most diagnostic ("this goroutine has been stuck
		// in BEGIN IMMEDIATE for almost as long as I have").
		sort.Slice(contenders, func(i, j int) bool {
			return contenders[i].StuckForMs > contenders[j].StuckForMs
		})
		out = append(out, recentRow{
			When:              s.When.Format("15:04:05.000"),
			Caller:            s.Caller,
			HoldMs:            ms,
			HoldClass:         classForHoldMs(ms),
			WaitMs:            waitMs,
			WaitClass:         classForHoldMs(waitMs),
			WaitNA:            s.Outcome == outcomeSavepointTop,
			PoolWaitMs:        poolWaitMs,
			PoolWaitClass:     classForHoldMs(poolWaitMs),
			Outcome:           string(s.Outcome),
			OutClass:          classForOutcome(s.Outcome),
			ErrMsg:            s.ErrMsg,
			Stmts:             stmts,
			Measured:          measured,
			HeldBy:            held,
			DrainedDuringWait: drained,
			BeginContenders:   contenders,
		})
	}
	return out
}

func buildEpisodeView(now time.Time) episodeView {
	snap := episodes.snapshot()

	v := episodeView{
		Enabled:     snap.Threshold > 0,
		ThresholdMs: float64(snap.Threshold) / float64(time.Millisecond),
		Count:       snap.Count,
		Slowest:     renderRecent(snap.Slowest),
	}
	if snap.Count > 0 {
		v.LastWhen = snap.Last.When.Format(time.RFC3339)
		v.LastCaller = snap.Last.Caller
		v.LastHoldMs = float64(snap.Last.Hold) / float64(time.Millisecond)
		v.DetailActive = DetailActive() && now.Before(snap.Last.DetailUntil)
		v.DetailUntil = snap.Last.DetailUntil.Format("15:04:05")
	}

	for _, row := range snap.BySQL {
		v.BySQL = append(v.BySQL, stmtAggregateView{
			SQL:        row.SQL,
			Count:      row.Count,
			DurMs:      float64(row.Duration) / float64(time.Millisecond),
			detailView: newDetailView(row.Duration, row.stmtDetail),
		})
	}

	return v
}

func classForHoldMs(ms float64) string {
	switch {
	case ms >= 10000:
		return "warn"
	case ms >= 1000:
		return "warn"
	case ms >= 100:
		return "note"
	default:
		return ""
	}
}

func classForBusy(n uint64) string {
	if n > 0 {
		return "warn"
	}
	return ""
}

// classForContenderEvents colours the contender-events column. Thresholds
// pick the points where a single caller's storm pattern is unmistakable:
// ≥10 events is a sustained storm (this caller was stuck in BEGIN
// IMMEDIATE during 10+ of the recent ≤25 begin_busy events); ≥3 is a
// repeating pattern worth investigating.
func classForContenderEvents(n uint64) string {
	switch {
	case n >= 10:
		return "warn"
	case n >= 3:
		return "note"
	default:
		return ""
	}
}

// classForSharePct colours the aggregate writer-slot share column. Thresholds
// pick the eye-catch points where a single caller is materially eating the
// slot under WAL (mutex-exclusive): ≥25% is hard to miss as a regression
// signal; ≥10% deserves a look during a contention triage.
func classForSharePct(pct float64) string {
	switch {
	case pct >= 25:
		return "warn"
	case pct >= 10:
		return "note"
	default:
		return ""
	}
}

func classForOutcome(o txOutcome) string {
	switch o {
	case outcomeBeginBusy, outcomeBeginBusyTimeout, outcomeBeginBusySnapshot, outcomeBeginBusyRecovery, outcomeRollback:
		return "warn"
	case outcomeBeginInterrupted:
		// Yellow: interesting (BEGIN failed) but not a contention event —
		// usually ctx cancellation, no lock holder to blame.
		return "note"
	default:
		// outcomeCommit, outcomeSavepoint, outcomeSavepointTop,
		// outcomeSavepointReadOnly — all successful releases (or, for the
		// read-only case, never-acquired-in-the-first-place releases).
		// Neutral colour so the recent table doesn't scream at routine
		// read traffic.
		return ""
	}
}

var sqliteTpl = template.Must(template.New("sqlite").Funcs(template.FuncMap{
	"fmtMs": func(v float64) string {
		switch {
		case v >= 1000:
			return strconv.FormatFloat(v/1000, 'f', 2, 64) + " s"
		case v >= 1:
			return strconv.FormatFloat(v, 'f', 1, 64) + " ms"
		case v > 0:
			return strconv.FormatFloat(v, 'f', 3, 64) + " ms"
		default:
			return "0"
		}
	},
	"fmtMB": func(v float64) string {
		switch {
		case v >= 1024:
			return strconv.FormatFloat(v/1024, 'f', 2, 64) + " GiB"
		case v > 0:
			return strconv.FormatFloat(v, 'f', 1, 64) + " MiB"
		default:
			return "0"
		}
	},
	"fmtPct": func(v float64) string {
		if v <= 0 {
			return "0"
		}
		// One decimal until 10%, none after — keeps the column narrow
		// while staying precise for the low end where most callers live.
		if v < 10 {
			return strconv.FormatFloat(v, 'f', 1, 64) + " %"
		}
		return strconv.FormatFloat(v, 'f', 0, 64) + " %"
	},
}).Parse(sqliteHTML))

const sqliteHTML = `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<title>seed sqlite writer health</title>
<style>
body{font-family:sans-serif;margin:1em;color:#222;max-width:1100px}
h1{font-size:18px;margin:0 0 6px 0}
h2{font-size:15px;margin:1.4em 0 4px 0}
h3{font-size:13.5px;margin:1em 0 4px 0;color:#333}
.meta{color:#555;font-size:13px;margin-bottom:1em}
.subtitle{color:#666;font-size:12px;margin:0 0 6px 0}
.note{background:#fff7d6}
table{border-collapse:collapse;margin-bottom:0.4em;width:100%}
th,td{padding:4px 10px;border:1px solid #ccc;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px}
th{background:#f4f4f4;text-align:left;font-weight:600}
td.num{text-align:right}
td.warn{background:#fde2e2}
tr:hover td{background:#fafafa}
tr:hover td.warn{background:#f9cccc}
details.help{margin:4px 0 1em 0;color:#444;font-size:12.5px}
table.recent tr.stmts > td{padding:0;border:none;background:#fafafa}
table.recent table.inner{margin:4px 0 6px 24px;width:calc(100% - 24px);table-layout:fixed}
table.recent table.inner th,table.recent table.inner td{font-size:12px;vertical-align:top}
table.recent table.inner col.idx{width:3em}
table.recent table.inner col.dur{width:6em}
table.recent table.inner col.sql{width:52%}
table.recent table.inner col.args{width:48%}
table.recent code{white-space:pre-wrap;word-break:break-all}
table.recent table.inner.measured{table-layout:auto}
table.agg code{white-space:pre-wrap;word-break:break-all}
table.agg th,table.agg td{font-size:12px;vertical-align:top}
th.grp{background:#ececec;text-align:center}
</style>
</head><body>
<h1>SQLite writer health</h1>
<div class="meta">snapshot: {{.GeneratedAt}} &middot; up {{.Uptime}} &middot; {{.Runtime}} &middot; <a href="/debug/metrics">/debug/metrics</a> &middot; <a href="/debug/network">/debug/network</a> &middot; <a href="/debug/malloc">/debug/malloc</a>{{if .LeakedTxRepairs}} &middot; <span style="color:#c00">leaked-tx repairs: {{.LeakedTxRepairs}}</span>{{end}}{{if .LeakedTxRepairFailures}} &middot; <span style="color:#c00"><b>leaked-tx repairs FAILED: {{.LeakedTxRepairFailures}}</b> — a connection is in the pool with an open transaction; see SQLiteLeakedTxRepairFailed logs</span>{{end}}</div>

<details class="help"><summary>What this page measures</summary>
<p>Every call to <code>sqlitex.WithTx</code> opens a real SQLite write transaction via <code>BEGIN IMMEDIATE</code>. Only one such transaction can be in flight at a time across the whole daemon. This page records per-caller wall durations and <code>SQLITE_BUSY</code> counts so we can tell who is holding the writer slot and who is being starved.</p>
<dl>
<dt>pool_wait</dt><dd>Time spent waiting for a connection from <code>sqlitex.Pool</code> via <code>Pool.WithTx</code> / <code>Pool.WithSave</code> / <code>Read[]</code> / <code>Write[]</code>. Large values mean the pool was starved — every conn was in use by someone else and this caller waited for one to be returned. Distinct from <code>begin_wait</code>, which is the writer-mutex wait <em>after</em> this caller already had a conn. Zero for bare-conn callers that bypass the pool (they pass a <code>*sqlite.Conn</code> directly to <code>WithTx</code> / <code>Save</code>).</dd>
<dt>begin_wait</dt><dd>Time spent inside <code>BEGIN IMMEDIATE</code> before it returned (includes SQLite's internal busy-handler backoff). Large values mean the writer slot was held by <em>someone else</em> while this caller waited.</dd>
<dt>hold</dt><dd>Wall time from successful <code>BEGIN IMMEDIATE</code> to <code>COMMIT</code>/<code>ROLLBACK</code>. Large values mean <em>this caller</em> is doing too much work inside the transaction.</dd>
<dt>total</dt><dd>Caller-visible end-to-end latency: <code>pool_wait + begin_wait + hold</code>. The single column an operator can use to spot "who is slow" without summing three percentile groups. The per-caller table is sorted by <code>total p99</code> for this reason.</dd>
<dt>worst</dt><dd>All-time maximum since the daemon started, for the <em>hold</em> and <em>total</em> groups. Unlike <code>p99</code>, which is computed from the last 8192 samples and forgets older outliers when the reservoir wraps, <code>worst</code> is updated at record time and never decays. Use it to catch the rare stall that has already aged out of p99: <code>worst</code> ≥ <code>p99</code> always; <code>worst</code> ≫ <code>p99</code> means a one-off outlier has been forgotten by the reservoir.</dd>
<dt>begin_busy</dt><dd>The busy_timeout expired before <code>BEGIN IMMEDIATE</code> could succeed; the gRPC client sees this as <code>SQLITE_BUSY: database is locked</code>. Each row carries a <em>held by</em> snapshot of whoever owned the writer slot at the moment of failure and a <em>drained during wait</em> list of holders that finished during the wait. <strong>For the aggregate "who caused all these busys" view see the <em>Begin-busy attribution</em> section below — usually the most useful starting point.</strong> begin_busy rows live in their own collapsed ring (separate from completed slow writes) so they can't evict real slow commits via their synthesised hold.</dd>
<dt>begin_busy_timeout</dt><dd>SQLite returned <code>SQLITE_BUSY_TIMEOUT</code> — the unix VFS's fcntl-based busy_timeout path expired. A file-level lock byte was contested for the full busy_timeout. <strong>If <em>held by</em> is also empty for these rows, that means no instrumented WithTx/Save was holding the writer mutex; the kernel-level fcntl byte was nevertheless unavailable.</strong> Diagnostic: another process holds the same DB file (multi-process SQLite is not our intended mode), or a kernel-level contention pattern is in play.</dd>
<dt>begin_busy_snapshot</dt><dd>SQLite returned <code>SQLITE_BUSY_SNAPSHOT</code> — a wal_index snapshot held by a reader couldn't be advanced past for the writer. Look at the Read operations table for callers with high <em>hold p99</em>; a long-held read transaction on the same connection blocks new writers from acquiring a fresh snapshot.</dd>
<dt>begin_busy_recovery</dt><dd>SQLite returned <code>SQLITE_BUSY_RECOVERY</code> — a hot journal needs recovery from a prior unclean shutdown of a writer. Self-healing: should be one-shot at the next successful write.</dd>
<dt>begin_interrupted</dt><dd><code>BEGIN IMMEDIATE</code> returned a non-busy error — almost always <code>SQLITE_INTERRUPT</code> from a context cancellation upstream. Not a lock-contention event; no <em>held by</em> snapshot. Common when a caller scopes a tx to a deadline that has expired, e.g. <code>connect.go</code>'s per-attempt timeout.</dd>
<dt>savepoint_top</dt><dd>Top-level <code>SAVEPOINT</code> on an autocommit connection that <em>actually wrote</em> at least once. The first DML/DDL statement promotes it to the writer-slot active set, so its hold time counts the same as a WithTx commit and it shows up on begin_busy "held by" snapshots. Pre-instrumentation these rows bypassed the page entirely, which is why the actual offender used to be invisible. <strong>begin_wait is renders as "—" for these rows</strong> and is excluded from the per-caller <em>wait</em> percentile: the SAVEPOINT keyword itself doesn't queue for the writer mutex (the deferred transaction is upgraded lazily by the first DML), so the only thing we could measure here is the SAVEPOINT statement's own ~µs execution time — not real contention. The actual writer-mutex wait, when it exists, is folded into the first DML's duration and shows up in hold.</dd>
<dt>savepoint</dt><dd>Nested <code>SAVEPOINT</code> issued while an outer transaction was already holding the writer slot. The outer tx is the lock holder — this row is recorded for completeness but excluded from hold percentiles to avoid double-counting.</dd>
<dt>contender events</dt><dd>Distinct <code>begin_busy</code> events where this caller was itself stuck inside <code>Exec("BEGIN IMMEDIATE ...")</code> — i.e., in SQLite's busy_handler retry loop — at the moment of another caller's timeout. Different from <em>events</em> (which counts <code>begin_busy</code>s this caller helped CAUSE via the writer-slot it held during a wait window). <em>Contender events</em> counts <code>begin_busy</code>s this caller SHARED with the victim because both were stuck in their own retry loops. A caller dominating this column is the source of a contention storm: too many parallel <code>BEGIN IMMEDIATE</code>s from one origin starve each other inside the busy_handler, even when none individually holds the writer mutex for long.</dd>
</dl>
<p><strong>If you see begin_busy events with <em>held by</em> empty and <em>drained during wait</em> near-zero</strong>, the writer mutex was NOT actually held by an instrumented caller that completed during the wait window — and SQLite's exhausted busy-handler ran out anyway. Expand the <strong>also stuck in BEGIN IMMEDIATE</strong> block on the row: it lists, by caller name, every other goroutine that was also in <code>BEGIN IMMEDIATE</code>'s busy_handler retry loop at the moment of timeout. A single caller name dominating that list across multiple begin_busy rows is your offender — its parallel <code>BEGIN IMMEDIATE</code>s are starving each other (and the victim) inside <code>sqlite3_step</code>. The aggregate version of the same signal is the <em>contender events</em> column in the Begin-busy attribution table below.</p>
<p>If the contender list is ALSO empty, cross-reference the <em>outcome</em> column subkind to identify the physical cause: <code>begin_busy_snapshot</code> points at long-held readers; <code>begin_busy_timeout</code> points at kernel-level fcntl contention or another process holding the DB file; <code>begin_busy_recovery</code> points at a prior unclean shutdown. The plain <code>begin_busy</code> label (no extended subkind) with no contenders and no holders means "BUSY-class error of unknown subkind with no instrumented contender" — a true mystery, escalate to direct VFS-level inspection.</p>
<p>Read-only <code>SAVEPOINT</code>s (Read[], ListEvents, ListPeers, etc.) are suppressed from this page entirely. They only ever held the SHARED reader lock and cannot cause SQLITE_BUSY on anyone's BEGIN IMMEDIATE; listing them would only dilute the writer-slot signal.</p>
<p><strong>Temp-table writes are a known false-positive — but the worst offenders now opt out.</strong> Statements like <code>INSERT INTO rbsr_iris ...</code> write to per-connection <code>TEMP</code> tables, which live in a separate SQLite database file and don't take the main DB's writer lock. The instrumentation can't tell main-DB writes from temp-DB writes without hooking the VFS xLock callbacks, so any plain <code>Save</code> scope that runs even one INSERT/DELETE — even purely against temp tables — promotes to <code>savepoint_top</code> and counts toward the writer-slot percentiles. <strong>Callers that know their scope only writes to TEMP can opt out via <code>sqlitex.SaveTempOnly</code> / <code>Pool.WithSaveTempOnly</code></strong>; the RBSR machinery (<code>syncing.(*Server).loadStore</code>, <code>syncing.(*Service).DiscoverObjectWithProgress</code>) does this, which is why they no longer dominate the Aggregate writer-slot utilization section. They render under <strong>Read operations</strong> instead. Cross-reference the captured statements on any remaining savepoint_top row before treating its caller as a real lock holder, and add a new opt-out only after auditing that the scope truly never writes to the main DB.</p>
<p><strong>Reading <code>hold</code> vs <code>begin_wait</code>:</strong> these phases are independent — <code>begin_wait</code> is contention <em>from others</em>, <code>hold</code> is <em>this caller's own work</em>. They have no reason to track each other; in a healthy daemon <code>hold</code> is much larger than <code>begin_wait</code> because most of the time the lock is free when you ask for it.</p>
<table style="margin-top:6px">
<thead><tr><th>shape</th><th>diagnosis</th></tr></thead>
<tbody>
<tr><td><code>hold</code> ≫ <code>begin_wait</code></td><td>This caller is the offender. It's the one whose work everyone else has to wait for.</td></tr>
<tr><td><code>begin_wait</code> ≫ <code>hold</code></td><td>Someone else is the offender. This caller barely worked but was queued behind a slow holder — look at recent rows committing around the same timestamp.</td></tr>
<tr><td><code>begin_wait</code> ≈ 10 s + <code>outcome=begin_busy</code></td><td>The actual publish-fails-with-SQLITE_BUSY case. Whoever was committing in the 10 s window before this row is the hog.</td></tr>
</tbody>
</table>
<p>Color thresholds: yellow ≥ 100 ms, red ≥ 1 s. The busy_timeout itself is 10 s.</p>
</details>

<h2>Performance episode</h2>
{{if not .Episode.Enabled}}
<div class="subtitle">Episode detection is off (<code>-debug.episode-threshold=0</code>).</div>
{{else}}
<div class="subtitle">A database scope that lasts {{fmtMs .Episode.ThresholdMs}} or longer counts as a performance episode. Detecting one switches on per-statement measurements for two minutes and makes the daemon write a capture file; nothing is measured before that. Detected {{.Episode.Count}} time(s) since start{{if .Episode.Count}}; last at {{.Episode.LastWhen}} by <code>{{.Episode.LastCaller}}</code> ({{fmtMs .Episode.LastHoldMs}}){{end}}. {{if .Episode.DetailActive}}<strong>Measuring until {{.Episode.DetailUntil}}.</strong>{{else}}Not measuring right now.{{end}}</div>
{{end}}
{{if .Episode.BySQL}}
<details class="help"><summary>How to read the breakdown</summary>
<dl>
<dt>dur</dt><dd>Caller-visible time of the statement, from before it was prepared until it was reset. It includes the Go code that ran between rows, and any statements that code ran.</dd>
<dt>in sqlite</dt><dd>Wall time inside <code>sqlite3_step</code>. Statements nested in this one are not included; they have their own rows.</dd>
<dt>cpu</dt><dd>CPU time the thread used inside <code>sqlite3_step</code>. When this is close to <em>in sqlite</em>, SQLite was computing: look at <em>vm steps</em> and <em>scan steps</em> for a plan that does too much work.</dd>
<dt>off-cpu</dt><dd><em>in sqlite</em> minus <em>cpu</em>: the thread was inside SQLite but not running. With many <em>pages read</em> it was waiting for the disk. With few, it was waiting for a lock or for the operating system to schedule it.</dd>
<dt>go / nested</dt><dd><em>dur</em> minus <em>in sqlite</em>: time outside SQLite, in Go code or in nested statements.</dd>
<dt>pages read</dt><dd>Pages read from the database file because the connection's cache did not hold them.</dd>
<dt>vm steps, scan steps, sorts, autoindex</dt><dd>SQLite's own counters: virtual machine operations, forward steps of full table scans, sort operations, and rows put into automatic indexes.</dd>
</dl>
</details>
<h3>Statements measured, by total time in SQLite</h3>
<table class="agg">
<thead><tr><th class="num">count</th><th class="num">&Sigma; dur</th><th class="num">&Sigma; in sqlite</th><th class="num">&Sigma; cpu</th><th class="num">&Sigma; off-cpu</th><th class="num">&Sigma; go / nested</th><th class="num">pages read</th><th class="num">vm steps</th><th class="num">scan steps</th><th class="num">sorts</th><th class="num">autoindex</th><th>sql</th></tr></thead>
<tbody>
{{range .Episode.BySQL}}
<tr><td class="num">{{.Count}}</td><td class="num">{{fmtMs .DurMs}}</td><td class="num">{{fmtMs .StepMs}}</td><td class="num">{{fmtMs .CPUMs}}</td><td class="num {{.OffCPUClass}}">{{fmtMs .OffCPUMs}}</td><td class="num">{{fmtMs .GoMs}}</td><td class="num">{{.CacheMisses}}</td><td class="num">{{.VMSteps}}</td><td class="num">{{.FullScanSteps}}</td><td class="num">{{.Sorts}}</td><td class="num">{{.AutoIndexRows}}</td><td><code>{{.SQL}}</code></td></tr>
{{end}}
</tbody>
</table>
{{end}}
{{if .Episode.Slowest}}
<details><summary><strong>Slowest measured operations</strong> — {{len .Episode.Slowest}} (click to expand)</summary>
<div class="subtitle">Operations of 100 ms or more that ran while measurements were on. Expand a row for the breakdown of its statements.</div>
{{template "recentTable" .Episode.Slowest}}
</details>
{{end}}

{{range .Sections}}
<h2>{{.Title}}</h2>
{{.Body}}
{{end}}

<h2>Memory</h2>
<div class="subtitle">SQLite's heap across every connection in the process (<code>sqlite3_memory_used</code>), its peak since start, and the process-wide soft limit (<code>-storage.sqlite-soft-heap-limit</code>; above it page caches recycle their oldest pages instead of growing, nothing fails). Per connection: the page cache as sampled the last time the connection came back to its pool. Each connection owns a private cache of up to <code>cache_size</code>, and in WAL mode a reader drops the whole cache when it starts a read after a commit, so on a busy node these numbers swing. A low hit % on a reader means the private cache rarely serves a page twice and the kernel's page cache would have served the read just as well. Memory SQLite frees stays with glibc until the daemon's periodic <code>malloc_trim</code> returns it; <a href="/debug/malloc">/debug/malloc</a> shows that side.</div>
<table>
<thead><tr><th class="num">heap used</th><th class="num">peak</th><th class="num">soft limit</th></tr></thead>
<tbody><tr><td class="num">{{fmtMB .Memory.UsedMB}}</td><td class="num">{{fmtMB .Memory.HighwaterMB}}</td><td class="num">{{if .Memory.SoftLimitMB}}{{fmtMB .Memory.SoftLimitMB}}{{else}}off{{end}}</td></tr></tbody>
</table>
{{if .Memory.Conns}}
<table>
<thead><tr><th>conn</th><th class="num">page cache</th><th class="num">hits</th><th class="num">misses</th><th class="num">hit %</th><th>sampled</th></tr></thead>
<tbody>
{{range .Memory.Conns}}
<tr><td>{{.Role}}</td><td class="num">{{fmtMB .CacheMB}}</td><td class="num">{{.Hits}}</td><td class="num">{{.Misses}}</td><td class="num">{{fmtPct .HitPct}}</td><td>{{.Sampled}}</td></tr>
{{end}}
</tbody>
</table>
{{end}}

<h2>Currently in flight</h2>
<div class="subtitle">Write transactions that have successfully passed <code>BEGIN IMMEDIATE</code> and are running their user fn (between <code>BEGIN</code> and <code>COMMIT</code>/<code>ROLLBACK</code>). These hold the writer mutex right now.</div>
{{if .Active}}
<table>
<thead><tr><th>caller</th><th>started</th><th class="num">age</th></tr></thead>
<tbody>
{{range .Active}}
<tr><td>{{.Caller}}</td><td>{{.StartedAt}}</td><td class="num {{.AgeClass}}">{{fmtMs .AgeMs}}</td></tr>
{{end}}
</tbody>
</table>
{{else}}
<div class="subtitle">No write transactions in flight right now.</div>
{{end}}

<h2>Currently in BEGIN IMMEDIATE (contending for writer mutex)</h2>
<div class="subtitle">Goroutines stuck inside <code>Exec("BEGIN IMMEDIATE ...")</code> at the moment of this page fetch — i.e., in SQLite's busy_handler retry loop waiting for the writer mutex. Normally empty under steady state. During a contention storm, refreshing the page catches the storm in the act: a stack of rows from the same caller is the signature of a thundering herd.</div>
{{if .BeginContending}}
<table>
<thead><tr><th>caller</th><th>started</th><th class="num">age</th></tr></thead>
<tbody>
{{range .BeginContending}}
<tr><td>{{.Caller}}</td><td>{{.StartedAt}}</td><td class="num {{.AgeClass}}">{{fmtMs .AgeMs}}</td></tr>
{{end}}
</tbody>
</table>
{{else}}
<div class="subtitle">Nobody is stuck in BEGIN IMMEDIATE right now.</div>
{{end}}

<h2>Per-caller stats</h2>
<div class="subtitle">Split into <strong>write operations</strong> (everything that interacted with the SQLite writer slot — WithTx commits/rollbacks, top-level Saves that wrote, plus BEGIN IMMEDIATE attempts that failed BUSY/INTERRUPT) and <strong>read operations</strong> (top-level Saves whose body never wrote — they only ever held the SHARED reader lock). A caller can appear in both tables if it does both kinds of work.</div>

<h3>Write operations</h3>
<div class="subtitle">Sorted by <code>total p99</code> (highest first) so the slowest caller-visible latency surfaces at the top. <em>total</em> = pool_wait + begin_wait + hold — the full caller-visible time, so a caller bottlenecked on the pool surfaces here even if its <em>hold</em> p99 is small. Drill in: <em>pool_wait</em> = queued for a conn; <em>begin_wait</em> = queued for the writer mutex (already had a conn); <em>hold</em> = caller's own work inside the writer slot. <strong>Σ hold</strong> and <strong>% wall</strong> catch aggregate-volume offenders whose individual <em>hold</em> stays under the 100 ms slow ring.</div>
{{if .WriteCallers}}
<table>
<thead>
<tr>
<th rowspan="2">caller</th>
<th class="num" rowspan="2">total</th>
<th class="num" rowspan="2">commits</th>
<th class="num" rowspan="2">rollbacks</th>
<th class="num" rowspan="2">busy</th>
<th class="num" rowspan="2">Σ hold</th>
<th class="num" rowspan="2">% wall</th>
<th class="grp" colspan="5">total (caller-visible latency)</th>
<th class="grp" colspan="4">pool_wait (queued for conn)</th>
<th class="grp" colspan="5">hold (caller's own work)</th>
<th class="grp" colspan="4">begin_wait (queued for writer mutex)</th>
</tr>
<tr>
<th class="num">p10</th>
<th class="num">p50</th>
<th class="num">p90</th>
<th class="num">p99</th>
<th class="num">worst</th>
<th class="num">p10</th>
<th class="num">p50</th>
<th class="num">p90</th>
<th class="num">p99</th>
<th class="num">p10</th>
<th class="num">p50</th>
<th class="num">p90</th>
<th class="num">p99</th>
<th class="num">worst</th>
<th class="num">p10</th>
<th class="num">p50</th>
<th class="num">p90</th>
<th class="num">p99</th>
</tr>
</thead>
<tbody>
{{range .WriteCallers}}
<tr>
<td>{{.Caller}}</td>
<td class="num">{{.Count}}</td>
<td class="num">{{.Commits}}</td>
<td class="num">{{.Rollbacks}}</td>
<td class="num {{.BusyClass}}">{{.BusyCount}}</td>
<td class="num {{.TotalHoldClass}}">{{fmtMs .TotalHoldMs}}</td>
<td class="num {{.ShareClass}}">{{fmtPct .SharePct}}</td>
<td class="num">{{fmtMs .TotalP10Ms}}</td>
<td class="num">{{fmtMs .TotalP50Ms}}</td>
<td class="num">{{fmtMs .TotalP90Ms}}</td>
<td class="num {{.TotalP99Class}}">{{fmtMs .TotalP99Ms}}</td>
<td class="num {{.TotalMaxClass}}">{{fmtMs .TotalMaxMs}}</td>
<td class="num">{{fmtMs .PoolWaitP10Ms}}</td>
<td class="num">{{fmtMs .PoolWaitP50Ms}}</td>
<td class="num">{{fmtMs .PoolWaitP90Ms}}</td>
<td class="num {{.PoolWaitP99Class}}">{{fmtMs .PoolWaitP99Ms}}</td>
<td class="num">{{fmtMs .HoldP10Ms}}</td>
<td class="num">{{fmtMs .HoldP50Ms}}</td>
<td class="num">{{fmtMs .HoldP90Ms}}</td>
<td class="num {{.HoldP99Class}}">{{fmtMs .HoldP99Ms}}</td>
<td class="num {{.HoldMaxClass}}">{{fmtMs .HoldMaxMs}}</td>
<td class="num">{{fmtMs .WaitP10Ms}}</td>
<td class="num">{{fmtMs .WaitP50Ms}}</td>
<td class="num">{{fmtMs .WaitP90Ms}}</td>
<td class="num {{.WaitP99Class}}">{{fmtMs .WaitP99Ms}}</td>
</tr>
{{end}}
</tbody>
</table>
{{else}}
<div class="subtitle">No write operations recorded yet.</div>
{{end}}

<h3>Aggregate writer-slot utilization</h3>
<div class="subtitle">Same data as the table above, projected down to the contention metric that catches the "death by a thousand short writes" case. Sorted by <code>Σ hold</code> descending. A caller at the top with low hold p99 is the kind of offender the old page hid: each individual transaction is too fast to trip the 100&nbsp;ms slow ring, but the aggregate has consumed enough writer-slot time to starve everyone else. Cross-reference against the <em>savepoint_top</em> / temp-table caveat above — promoted savepoints that only ever wrote to per-conn TEMP tables also count here.</div>
{{if .WriteAggregate}}
<table>
<thead><tr><th>caller</th><th class="num">count</th><th class="num">Σ hold</th><th class="num">% wall</th></tr></thead>
<tbody>
{{range .WriteAggregate}}
<tr>
<td>{{.Caller}}</td>
<td class="num">{{.Count}}</td>
<td class="num {{.TotalHoldClass}}">{{fmtMs .TotalHoldMs}}</td>
<td class="num {{.ShareClass}}">{{fmtPct .SharePct}}</td>
</tr>
{{end}}
</tbody>
</table>
{{else}}
<div class="subtitle">No writer-slot-owning operations recorded yet.</div>
{{end}}

<h3>Read operations</h3>
<div class="subtitle">Top-level Save scopes whose body never wrote. Hold = wall time the SHARED reader lock was held. No <code>wait</code> column: read-only Saves never queue for the writer slot (their SAVEPOINT statement runs immediately).</div>
{{if .ReadCallers}}
<table>
<thead>
<tr>
<th rowspan="2">caller</th>
<th class="num" rowspan="2">total</th>
<th class="grp" colspan="5">hold (SHARED reader lock)</th>
</tr>
<tr>
<th class="num">p10</th>
<th class="num">p50</th>
<th class="num">p90</th>
<th class="num">p99</th>
<th class="num">worst</th>
</tr>
</thead>
<tbody>
{{range .ReadCallers}}
<tr>
<td>{{.Caller}}</td>
<td class="num">{{.Count}}</td>
<td class="num">{{fmtMs .HoldP10Ms}}</td>
<td class="num">{{fmtMs .HoldP50Ms}}</td>
<td class="num">{{fmtMs .HoldP90Ms}}</td>
<td class="num {{.HoldP99Class}}">{{fmtMs .HoldP99Ms}}</td>
<td class="num {{.HoldMaxClass}}">{{fmtMs .HoldMaxMs}}</td>
</tr>
{{end}}
</tbody>
</table>
{{else}}
<div class="subtitle">No read operations recorded yet.</div>
{{end}}

<h2>Slowest slow / busy transactions</h2>
<div class="subtitle">Split by kind: writes (capped at {{.RecentWriteCap}}) and reads (capped at {{.RecentReadCap}}) each have their own top-K-by-hold buffer, so a steady stream of slow reads can't evict a rare slow write or vice versa. Only operations whose hold exceeded 100 ms or that hit BEGIN IMMEDIATE busy enter either ring. Sorted by <code>hold</code> descending within each section so the worst outlier is always at the top; click a row to expand the statements that ran inside the scope (byte-slice args are summarised by length to avoid retaining blob payloads).</div>

<h3>Begin-busy attribution</h3>
<div class="subtitle">Aggregate view across the last <strong>{{.BusyEventsCount}}</strong> begin_busy events kept in the ring (cap {{.RecentBusyCap}}). Two offender shapes surface here:
<ul style="margin:4px 0 0 0;padding-left:1.4em">
<li><strong>Holder-class</strong>: high <em>Σ held during wait</em> — this caller actually held the writer mutex during begin_busy wait windows. Sum of <em>drained during wait</em> hold times plus the <em>held by</em> contribution at timeout.</li>
<li><strong>Storm-class</strong>: high <em>contender events</em> — this caller was itself stuck in BEGIN IMMEDIATE (in its own busy_handler retry loop) at the moment of the victim's timeout. The dimension that's invisible to held-by / drained-during-wait, surfaced explicitly so a thundering herd of short BEGIN IMMEDIATE attempts can't hide as "nobody held the lock for long" while still starving the system.</li>
</ul>
Sorted by <em>contender events</em> desc first, then <em>Σ held during wait</em>. Empty if no begin_busy events have been recorded.</div>
{{if .BusyAttribution}}
<table>
<thead><tr><th>caller</th><th class="num">events</th><th class="num">Σ held during wait</th><th class="num">avg per event</th><th class="num">contender events</th></tr></thead>
<tbody>
{{range .BusyAttribution}}
<tr>
<td>{{.Caller}}</td>
<td class="num">{{.Events}}</td>
<td class="num {{.HeldDuringWaitClass}}">{{fmtMs .HeldDuringWaitMs}}</td>
<td class="num">{{fmtMs .AvgPerEventMs}}</td>
<td class="num {{.ContenderEventsClass}}">{{.ContenderEvents}}</td>
</tr>
{{end}}
</tbody>
</table>
{{else}}
<div class="subtitle">No begin_busy events recorded yet (no recent SQLITE_BUSY). When BEGIN IMMEDIATE attempts start failing with the busy_timeout, this table will surface the callers responsible.</div>
{{end}}

<details><summary><strong>Slowest write operations</strong> — completed writes only; showing {{len .RecentWrite}} of up to {{.RecentWriteCap}} (click to expand)</summary>
<div class="subtitle">Outcomes here are <code>commit</code> / <code>rollback</code> / <code>savepoint_top</code> / <code>savepoint</code>. <strong>begin_busy and begin_interrupted are in their own collapsed section below</strong> — they synthesise hold == busy_timeout and would otherwise dominate this ring and evict real slow commits.</div>
{{if .RecentWrite}}
{{template "recentTable" .RecentWrite}}
{{else}}
<div class="subtitle">No slow write operations recorded yet.</div>
{{end}}
</details>

<details><summary><strong>Slowest begin_busy events</strong> — showing {{len .RecentBusy}} of up to {{.RecentBusyCap}} (click to expand)</summary>
<div class="subtitle">Each row is a BEGIN IMMEDIATE that hit the busy_timeout. <code>hold</code> and <code>begin_wait</code> are both ≈ busy_timeout (10 s) by construction. Use the Begin-busy attribution section above for the aggregate view across all of these; expand individual rows for the per-event <em>held by</em>, <em>drained during wait</em>, and <em>also stuck in BEGIN IMMEDIATE</em> drill-downs.</div>
{{if .RecentBusy}}
{{template "recentTable" .RecentBusy}}
{{else}}
<div class="subtitle">No begin_busy or begin_interrupted events recorded yet.</div>
{{end}}
</details>

<details><summary><strong>Slowest read operations</strong> — showing {{len .RecentRead}} of up to {{.RecentReadCap}} (click to expand)</summary>
<div class="subtitle">All entries here have outcome <code>savepoint_ro</code> — top-level Saves whose body never wrote. <code>begin_wait</code> is meaningless for reads (the SAVEPOINT statement never queues for the writer slot) and renders as 0.</div>
{{if .RecentRead}}
{{template "recentTable" .RecentRead}}
{{else}}
<div class="subtitle">No slow read operations recorded yet.</div>
{{end}}
</details>

{{define "recentTable"}}
<table class="recent">
<thead><tr>
<th>when</th><th>caller</th><th class="num">pool_wait</th><th class="num">begin_wait</th><th class="num">hold</th><th>outcome</th><th>sqlite_errmsg</th><th class="num">stmts</th>
</tr></thead>
<tbody>
{{range $i, $r := .}}
<tr>
<td>{{$r.When}}</td>
<td>{{$r.Caller}}</td>
<td class="num {{$r.PoolWaitClass}}">{{fmtMs $r.PoolWaitMs}}</td>
<td class="num {{if $r.WaitNA}}{{else}}{{$r.WaitClass}}{{end}}" title="{{if $r.WaitNA}}begin_wait n/a for savepoint_top — actual writer-mutex acquisition is lazy, hidden inside the first DML and counted as hold{{end}}">{{if $r.WaitNA}}—{{else}}{{fmtMs $r.WaitMs}}{{end}}</td>
<td class="num {{$r.HoldClass}}">{{fmtMs $r.HoldMs}}</td>
<td class="{{$r.OutClass}}">{{$r.Outcome}}</td>
<td>{{$r.ErrMsg}}</td>
<td class="num">{{len $r.Stmts}}</td>
</tr>
{{if $r.HeldBy}}
<tr class="stmts"><td colspan="8">
<details><summary>held by ({{len $r.HeldBy}}) — who had the writer slot when this row's BEGIN IMMEDIATE failed</summary>
<table class="inner">
<colgroup><col class="idx"><col class="sql"><col class="args"></colgroup>
<thead><tr><th class="num">#</th><th>caller</th><th class="num">held for</th></tr></thead>
<tbody>
{{range $k, $h := $r.HeldBy}}
<tr><td class="num">{{$k}}</td><td>{{$h.Caller}}</td><td class="num {{$h.Class}}">{{fmtMs $h.HeldForMs}}</td></tr>
{{end}}
</tbody>
</table>
</details>
</td></tr>
{{end}}
{{if $r.DrainedDuringWait}}
<tr class="stmts"><td colspan="8">
<details><summary>drained during wait ({{len $r.DrainedDuringWait}}) — holders that finished while this BEGIN IMMEDIATE was waiting</summary>
<table class="inner">
<thead><tr><th class="num">#</th><th>when</th><th>caller</th><th class="num">hold</th><th>outcome</th></tr></thead>
<tbody>
{{range $k, $d := $r.DrainedDuringWait}}
<tr><td class="num">{{$k}}</td><td>{{$d.When}}</td><td>{{$d.Caller}}</td><td class="num {{$d.HoldClass}}">{{fmtMs $d.HoldMs}}</td><td class="{{$d.OutClass}}">{{$d.Outcome}}</td></tr>
{{end}}
</tbody>
</table>
</details>
</td></tr>
{{end}}
{{if $r.BeginContenders}}
<tr class="stmts"><td colspan="8">
<details><summary>also stuck in BEGIN IMMEDIATE ({{len $r.BeginContenders}}) — other goroutines in their own busy_handler retry loop at the moment this row's BEGIN IMMEDIATE timed out</summary>
<table class="inner">
<thead><tr><th class="num">#</th><th>caller</th><th class="num">stuck for</th><th class="num">pool_wait</th></tr></thead>
<tbody>
{{range $k, $c := $r.BeginContenders}}
<tr><td class="num">{{$k}}</td><td>{{$c.Caller}}</td><td class="num {{$c.StuckClass}}">{{fmtMs $c.StuckForMs}}</td><td class="num {{$c.PoolWaitClass}}">{{fmtMs $c.PoolWaitMs}}</td></tr>
{{end}}
</tbody>
</table>
</details>
</td></tr>
{{end}}
{{if $r.Stmts}}
<tr class="stmts"><td colspan="8">
<details><summary>statements ({{len $r.Stmts}})</summary>
{{if $r.Measured}}
<table class="inner measured">
<thead><tr><th class="num">#</th><th class="num">dur</th><th class="num">in sqlite</th><th class="num">cpu</th><th class="num">off-cpu</th><th class="num">go / nested</th><th class="num">pages read</th><th class="num">vm steps</th><th class="num">scan steps</th><th class="num">sorts</th><th class="num">autoindex</th><th>sql</th><th>args</th></tr></thead>
<tbody>
{{range $j, $s := $r.Stmts}}
<tr><td class="num">{{$j}}</td><td class="num {{$s.DurClass}}">{{fmtMs $s.DurMs}}</td>{{if $s.Measured}}<td class="num">{{fmtMs $s.StepMs}}</td><td class="num">{{fmtMs $s.CPUMs}}</td><td class="num {{$s.OffCPUClass}}">{{fmtMs $s.OffCPUMs}}</td><td class="num">{{fmtMs $s.GoMs}}</td><td class="num">{{$s.CacheMisses}}</td><td class="num">{{$s.VMSteps}}</td><td class="num">{{$s.FullScanSteps}}</td><td class="num">{{$s.Sorts}}</td><td class="num">{{$s.AutoIndexRows}}</td>{{else}}<td class="num" colspan="9">not measured</td>{{end}}<td><code>{{$s.SQL}}</code></td><td><code>{{$s.Args}}</code></td></tr>
{{end}}
</tbody>
</table>
{{else}}
<table class="inner">
<colgroup><col class="idx"><col class="dur"><col class="sql"><col class="args"></colgroup>
<thead><tr><th class="num">#</th><th class="num">dur</th><th>sql</th><th>args</th></tr></thead>
<tbody>
{{range $j, $s := $r.Stmts}}
<tr><td class="num">{{$j}}</td><td class="num {{$s.DurClass}}">{{fmtMs $s.DurMs}}</td><td><code>{{$s.SQL}}</code></td><td><code>{{$s.Args}}</code></td></tr>
{{end}}
</tbody>
</table>
{{end}}
</details>
</td></tr>
{{end}}
{{end}}
</tbody>
</table>
{{end}}
</body></html>
`
