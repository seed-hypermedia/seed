package sqlitex

import (
	"html/template"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"seed/backend/util/sqlite"
)

// A performance episode is a period in which database scopes take seconds
// instead of milliseconds. This file detects one and switches on the detailed
// per-statement measurements that say where the time goes. Nothing here runs
// until a scope crosses the threshold: an episode does not go away by itself,
// so measuring from the moment it is noticed loses nothing and keeps normal
// operation free of the cost.

const (
	// episodeDetailWindow is how long the detailed measurements stay on
	// after an episode is detected.
	episodeDetailWindow = 2 * time.Minute
	// episodeMinInterval is the shortest time between two detections, so a
	// daemon that stays slow does not measure and capture continuously.
	episodeMinInterval = 10 * time.Minute
	// detailRingCap caps the slowest scopes kept from detail windows.
	detailRingCap = 100
	// detailSQLCap caps the distinct statements aggregated in a detail
	// window. Statements past the cap are summed under detailOtherSQL.
	detailSQLCap   = 300
	detailOtherSQL = "(other statements)"
)

// Episode describes the scope that made the daemon decide it is in a
// performance episode.
type Episode struct {
	// When is the time the slow scope finished.
	When time.Time
	// Caller is the function that ran the slow scope.
	Caller string
	// Hold is how long the scope lasted.
	Hold time.Duration
	// DetailUntil is when the detailed measurements switch off again.
	DetailUntil time.Time
}

// episodeThresholdNs is the scope duration that counts as an episode, in
// nanoseconds. Zero disables detection, which is the default: the process
// that wants it calls [SetEpisodeThreshold].
var episodeThresholdNs atomic.Int64

var episodes = episodeState{bySQL: make(map[string]*stmtAggregate)}

type episodeState struct {
	mu          sync.Mutex
	handler     func(Episode)
	last        Episode
	count       int
	detailTimer *time.Timer

	// What the detail windows have collected so far. It is kept across
	// windows so that a page saved later still shows it.
	slowest []txSample
	bySQL   map[string]*stmtAggregate
}

// stmtAggregate sums every execution of one statement during detail windows.
type stmtAggregate struct {
	Count int64
	// Duration is the caller-visible time: from before Prepare to after
	// Reset, including the Go code that ran between rows.
	Duration time.Duration
	stmtDetail
}

// stmtDetail is the breakdown of what one statement cost. It is filled only
// while a detail window is open.
type stmtDetail struct {
	// StepWall is the wall time inside sqlite3_step.
	StepWall time.Duration
	// StepCPU is the CPU time inside sqlite3_step.
	StepCPU time.Duration
	// Steps is the number of sqlite3_step calls.
	Steps int64
	// CacheMisses is the number of pages read from the database file
	// because the connection's page cache did not hold them. Pages read by
	// statements nested in this one are counted on those statements.
	CacheMisses int64
	// VMSteps, FullScanSteps, Sorts and AutoIndexRows are SQLite's own
	// counters for the statement; see [sqlite.StmtCounters].
	VMSteps       int64
	FullScanSteps int64
	Sorts         int64
	AutoIndexRows int64
}

func (d *stmtDetail) add(o stmtDetail) {
	d.StepWall += o.StepWall
	d.StepCPU += o.StepCPU
	d.Steps += o.Steps
	d.CacheMisses += o.CacheMisses
	d.VMSteps += o.VMSteps
	d.FullScanSteps += o.FullScanSteps
	d.Sorts += o.Sorts
	d.AutoIndexRows += o.AutoIndexRows
}

// SetEpisodeThreshold sets how long a database scope has to last before the
// process considers itself in a performance episode. Zero turns detection
// off, together with everything that follows from it.
func SetEpisodeThreshold(d time.Duration) {
	episodeThresholdNs.Store(int64(d))
}

// OnEpisode registers fn to be called, on its own goroutine, each time an
// episode is detected. Detection is limited to once every ten minutes. Only
// one function can be registered; a later call replaces the earlier one.
func OnEpisode(fn func(Episode)) {
	episodes.mu.Lock()
	episodes.handler = fn
	episodes.mu.Unlock()
}

// DetailActive reports whether the detailed per-statement measurements are
// switched on right now.
func DetailActive() bool {
	return sqlite.StepStatsEnabled()
}

