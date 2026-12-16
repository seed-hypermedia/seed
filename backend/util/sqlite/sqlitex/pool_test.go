// Copyright (c) 2018 David Crawshaw <david@zentus.com>
//
// Permission to use, copy, modify, and distribute this software for any
// purpose with or without fee is hereby granted, provided that the above
// copyright notice and this permission notice appear in all copies.
//
// THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
// WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
// MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
// ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
// WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
// ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
// OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

package sqlitex_test

import (
	"context"
	"errors"
	"fmt"
	"io/ioutil"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/stretchr/testify/require"
)

const poolSize = 20

// newMemPool returns new sqlitex.Pool attached to new database opened in memory.
//
// the pool is initialized with size=poolSize.
// any error is t.Fatal.
func newMemPool(t *testing.T) *sqlitex.Pool {
	t.Helper()
	flags := sqlite.SQLITE_OPEN_READWRITE | sqlite.SQLITE_OPEN_CREATE | sqlite.SQLITE_OPEN_URI | sqlite.SQLITE_OPEN_NOMUTEX | sqlite.SQLITE_OPEN_SHAREDCACHE
	dbpool, err := sqlitex.Open("file::memory:?mode=memory&cache=shared", flags, poolSize)
	if err != nil {
		t.Fatal(err)
	}
	return dbpool
}

func TestPool(t *testing.T) {
	dbpool := newMemPool(t)
	defer func() {
		if err := dbpool.Close(); err != nil {
			t.Error(err)
		}
	}()

	c, release, err := dbpool.WriteConn(context.TODO())
	if err != nil {
		t.Fatal(err)
	}
	c.Prep("DROP TABLE IF EXISTS footable;").Step()
	if hasRow, err := c.Prep("CREATE TABLE footable (col1 integer);").Step(); err != nil {
		t.Fatal(err)
	} else if hasRow {
		t.Errorf("CREATE TABLE reports having a row")
	}
	release()

	var wg sync.WaitGroup
	for i := 0; i < poolSize; i++ {
		wg.Add(1)
		go func(i int) {
			for j := 0; j < 10; j++ {
				testInsert(t, fmt.Sprintf("%d-%d", i, j), dbpool)
			}
			wg.Done()
		}(i)
	}
	wg.Wait()

	c, release, err = dbpool.ReadConn(context.TODO())
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	stmt := c.Prep("SELECT COUNT(*) FROM footable;")
	if hasRow, err := stmt.Step(); err != nil {
		t.Fatal(err)
	} else if hasRow {
		count := int(stmt.ColumnInt64(0))
		if want := poolSize * 10 * insertCount; count != want {
			t.Errorf("SELECT COUNT(*) = %d, want %d", count, want)
		}
	} else {
		t.Errorf("SELECT COUNT(*) reports not having a row")
	}
	stmt.Reset()
}

const insertCount = 120

func testInsert(t *testing.T, id string, dbpool *sqlitex.Pool) {
	c, release, err := dbpool.WriteConn(context.TODO())
	if err != nil {
		t.Errorf("id=%s: WriteConn: %v", id, err)
		return
	}
	defer release()

	begin := c.Prep("BEGIN;")
	commit := c.Prep("COMMIT;")
	stmt := c.Prep("INSERT INTO footable (col1) VALUES (?);")

	if _, err := begin.Step(); err != nil {
		t.Errorf("id=%s: BEGIN step: %v", id, err)
	}
	for i := int64(0); i < insertCount; i++ {
		if err := stmt.Reset(); err != nil {
			t.Errorf("id=%s: reset: %v", id, err)
		}
		stmt.BindInt64(1, i)
		if _, err := stmt.Step(); err != nil {
			t.Errorf("id=%s: step: %v", id, err)
		}
	}
	if _, err := commit.Step(); err != nil {
		t.Errorf("id=%s: COMMIT step: %v", id, err)
	}
}

