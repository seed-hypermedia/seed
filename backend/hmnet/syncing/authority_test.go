package syncing

import (
	"testing"

	"seed/backend/blob"
	"seed/backend/core"
	"seed/backend/core/coretest"
	"seed/backend/storage"
	"seed/backend/util/cclock"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

type authorityFixture struct {
	db      *sqlitex.Pool
	idx     *blob.Index
	owner   *core.KeyPair
	clock   *cclock.Clock
	child   blob.IRI
	caps    []blocks.Block
	doc     []blocks.Block
	private []blocks.Block
	profile blocks.Block
}

// newAuthorityFixture sets up Alice's space with /parent/child written by
// David, who signs for Carol, who signs for Bob, who may write /parent.
func newAuthorityFixture(t *testing.T) authorityFixture {
	t.Helper()
	f := authorityFixture{
		db:    storage.MakeTestDB(t),
		owner: coretest.NewTester("alice").Account,
		clock: cclock.New(),
	}
	var err error

	f.idx, err = blob.OpenIndex(t.Context(), f.db, zap.NewNop())
	require.NoError(t, err)

	f.idx.PlaceOnPutForTests()
	f.child = blob.IRI("hm://" + f.owner.Principal().String() + "/parent/child")
	bob := coretest.NewTester("bob").Account
	carol := coretest.NewTester("carol").Account
	david := coretest.NewTester("david").Account
	for _, grant := range []struct {
		issuer   *core.KeyPair
		delegate core.Principal
		path     string
		role     blob.Role
	}{
		{f.owner, bob.Principal(), "/parent", blob.RoleWriter},
		{bob, carol.Principal(), "", blob.RoleAgent},
		{carol, david.Principal(), "", blob.RoleAgent},
	} {
		capability, err := blob.NewCapability(grant.issuer, grant.delegate, grant.issuer.Principal(), grant.path, grant.role, "", f.clock.MustNow())
		require.NoError(t, err)
		f.caps = append(f.caps, capability)
	}

	require.NoError(t, f.idx.PutMany(t.Context(), f.caps))

	change, err := blob.NewChange(david, cid.Undef, nil, 0, blob.ChangeBody{}, f.clock.MustNow())
	require.NoError(t, err)
	ref, err := blob.NewRef(david, 0, change.CID, f.owner.Principal(), "/parent/child", []cid.Cid{change.CID}, f.clock.MustNow(), blob.VisibilityDefault)
	require.NoError(t, err)
	f.doc = []blocks.Block{change, ref}
	require.NoError(t, f.idx.PutMany(t.Context(), f.doc))

	privChange, err := blob.NewChange(bob, cid.Undef, nil, 0, blob.ChangeBody{}, f.clock.MustNow())
	require.NoError(t, err)
	privRef, err := blob.NewRef(bob, 0, privChange.CID, bob.Principal(), "/private", []cid.Cid{privChange.CID}, f.clock.MustNow(), blob.VisibilityPrivate)
	require.NoError(t, err)
	profile, err := blob.NewProfile(carol, "Carol", "", "", blob.ProfileSettings{}, f.clock.MustNow())
	require.NoError(t, err)
	f.private = []blocks.Block{privChange, privRef}
	f.profile = profile
	require.NoError(t, f.idx.PutMany(t.Context(), append(f.private, profile)))

	return f
}

// indexCIDs lists the blobs an index of an area holds on this node, the same
// keys a peer reconciles for it.
func indexCIDs(t *testing.T, db *sqlitex.Pool, a blob.Area, name, param string) []cid.Cid {
	t.Helper()

	var out []cid.Cid

	require.NoError(t, db.WithSave(t.Context(), func(conn *sqlite.Conn) error {
		id, err := areaID(conn, a)
		if err != nil {
			return err
		}

		key := blob.SyncIndexKey(name, param)

		segs, err := rangeSegments(conn, id, key, prefixEnd(key))
		if err != nil {
			return err
		}

		for _, seg := range segs {
			items, err := segmentItems(conn, seg, 0)
			if err != nil {
				return err
			}

			for _, it := range items {
				c, err := tailCID(it.tail)
				if err != nil {
					return err
				}

				out = append(out, c)
			}
		}

		return nil
	}))

	return out
}

// A document's index holds its Ref and Changes, the identity index of the
// area holds the writer Capability, and each agent Capability sits in the
// identity index of both its issuer's and its delegate's public areas, so a
// requester that meets an unknown signer finds what lets it sign. Nothing
// private leaks into those indexes.
func TestIndexesCarryAuthority(t *testing.T) {
	t.Parallel()
	f := newAuthorityFixture(t)
	alice := f.owner.Principal()
	defaultArea := blob.Area{Space: alice, Kind: blob.AreaDefault}

	doc := indexCIDs(t, f.db, defaultArea, blob.IndexDoc, "/parent/child")
	require.ElementsMatch(t, []cid.Cid{f.doc[0].Cid(), f.doc[1].Cid()}, doc, "the document's index holds its Ref and Change")

	require.Contains(t, indexCIDs(t, f.db, defaultArea, blob.IndexID, ""), f.caps[0].Cid(), "the writer Capability is filed in the area it applies in")

	for _, c := range f.caps[1:] {
		v := &blob.Capability{}
		require.NoError(t, cbornode.DecodeInto(c.RawData(), v))

		issuer := indexCIDs(t, f.db, blob.Area{Space: v.Space(), Kind: blob.AreaPublic}, blob.IndexID, "")
		require.Contains(t, issuer, c.Cid(), "an agent Capability is filed in its issuer's public area")

		delegate := indexCIDs(t, f.db, blob.Area{Space: v.Delegate, Kind: blob.AreaPublic}, blob.IndexID, "")
		require.Contains(t, delegate, c.Cid(), "and in its delegate's public area")
	}

	carol := indexCIDs(t, f.db, blob.Area{Space: coretest.NewTester("carol").Account.Principal(), Kind: blob.AreaPublic}, blob.IndexID, "")
	require.Contains(t, carol, f.profile.Cid(), "a Profile is filed in its account's public area")

	for _, kind := range syncAreaKinds {
		for _, name := range []string{blob.IndexID, blob.IndexDoc} {
			for _, b := range f.private {
				require.NotContains(t, indexCIDs(t, f.db, blob.Area{Space: alice, Kind: kind}, name, "/private"), b.Cid())
				require.NotContains(t, indexCIDs(t, f.db, blob.Area{Space: alice, Kind: kind}, name, ""), b.Cid())
			}
		}
	}
}

func TestAgentWritesRequireOpenArea(t *testing.T) {
	for _, tc := range []struct {
		name    string
		profile bool
		private bool
	}{
		{name: "legacy"},
		{name: "public", profile: true},
		{name: "private", profile: true, private: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			db := storage.MakeTestDB(t)
			idx, err := blob.OpenIndex(ctx, db, zap.NewNop())
			require.NoError(t, err)
			clock := cclock.New()
			alice := coretest.NewTester("alice")
			space := alice.Account.Principal()
			grant, err := blob.NewCapability(alice.Account, alice.Device.Principal(), space, "", blob.RoleAgent, "", clock.MustNow())
			require.NoError(t, err)
			change, err := blob.NewChange(alice.Device, cid.Undef, nil, 0, blob.ChangeBody{}, clock.MustNow())
			require.NoError(t, err)
			ref, err := blob.NewRef(alice.Device, 0, change.CID, space, "/doc", []cid.Cid{change.CID}, clock.MustNow(), blob.VisibilityDefault)
			require.NoError(t, err)
			comment, err := blob.NewComment(alice.Device, "", space, space, "/doc", []cid.Cid{change.CID}, cid.Undef, cid.Undef,
				[]blob.CommentBlock{{Block: blob.Block{Type: "paragraph", Text: "hi"}}}, blob.VisibilityDefault, clock.MustNow())
			require.NoError(t, err)

			batch := []blocks.Block{grant, change, ref, comment}
			if tc.profile {
				// Force the Profile into a later transaction if the send is
				// chunked before identities are ordered.
				for len(batch) < 100 {
					batch = append(batch, change)
				}

				profile, err := blob.NewProfile(alice.Account, "Alice", "", "", blob.ProfileSettings{Private: tc.private}, clock.MustNow())
				require.NoError(t, err)
				batch = append(batch, profile)
			}

			require.NoError(t, idx.PlaceLocal(ctx, batch...))
			area := blob.Area{Space: space, Kind: blob.AreaDefault}
			check := func() {
				t.Helper()
				docs := indexCIDs(t, db, area, blob.IndexDoc, "/doc")

				comments := indexCIDs(t, db, area, blob.IndexComment, "/doc")
				if tc.private {
					require.Empty(t, docs)
					require.Empty(t, comments)
				} else {
					require.Contains(t, docs, ref.CID)
					require.Contains(t, comments, comment.CID)
				}
			}
			check()
			require.NoError(t, idx.Reindex(ctx))
			check()
		})
	}
}

