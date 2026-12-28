package storage

import (
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"seed/backend/config"
	"seed/backend/core/coretest"
	"seed/backend/core/keystore"
	"seed/backend/testutil"
	"seed/backend/util/must"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"seed/backend/util/sqlitegen"
	"slices"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

const snapshotDataDir = "./testdata/seed-test-db-snapshot"

func TestMigrationsOnInitialSnapshot(t *testing.T) {
	// This test takes our initial database snapshot stored in ./testdata
	// and runs the migrations on it, to see if the migrated database
	// would look the same as the newly created one.
	//
	// When we make a breaking database change we want to regenerate the golden snapshot,
	// which can be done by running the TestMigrations_GenerateGoldenSnapshot test manually from the IDE,
	// or from the command line with:
	//
	// ```
	// go test ./backend/storage -run TestMigrations_GenerateGoldenSnapshot
	// ```
	runMigrationsTest(t)
}

func generateGoldenSnapshot() {
	alice := coretest.NewTester("alice")

	cfg := config.Default()
	cfg.P2P.NoRelay = true
	cfg.P2P.BootstrapPeers = nil
	cfg.Base.DataDir = filepath.Join(must.Do2(os.Getwd()), snapshotDataDir)

	if err := os.RemoveAll(cfg.Base.DataDir); err != nil {
		panic(err)
	}

	if err := os.MkdirAll(cfg.Base.DataDir, 0750); err != nil {
		panic(err)
	}

	dir, err := Open(cfg.Base.DataDir, alice.Device.Libp2pKey(), keystore.NewMemory(), cfg.LogLevel)
	if err != nil {
		panic(err)
	}
	defer dir.Close()

	fmt.Println("Database has been saved in:", cfg.Base.DataDir)
	if errors.Is(err, context.Canceled) {
		panic(fmt.Errorf("error unexpected: %w", err))
	}
}

func runMigrationsTest(t *testing.T) {
	migrateDir := t.TempDir()
	err := copyDir(snapshotDataDir, migrateDir)
	require.NoError(t, err)

	alice := coretest.NewTester("alice")

	migratedStore, err := Open(migrateDir, alice.Device.Libp2pKey(), keystore.NewMemory(), "debug")
	require.NoError(t, err)
	require.NoError(t, migratedStore.Migrate())
	defer migratedStore.Close()

	freshStore, err := Open(t.TempDir(), alice.Device.Libp2pKey(), keystore.NewMemory(), "debug")
	require.NoError(t, err)
	require.NoError(t, freshStore.Migrate())
	defer freshStore.Close()

	migratedDB, freshDB := migratedStore.db, freshStore.db

	migratedSchema, err := sqlitegen.IntrospectSchema(migratedDB)
	require.NoError(t, err)

	freshSchema, err := sqlitegen.IntrospectSchema(freshDB)
	require.NoError(t, err)

	require.Equal(t, migratedSchema, freshSchema)

	migratedRawSchema := getRawSQLSchema(t, migratedDB)
	freshRawSchema := getRawSQLSchema(t, freshDB)

	migratedTables := slices.Collect(maps.Keys(migratedRawSchema))
	slices.Sort(migratedTables)

	freshTables := slices.Collect(maps.Keys(freshRawSchema))
	slices.Sort(freshTables)

	require.Equal(t, freshTables, migratedTables, "migrated table names don't match fresh ones")

	for _, table := range freshTables {
		checkSQLEqual(t, freshRawSchema[table], migratedRawSchema[table])
	}

	// We want to check that the version file matches the version of the last migration.
	require.Equal(t, migrations[len(migrations)-1].Version, must.Do2(readVersionFile(migratedStore.path)))
	require.Equal(t, migrations[len(migrations)-1].Version, must.Do2(readVersionFile(freshStore.path)))
}

func getRawSQLSchema(t *testing.T, db *sqlitex.Pool) map[string]string {
	out := make(map[string]string) // table to sql.
	conn, release, err := db.ReadConn(context.Background())
	require.NoError(t, err)
	defer release()

	rows, discard, check := sqlitex.Query(conn, "select name, sql from sqlite_schema order by name").All()
	defer func() {
		var err error
		discard(&err)
		require.NoError(t, err)
	}()
	for r := range rows {
		out[r.ColumnText(0)] = r.ColumnText(1)
	}
	require.NoError(t, check())

	return out
}

var re = regexp.MustCompile(`\s+`)

func checkSQLEqual(t *testing.T, want, got string) {
	t.Helper()
	want = re.ReplaceAllString(want, "")
	got = re.ReplaceAllString(got, "")
	require.Equal(t, want, got)
}

// TestKeylineMigration checks that the Keyline migration creates the current
// schema on a database that predates Keyline, schedules a reindex to fill it,
// and is safe to rerun.
func TestKeylineMigration(t *testing.T) {
	db := MakeTestMemoryDB(t)
	idx := slices.IndexFunc(migrations, func(m migration) bool {
		return m.Version == "2026-11-03.104504"
	})
	require.NotEqual(t, -1, idx, "Keyline migration must exist")
	want := keylineSchema(t, db)

	require.NoError(t, db.WithTx(t.Context(), func(conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, `
			DROP TABLE keyline_edges;
			DROP TABLE keyline_revocations;
			DROP TABLE keyline_delegations;
			DROP TABLE keyline_nodes;
			-- Databases this old still had the RBSR index the migration resets.
			CREATE TABLE rbsr_scope (id INTEGER PRIMARY KEY, materialized INTEGER);
			INSERT INTO kv (key, value) VALUES ('last_reindex_time', 'already-indexed'), ('unrelated', 'preserved');
		`)
	}))
	require.Empty(t, keylineSchema(t, db))

	for range 2 {
		require.NoError(t, db.WithTx(t.Context(), func(conn *sqlite.Conn) error {
			return migrations[idx].Run(nil, conn)
		}))
	}

	require.Equal(t, want, keylineSchema(t, db), "the migrated Keyline schema matches schema.sql")
	require.NoError(t, db.WithTx(t.Context(), func(conn *sqlite.Conn) error {
		for query, want := range map[string]int{
			"SELECT count(*) FROM kv WHERE key = 'last_reindex_time' AND value = ''":  1,
			"SELECT count(*) FROM kv WHERE key = 'unrelated' AND value = 'preserved'": 1,
		} {
			got, err := sqlitex.QueryOne[int](conn, query)
			require.NoError(t, err)
			require.Equal(t, want, got, query)
		}

		return nil
	}))
}

