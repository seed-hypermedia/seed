package storage

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

const testWALFlags = sqlite.SQLITE_OPEN_READWRITE |
	sqlite.SQLITE_OPEN_CREATE |
	sqlite.SQLITE_OPEN_WAL |
	sqlite.SQLITE_OPEN_URI |
	sqlite.SQLITE_OPEN_NOMUTEX

// TestWALCheckpointer verifies that the dedicated checkpointer flushes WAL
// frames that inline auto-checkpointing has been disabled for.
func TestWALCheckpointer(t *testing.T) {
	t.Parallel()

	path := filepath.Join(t.TempDir(), "test.sqlite")

	w, err := sqlite.OpenConn(path, testWALFlags)
	require.NoError(t, err)
	defer func() { require.NoError(t, w.Close()) }()

	// Disable inline auto-checkpointing so the WAL accumulates frames until the
	// checkpointer flushes them — mirroring the Store's configuration.
	require.NoError(t, sqlitex.ExecTransient(w, "PRAGMA wal_autocheckpoint=0;", nil))
	require.NoError(t, sqlitex.ExecTransient(w, "CREATE TABLE t (x INTEGER);", nil))
	for i := range 500 {
		require.NoError(t, sqlitex.ExecTransient(w, "INSERT INTO t (x) VALUES (?);", nil, i))
	}

	c, err := newWALCheckpointer(path, time.Second, zap.NewNop())
	require.NoError(t, err)
	defer func() { require.NoError(t, c.Close()) }()

	busy, walFrames, checkpointed, err := c.checkpoint(checkpointPassive)
	require.NoError(t, err)
	require.Greater(t, walFrames, 0, "writes should have accumulated WAL frames (autocheckpoint off)")
	// No other connection holds a read mark, so PASSIVE should drain the WAL fully.
	require.Equal(t, 0, busy, "checkpoint should not be busy with no concurrent readers")
	require.Equal(t, walFrames, checkpointed, "PASSIVE should checkpoint every frame when unobstructed")
}

// TestWALCheckpointerTruncateReclaims verifies that a TRUNCATE checkpoint shrinks
// the WAL file on disk (PASSIVE flushes frames but leaves the file at its
// high-water mark; TRUNCATE is how the checkpointer reclaims that space).
func TestWALCheckpointerTruncateReclaims(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	path := filepath.Join(dir, "test.sqlite")
	walPath := path + "-wal"

	w, err := sqlite.OpenConn(path, testWALFlags)
	require.NoError(t, err)
	defer func() { require.NoError(t, w.Close()) }()

	require.NoError(t, sqlitex.ExecTransient(w, "PRAGMA wal_autocheckpoint=0;", nil))
	require.NoError(t, sqlitex.ExecTransient(w, "CREATE TABLE t (x);", nil))
	for i := range 2000 {
		require.NoError(t, sqlitex.ExecTransient(w, "INSERT INTO t (x) VALUES (?);", nil, i))
	}

	grown, err := fileSize(walPath)
	require.NoError(t, err)
	require.Greater(t, grown, int64(0), "WAL should have grown on disk")

	c, err := newWALCheckpointer(path, time.Second, zap.NewNop())
	require.NoError(t, err)
	defer func() { require.NoError(t, c.Close()) }()

	busy, _, _, err := c.checkpoint(checkpointTruncate)
	require.NoError(t, err)
	require.Equal(t, 0, busy, "truncate should complete with no concurrent readers")

	shrunk, err := fileSize(walPath)
	require.NoError(t, err)
	require.Less(t, shrunk, grown, "TRUNCATE should shrink the WAL file")
}

func fileSize(path string) (int64, error) {
	fi, err := os.Stat(path)
	if err != nil {
		return 0, err
	}
	return fi.Size(), nil
}