// A comment is filed under the document it's on, in that document's space,
// even when another account's session key signed it.
func TestCommentIndexedUnderTarget(t *testing.T) {
	t.Parallel()

	db := storage.MakeTestDB(t)
	idx, err := blob.OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)
	idx.PlaceOnPutForTests()
	clock := cclock.New()
	alice := coretest.NewTester("alice").Account
	bob := coretest.NewTester("bob")

	change, err := blob.NewChange(alice, cid.Undef, nil, 0, blob.ChangeBody{}, clock.MustNow())
	require.NoError(t, err)
	ref, err := blob.NewRef(alice, 0, change.CID, alice.Principal(), "/doc", []cid.Cid{change.CID}, clock.MustNow(), blob.VisibilityDefault)
	require.NoError(t, err)
	agent, err := blob.NewCapability(bob.Account, bob.Device.Principal(), bob.Account.Principal(), "", blob.RoleAgent, "", clock.MustNow())
	require.NoError(t, err)
	comment, err := blob.NewComment(bob.Device, "", bob.Account.Principal(), alice.Principal(), "/doc", []cid.Cid{change.CID}, cid.Undef, cid.Undef,
		[]blob.CommentBlock{{Block: blob.Block{Type: "paragraph", Text: "hi"}}}, blob.VisibilityDefault, clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, idx.PutMany(t.Context(), []blocks.Block{change, ref, agent, comment}))

	area := blob.Area{Space: alice.Principal(), Kind: blob.AreaDefault}
	require.Equal(t, []cid.Cid{comment.Cid()}, indexCIDs(t, db, area, blob.IndexComment, "/doc"))
	require.NotContains(t, indexCIDs(t, db, area, blob.IndexDoc, "/doc"), comment.Cid(), "comments have their own index")

	device := blob.Area{Space: bob.Device.Principal(), Kind: blob.AreaPublic}
	require.Contains(t, indexCIDs(t, db, device, blob.IndexID, ""), agent.Cid(), "the session key's public area leads to its account")
}