func TestPoolAfterClose(t *testing.T) {
	// Verify that explicit connection requests after close never try to initialize a Conn and segfault.
	dbpool := newMemPool(t)

	err := dbpool.Close()
	if err != nil {
		t.Fatal(err)
	}

	for i := 0; i < 10*poolSize; i++ {
		_, _, err := dbpool.ReadConn(context.TODO())
		require.ErrorIs(t, err, sqlitex.ErrPoolClosed)
		_, _, err = dbpool.WriteConn(context.TODO())
		require.ErrorIs(t, err, sqlitex.ErrPoolClosed)
	}
}

func TestPoolWithTxAfterClose(t *testing.T) {
	dbpool := newMemPool(t)

	require.NoError(t, dbpool.Close())

	var err error
	require.NotPanics(t, func() {
		err = dbpool.WithTx(context.Background(), func(conn *sqlite.Conn) error {
			return nil
		})
	})
	require.ErrorIs(t, err, sqlitex.ErrPoolClosed)
}

func TestPoolCloseRemovesWALFile(t *testing.T) {
	db := filepath.Join(t.TempDir(), "wal-close.db")
	wal := db + "-wal"

	pool, err := sqlitex.Open(db, 0, 4)
	require.NoError(t, err)

	require.NoError(t, pool.WithTx(context.Background(), func(conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, `
			CREATE TABLE wal_cleanup (value TEXT);
			INSERT INTO wal_cleanup (value) VALUES ('hello');
		`)
	}))

	_, err = os.Stat(wal)
	require.NoError(t, err, "write in WAL mode should create %s before the pool closes", wal)

	require.NoError(t, pool.Close())

	_, err = os.Stat(wal)
	require.ErrorIs(t, err, os.ErrNotExist, "SQLite should remove the WAL file when the pool closes its last connection")
}

func TestReadOnlyConnectionAllowsTempWrites(t *testing.T) {
	db := filepath.Join(t.TempDir(), "readonly-temp.db")
	writer, err := sqlite.OpenConn(db, sqlite.SQLITE_OPEN_READWRITE|sqlite.SQLITE_OPEN_CREATE|sqlite.SQLITE_OPEN_WAL|sqlite.SQLITE_OPEN_NOMUTEX)
	require.NoError(t, err)
	require.NoError(t, sqlitex.ExecScript(writer, `
		PRAGMA journal_mode = WAL;
		CREATE TABLE main_table (value TEXT);
		INSERT INTO main_table (value) VALUES ('hello');
	`))
	require.NoError(t, writer.Close())

	reader, err := sqlite.OpenConn(db, sqlite.SQLITE_OPEN_READONLY|sqlite.SQLITE_OPEN_WAL|sqlite.SQLITE_OPEN_NOMUTEX)
	require.NoError(t, err)
	defer func() { require.NoError(t, reader.Close()) }()

	require.NoError(t, sqlitex.Exec(reader, "CREATE TEMP TABLE temp_table (value TEXT);", nil))
	require.NoError(t, sqlitex.Exec(reader, "INSERT INTO temp_table (value) VALUES ('temp');", nil))
	require.NoError(t, sqlitex.Exec(reader, "SELECT value FROM temp_table;", func(stmt *sqlite.Stmt) error {
		require.Equal(t, "temp", stmt.ColumnText(0))
		return nil
	}))

	err = sqlitex.Exec(reader, "INSERT INTO main_table (value) VALUES ('main');", nil)
	require.Error(t, err)
	require.Equal(t, sqlite.SQLITE_READONLY, sqlite.ErrCode(err))
}

func TestPoolReadConnRejectsMainWrites(t *testing.T) {
	pool, err := sqlitex.Open(filepath.Join(t.TempDir(), "readonly-main.db"), 0, 1)
	require.NoError(t, err)
	defer func() { require.NoError(t, pool.Close()) }()

	require.NoError(t, pool.WithTx(context.Background(), func(conn *sqlite.Conn) error {
		return sqlitex.Exec(conn, "CREATE TABLE main_table (value TEXT);", nil)
	}))

	conn, release, err := pool.ReadConn(context.Background())
	require.NoError(t, err)
	defer release()

	err = sqlitex.Exec(conn, "INSERT INTO main_table (value) VALUES ('main');", nil)
	require.Error(t, err)
	require.Equal(t, sqlite.SQLITE_READONLY, sqlite.ErrCode(err))
}

