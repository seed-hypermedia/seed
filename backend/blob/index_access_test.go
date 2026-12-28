package blob

import (
	"seed/backend/core/coretest"
	"seed/backend/storage"
	"seed/backend/util/cclock"
	"seed/backend/util/must"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"testing"
	"time"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/multiformats/go-multihash"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

// A node that knows a space knows who reads each of its areas, including one
// nothing is placed in yet. Otherwise a member could never pull a private area
// for the first time: no peer would be known to read it.
func TestPeerCanReadAreaNothingIsPlacedInYet(t *testing.T) {
	alice := coretest.NewTester("alice")
	self := coretest.NewTester("bob").Device.PeerID()
	member := coretest.NewTester("carol").Device.PeerID()
	stranger := coretest.NewTester("david").Device.PeerID()
	clock := cclock.New()

	db := storage.MakeTestDB(t)
	idx, err := OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)

	// We hold only Alice's home document, so her private area is empty here.
	change, err := NewChange(alice.Account, cid.Undef, nil, 0, ChangeBody{}, clock.MustNow())
	require.NoError(t, err)
	ref, err := NewRef(alice.Account, 0, change.CID, alice.Account.Principal(), "", []cid.Cid{change.CID}, clock.MustNow(), VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, idx.Place(t.Context(), Send{Area: Area{Space: alice.Account.Principal(), Kind: AreaDefault}, Origin: OriginLocal}, []blocks.Block{change, ref}))

	now := time.Now().Round(ClockPrecision)
	token, err := NewEphemeralCapability(member, alice.Account.Principal(), self, now, nil)
	require.NoError(t, err)
	require.NoError(t, Sign(alice.Account, token, &token.Sig))
	require.NoError(t, idx.AuthenticatePeer(member, alice.Account.Principal(), self, now, token.Sig))

	private := Area{Space: alice.Account.Principal(), Kind: AreaPrivate}
	require.True(t, must.Do2(idx.PeerCanRead(t.Context(), member, private)), "a peer speaking for the owner reads the empty private area")
	require.False(t, must.Do2(idx.PeerCanRead(t.Context(), stranger, private)), "a stranger doesn't")
}

// CanRead answers for a public area without asking the database, so what the
// database would say must always be yes: for a space this node knows nothing
// of, for a public space, and for one whose Profile made it private.
func TestPublicAreaIsAlwaysOpen(t *testing.T) {
	alice := coretest.NewTester("alice").Account
	clock := cclock.New()

	db := storage.MakeTestDB(t)
	idx, err := OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)

	public := Area{Space: alice.Principal(), Kind: AreaPublic}
	closed := Area{Space: alice.Principal(), Kind: AreaDefault}

	stored := func(a Area) bool {
		return must.Do2(sqlitex.Read(t.Context(), db, func(conn *sqlite.Conn) (bool, error) {
			return CanReadInDB(conn, a)
		}))
	}

	require.True(t, stored(public), "unknown space")

	for _, private := range []bool{false, true} {
		profile, err := NewProfile(alice, "Alice", "", "", ProfileSettings{Private: private}, clock.MustNow())
		require.NoError(t, err)
		require.NoError(t, idx.Place(t.Context(), Send{Area: public, Origin: OriginLocal}, []blocks.Block{profile}))

		require.True(t, stored(public), "private: %v", private)
		require.True(t, must.Do2(idx.IsOpen(t.Context(), public)), "private: %v", private)
		require.Equal(t, !private, stored(closed), "the Profile must decide the default area")
		require.Equal(t, !private, must.Do2(idx.IsOpen(t.Context(), closed)))
	}
}

