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