func TestPoolReadOnlyHasNoWriteConn(t *testing.T) {
	path := filepath.Join(t.TempDir(), "readonly-pool.db")

	rw, err := sqlitex.Open(path, 0, 1)
	require.NoError(t, err)
	require.NoError(t, rw.WithTx(context.Background(), func(conn *sqlite.Conn) error {
		if err := sqlitex.Exec(conn, "CREATE TABLE main_table (value TEXT);", nil); err != nil {
			return err
		}

		return sqlitex.Exec(conn, "INSERT INTO main_table VALUES ('main');", nil)
	}))
	require.NoError(t, rw.Close())

	pool, err := sqlitex.Open(path, sqlite.SQLITE_OPEN_READONLY|sqlite.SQLITE_OPEN_NOMUTEX, 2)
	require.NoError(t, err)
	defer func() { require.NoError(t, pool.Close()) }()

	stats := pool.ConnCacheStats()
	require.Len(t, stats, 2, "a read-only pool must open only its poolSize read connections")
	for _, s := range stats {
		require.Equal(t, "read", s.Role)
	}

	require.Panics(t, func() { _, _, _ = pool.WriteConn(context.Background()) })
	require.Panics(t, func() { _ = pool.ForWrite(func(*sqlite.Conn) error { return nil }) })

	conn, release, err := pool.ReadConn(context.Background())
	require.NoError(t, err)
	defer release()

	var got string

	require.NoError(t, sqlitex.Exec(conn, "SELECT value FROM main_table;", func(stmt *sqlite.Stmt) error {
		got = stmt.ColumnText(0)
		return nil
	}))
	require.Equal(t, "main", got)
}

func TestPoolReadConnAllowsTempWritesForFileBackedDB(t *testing.T) {
	pool, err := sqlitex.Open(filepath.Join(t.TempDir(), "readonly-temp.db"), 0, 1)
	require.NoError(t, err)
	defer func() { require.NoError(t, pool.Close()) }()

	conn, release, err := pool.ReadConn(context.Background())
	require.NoError(t, err)
	defer release()

	require.NoError(t, sqlitex.Exec(conn, "CREATE TEMP TABLE temp_table (value TEXT);", nil))
	require.NoError(t, sqlitex.Exec(conn, "INSERT INTO temp_table (value) VALUES ('temp');", nil))
	require.NoError(t, sqlitex.Exec(conn, "SELECT value FROM temp_table;", func(stmt *sqlite.Stmt) error {
		require.Equal(t, "temp", stmt.ColumnText(0))
		return nil
	}))
}

func TestPoolReadConnRejectsTempWritesForMemoryDB(t *testing.T) {
	pool, err := sqlitex.Open("file:readonly-temp-memory?mode=memory&cache=shared", 0, 1)
	require.NoError(t, err)
	defer func() { require.NoError(t, pool.Close()) }()

	conn, release, err := pool.ReadConn(context.Background())
	require.NoError(t, err)
	defer release()

	err = sqlitex.Exec(conn, "CREATE TEMP TABLE temp_table (value TEXT);", nil)
	require.Error(t, err)
	require.Equal(t, sqlite.SQLITE_READONLY, sqlite.ErrCode(err))
}