// TestWALCheckpointerLifecycle verifies start/Close run and that Close is
// idempotent (no panic on a double close).
func TestWALCheckpointerLifecycle(t *testing.T) {
	t.Parallel()

	path := filepath.Join(t.TempDir(), "test.sqlite")

	// Materialize the db file first so the checkpointer connects to a real WAL db.
	w, err := sqlite.OpenConn(path, testWALFlags)
	require.NoError(t, err)
	require.NoError(t, sqlitex.ExecTransient(w, "CREATE TABLE t (x INTEGER);", nil))
	require.NoError(t, w.Close())

	c, err := newWALCheckpointer(path, 5*time.Millisecond, zap.NewNop())
	require.NoError(t, err)

	c.start()
	time.Sleep(30 * time.Millisecond) // let a few ticks fire

	require.NoError(t, c.Close())
	require.NoError(t, c.Close(), "Close must be idempotent")

	// checkpoint after Close is a no-op, not a use-after-close crash.
	busy, walFrames, checkpointed, err := c.checkpoint(checkpointPassive)
	require.NoError(t, err)
	require.Equal(t, 0, busy)
	require.Equal(t, 0, walFrames)
	require.Equal(t, 0, checkpointed)
}

// closerFunc adapts a function to io.Closer so tests can force a close failure.
type closerFunc func() error

func (f closerFunc) Close() error { return f() }

// TestErrClose verifies errClose joins (never drops) the original and close
// errors. The "close fails AND original err" case is the regression: the old
// implementation returned only the close error, silently dropping the original.
func TestErrClose(t *testing.T) {
	t.Parallel()

	orig := errors.New("setup failed")
	closeErr := errors.New("close failed")
	ok := closerFunc(func() error { return nil })
	bad := closerFunc(func() error { return closeErr })

	require.NoError(t, errClose(ok, nil), "no errors -> nil")

	require.ErrorIs(t, errClose(ok, orig), orig, "close ok -> original preserved")

	require.ErrorIs(t, errClose(bad, nil), closeErr, "no original -> close error surfaced")

	both := errClose(bad, orig)
	require.ErrorIs(t, both, orig, "close failed -> original must NOT be dropped")
	require.ErrorIs(t, both, closeErr, "close failed -> close error also reported")
}

// TestWALCheckpointerStats holds a read transaction open, which is what stops
// a PASSIVE checkpoint from copying the whole WAL, and checks the stats say so and then
// say it is over once the reader is gone.
func TestWALCheckpointerStats(t *testing.T) {
	t.Parallel()

	path := filepath.Join(t.TempDir(), "test.sqlite")

	w, err := sqlite.OpenConn(path, testWALFlags)
	require.NoError(t, err)
	defer func() { require.NoError(t, w.Close()) }()
	require.NoError(t, sqlitex.ExecTransient(w, "PRAGMA wal_autocheckpoint=0;", nil))
	require.NoError(t, sqlitex.ExecTransient(w, "CREATE TABLE t (x INTEGER);", nil))
	require.NoError(t, sqlitex.ExecTransient(w, "INSERT INTO t (x) VALUES (1);", nil))

	c, err := newWALCheckpointer(path, time.Second, zap.NewNop())
	require.NoError(t, err)
	defer func() { require.NoError(t, c.Close()) }()

	require.Zero(t, c.Stats().Passes)

	r, err := sqlite.OpenConn(path, testWALFlags)
	require.NoError(t, err)
	defer func() { require.NoError(t, r.Close()) }()
	require.NoError(t, sqlitex.ExecTransient(r, "BEGIN;", nil))
	require.NoError(t, sqlitex.ExecTransient(r, "SELECT count(*) FROM t;", nil))

	// Frames written after the reader took its snapshot cannot be copied
	// past it.
	for i := range 100 {
		require.NoError(t, sqlitex.ExecTransient(w, "INSERT INTO t (x) VALUES (?);", nil, i))
	}

	c.tick()
	c.tick()

	st := c.Stats()
	require.Equal(t, int64(2), st.Passes)
	require.Less(t, st.Checkpointed, st.WALFrames, "the open read transaction keeps the newer frames in the WAL")
	require.Equal(t, int64(2), st.BehindStreak)
	require.Equal(t, st.WALFrames, st.LargestWALFrames)
	require.True(t, st.LastDrainedAt.IsZero(), "the WAL has never been fully copied")
	require.False(t, st.LastAt.IsZero())

	require.NoError(t, sqlitex.ExecTransient(r, "COMMIT;", nil))
	c.tick()

	st = c.Stats()
	require.Zero(t, st.BehindStreak)
	require.Equal(t, int64(2), st.LongestBehindStreak)
	require.Equal(t, st.WALFrames, st.Checkpointed)
	require.False(t, st.LastDrainedAt.IsZero())
}