// noteScope is called for every completed scope. It is the whole cost of
// episode detection in normal operation: one atomic load and a comparison.
func noteScope(caller string, hold time.Duration, now time.Time) {
	threshold := episodeThresholdNs.Load()
	if threshold <= 0 || int64(hold) < threshold {
		return
	}

	e := &episodes
	e.mu.Lock()
	if e.count > 0 && now.Sub(e.last.When) < episodeMinInterval {
		e.mu.Unlock()
		return
	}

	ep := Episode{When: now, Caller: caller, Hold: hold, DetailUntil: now.Add(episodeDetailWindow)}
	e.last = ep
	e.count++
	sqlite.SetStepStats(true)

	if e.detailTimer != nil {
		e.detailTimer.Stop()
	}

	e.detailTimer = time.AfterFunc(episodeDetailWindow, func() { sqlite.SetStepStats(false) })
	handler := e.handler
	e.mu.Unlock()

	if handler != nil {
		go handler(ep)
	}
}

// recordDetailStmt adds one statement measured in a detail window to the
// per-statement totals.
func (e *episodeState) recordDetailStmt(sql string, dur time.Duration, d stmtDetail) {
	e.mu.Lock()
	defer e.mu.Unlock()

	agg, ok := e.bySQL[sql]
	if !ok {
		if len(e.bySQL) >= detailSQLCap {
			sql = detailOtherSQL
			agg = e.bySQL[sql]
		}

		if agg == nil {
			agg = &stmtAggregate{}
			e.bySQL[sql] = agg
		}
	}

	agg.Count++
	agg.Duration += dur
	agg.add(d)
}

// recordDetailScope keeps a slow scope whose statements carry the breakdown.
// The regular rings rank by hold since startup, so the scopes of a detail
// window could lose their place to older and slower rows that have no
// breakdown; this ring holds only measured ones.
func (e *episodeState) recordDetailScope(sample txSample) {
	measured := false
	for i := range sample.Stmts {
		if sample.Stmts[i].Measured {
			measured = true
			break
		}
	}

	if !measured {
		return
	}

	e.mu.Lock()
	e.slowest = insertTopK(e.slowest, sample, detailRingCap)
	e.mu.Unlock()
}

// episodeSnapshot is a copy of the episode state for the debug page.
type episodeSnapshot struct {
	Threshold time.Duration
	Count     int
	Last      Episode
	Slowest   []txSample
	BySQL     []stmtAggregateRow
}

type stmtAggregateRow struct {
	SQL string
	stmtAggregate
}

func (e *episodeState) snapshot() episodeSnapshot {
	e.mu.Lock()
	defer e.mu.Unlock()
	snap := episodeSnapshot{
		Threshold: time.Duration(episodeThresholdNs.Load()),
		Count:     e.count,
		Last:      e.last,
		Slowest:   append([]txSample(nil), e.slowest...),
		BySQL:     make([]stmtAggregateRow, 0, len(e.bySQL)),
	}
	for sql, agg := range e.bySQL {
		snap.BySQL = append(snap.BySQL, stmtAggregateRow{SQL: sql, stmtAggregate: *agg})
	}

	// Step wall is the time SQLite itself took, which is what an
	// investigation wants ranked; Duration would rank outer statements
	// first only because their inner ones ran inside them.
	sort.Slice(snap.BySQL, func(i, j int) bool {
		return snap.BySQL[i].StepWall > snap.BySQL[j].StepWall
	})
	return snap
}

// DebugSection is an extra part of the /debug/sqlite page contributed by a
// package that knows something this one does not, such as the size of the
// database files.
type DebugSection struct {
	// Title is the heading of the section.
	Title string
	// Render produces the body. It runs on every page view, so it has to be
	// cheap, and it must return trusted HTML.
	Render func() template.HTML
}

var (
	debugSectionsMu  sync.Mutex
	debugSectionPtrs []*DebugSection
)

// RegisterDebugSection adds a section to the /debug/sqlite page and returns
// a function that removes it again.
func RegisterDebugSection(s DebugSection) (unregister func()) {
	debugSectionsMu.Lock()
	defer debugSectionsMu.Unlock()
	entry := &s
	debugSectionPtrs = append(debugSectionPtrs, entry)
	return func() {
		debugSectionsMu.Lock()
		defer debugSectionsMu.Unlock()
		for i, p := range debugSectionPtrs {
			if p == entry {
				debugSectionPtrs = append(debugSectionPtrs[:i], debugSectionPtrs[i+1:]...)
				return
			}
		}
	}
}

func snapshotDebugSections() []DebugSection {
	debugSectionsMu.Lock()
	defer debugSectionsMu.Unlock()
	out := make([]DebugSection, 0, len(debugSectionPtrs))
	for _, p := range debugSectionPtrs {
		out = append(out, *p)
	}

	return out
}