func TestSharedCacheLock(t *testing.T) {
	dir, err := ioutil.TempDir("", "sqlite-test-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)

	dbFile := filepath.Join(dir, "awal.db")

	c0, err := sqlite.OpenConn(dbFile, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := c0.Close(); err != nil {
			t.Error(err)
		}
	}()

	err = sqlitex.ExecScript(c0, `
		DROP TABLE IF EXISTS t;
		CREATE TABLE t (c, content BLOB);
		DROP TABLE IF EXISTS t2;
		CREATE TABLE t2 (c);
		INSERT INTO t2 (c) VALUES ('hello');
		`)
	if err != nil {
		t.Fatal(err)
	}

	c1, err := sqlite.OpenConn(dbFile, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := c1.Close(); err != nil {
			t.Error(err)
		}
	}()

	c0Lock := func() {
		if _, err := c0.Prep("BEGIN;").Step(); err != nil {
			t.Fatal(err)
		}
		if _, err := c0.Prep("INSERT INTO t (c, content) VALUES (0, 'hi');").Step(); err != nil {
			t.Fatal(err)
		}
	}
	c0Unlock := func() {
		if err := sqlitex.Exec(c0, "COMMIT;", nil); err != nil {
			t.Fatal(err)
		}
	}

	c0Lock()

	stmt := c1.Prep("INSERT INTO t (c) VALUES (1);")

	done := make(chan struct{})
	go func() {
		if _, err := stmt.Step(); err != nil {
			t.Fatal(err)
		}
		close(done)
	}()

	time.Sleep(10 * time.Millisecond)
	select {
	case <-done:
		t.Error("insert done while transaction was held")
	default:
	}

	c0Unlock()

	// End the initial transaction, allowing the goroutine to complete
	select {
	case <-done:
	case <-time.After(500 * time.Millisecond):
		t.Error("second connection insert not completing")
	}

	// TODO: It is possible for stmt.Reset to return SQLITE_LOCKED.
	//       Work out why and find a way to test it.
}

// logCapture captures slog records for test assertions.
type logCapture struct {
	mu   sync.Mutex
	logs []slog.Record
}

func (h *logCapture) Handle(_ context.Context, r slog.Record) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.logs = append(h.logs, r)
	return nil
}

func (h *logCapture) WithAttrs([]slog.Attr) slog.Handler       { return h }
func (h *logCapture) WithGroup(string) slog.Handler            { return h }
func (h *logCapture) Enabled(context.Context, slog.Level) bool { return true }

func (h *logCapture) hasSlowQuery() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, r := range h.logs {
		if r.Message == "SlowQuery" {
			return true
		}
	}
	return false
}

// TestNoFalseSlowQueryAfterFailedWriteTx verifies that a connection which
// experienced a failed BEGIN IMMEDIATE (SQLITE_BUSY) does not produce a
// spurious SlowQuery warning when it is later reused from the pool for a
// savepoint-based read that encounters an error.
//
// This exercises two bugs:
//  1. parseTransactionEvent misclassifies ROLLBACK TO "<name>" as txEnd.
//  2. A failed BEGIN IMMEDIATE leaves a stale txStart on the connection,
//     which is not cleared when the connection is returned to the pool.
func TestNoFalseSlowQueryAfterFailedWriteTx(t *testing.T) {
	// WAL mode requires a file-backed database.
	dbFile := filepath.Join(t.TempDir(), "test.db")
	pool, err := sqlitex.Open(dbFile, 0, 2)
	require.NoError(t, err)
	defer pool.Close()

	// Short busy timeout so the test runs quickly.
	busyTimeout := 50 * time.Millisecond
	require.NoError(t, pool.ForEach(func(conn *sqlite.Conn) error {
		conn.SetBusyTimeout(busyTimeout)
		return nil
	}))

	// Capture log output.
	capture := &logCapture{}
	sqlite.SetLogger(slog.New(capture))
	t.Cleanup(func() { sqlite.SetLogger(slog.Default()) })

	ctx := context.Background()

	// Create a table so we have something to query inside savepoints.
	require.NoError(t, pool.WithTx(ctx, func(conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, "CREATE TABLE test (id INTEGER PRIMARY KEY)")
	}))

	// Step 1: Acquire an external connection and hold the write lock.
	conn1, err := sqlite.OpenConn(dbFile, 0)
	require.NoError(t, err)
	defer func() { require.NoError(t, conn1.Close()) }()
	require.NoError(t, sqlitex.Exec(conn1, "BEGIN IMMEDIATE", nil))

	// Step 2: Try WithTx on the remaining pool connection — must fail with
	// ErrBeginImmediateTx because conn1 holds the write lock.
	// Internally, the failing connection's Prepare("BEGIN IMMEDIATE") sets
	// txStart before Step() discovers SQLITE_BUSY. The connection is then
	// returned to the pool with a stale txStart.
	err = pool.WithTx(ctx, func(conn *sqlite.Conn) error {
		t.Fatal("must not be reached — BEGIN IMMEDIATE should have failed")
		return nil
	})
	require.True(t, errors.Is(err, sqlitex.ErrBeginImmediateTx), "expected ErrBeginImmediateTx, got: %v", err)

	// Step 3: Release conn1's write lock immediately (before the busy timeout
	// elapses, so conn1's transaction is NOT reported as slow).
	require.NoError(t, sqlitex.Exec(conn1, "COMMIT", nil))

	// Clear any logs from the setup phase.
	capture.mu.Lock()
	capture.logs = nil
	capture.mu.Unlock()

	// Step 4: Wait longer than the busy timeout so a stale txStart on
	// the failed connection would produce a SlowQuery if txEnd were triggered.
	time.Sleep(busyTimeout + 10*time.Millisecond)

	// Step 5: Do a real WithTx that succeeds. If the pool hands us the
	// connection with the stale txStart from step 2, the new BEGIN IMMEDIATE
	// won't overwrite it (trackTransaction only sets txStart when it's zero).
	// When this transaction commits, the duration is measured from the stale
	// txStart, producing a false SlowQuery with a bogus duration.
	err = pool.WithTx(ctx, func(conn *sqlite.Conn) error {
		return sqlitex.Exec(conn, "INSERT INTO test (id) VALUES (1)", nil)
	})
	require.NoError(t, err)

	// Assert: no SlowQuery must have been logged. The only write transaction
	// that actually completed was the INSERT above, which took milliseconds.
	require.False(t, capture.hasSlowQuery(),
		"unexpected SlowQuery from a connection that never held a real long transaction")
}

