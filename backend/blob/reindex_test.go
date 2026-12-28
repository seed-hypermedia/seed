package blob

import (
	"path/filepath"
	"testing"

	"seed/backend/core/coretest"
	"seed/backend/storage"
	"seed/backend/testutil"
	"seed/backend/util/cclock"
	"seed/backend/util/must"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/multiformats/go-multicodec"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

// Reindex truncates derived tables with foreign keys off and recreates the
// virtual ones, so it must leave them working and enforcement back on.
func TestReindexRebuildsDerivedTables(t *testing.T) {
	t.Parallel()

	alice := coretest.NewTester("alice")
	clock := cclock.New()
	change := must.Do2(NewChange(alice.Account, cid.Undef, nil, 0, ChangeBody{Ops: []OpMap{
		NewOpMoveBlocks("", []string{"b1"}, nil),
		NewOpReplaceBlock(Block{ID_Good: "b1", Type: "paragraph", Text: "quokka"}),
	}}, clock.MustNow()))
	ref := must.Do2(NewRef(alice.Account, 0, change.CID, alice.Account.Principal(), "/doc", []cid.Cid{change.CID}, clock.MustNow(), VisibilityDefault))

	db := storage.MakeTestDB(t)
	idx := must.Do2(OpenIndex(t.Context(), db, zap.NewNop()))
	idx.PlaceOnPutForTests()
	require.NoError(t, idx.PutMany(t.Context(), []blocks.Block{change, ref}))

	matches := func() int {
		n, err := sqlitex.QueryOnePool[int](t.Context(), db, "SELECT count(*) FROM fts WHERE fts MATCH 'quokka'")
		require.NoError(t, err)
		return n
	}
	require.Positive(t, matches(), "the block text is searchable before the reindex")

	require.NoError(t, idx.Reindex(t.Context()))

	require.Positive(t, matches(), "the recreated full-text table is rebuilt")
	generations, err := sqlitex.QueryOnePool[int](t.Context(), db, "SELECT count(*) FROM document_generations")
	require.NoError(t, err)
	require.Equal(t, 1, generations)

	conn, release, err := db.WriteConn(t.Context())
	require.NoError(t, err)
	defer release()
	foreignKeys, err := sqlitex.QueryOne[int](conn, "PRAGMA foreign_keys")
	require.NoError(t, err)
	require.Equal(t, 1, foreignKeys, "the write connection enforces foreign keys again")
	reindexTime, err := dbGetReindexTime(conn)
	require.NoError(t, err)
	require.NotEmpty(t, reindexTime)

	// Truncation commits on its own, so it must leave a reindex pending in
	// case the rebuild never finishes.
	require.NoError(t, truncateDerivedTables(conn))
	reindexTime, err = dbGetReindexTime(conn)
	require.NoError(t, err)
	require.Empty(t, reindexTime)
	resources, err := sqlitex.QueryOne[int](conn, "SELECT count(*) FROM resources")
	require.NoError(t, err)
	require.Zero(t, resources)
}

// A rebuild that fails after truncation has committed leaves the index empty,
// so it must not be reported as Completed, which would lift the gates on
// syncing and blob storage, and it must leave a reindex pending.
func TestReindexFailureIsNotCompleted(t *testing.T) {
	t.Parallel()

	db := storage.MakeTestDB(t)
	idx := must.Do2(OpenIndex(t.Context(), db, zap.NewNop()))
	idx.PlaceOnPutForTests()

	// Data that isn't zstd fails decompression, which aborts the rebuild.
	require.NoError(t, db.WithTx(t.Context(), func(conn *sqlite.Conn) error {
		return sqlitex.Exec(conn, "INSERT INTO blobs (multihash, codec, size, data) VALUES (?, ?, 4, x'00010203')", nil,
			[]byte("not-a-real-multihash"), uint64(multicodec.DagCbor))
	}))

	require.Error(t, idx.Reindex(t.Context()))
	require.Equal(t, ReindexStateInProgress, idx.ReindexInfo().State)

	reindexTime, err := sqlitex.QueryOnePool[string](t.Context(), db, "SELECT value FROM kv WHERE key = 'last_reindex_time'")
	require.NoError(t, err)
	require.Empty(t, reindexTime)
}

// A reindex reads every blob with one statement while stashed blobs roll back
// their savepoints. The first live walk on a connection used to create its temp
// table inside the reindex transaction, after which any such rollback aborted
// the read with SQLITE_ABORT_ROLLBACK. A daemon reindexing right after it starts
// has a connection that never walked, so the reindex here runs on a fresh pool.
func TestReindexOnFreshConnection(t *testing.T) {
	t.Parallel()

	path := filepath.Join(testutil.MakeRepoPath(t), "db.sqlite")
	db := must.Do2(storage.OpenSQLite(path, 0, 1))
	require.NoError(t, storage.InitSQLiteSchema(db))
	idx := must.Do2(OpenIndex(t.Context(), db, zap.NewNop()))
	idx.PlaceOnPutForTests()
	require.NoError(t, idx.PutMany(t.Context(), buildIndexingCorpus(t)))
	stashed, err := sqlitex.QueryOnePool[int](t.Context(), db, "SELECT count(*) FROM stashed_blobs")
	require.NoError(t, err)
	require.Positive(t, stashed, "the corpus has blobs the reindex stashes")
	require.NoError(t, db.Close())

	db = must.Do2(storage.OpenSQLite(path, 0, 1))
	t.Cleanup(func() { require.NoError(t, db.Close()) })
	idx = must.Do2(OpenIndex(t.Context(), db, zap.NewNop()))
	idx.PlaceOnPutForTests()
	require.NoError(t, idx.Reindex(t.Context()))
	require.Equal(t, ReindexStateCompleted, idx.ReindexInfo().State)
}

// A republishing redirect Ref has no heads and isn't a tombstone, and its genesis may be a document of another
// space. It names that genesis without linking to it, so nothing places the
// genesis in the Ref's area. The upgrade to areas indexed such Refs, and every
// later reindex must too, instead of stashing them for good.
func TestRedirectRefNeedsNoPlacedGenesis(t *testing.T) {
	t.Parallel()

	alice := coretest.NewTester("alice")
	bob := coretest.NewTester("bob")
	clock := cclock.New()

	change := must.Do2(NewChange(alice.Account, cid.Undef, nil, 0, ChangeBody{Ops: []OpMap{
		NewOpMoveBlocks("", []string{"b1"}, nil),
		NewOpReplaceBlock(Block{ID_Good: "b1", Type: "paragraph", Text: "hello"}),
	}}, clock.MustNow()))
	ref := must.Do2(NewRef(alice.Account, 0, change.CID, alice.Account.Principal(), "/doc", []cid.Cid{change.CID}, clock.MustNow(), VisibilityDefault))
	redirect := must.Do2(NewRefRedirect(bob.Account, 0, change.CID, bob.Account.Principal(), "/moved",
		RedirectTarget{Space: alice.Account.Principal(), Path: "/doc", Republish: true}, clock.MustNow(), VisibilityDefault))

	db := storage.MakeTestDB(t)
	idx := must.Do2(OpenIndex(t.Context(), db, zap.NewNop()))
	require.NoError(t, idx.PlaceLocal(t.Context(), change, ref))
	// Fetched, not stored locally: a local store sends the genesis along.
	bobDefault := Area{Space: bob.Account.Principal(), Kind: AreaDefault}
	require.NoError(t, idx.Place(t.Context(), Send{Area: bobDefault, Origin: OriginFetched}, []blocks.Block{redirect}))

	requireIndexed := func() {
		t.Helper()
		stashed, err := sqlitex.QueryOnePool[int](t.Context(), db, "SELECT count(*) FROM stashed_blobs")
		require.NoError(t, err)
		require.Zero(t, stashed)
		redirects, err := sqlitex.QueryOnePool[int](t.Context(), db, "SELECT count(*) FROM structural_blobs WHERE type = 'Ref' AND extra_attrs->>'redirect' != ''")
		require.NoError(t, err)
		require.Positive(t, redirects)
	}
	requireIndexed()

	require.NoError(t, idx.Reindex(t.Context()))
	requireIndexed()

	// Published locally, the republish still goes alone: the genesis is
	// alice's document, not part of what carol publishes.
	carol := coretest.NewTester("carol")
	local := must.Do2(NewRefRedirect(carol.Account, 0, change.CID, carol.Account.Principal(), "/also",
		RedirectTarget{Space: alice.Account.Principal(), Path: "/doc", Republish: true}, clock.MustNow(), VisibilityDefault))
	require.NoError(t, idx.PlaceLocal(t.Context(), local))
	requireIndexed()
	placed, err := sqlitex.QueryOnePool[int](t.Context(), db, `SELECT count(*) FROM blob_placements p
		JOIN areas a ON a.id = p.area
		JOIN public_keys pk ON pk.id = a.space
		WHERE p.blob = (SELECT id FROM blobs WHERE multihash = ?1) AND pk.principal != ?2`,
		[]byte(change.CID.Hash()), []byte(alice.Account.Principal()))
	require.NoError(t, err)
	require.Zero(t, placed, "the genesis stays in alice's areas")
}
