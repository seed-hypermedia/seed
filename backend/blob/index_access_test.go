package blob

import (
	"seed/backend/core/coretest"
	"seed/backend/storage"
	"seed/backend/util/cclock"
	"seed/backend/util/must"
	"testing"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/multiformats/go-multihash"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

func TestCanPeerAccessCIDDeniesBlobWithoutVisibility(t *testing.T) {
	bob := coretest.NewTester("bob")
	stranger := coretest.NewTester("alice").Device.PeerID()
	clock := cclock.New()

	db := storage.MakeTestDB(t)
	idx, err := OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)

	imageData := []byte("unpublished image")
	image, err := blocks.NewBlockWithCid(imageData, must.Do2(cid.V1Builder{Codec: cid.Raw, MhType: multihash.SHA2_256}.Sum(imageData)))
	require.NoError(t, err)

	require.NoError(t, idx.Put(t.Context(), image))
	require.Equal(t, "", blobSpaces(t, db, image.Cid()))
	require.False(t, idx.CanPeerAccessCID(stranger, image.Cid()), "a blob no visible blob links to must not be served")

	idx.AddAllowlist(stranger, "push", []cid.Cid{image.Cid()})
	require.True(t, idx.CanPeerAccessCID(stranger, image.Cid()), "a push allowlist must still grant access")
	idx.RemoveAllowlist(stranger, "push")

	change, err := NewChange(bob.Account, cid.Undef, nil, 0, ChangeBody{
		Ops: []OpMap{must.Do2(NewOpSetKey("cover", "ipfs://"+image.Cid().String()))},
	}, clock.MustNow())
	require.NoError(t, err)
	ref, err := NewRef(bob.Account, 0, change.CID, bob.Account.Principal(), "/public", []cid.Cid{change.CID}, clock.MustNow(), VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, idx.PutMany(t.Context(), []blocks.Block{change, ref}))

	require.True(t, idx.CanPeerAccessCID(stranger, image.Cid()), "media of a public document must be served to anyone")
}