// keylineSchema returns the definitions of Keyline's schema objects by name.
func keylineSchema(t *testing.T, db *sqlitex.Pool) map[string]string {
	t.Helper()
	out := make(map[string]string)
	for name, sql := range getRawSQLSchema(t, db) {
		if strings.HasPrefix(name, "keyline_") {
			out[name] = sql
		}
	}

	return out
}

func TestSiteConfigsMigration(t *testing.T) {
	db := MakeTestMemoryDB(t)
	idx := slices.IndexFunc(migrations, func(m migration) bool { return m.Version == "2026-12-17.150840" })
	require.NotEqual(t, -1, idx)
	require.NoError(t, db.WithTx(t.Context(), func(conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, `
			ALTER TABLE site_configs RENAME COLUMN site_url TO domain;
			ALTER TABLE site_configs RENAME TO domains;
			INSERT INTO kv (key, value) VALUES ('last_reindex_time', 'already-indexed');
			INSERT INTO domains (domain, last_check, last_status, last_success, last_config, last_error) VALUES
				('site.example', 234, 'unreachable', 123, '{"peerId":"site","addrs":["addr"],"isGateway":true}', 'timeout'),
				('http://site.example:8080', 456, 'success', 456, '{"peerId":"other"}', NULL),
				('other.example', 900, 'unreachable', 567, '{"peerId":"legacy"}', 'timeout'),
				('https://other.example', 789, 'success', 789, '{"peerId":"explicit"}', NULL),
				('third.example', 400, 'success', 400, '{"peerId":"recent"}', NULL),
				('https://third.example', 500, 'error', NULL, NULL, 'offline'),
				('new.example', NULL, 'unknown', NULL, NULL, NULL);
			CREATE TEMP TABLE expected AS SELECT * FROM domains WHERE domain IN ('site.example', 'http://site.example:8080', 'new.example');
			UPDATE expected SET domain = 'https://' || domain WHERE domain IN ('site.example', 'new.example');
			INSERT INTO expected VALUES
				('https://other.example', 900, 'unreachable', 789, '{"peerId":"explicit"}', 'timeout'),
				('https://third.example', 500, 'error', 400, '{"peerId":"recent"}', 'offline');
		`)
	}))
	for range 2 {
		require.NoError(t, db.WithTx(t.Context(), func(conn *sqlite.Conn) error {
			return migrations[idx].Run(nil, conn)
		}))
	}
	require.NoError(t, db.WithTx(t.Context(), func(conn *sqlite.Conn) error {
		missing, err := sqlitex.QueryOne[int64](conn, `SELECT count(*) FROM (SELECT * FROM expected EXCEPT SELECT * FROM site_configs)`)
		require.NoError(t, err)
		require.Zero(t, missing, "all cached columns must survive the rename")
		count, err := sqlitex.QueryOne[int64](conn, `SELECT count(*) FROM site_configs`)
		require.NoError(t, err)
		require.Equal(t, int64(5), count)
		return nil
	}))
	reindex, err := GetKV(t.Context(), db, "last_reindex_time")
	require.NoError(t, err)
	require.Equal(t, "already-indexed", reindex)
}

