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

// TestCanPeerAccessCIDServesOnlyOpenPlacements checks what bitswap gives out:
// a file is served to anyone only once it's placed in an open area and a
// claim there links it. A link alone serves nothing.
func TestCanPeerAccessCIDServesOnlyOpenPlacements(t *testing.T) {
	bob := coretest.NewTester("bob")
	stranger := coretest.NewTester("alice").Device.PeerID()
	clock := cclock.New()

	db := storage.MakeTestDB(t)
	idx, err := OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)

	imageData := []byte("unpublished image")
	image, err := blocks.NewBlockWithCid(imageData, must.Do2(cid.V1Builder{Codec: cid.Raw, MhType: multihash.SHA2_256}.Sum(imageData)))
	require.NoError(t, err)

	otherData := []byte("someone else's image")
	other, err := blocks.NewBlockWithCid(otherData, must.Do2(cid.V1Builder{Codec: cid.Raw, MhType: multihash.SHA2_256}.Sum(otherData)))
	require.NoError(t, err)
	require.NoError(t, idx.Put(t.Context(), other))

	defaultArea := Area{Space: bob.Account.Principal(), Kind: AreaDefault}
	require.NoError(t, idx.Place(t.Context(), Send{Area: defaultArea, Origin: OriginLocal}, []blocks.Block{image}))
	require.False(t, idx.CanPeerAccessCID(stranger, image.Cid()), "a placed file no claim links isn't served")

	change, err := NewChange(bob.Account, cid.Undef, nil, 0, ChangeBody{
		Ops: []OpMap{
			must.Do2(NewOpSetKey("cover", "ipfs://"+image.Cid().String())),
			must.Do2(NewOpSetKey("icon", "ipfs://"+other.Cid().String())),
		},
	}, clock.MustNow())
	require.NoError(t, err)
	ref, err := NewRef(bob.Account, 0, change.CID, bob.Account.Principal(), "/public", []cid.Cid{change.CID}, clock.MustNow(), VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, idx.Place(t.Context(), Send{Area: defaultArea, Origin: OriginLocal}, []blocks.Block{change, ref}))

	require.True(t, idx.CanPeerAccessCID(stranger, image.Cid()), "media of a public document is served to anyone")
	require.False(t, idx.CanPeerAccessCID(stranger, other.Cid()), "a link alone doesn't serve a file that was never sent into the area")
}
