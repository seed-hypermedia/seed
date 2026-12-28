package blob

import (
	"testing"
	"time"

	"seed/backend/core"
	"seed/backend/core/coretest"
	"seed/backend/storage"
	"seed/backend/util/must"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestPutNewDocument(t *testing.T) {
	ctx := t.Context()
	db := storage.MakeTestDB(t)
	idx, err := OpenIndex(ctx, db, zap.NewNop())
	require.NoError(t, err)
	alice := coretest.NewTester("alice").Account
	bob := coretest.NewTester("bob").Account
	at := time.Now().Round(ClockPrecision)
	attempt := func(signer *core.KeyPair, path, title string) []blocks.Block {
		change := must.Do2(NewChange(signer, cid.Undef, nil, 0, ChangeBody{
			Ops: []OpMap{must.Do2(NewOpSetKey("title", title))},
		}, at))
		ref := must.Do2(NewRef(signer, at.UnixMilli(), change.CID, alice.Principal(), path, []cid.Cid{change.CID}, at, VisibilityPublic))
		return []blocks.Block{change, ref}
	}
	absent := func(t *testing.T, bs []blocks.Block) {
		t.Helper()
		for _, b := range bs {
			has, err := idx.Has(ctx, b.Cid())
			require.NoError(t, err)
			require.False(t, has, "failed claim should not store %s", b.Cid())
		}
	}

	t.Run("concurrent claims and identical retry", func(t *testing.T) {
		const path = "/race"

		claims := [][]blocks.Block{attempt(alice, path, "One"), attempt(alice, path, "Two")}
		start := make(chan struct{})
		type result struct {
			i   int
			err error
		}

		done := make(chan result, len(claims))
		for i, claim := range claims {
			go func() {
				<-start
				done <- result{i, idx.PutNewDocument(ctx, claim)}
			}()
		}

		close(start)

		winner, loser := <-done, <-done
		if winner.err != nil {
			winner, loser = loser, winner
		}

		require.NoError(t, winner.err)
		require.Equal(t, codes.AlreadyExists, status.Code(loser.err), "%v", loser.err)
		absent(t, claims[loser.i])
		require.NoError(t, idx.PutNewDocument(ctx, claims[winner.i]))
		iri := must.Do2(NewIRI(alice.Principal(), path))
		state, err := idx.ResolveLatest(ctx, iri)
		require.NoError(t, err)
		require.Equal(t, []cid.Cid{claims[winner.i][0].Cid()}, state.Heads)

		conn, release, err := db.WriteConn(ctx)
		require.NoError(t, err)
		defer release()

		for _, b := range claims[winner.i] {
			_, err := dbBlobsGet(conn, b.Cid().Hash(), true)
			require.NoError(t, err, "server mode must serve public blob %s", b.Cid())
		}
	})

	t.Run("unauthorized Ref is rolled back", func(t *testing.T) {
		claim := attempt(bob, "/denied", "Denied")
		err := idx.PutNewDocument(ctx, claim)
		require.Equal(t, codes.FailedPrecondition, status.Code(err), "%v", err)
		absent(t, claim)
	})

	t.Run("tombstones and redirects occupy addresses", func(t *testing.T) {
		for _, path := range []string{"/deleted", "/moved"} {
			published := attempt(alice, path, "Original")
			require.NoError(t, idx.PlaceLocal(ctx, published...))
			genesis := published[0].Cid()
			later := at.Add(time.Second)
			var marker blocks.Block

			if path == "/deleted" {
				marker = must.Do2(NewRef(alice, at.UnixMilli(), genesis, alice.Principal(), path, nil, later, VisibilityPublic))
			} else {
				marker = must.Do2(NewRefRedirect(alice, at.UnixMilli(), genesis, alice.Principal(), path, RedirectTarget{Path: "/target", Space: alice.Principal()}, later, VisibilityDefault))
			}

			require.NoError(t, idx.PlaceLocal(ctx, marker))
			iri := must.Do2(NewIRI(alice.Principal(), path))
			_, err := idx.ResolveLatest(ctx, iri)
			require.Equal(t, codes.FailedPrecondition, status.Code(err), "%v", err)
			claim := attempt(alice, path, "Replacement")
			err = idx.PutNewDocument(ctx, claim)
			require.Equal(t, codes.AlreadyExists, status.Code(err), "%v", err)
			absent(t, claim)
			require.NoError(t, idx.PutNewDocument(ctx, published)) // Replay does not undo the marker.
			_, err = idx.ResolveLatest(ctx, iri)
			require.Equal(t, codes.FailedPrecondition, status.Code(err), "%v", err)
		}
	})
}
