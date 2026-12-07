package storage

import (
	"context"
	"crypto/rand"
	"math"
	"math/big"
	"path/filepath"
	"strings"
	"testing"

	"seed/backend/storage/dbext"
	"seed/backend/testutil"
	"seed/backend/util/attrkey"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/stretchr/testify/require"
)

import "C"

// OpenSQLite opens a connection pool for SQLite, enabling some needed functionality for our schema
// like foreign keys.
func OpenSQLite(uri string, flags sqlite.OpenFlags, poolSize int) (*sqlitex.Pool, error) {
	writePrelude := []string{
		"PRAGMA foreign_keys = ON;",
		"PRAGMA synchronous = NORMAL;",
		"PRAGMA journal_mode = WAL;",
		"PRAGMA cache_size = -262144;",
		"PRAGMA temp_store = MEMORY;",
		// Scratch space for the live walk in blob/live.go. It is created here,
		// outside any transaction, because creating it inside one changes the
		// schema there, and SQLite then aborts every open statement of that
		// transaction when any savepoint in it rolls back. A reindex reads all
		// blobs with one statement while stashed blobs roll back theirs.
		"CREATE TEMP TABLE IF NOT EXISTS live_walk (id INTEGER PRIMARY KEY);",
	}
	readPrelude := []string{
		"PRAGMA foreign_keys = ON;",
		"PRAGMA synchronous = NORMAL;",
		"PRAGMA cache_size = -262144;",
		"PRAGMA temp_store = MEMORY;",
	}
	return openSQLite(uri, flags, poolSize, writePrelude, readPrelude)
}

func openSQLite(uri string, flags sqlite.OpenFlags, poolSize int, writePrelude, readPrelude []string) (*sqlitex.Pool, error) {
	if err := dbext.LoadExtensions(); err != nil {
		return nil, err
	}

	pool, err := sqlitex.Open(uri, flags, poolSize)
	if err != nil {
		return nil, err
	}

	// A read-only pool has no write connection to prepare.
	if flags&sqlite.SQLITE_OPEN_READONLY == 0 {
		if err := pool.ForWrite(func(conn *sqlite.Conn) error {
			if err := registerSQLiteFunctions(conn); err != nil {
				return err
			}
			for _, stmt := range writePrelude {
				if err := sqlitex.ExecTransient(conn, stmt, nil); err != nil {
					return err
				}
			}

			return nil
		}); err != nil {
			return nil, err
		}
	}

	if err := pool.ForEachRead(func(conn *sqlite.Conn) error {
		if err := registerSQLiteFunctions(conn); err != nil {
			return err
		}
		for _, stmt := range readPrelude {
			if err := sqlitex.ExecTransient(conn, stmt, nil); err != nil {
				return err
			}
		}

		return nil
	}); err != nil {
		return nil, err
	}

	return pool, nil
}

func registerSQLiteFunctions(conn *sqlite.Conn) error {
	if err := conn.CreateFunction("attribute_search_key", true, 1, func(ctx sqlite.Context, values ...sqlite.Value) {
		searchKey := attrkey.SearchKey(values[0].Text())
		if searchKey == "" {
			ctx.ResultValue(values[0])
			return
		}
		ctx.ResultText(searchKey)
	}, nil, nil); err != nil {
		return err
	}
	return conn.CreateFunction("attribute_path_segment", true, 2, func(ctx sqlite.Context, values ...sqlite.Value) {
		segments := strings.Split(values[0].Text(), ".")
		index := values[1].Int()
		if index < 0 || index >= len(segments) {
			ctx.ResultNull()
			return
		}
		ctx.ResultText(segments[index])
	}, nil, nil)
}

func initSQLite(conn *sqlite.Conn) error {
	return sqlitex.WithTx(conn, func() error {
		return sqlitex.ExecScript(conn, schema)
	})
}

// InitSQLiteSchema initializes the database with the corresponding schema.
func InitSQLiteSchema[T *sqlite.Conn | *sqlitex.Pool](db T) error {
	var conn *sqlite.Conn
	switch v := any(db).(type) {
	case *sqlite.Conn:
		conn = v
	case *sqlitex.Pool:
		c, release, err := v.WriteConn(context.Background())
		if err != nil {
			return err
		}
		defer release()
		conn = c
	}

	return initSQLite(conn)
}

// MakeTestDB is a test helper to use our database schema in tests.
func MakeTestDB(t testing.TB) *sqlitex.Pool {
	t.Helper()

	path := testutil.MakeRepoPath(t)

	pool, err := newSQLite(filepath.Join(path, "db.sqlite"))
	require.NoError(t, err)
	t.Cleanup(func() {
		require.NoError(t, pool.Close())
	})
	require.NoError(t, InitSQLiteSchema(pool))
	return pool
}

// MakeTestMemoryDB is the same as MakeTestDB but using an in-memory database.
func MakeTestMemoryDB(t testing.TB) *sqlitex.Pool {
	t.Helper()

	ri, err := rand.Int(rand.Reader, big.NewInt(math.MaxInt64))
	if err != nil {
		panic(err)
	}

	db, err := newSQLite("file:seed-testing-" + ri.String() + "?mode=memory&cache=shared")
	require.NoError(t, err)
	t.Cleanup(func() {
		require.NoError(t, db.Close())
	})
	require.NoError(t, InitSQLiteSchema(db))
	return db
}

// SetKV sets a key-value pair in the database.
func SetKV[T *sqlite.Conn | *sqlitex.Pool](ctx context.Context, db T, key, value string, replace bool) error {
	var conn *sqlite.Conn
	switch v := any(db).(type) {
	case *sqlite.Conn:
		conn = v
	case *sqlitex.Pool:
		c, release, err := v.WriteConn(ctx)
		if err != nil {
			return err
		}
		defer release()
		conn = c
	}

	if replace {
		return sqlitex.Exec(conn, "INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?);", nil, key, value)
	}

	return sqlitex.Exec(conn, "INSERT INTO kv (key, value) VALUES (?, ?);", nil, key, value)
}

// GetKV gets a key-value pair from the database.
func GetKV[T *sqlite.Conn | *sqlitex.Pool](ctx context.Context, db T, key string) (string, error) {
	var conn *sqlite.Conn
	switch v := any(db).(type) {
	case *sqlite.Conn:
		conn = v
	case *sqlitex.Pool:
		c, release, err := v.ReadConn(ctx)
		if err != nil {
			return "", err
		}
		defer release()
		conn = c
	}

	var value string
	err := sqlitex.Exec(conn, "SELECT value FROM kv WHERE key = ?;", func(stmt *sqlite.Stmt) error {
		value = stmt.ColumnText(0)
		return nil
	}, key)
	if err != nil {
		return "", err
	}

	return value, nil
}