// A Contact is filed under its author's contacts and its subject's followers.
func TestContactIndexedForBothAccounts(t *testing.T) {
	t.Parallel()

	db := storage.MakeTestDB(t)
	idx, err := blob.OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)
	idx.PlaceOnPutForTests()
	clock := cclock.New()
	alice := coretest.NewTester("alice").Account
	bob := coretest.NewTester("bob")

	agent, err := blob.NewCapability(bob.Account, bob.Device.Principal(), bob.Account.Principal(), "", blob.RoleAgent, "", clock.MustNow())
	require.NoError(t, err)
	contact, err := blob.NewContact(bob.Device, "", bob.Account.Principal(), alice.Principal(), "Alice", nil, clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, idx.PutMany(t.Context(), []blocks.Block{agent, contact}))

	bobPublic := blob.Area{Space: bob.Account.Principal(), Kind: blob.AreaPublic}
	alicePublic := blob.Area{Space: alice.Principal(), Kind: blob.AreaPublic}

	require.Equal(t, []cid.Cid{contact.Cid()}, indexCIDs(t, db, bobPublic, blob.IndexContact, ""))
	require.Equal(t, []cid.Cid{contact.Cid()}, indexCIDs(t, db, alicePublic, blob.IndexFollower, ""))
	require.Empty(t, indexCIDs(t, db, alicePublic, blob.IndexContact, ""), "Alice made no contacts")
	require.Empty(t, indexCIDs(t, db, blob.Area{Space: alice.Principal(), Kind: blob.AreaDefault}, blob.IndexFollower, ""), "followers sit in the public area only")
}