// TestDatabaseSection checks the section reports the files and the tables
// it can size, and skips the ones the schema does not have.
func TestDatabaseSection(t *testing.T) {
	t.Parallel()

	path := filepath.Join(t.TempDir(), "test.sqlite")

	w, err := sqlite.OpenConn(path, testWALFlags)
	require.NoError(t, err)
	defer func() { require.NoError(t, w.Close()) }()
	require.NoError(t, sqlitex.ExecTransient(w, "PRAGMA wal_autocheckpoint=0;", nil))
	require.NoError(t, sqlitex.ExecTransient(w, "CREATE TABLE peers (pid TEXT);", nil))
	require.NoError(t, sqlitex.ExecTransient(w, "CREATE TABLE rbsr_scope (id INTEGER PRIMARY KEY, materialized INTEGER NOT NULL DEFAULT 0);", nil))
	require.NoError(t, sqlitex.ExecTransient(w, "INSERT INTO rbsr_scope (materialized) VALUES (1), (0), (0);", nil))
	for i := range 7 {
		require.NoError(t, sqlitex.ExecTransient(w, "INSERT INTO peers (pid) VALUES (?);", nil, i))
	}

	c, err := newWALCheckpointer(path, time.Second, zap.NewNop())
	require.NoError(t, err)
	defer func() { require.NoError(t, c.Close()) }()
	c.tick()

	st := c.state(path, 4096)
	require.Empty(t, st.Err)
	require.Positive(t, st.WALBytes)
	require.Positive(t, st.PageCount)
	require.Equal(t, int64(4096), st.StartupWALBytes)
	require.Equal(t, []tableSize{{Name: "peers", MaxRowID: 7}, {Name: "rbsr_scope", MaxRowID: 3}}, st.Tables)
	require.True(t, st.HasScopes)
	require.Equal(t, int64(3), st.Scopes)
	require.Equal(t, int64(2), st.StaleScopes)
	require.Contains(t, st.status(), "sync scopes 3 of which stale 2")
	require.Equal(t, int64(1), st.Checkpoint.Passes)

	body := string(renderDatabaseSection(st))
	require.Contains(t, body, "WAL file")
	require.Contains(t, body, "<td>peers</td><td class=\"num\">7</td>")

	st.ScopeMarks = []ScopeMark{{Reason: ScopesStaleCapability, Times: 3, Scopes: 40, LastAt: time.Now()}}
	require.Contains(t, st.status(), "all marked stale 3 times")
	require.Contains(t, string(renderDatabaseSection(st)), "<td>"+ScopesStaleCapability+"</td><td class=\"num\">3</td><td class=\"num\">40</td>")
}

// TestScopeMarks checks the marks add up per reason and list the most recent
// reason first.
func TestScopeMarks(t *testing.T) {
	t.Parallel()

	var marks scopeMarks

	require.Empty(t, marks.list())

	start := time.Now()
	marks.record(ScopesStaleCapability, 10, start)
	marks.record(ScopesStaleHookFailed, 2, start.Add(time.Second))
	marks.record(ScopesStaleCapability, 5, start.Add(2*time.Second))

	require.Equal(t, []ScopeMark{
		{Reason: ScopesStaleCapability, Times: 2, Scopes: 15, LastAt: start.Add(2 * time.Second)},
		{Reason: ScopesStaleHookFailed, Times: 1, Scopes: 2, LastAt: start.Add(time.Second)},
	}, marks.list())
}