func TestRBSRRepairMigrationDoesNotScheduleReindex(t *testing.T) {
	db := MakeTestMemoryDB(t)
	conn, release, err := db.WriteConn(context.Background())
	require.NoError(t, err)
	defer release()

	reindexTime := "already-indexed"
	require.NoError(t, SetKV(context.Background(), conn, "last_reindex_time", reindexTime, true))

	idx := slices.IndexFunc(migrations, func(m migration) bool {
		return m.Version == "2026-08-05.103117"
	})
	require.NotEqual(t, -1, idx, "RBSR repair migration must exist")
	require.NoError(t, migrations[idx].Run(nil, conn))

	got, err := sqlitex.QueryOne[string](conn, "SELECT value FROM kv WHERE key = 'last_reindex_time'")
	require.NoError(t, err)
	require.Equal(t, reindexTime, got)

	for _, table := range []string{"rbsr_scope", "rbsr_item"} {
		exists, err := sqlitex.QueryOne[int64](conn, "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name = ?", table)
		require.NoError(t, err)
		require.Equal(t, int64(1), exists, "%s must exist", table)
	}
}

// The stash wake migration fills stash_waits from the metadata the stash holds,
// in the JSON the indexer writes, so the blobs waiting before the upgrade still
// wake. It needs no reindex.
func TestStashWaitsMigration(t *testing.T) {
	db := MakeTestMemoryDB(t)
	idx := slices.IndexFunc(migrations, func(m migration) bool {
		return m.Version == "2026-12-11.170704"
	})
	require.NotEqual(t, -1, idx, "stash wake migration must exist")

	const (
		change = "bafyreibgcwnmynbl5j5bwbozjbmv2wyhmjwnvoqiacqv5r4yqifbhqh5ny"
		placed = "bafkreibnoelefnzgwbcacyt4vh52ymxvzbjq7mmqhtcnwarfq4lzegsiqe@area:z6MkvFrq593SZ3QNsAgXdsHC2CJGrrwUdwxY2EdRGaT4UbYj/default"
		signer = "z6MkinDD3TSLdyjmPK4Pg11sCePbbjtTQorXQfNzRYjiV2Qe"
	)

	require.NoError(t, db.WithTx(t.Context(), func(conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, `
			DROP TABLE stash_waits;
			INSERT INTO blobs (id, multihash, codec, size) VALUES (1, x'01', 113, 1), (2, x'02', 113, 1), (3, x'03', 113, 1);
			INSERT INTO stashed_blobs (id, reason, extra_attrs) VALUES
				(1, 'FailedPrecondition', '{"missingBlobs":[{"/":"`+change+`"}],"missingPlacements":["`+placed+`"]}'),
				(2, 'PermissionDenied', '{"deniedSigners":["`+signer+`"]}'),
				(3, 'BadData', '{"details":"dependency `+change+` is not a Change of genesis"}');
			INSERT INTO kv (key, value) VALUES ('last_reindex_time', 'already-indexed');
		`)
	}))

	for range 2 {
		require.NoError(t, db.WithTx(t.Context(), func(conn *sqlite.Conn) error {
			return migrations[idx].Run(nil, conn)
		}))
	}

	type wait struct {
		Key  string
		Blob int64
	}

	var got []wait

	require.NoError(t, db.WithTx(t.Context(), func(conn *sqlite.Conn) error {
		reindex, err := sqlitex.QueryOne[string](conn, "SELECT value FROM kv WHERE key = 'last_reindex_time'")
		require.NoError(t, err)
		require.Equal(t, "already-indexed", reindex, "filling the table needs no reindex")

		return sqlitex.Exec(conn, "SELECT key, blob FROM stash_waits", func(stmt *sqlite.Stmt) error {
			got = append(got, wait{Key: stmt.ColumnText(0), Blob: stmt.ColumnInt64(1)})
			return nil
		})
	}))

	require.ElementsMatch(t, []wait{{change, 1}, {placed, 1}, {signer, 2}}, got,
		"every key a stashed blob waits for, and nothing from the details of bad data")
}