func TestPoolPutMatch(t *testing.T) {
	dbpool0 := newMemPool(t)
	dbpool1 := newMemPool(t)
	defer func() {
		if err := dbpool0.Close(); err != nil {
			t.Error(err)
		}
		if err := dbpool1.Close(); err != nil {
			t.Error(err)
		}
	}()

	func() {
		c, release, err := dbpool0.WriteConn(context.TODO())
		require.NoError(t, err)
		defer func() {
			if r := recover(); r == nil {
				t.Error("expect put mismatch panic, got none")
			}
			release()
		}()

		dbpool1.Put(c)
	}()
}

func TestPoolReadOnlyInMemoryDB(t *testing.T) {
	db, err := sqlitex.Open("file::memory:?mode=memory&cache=shared", 0, 4)
	require.NoError(t, err)
	defer db.Close()

	conn, release, err := db.ReadConn(t.Context())
	require.NoError(t, err)
	defer release()

	require.Error(t, sqlitex.Exec(conn, "CREATE TABLE foo (id INTEGER PRIMARY KEY);", nil), "writes must fail for read-only conns")
}

func TestPoolConnCacheStats(t *testing.T) {
	t.Parallel()

	pool, err := sqlitex.Open("file:"+filepath.Join(t.TempDir(), "db.sqlite"), 0, 2)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, pool.Close()) })

	for _, c := range pool.ConnCacheStats() {
		require.True(t, c.SampledAt.IsZero(), "nothing is sampled before the first Put")
	}

	conn, release, err := pool.WriteConn(context.Background())
	require.NoError(t, err)
	require.NoError(t, sqlitex.ExecScript(conn, "CREATE TABLE t (v); INSERT INTO t VALUES (1), (2), (3);"))
	release()

	conn, release, err = pool.ReadConn(context.Background())
	require.NoError(t, err)
	require.NoError(t, sqlitex.Exec(conn, "SELECT count(*) FROM t;", nil))
	release()

	stats := pool.ConnCacheStats()
	require.Len(t, stats, 3)

	var sampled []string

	for _, c := range stats {
		if c.SampledAt.IsZero() {
			continue
		}

		sampled = append(sampled, c.Role)
		require.Positive(t, c.Stats.Hits+c.Stats.Misses, "role %s", c.Role)
		require.Positive(t, c.Stats.UsedBytes, "role %s", c.Role)
	}

	require.ElementsMatch(t, []string{"write", "read"}, sampled, "one write and one read connection came back to the pool")
}
