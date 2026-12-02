package sqlite_test

import (
	"path/filepath"
	"testing"

	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/stretchr/testify/require"
)

// countTo is a statement that keeps SQLite busy on the CPU without touching
// any table.
const countTo = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200000) SELECT count(*) FROM n;"

func stepAll(t *testing.T, stmt *sqlite.Stmt) {
	t.Helper()
	for {
		hasRow, err := stmt.Step()
		require.NoError(t, err)

		if !hasRow {
			return
		}
	}
}

func TestStepStatsOffByDefault(t *testing.T) {
	conn, err := sqlite.OpenConn(filepath.Join(t.TempDir(), "db.sqlite"), 0)
	require.NoError(t, err)
	defer conn.Close()

	require.False(t, sqlite.StepStatsEnabled())
	stmt, err := conn.Prepare(countTo)
	require.NoError(t, err)
	stmt.ResetStats()
	stepAll(t, stmt)
	require.NoError(t, stmt.Reset())

	require.Zero(t, stmt.StepStats(), "steps are not measured unless asked for")
	require.Positive(t, stmt.Counters().VMSteps, "SQLite keeps its own counters regardless")
}

func TestStepStatsMeasuresSteps(t *testing.T) {
	conn, err := sqlite.OpenConn(filepath.Join(t.TempDir(), "db.sqlite"), 0)
	require.NoError(t, err)
	defer conn.Close()

	sqlite.SetStepStats(true)
	t.Cleanup(func() { sqlite.SetStepStats(false) })

	stmt, err := conn.Prepare(countTo)
	require.NoError(t, err)
	stmt.ResetStats()
	stepAll(t, stmt)
	require.NoError(t, stmt.Reset())

	st := stmt.StepStats()
	require.Equal(t, int64(2), st.Steps, "one step for the row and one for the end")
	require.Positive(t, st.Wall)
	require.Positive(t, st.CPU, "counting is CPU work")
	require.Greater(t, stmt.Counters().VMSteps, int64(200000))

	stmt.ResetStats()
	require.Zero(t, stmt.StepStats())
	require.Zero(t, stmt.Counters())
}

func TestStmtCountersSeeFullScan(t *testing.T) {
	conn, err := sqlite.OpenConn(filepath.Join(t.TempDir(), "db.sqlite"), 0)
	require.NoError(t, err)
	defer conn.Close()

	for _, q := range []string{
		"CREATE TABLE t (a INTEGER, b INTEGER);",
		"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000) INSERT INTO t SELECT i, i FROM n;",
	} {
		require.NoError(t, sqlitex.ExecTransient(conn, q, nil))
	}

	stmt, err := conn.Prepare("SELECT count(*) FROM t WHERE b = 7 ORDER BY a;")
	require.NoError(t, err)
	stmt.ResetStats()
	stepAll(t, stmt)
	require.NoError(t, stmt.Reset())

	require.GreaterOrEqual(t, stmt.Counters().FullScanSteps, int64(999), "no index on b, so every row is visited")
}

func TestCacheMissesCountPagesRead(t *testing.T) {
	path := filepath.Join(t.TempDir(), "db.sqlite")
	conn, err := sqlite.OpenConn(path, 0)
	require.NoError(t, err)
	fillAndScan(t, conn)
	require.NoError(t, conn.Close())

	// A new connection starts with an empty cache, so reading the table
	// has to fetch its pages from the file.
	conn, err = sqlite.OpenConn(path, 0)
	require.NoError(t, err)
	defer conn.Close()
	before := conn.CacheMisses()
	require.NoError(t, sqlitex.ExecTransient(conn, "SELECT total(length(v)) FROM t;", nil))
	require.Greater(t, conn.CacheMisses()-before, int64(1000), "about 4 MiB of 4 KiB pages")
}

// BenchmarkStep measures what one step costs with and without measurement,
// on the worst case for it: a statement that returns many rows and does
// almost no work for each, so the clock reads are as large a share as they
// can be.
func BenchmarkStep(b *testing.B) {
	for _, on := range []bool{false, true} {
		name := "plain"
		if on {
			name = "measured"
		}

		b.Run(name, func(b *testing.B) {
			conn, err := sqlite.OpenConn(filepath.Join(b.TempDir(), "db.sqlite"), 0)
			require.NoError(b, err)
			defer conn.Close()
			stmt, err := conn.Prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) SELECT i FROM n;")
			require.NoError(b, err)
			stmt.BindInt64(1, int64(b.N))

			sqlite.SetStepStats(on)
			defer sqlite.SetStepStats(false)
			b.ResetTimer()
			for {
				hasRow, err := stmt.Step()
				if err != nil {
					b.Fatal(err)
				}

				if !hasRow {
					break
				}
			}

			b.StopTimer()
			require.NoError(b, stmt.Reset())
		})
	}
}