// A writer Capability is filed in its delegate's private area only once
// someone sends it there, so that area's readers, such as the delegate's
// server, don't learn of it from the area it applies in.
func TestWriterCapabilityCopyNeedsASend(t *testing.T) {
	t.Parallel()

	db := storage.MakeTestDB(t)
	idx, err := blob.OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)

	alice := coretest.NewTester("alice").Account
	bob := coretest.NewTester("bob").Account.Principal()

	capability, err := blob.NewCapability(alice, bob, alice.Principal(), "", blob.RoleWriter, "", cclock.New().MustNow())
	require.NoError(t, err)

	home := blob.Area{Space: alice.Principal(), Kind: blob.AreaDefault}
	bobPrivate := blob.Area{Space: bob, Kind: blob.AreaPrivate}

	require.NoError(t, idx.Place(t.Context(), blob.Send{Area: home, Origin: blob.OriginLocal}, []blocks.Block{capability}))
	require.Contains(t, indexCIDs(t, db, home, blob.IndexID, ""), capability.Cid())
	require.NotContains(t, indexCIDs(t, db, bobPrivate, blob.IndexID, ""), capability.Cid(), "nobody sent it to the delegate's private area")

	require.NoError(t, idx.Place(t.Context(), blob.Send{Area: bobPrivate, Origin: blob.OriginLocal}, []blocks.Block{capability}))
	require.Contains(t, indexCIDs(t, db, bobPrivate, blob.IndexID, ""), capability.Cid(), "sent there, it's served there")
}

// An InviteGrant is filed in the area it applies in, in an index of its own:
// a node from before the grants existed keeps one without filing it, so the
// identity index would never converge between that node and a newer one.
func TestInviteGrantHasItsOwnIndex(t *testing.T) {
	t.Parallel()

	db := storage.MakeTestDB(t)
	idx, err := blob.OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)

	alice := coretest.NewTester("alice").Account
	bob := coretest.NewTester("bob").Account
	invite := coretest.NewTester("carol").Account
	clock := cclock.New()

	st, err := blob.NewInviteStatement(alice, invite.Principal())
	require.NoError(t, err)
	grant, err := blob.NewInviteGrant(bob, invite, st, bob.Principal(), clock.MustNow())
	require.NoError(t, err)

	home := blob.Area{Space: alice.Principal(), Kind: blob.AreaDefault}
	require.NoError(t, idx.Place(t.Context(), blob.Send{Area: home, Origin: blob.OriginLocal}, []blocks.Block{grant}))

	require.Equal(t, []cid.Cid{grant.Cid()}, indexCIDs(t, db, home, blob.IndexInvite, ""))
	require.NotContains(t, indexCIDs(t, db, home, blob.IndexID, ""), grant.Cid())

	var asked [][]byte

	for _, r := range identityRanges(home, true) {
		asked = append(asked, r.start)
	}

	require.Contains(t, asked, blob.SyncIndexKey(blob.IndexInvite, ""), "a sync of the area asks for the grants")

	for _, r := range identityRanges(blob.Area{Space: alice.Principal(), Kind: blob.AreaPublic}, true) {
		require.NotEqual(t, blob.SyncIndexKey(blob.IndexInvite, ""), r.start, "grants are never placed in a public area")
	}
}