// The newest Profile that names a siteUrl names the space's site, whatever
// order Profiles arrive in. Until a Profile names one, only a public space
// falls back to its home document's siteUrl: a private space's home document
// is closed, so invitees couldn't see it.
func TestSiteURLComesFromProfiles(t *testing.T) {
	ctx := t.Context()
	clock := cclock.New()

	setup := func(t *testing.T, name string) (*Index, *coretest.Tester) {
		alice := coretest.NewTester(name)
		idx, err := OpenIndex(ctx, storage.MakeTestDB(t), zap.NewNop())
		require.NoError(t, err)

		change, err := NewChange(alice.Account, cid.Undef, nil, 0, ChangeBody{
			Ops: []OpMap{NewOpSetAttributes("", []KeyValue{{Key: []string{"siteUrl"}, Value: "https://home.example"}})},
		}, clock.MustNow())
		require.NoError(t, err)
		ref, err := NewRef(alice.Account, 0, change.CID, alice.Account.Principal(), "", []cid.Cid{change.CID}, clock.MustNow(), VisibilityDefault)
		require.NoError(t, err)
		require.NoError(t, idx.Place(ctx, Send{Area: Area{Space: alice.Account.Principal(), Kind: AreaDefault}, Origin: OriginLocal}, []blocks.Block{change, ref}))
		return idx, &alice
	}

	place := func(t *testing.T, idx *Index, alice *coretest.Tester, profile Encoded[*Profile]) {
		require.NoError(t, idx.Place(ctx, Send{Area: Area{Space: alice.Account.Principal(), Kind: AreaPublic}, Origin: OriginLocal}, []blocks.Block{profile}))
	}

	serverReads := func(t *testing.T, idx *Index, alice *coretest.Tester, host string) bool {
		return must.Do2(idx.CanRead(ctx, Area{Space: alice.Account.Principal(), Kind: AreaPrivate}, DomainNode(host)))
	}

	t.Run("public", func(t *testing.T) {
		idx, alice := setup(t, "alice")
		space := alice.Account.Principal()
		require.Equal(t, "https://home.example", must.Do2(idx.GetSiteURL(ctx, space)), "a legacy public space falls back to its home document")
		require.True(t, serverReads(t, idx, alice, "home.example"))

		older := must.Do2(NewProfile(alice.Account, "Alice", "", "", ProfileSettings{SiteURL: "https://old.example"}, clock.MustNow()))
		newer := must.Do2(NewProfile(alice.Account, "Alice", "", "", ProfileSettings{SiteURL: "https://profile.example"}, clock.MustNow()))
		renamed := must.Do2(NewProfile(alice.Account, "Alice B", "", "", ProfileSettings{}, clock.MustNow()))

		// The newer Profile arrives before the older one.
		place(t, idx, alice, newer)
		require.Equal(t, "https://profile.example", must.Do2(idx.GetSiteURL(ctx, space)), "a Profile overrides the home document")
		place(t, idx, alice, older)
		require.Equal(t, "https://profile.example", must.Do2(idx.GetSiteURL(ctx, space)), "an older Profile doesn't win")
		place(t, idx, alice, renamed)
		require.Equal(t, "https://profile.example", must.Do2(idx.GetSiteURL(ctx, space)), "a Profile without siteUrl leaves the site alone")
		require.True(t, serverReads(t, idx, alice, "profile.example"))
		require.False(t, serverReads(t, idx, alice, "old.example"))
	})

	t.Run("private", func(t *testing.T) {
		idx, alice := setup(t, "bob")
		space := alice.Account.Principal()
		place(t, idx, alice, must.Do2(NewProfile(alice.Account, "Bob", "", "", ProfileSettings{Private: true}, clock.MustNow())))
		require.Equal(t, "", must.Do2(idx.GetSiteURL(ctx, space)), "a private space never falls back to its closed home document")
		require.False(t, serverReads(t, idx, alice, "home.example"), "the legacy home server no longer reads the private area")

		place(t, idx, alice, must.Do2(NewProfile(alice.Account, "Bob", "", "", ProfileSettings{SiteURL: "https://bob.example"}, clock.MustNow())))
		require.Equal(t, "https://bob.example", must.Do2(idx.GetSiteURL(ctx, space)))
		require.True(t, serverReads(t, idx, alice, "bob.example"))
	})
}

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
