package blob

import (
	"seed/backend/core/coretest"
	"seed/backend/storage"
	"seed/backend/util/cclock"
	"testing"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestPutManyAtomicSignedRefs(t *testing.T) {
	for _, mode := range []string{"ordinary", "atomic", "already stashed", "authorized"} {
		t.Run(mode, func(t *testing.T) {
			alice := coretest.NewTester("alice").Account
			bob := coretest.NewTester("bob").Account
			db := storage.MakeTestDB(t)
			idx, err := OpenIndex(t.Context(), db, zap.NewNop())
			require.NoError(t, err)
			clock := cclock.New()
			genesis, err := NewChange(bob, cid.Undef, nil, 0, ChangeBody{}, clock.MustNow())
			require.NoError(t, err)
			dest, err := NewRef(bob, 0, genesis.CID, bob.Principal(), "/app/tool", []cid.Cid{genesis.CID}, clock.MustNow(), VisibilityPublic)
			require.NoError(t, err)
			source, err := NewRef(bob, 0, genesis.CID, alice.Principal(), "/app/tool", []cid.Cid{genesis.CID}, clock.MustNow(), VisibilityPublic)
			require.NoError(t, err)
			batch := []blocks.Block{genesis, dest, source}
			if mode == "already stashed" {
				require.NoError(t, idx.Put(t.Context(), source))
			}
			if mode == "authorized" {
				grant, err := NewCapability(alice, bob.Principal(), alice.Principal(), "/app", "WRITER", "", clock.MustNow())
				require.NoError(t, err)
				batch = append(batch, grant)
			}
			if mode == "ordinary" {
				require.NoError(t, idx.PutMany(t.Context(), batch))
				require.Equal(t, 1, countStashedBlobs(t, db), "ordinary sync can retain an inapplicable source ref")
			} else if mode == "authorized" {
				require.NoError(t, idx.PutManyAtomic(t.Context(), batch))
				require.Zero(t, countStashedBlobs(t, db))
			} else {
				require.ErrorContains(t, idx.PutManyAtomic(t.Context(), batch), source.CID.String())
				for _, c := range []cid.Cid{genesis.CID, dest.CID} {
					has, err := idx.Has(t.Context(), c)
					require.NoError(t, err)
					require.False(t, has, "must roll back %s with the rejected source ref", c)
				}
				if mode == "already stashed" {
					require.Equal(t, 1, countStashedBlobs(t, db))
				} else {
					require.Zero(t, countStashedBlobs(t, db))
				}
				return
			}
			has, err := idx.Has(t.Context(), dest.CID)
			require.NoError(t, err)
			require.True(t, has)
		})
	}
}

func TestPutManyAtomicRejectsMultipleChunks(t *testing.T) {
	idx := &Index{}
	// The size check must run before acquiring a DB connection or inspecting input.
	require.ErrorContains(t, idx.PutManyAtomic(t.Context(), make([]blocks.Block, 101)), "limit is 100")
}

func TestPutManyConditionalMove(t *testing.T) {
	for _, mode := range []string{"success", "stale host", "occupied destination", "losing redirect", "wrong redirect"} {
		t.Run(mode, func(t *testing.T) {
			owner := coretest.NewTester("alice").Account
			db := storage.MakeTestDB(t)
			idx, err := OpenIndex(t.Context(), db, zap.NewNop())
			require.NoError(t, err)
			clock := cclock.New()
			genesis, err := NewChange(owner, cid.Undef, nil, 0, ChangeBody{}, clock.MustNow())
			require.NoError(t, err)
			ref := func(path string, generation int64, heads []cid.Cid) Encoded[*Ref] {
				b, err := NewRef(owner, generation, genesis.CID, owner.Principal(), path, heads, clock.MustNow(), VisibilityPublic)
				require.NoError(t, err)
				return b
			}
			iri := func(path string) IRI {
				r, err := NewIRI(owner.Principal(), path)
				require.NoError(t, err)
				return r
			}
			heads := []cid.Cid{genesis.CID}
			const source, dest, host = "/old/tool", "/new/tool", "/new"
			initial := []blocks.Block{genesis, ref(source, 1, heads), ref(host, 0, heads)}
			if mode == "stale host" {
				initial = append(initial, ref(host, 1, heads))
			}
			if mode == "occupied destination" {
				initial = append(initial, ref(dest, 0, heads), ref(dest, 0, nil))
			}
			require.NoError(t, idx.PutMany(t.Context(), initial))

			redirectPath, generation := dest, int64(2)
			if mode == "wrong redirect" {
				redirectPath = "/other"
			}
			if mode == "losing redirect" {
				generation = 0
			}
			redirect, err := NewRefRedirect(owner, generation, genesis.CID, owner.Principal(), source,
				RedirectTarget{Path: redirectPath}, clock.MustNow())
			require.NoError(t, err)
			destination := ref(dest, 0, heads)
			live := ResourceState{Kind: ResourceLive, Version: NewVersion(heads...), Visibility: VisibilityPublic}
			old := live
			old.Generation = 1
			conditions := []ResourceCondition{
				{IRI: iri(host), Before: live, After: live},
				{IRI: iri(source), Before: old, After: ResourceState{Kind: ResourceRedirect, Generation: 2, Redirect: iri(dest)}},
				{IRI: iri(dest), Before: ResourceState{Kind: ResourceMissing}, After: live},
			}
			err = idx.PutManyConditional(t.Context(), []blocks.Block{destination, redirect}, conditions)
			switch mode {
			case "success":
				require.NoError(t, err)
				state, err := idx.ResolveLatest(t.Context(), iri(dest))
				require.NoError(t, err)
				require.Equal(t, live.Version, NewVersion(state.Heads...))
				_, err = idx.ResolveLatest(t.Context(), iri(source))
				require.ErrorContains(t, err, iri(dest).String())
				return
			case "stale host", "occupied destination":
				require.Equal(t, codes.Aborted, status.Code(err), "%v", err)
			default:
				require.Equal(t, codes.FailedPrecondition, status.Code(err), "%v", err)
			}
			for _, c := range []cid.Cid{destination.CID, redirect.CID} {
				has, err := idx.Has(t.Context(), c)
				require.NoError(t, err)
				require.False(t, has, "rejected publication must not retain %s", c)
			}
			_, err = idx.ResolveLatest(t.Context(), iri(source))
			require.NoError(t, err)
		})
	}
}
