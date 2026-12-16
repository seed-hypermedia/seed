package blob

import (
	"fmt"
	"testing"

	"seed/backend/core/coretest"
	"seed/backend/storage"
	"seed/backend/util/cclock"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

func TestResolveCommentSourcesVisibility(t *testing.T) {
	t.Parallel()
	conn, ids, original, moved := commentSourceFixture(t, 2, 1, 0, VisibilityPrivate)
	local, err := ResolveCommentSources(conn, ids, nil)
	require.NoError(t, err)
	public, err := ResolveCommentSources(conn, ids, "[]")
	require.NoError(t, err)
	for _, id := range ids {
		require.Equal(t, moved, local[id])
		require.Equal(t, original, public[id], "an anonymous reader must not learn a private destination")
	}
}

// An edit can target another document. Historical citation blobs retain the
// identity of their own target version rather than borrowing the live winner's.
func TestResolveCommentSourcesVersionIdentity(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	db := storage.MakeTestMemoryDB(t)
	idx, err := OpenIndex(ctx, db, zap.NewNop())
	require.NoError(t, err)
	idx.PlaceOnPutForTests()
	alice := coretest.NewTester("alice").Account
	clock := cclock.New()
	var batch []blocks.Block
	var tsid TSID

	for _, path := range []string{"/original", "/edited"} {
		change, err := NewChange(alice, cid.Undef, nil, 0, ChangeBody{}, clock.MustNow())
		require.NoError(t, err)
		ref, err := NewRef(alice, 1, change.CID, alice.Principal(), path, []cid.Cid{change.CID}, clock.MustNow(), VisibilityDefault)
		require.NoError(t, err)
		comment, err := NewComment(alice, tsid, alice.Principal(), alice.Principal(), path, []cid.Cid{change.CID}, cid.Undef, cid.Undef,
			[]CommentBlock{{Block: Block{ID_Good: "body", Type: "paragraph", Text: "comment"}}}, VisibilityDefault, clock.MustNow())
		require.NoError(t, err)
		tsid = comment.TSID()
		batch = append(batch, change, ref, comment)
	}

	require.NoError(t, idx.PutMany(ctx, batch))
	conn, release, err := db.ReadConn(ctx)
	require.NoError(t, err)
	defer release()
	var ids []int64

	require.NoError(t, sqlitex.Exec(conn, "SELECT id FROM structural_blobs WHERE type = 'Comment' ORDER BY id", func(stmt *sqlite.Stmt) error {
		ids = append(ids, stmt.ColumnInt64(0))
		return nil
	}))
	require.Len(t, ids, 2)
	got, err := ResolveCommentSources(conn, ids, nil)
	require.NoError(t, err)
	require.Equal(t, "hm://"+alice.Principal().String()+"/original", got[ids[0]])
	require.Equal(t, "hm://"+alice.Principal().String()+"/edited", got[ids[1]])
}

// Benchmark real indexed comments and Ref history. Unrelated documents must not
// increase the work of resolving a fixed page of comments.
func BenchmarkResolveCommentSources(b *testing.B) {
	for _, unrelated := range []int{0, 5000} {
		b.Run(fmt.Sprintf("unrelated=%d", unrelated), func(b *testing.B) {
			conn, ids, _, moved := commentSourceFixture(b, 500, 1000, unrelated, VisibilityDefault)
			got, err := ResolveCommentSources(conn, ids, nil)
			require.NoError(b, err)
			require.Len(b, got, len(ids))
			for _, id := range ids {
				require.Equal(b, moved, got[id])
			}

			b.ReportAllocs()
			for b.Loop() {
				if _, err := ResolveCommentSources(conn, ids, nil); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

// commentSourceFixture indexes signed blobs through the real indexer, including
// a move, many versions of its source Ref, and optional unrelated documents.
func commentSourceFixture(t testing.TB, count, history, unrelated int, visibility Visibility) (*sqlite.Conn, []int64, string, string) {
	t.Helper()
	ctx := t.Context()
	db := storage.MakeTestMemoryDB(t)
	idx, err := OpenIndex(ctx, db, zap.NewNop())
	require.NoError(t, err)
	idx.PlaceOnPutForTests()
	alice := coretest.NewTester("alice").Account
	clock := cclock.New()
	change, err := NewChange(alice, cid.Undef, nil, 0, ChangeBody{}, clock.MustNow())
	require.NoError(t, err)
	batch := []blocks.Block{change}
	for range history {
		ref, err := NewRef(alice, 1, change.CID, alice.Principal(), "/source", []cid.Cid{change.CID}, clock.MustNow(), VisibilityDefault)
		require.NoError(t, err)
		batch = append(batch, ref)
	}

	for range count {
		comment, err := NewComment(alice, "", alice.Principal(), alice.Principal(), "/source", []cid.Cid{change.CID}, cid.Undef, cid.Undef,
			[]CommentBlock{{Block: Block{ID_Good: "body", Type: "paragraph", Text: "comment"}}}, VisibilityDefault, clock.MustNow())
		require.NoError(t, err)
		batch = append(batch, comment)
	}

	movedRef, err := NewRef(alice, 1, change.CID, alice.Principal(), "/moved", []cid.Cid{change.CID}, clock.MustNow(), visibility)
	require.NoError(t, err)
	redirect, err := NewRefRedirect(alice, 1, change.CID, alice.Principal(), "/source", RedirectTarget{Space: alice.Principal(), Path: "/moved"}, clock.MustNow())
	require.NoError(t, err)
	batch = append(batch, movedRef, redirect)
	for i := range unrelated {
		other, err := NewChange(alice, cid.Undef, nil, 0, ChangeBody{}, clock.MustNow())
		require.NoError(t, err)
		ref, err := NewRef(alice, 1, other.CID, alice.Principal(), fmt.Sprintf("/unrelated-%d", i), []cid.Cid{other.CID}, clock.MustNow(), VisibilityDefault)
		require.NoError(t, err)
		batch = append(batch, other, ref)
	}

	require.NoError(t, idx.PutMany(ctx, batch))
	conn, release, err := db.ReadConn(ctx)
	require.NoError(t, err)
	t.Cleanup(release)
	var ids []int64

	require.NoError(t, sqlitex.Exec(conn, "SELECT blob_id FROM comments_live ORDER BY blob_id", func(stmt *sqlite.Stmt) error {
		ids = append(ids, stmt.ColumnInt64(0))
		return nil
	}))
	require.Len(t, ids, count)
	return conn, ids, "hm://" + alice.Principal().String() + "/source", "hm://" + alice.Principal().String() + "/moved"
}
