package sqlitex

import (
	"html/template"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"seed/backend/util/sqlite"

	"github.com/stretchr/testify/require"
)

// resetPerfDebug gives the test a clean, enabled detector and puts
// the process-wide state back when the test ends.
func resetPerfDebug(t *testing.T, threshold time.Duration) {
	t.Helper()
	clean := func() {
		SetPerfDebugThreshold(0)
		e := &perfDebug
		e.mu.Lock()
		if e.detailTimer != nil {
			e.detailTimer.Stop()
		}

		e.detailTimer = nil
		e.handler = nil
		e.last = PerfDebugEvent{}
		e.count = 0
		e.slowest = nil
		e.bySQL = make(map[string]*stmtAggregate)
		e.mu.Unlock()
		detailOn.Store(false)
	}
	clean()
	t.Cleanup(clean)
	SetPerfDebugThreshold(threshold)
}

func debugPage(t *testing.T) string {
	t.Helper()
	rec := httptest.NewRecorder()
	DebugHandler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/debug/sqlite", nil))
	require.Equal(t, http.StatusOK, rec.Code)
	return rec.Body.String()
}

func TestPerfDebugDisabledByDefault(t *testing.T) {
	resetPerfDebug(t, 0)
	fired := make(chan PerfDebugEvent, 1)
	OnPerfDebug(func(ep PerfDebugEvent) { fired <- ep })

	noteScope("caller", time.Hour, time.Now())

	require.False(t, PerfDebugActive())
	require.Empty(t, fired)
	require.Contains(t, debugPage(t), "Performance debugging is off")
}

func TestPerfDebugDetection(t *testing.T) {
	resetPerfDebug(t, 5*time.Second)
	fired := make(chan PerfDebugEvent, 2)
	OnPerfDebug(func(ep PerfDebugEvent) { fired <- ep })
	t0 := time.Now()

	noteScope("fast", 4*time.Second, t0)
	require.False(t, PerfDebugActive(), "a scope under the threshold starts nothing")

	noteScope("slow", 6*time.Second, t0)
	ep := <-fired
	require.Equal(t, "slow", ep.Caller)
	require.Equal(t, 6*time.Second, ep.Hold)
	require.Equal(t, t0.Add(perfDebugWindow), ep.DetailUntil)
	require.True(t, PerfDebugActive(), "detection switches the recording on")

	noteScope("slow again", 30*time.Second, t0.Add(perfDebugMinInterval-time.Second))
	require.Equal(t, 1, perfDebug.snapshot().Count, "a daemon that stays slow is not detected over and over")

	noteScope("later", 6*time.Second, t0.Add(perfDebugMinInterval))
	require.Equal(t, "later", (<-fired).Caller)
	require.Equal(t, 2, perfDebug.snapshot().Count)
}

// TestDetailWindowRecordsCounters runs statements inside a scope while the
// detail window is open and checks their counters reach the page, with a
// nested statement accounted for on its own row.
func TestDetailWindowRecordsCounters(t *testing.T) {
	resetPerfDebug(t, 5*time.Second)

	conn, err := sqlite.OpenConn(t.TempDir()+"/db.sqlite", 0)
	require.NoError(t, err)
	defer conn.Close()
	require.NoError(t, ExecTransient(conn, "CREATE TABLE t (a INTEGER, b INTEGER);", nil))
	require.NoError(t, ExecTransient(conn, "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500) INSERT INTO t SELECT i, i FROM n;", nil))

	const outer = "SELECT a FROM t WHERE b < 4;"
	const inner = "SELECT count(*) FROM t WHERE b = ?;"

	scope := func() []capturedStmt {
		beginCapture(conn)
		require.NoError(t, Exec(conn, outer, func(*sqlite.Stmt) error {
			return Exec(conn, inner, nil, 1)
		}))
		return endCapture(conn)
	}

	for _, s := range scope() {
		require.False(t, s.Measured, "nothing is recorded before a slow scope")
	}

	require.Empty(t, perfDebug.snapshot().BySQL)

	noteScope("slow", 6*time.Second, time.Now())
	stmts := scope()
	require.Len(t, stmts, 4, "the outer statement and one inner per row")
	for _, s := range stmts {
		require.True(t, s.Measured)
		require.Positive(t, s.VMSteps)
		require.GreaterOrEqual(t, s.FullScanSteps, int64(499), "neither statement has an index to use")
	}

	snap := perfDebug.snapshot()
	require.Len(t, snap.BySQL, 2)
	bySQL := map[string]stmtAggregate{}
	for _, row := range snap.BySQL {
		bySQL[row.SQL] = row.stmtAggregate
	}

	require.Equal(t, int64(1), bySQL[outer].Count)
	require.Equal(t, int64(3), bySQL[inner].Count)

	perfDebug.recordDetailScope(txSample{When: time.Now(), Caller: "measuredCaller", Hold: time.Second, Outcome: outcomeSavepointReadOnly, Stmts: stmts})
	perfDebug.recordDetailScope(txSample{Caller: "unmeasuredCaller", Hold: time.Hour, Stmts: []capturedStmt{{SQL: "SELECT 1"}}})

	body := debugPage(t)
	require.Contains(t, body, "Recording until")
	require.Contains(t, body, "Statements recorded, by work done")
	require.Contains(t, body, "Slowest recorded operations")
	require.Contains(t, body, "measuredCaller")
	require.NotContains(t, body, "unmeasuredCaller", "only scopes with counters belong in the recorded ring")
	require.Contains(t, body, "scan steps")
}

func TestDetailStatementAggregateIsCapped(t *testing.T) {
	resetPerfDebug(t, time.Second)
	for i := range detailSQLCap + 50 {
		perfDebug.recordDetailStmt("SELECT "+time.Duration(i).String(), time.Millisecond, stmtDetail{VMSteps: 1})
	}

	snap := perfDebug.snapshot()
	require.Len(t, snap.BySQL, detailSQLCap+1)
	for _, row := range snap.BySQL {
		if row.SQL == detailOtherSQL {
			require.Equal(t, int64(50), row.Count)
			return
		}
	}

	t.Fatal("statements past the cap must be summed under one row")
}

func TestRegisterDebugSection(t *testing.T) {
	unregister := RegisterDebugSection(DebugSection{
		Title:  "Extra section",
		Render: func() template.HTML { return "<p>extra body</p>" },
	})
	body := debugPage(t)
	require.Contains(t, body, "<h2>Extra section</h2>")
	require.Contains(t, body, "<p>extra body</p>")

	unregister()
	require.NotContains(t, debugPage(t), "Extra section")
}
