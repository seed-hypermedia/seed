package sqlite_test

import (
	"path/filepath"
	"testing"

	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/stretchr/testify/require"
)

// countTo is a statement that makes SQLite do a known amount of work without
// touching any table.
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

func TestStmtCounters(t *testing.T) {
	conn, err := sqlite.OpenConn(filepath.Join(t.TempDir(), "db.sqlite"), 0)
	require.NoError(t, err)
	defer conn.Close()

	stmt, err := conn.Prepare(countTo)
	require.NoError(t, err)
	stmt.ResetCounters()
	stepAll(t, stmt)
	require.NoError(t, stmt.Reset())

	require.Greater(t, stmt.Counters().VMSteps, int64(200000), "the counters survive a reset of the statement")

	stmt.ResetCounters()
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
	stmt.ResetCounters()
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