func TestCheckMigrations(t *testing.T) {
	dir := t.TempDir()

	status, err := CheckMigrations(dir)
	require.NoError(t, err)
	require.Equal(t, "", status.CurrentVersion, "uninitialized data dir must report empty version")
	require.Empty(t, status.Pending)

	require.NoError(t, copyDir(snapshotDataDir, dir))

	status, err = CheckMigrations(dir)
	require.NoError(t, err)
	require.Equal(t, "2024-10-19.01", status.CurrentVersion)
	require.Equal(t, desiredVersion(), status.DesiredVersion)
	require.Len(t, status.Pending, len(migrations)-1, "every migration after the snapshot version must be pending")
	require.Equal(t, desiredVersion(), status.Pending[len(status.Pending)-1])

	alice := coretest.NewTester("alice")
	store, err := Open(dir, alice.Device.Libp2pKey(), keystore.NewMemory(), "warn")
	require.NoError(t, err)
	require.NoError(t, store.Close())

	status, err = CheckMigrations(dir)
	require.NoError(t, err)
	require.Equal(t, desiredVersion(), status.CurrentVersion)
	require.Empty(t, status.Pending, "nothing must be pending after Open migrates the data dir")

	require.NoError(t, writeVersionFile(dir, "9999-01-01.01"))
	_, err = CheckMigrations(dir)
	require.ErrorContains(t, err, "OLD VERSION")
}

func TestMigrationListSorted(t *testing.T) {
	require.True(t, slices.IsSortedFunc(migrations, func(a, b migration) int {
		return strings.Compare(a.Version, b.Version)
	}), "the list of migrations must be sorted")

	out := slices.CompactFunc(migrations, func(a, b migration) bool {
		return a.Version == b.Version
	})
	if len(out) != len(migrations) {
		t.Fatalf("the list of migrations must not contain duplicates: %v", migrations)
	}
}

func copyDir(src, dst string) error {
	src = strings.TrimPrefix(src, "./")
	return filepath.Walk(src, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}

		dstPath := strings.Replace(path, src, dst, 1)

		if info.IsDir() {
			return os.MkdirAll(dstPath, 0750)
		}

		return copyFile(path, dstPath)
	})
}

func copyFile(src, dst string) error {
	srcFile, err := os.Open(src)
	if err != nil {
		return err
	}
	defer srcFile.Close()

	dstFile, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0600)
	if err != nil {
		return err
	}
	defer dstFile.Close()

	_, err = io.Copy(dstFile, srcFile)
	if err != nil {
		return err
	}

	return dstFile.Sync()
}

func TestMigrations_GenerateGoldenSnapshot(t *testing.T) {
	// This is the same as TestMigrationsOnInitialSnapshot, but it generates a new golden snapshot,
	// before running the test.
	// Normally we only need to use this when we make a breaking database change and we want to regenerate the snapshot.
	testutil.Manual(t)

	generateGoldenSnapshot()
	runMigrationsTest(t)
}
