package sqlitex

import (
	"strings"
	"html/template"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

// Performance debugging starts when a database scope takes seconds instead
// of milliseconds. This file notices that and, for a while, records SQLite's
// own counters for every statement, which say whether a query does too much
// work. Nothing here runs until a scope crosses the threshold: a daemon that
// got slow stays slow, so looking from the moment it is noticed loses
// nothing and keeps normal operation free of the cost.

const (
	// perfDebugWindow is how long statement counters are recorded after a
	// slow scope is detected.
	perfDebugWindow = 2 * time.Minute
	// perfDebugMinInterval is the shortest time between two detections, so a
	// daemon that stays slow does not measure and capture continuously.
	perfDebugMinInterval = 10 * time.Minute
	// detailRingCap caps the slowest scopes kept from detail windows.
	detailRingCap = 100
	// detailSQLCap caps the distinct statements aggregated in a detail
	// window. Statements past the cap are summed under detailOtherSQL.
	detailSQLCap   = 300
	detailOtherSQL = "(other statements)"
)

// PerfDebugEvent describes the scope that was slow enough to start
// performance debugging.
type PerfDebugEvent struct {
	// When is the time the slow scope finished.
	When time.Time
	// Caller is the function that ran the slow scope.
	Caller string
	// Hold is how long the scope lasted.
	Hold time.Duration
	// DetailUntil is when the recording of statement counters stops again.
	DetailUntil time.Time
}

// perfDebugThresholdNs is the scope duration that starts performance
// debugging, in nanoseconds. Zero disables detection, which is the default: the process
// that wants it calls [SetPerfDebugThreshold].
var perfDebugThresholdNs atomic.Int64

var perfDebug = perfDebugState{bySQL: make(map[string]*stmtAggregate)}

type perfDebugState struct {
	mu          sync.Mutex
	handler     func(PerfDebugEvent)
	last        PerfDebugEvent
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

// stmtDetail is the work one statement did, as SQLite counts it. It is
// filled only while a detail window is open.
type stmtDetail struct {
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
	d.CacheMisses += o.CacheMisses
	d.VMSteps += o.VMSteps
	d.FullScanSteps += o.FullScanSteps
	d.Sorts += o.Sorts
	d.AutoIndexRows += o.AutoIndexRows
}

// SetPerfDebugThreshold sets how long a database scope has to last before
// performance debugging starts. Zero turns detection off, together with
// everything that follows from it.
func SetPerfDebugThreshold(d time.Duration) {
	perfDebugThresholdNs.Store(int64(d))
}

// OnPerfDebug registers fn to be called, on its own goroutine, each time
// performance debugging starts, which is at most once every ten minutes. Only
// one function can be registered; a later call replaces the earlier one.
func OnPerfDebug(fn func(PerfDebugEvent)) {
	perfDebug.mu.Lock()
	perfDebug.handler = fn
	perfDebug.mu.Unlock()
}

// PerfDebugActive reports whether statement counters are being recorded
// right now.
func PerfDebugActive() bool {
	return detailOn.Load()
}

// detailOn says a detail window is open. It is the one thing every statement
// checks in normal operation.
var detailOn atomic.Bool

// noteScope is called for every completed scope. It is the whole cost of
// detection in normal operation: one atomic load and a comparison.
func noteScope(caller string, hold time.Duration, now time.Time) {
	threshold := perfDebugThresholdNs.Load()
	if threshold <= 0 || int64(hold) < threshold {
		return
	}

	e := &perfDebug
	e.mu.Lock()
	if e.count > 0 && now.Sub(e.last.When) < perfDebugMinInterval {
		e.mu.Unlock()
		return
	}

	ev := PerfDebugEvent{When: now, Caller: caller, Hold: hold, DetailUntil: now.Add(perfDebugWindow)}
	e.last = ev
	e.count++
	detailOn.Store(true)

	if e.detailTimer != nil {
		e.detailTimer.Stop()
	}

	e.detailTimer = time.AfterFunc(perfDebugWindow, func() { detailOn.Store(false) })
	handler := e.handler
	e.mu.Unlock()

	if handler != nil {
		go handler(ev)
	}
}

// recordDetailStmt adds one statement measured in a detail window to the
// per-statement totals.
func (e *perfDebugState) recordDetailStmt(sql string, dur time.Duration, d stmtDetail) {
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
func (e *perfDebugState) recordDetailScope(sample txSample) {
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

// perfDebugSnapshot is a copy of the state for the debug page.
type perfDebugSnapshot struct {
	Threshold time.Duration
	Count     int
	Last      PerfDebugEvent
	Slowest   []txSample
	BySQL     []stmtAggregateRow
}

type stmtAggregateRow struct {
	SQL string
	stmtAggregate
}

func (e *perfDebugState) snapshot() perfDebugSnapshot {
	e.mu.Lock()
	defer e.mu.Unlock()
	snap := perfDebugSnapshot{
		Threshold: time.Duration(perfDebugThresholdNs.Load()),
		Count:     e.count,
		Last:      e.last,
		Slowest:   append([]txSample(nil), e.slowest...),
		BySQL:     make([]stmtAggregateRow, 0, len(e.bySQL)),
	}
	for sql, agg := range e.bySQL {
		snap.BySQL = append(snap.BySQL, stmtAggregateRow{SQL: sql, stmtAggregate: *agg})
	}

	// Ranked by the work SQLite did. Duration would rank outer statements
	// first only because their inner ones ran inside them.
	sort.Slice(snap.BySQL, func(i, j int) bool {
		return snap.BySQL[i].VMSteps > snap.BySQL[j].VMSteps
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
	// Status, when set, is the state of the section as one line of plain
	// text. A capture writes it down once a minute after a slowdown, to
	// show whether the daemon recovers. Nothing calls it otherwise.
	Status func() string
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

// DebugStatus returns the status line of every registered section that has
// one, as "title: status" joined by "; ".
func DebugStatus() string {
	var parts []string

	for _, sec := range snapshotDebugSections() {
		if sec.Status != nil {
			parts = append(parts, sec.Title+": "+sec.Status())
		}
	}

	return strings.Join(parts, "; ")
}
