package syncing

import (
	"testing"

	"seed/backend/blob"
	"seed/backend/core"
	"seed/backend/core/coretest"
	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/storage"
	"seed/backend/util/cclock"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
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

func (f authorityFixture) list(t *testing.T, a blob.Area, filters []*p2p.Filter) []cid.Cid {
	t.Helper()
	var out []cid.Cid

	require.NoError(t, f.db.WithTx(t.Context(), func(conn *sqlite.Conn) error {
		var err error

		out, err = ListAreaBlobs(conn, a, filters)
		return err
	}))
	return out
}

// An area's sync set carries the authority its claims need: the writer
// Capability live in the area, the chain of agent Capabilities from other
// spaces that lets the signer sign, and the signers' Profiles, but nothing
// private from those spaces.
func TestAreaSetCarriesAuthority(t *testing.T) {
	t.Parallel()
	f := newAuthorityFixture(t)
	area := blob.Area{Space: f.owner.Principal(), Kind: blob.AreaDefault}

	for _, tc := range []struct {
		name    string
		filters []*p2p.Filter
	}{
		{"whole area", nil},
		{"exact child", []*p2p.Filter{{Resource: string(f.child)}}},
		{"recursive child", []*p2p.Filter{{Resource: string(f.child), Recursive: true}}},
		{"typed exact", []*p2p.Filter{{Resource: string(f.child), Types: []string{"Ref"}}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := f.list(t, area, tc.filters)
			require.Contains(t, got, f.doc[1].Cid(), "the document's Ref is in the set")

			if tc.filters == nil || len(tc.filters[0].Types) == 0 {
				require.Contains(t, got, f.profile.Cid(), "the Profile of a signer in the chain comes along")
			}
			for _, c := range f.caps {
				require.Contains(t, got, c.Cid(), "the writer grant and both agent hops must come along")
			}

			for _, b := range f.private {
				require.NotContains(t, got, b.Cid(), "authority must not bring in private documents")
			}
		})
	}
}

// A comment signed by a session key syncs with the agent Capability that lets
// it sign, even when the sync asks only for Comments.
func TestCommentOnlySetIncludesDelegationProof(t *testing.T) {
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
	// Bob's session key comments on Alice's document on behalf of Bob.
	comment, err := blob.NewComment(bob.Device, "", bob.Account.Principal(), alice.Principal(), "/doc", []cid.Cid{change.CID}, cid.Undef, cid.Undef,
		[]blob.CommentBlock{{Block: blob.Block{Type: "paragraph", Text: "hi"}}}, blob.VisibilityDefault, clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, idx.PutMany(t.Context(), []blocks.Block{change, ref, agent, comment}))

	var got []cid.Cid

	require.NoError(t, db.WithTx(t.Context(), func(conn *sqlite.Conn) error {
		got, err = ListAreaBlobs(conn, blob.Area{Space: alice.Principal(), Kind: blob.AreaDefault}, []*p2p.Filter{{
			Resource: "hm://" + alice.Principal().String() + "/doc",
			Types:    []string{"Comment"},
		}})
		return err
	}))

	require.Contains(t, got, comment.Cid())
	require.Contains(t, got, agent.Cid(), "a receiver can't index the delegated comment without its AGENT capability")
	require.NotContains(t, got, ref.Cid(), "the type filter still applies to everything else")

	// A filter can name the comment by its ID, which no document has, even an
	// ID under another account than the space whose area holds it.
	tsid, err := sqlitex.QueryOnePool[string](t.Context(), db, "SELECT tsid FROM comments_live")
	require.NoError(t, err)
	require.NoError(t, db.WithTx(t.Context(), func(conn *sqlite.Conn) error {
		got, err = ListAreaBlobs(conn, blob.Area{Space: alice.Principal(), Kind: blob.AreaDefault}, []*p2p.Filter{{
			Resource: "hm://" + bob.Account.Principal().String() + "/" + tsid,
		}})
		return err
	}))
	require.Contains(t, got, comment.Cid())
	require.Contains(t, got, agent.Cid())
	require.Contains(t, got, ref.Cid(), "the document it's on comes along, since applying the comment needs it")
}

// A space's public area syncs with the Contacts other accounts made about it,
// including those a session key signed, with what lets that key sign, and
// with the Profiles of the accounts behind them.
func TestPublicSetIncludesFollowers(t *testing.T) {
	t.Parallel()

	db := storage.MakeTestDB(t)
	idx, err := blob.OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)
	idx.PlaceOnPutForTests()
	clock := cclock.New()
	alice := coretest.NewTester("alice").Account
	bob := coretest.NewTester("bob")

	aliceProfile, err := blob.NewProfile(alice, "Alice", "", "", blob.ProfileSettings{}, clock.MustNow())
	require.NoError(t, err)
	bobProfile, err := blob.NewProfile(bob.Account, "Bob", "", "", blob.ProfileSettings{}, clock.MustNow())
	require.NoError(t, err)
	agent, err := blob.NewCapability(bob.Account, bob.Device.Principal(), bob.Account.Principal(), "", blob.RoleAgent, "", clock.MustNow())
	require.NoError(t, err)
	contact, err := blob.NewContact(bob.Device, "", bob.Account.Principal(), alice.Principal(), "Alice", nil, clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, idx.PutMany(t.Context(), []blocks.Block{aliceProfile, bobProfile, agent, contact}))

	list := func(kind blob.AreaKind) []cid.Cid {
		var got []cid.Cid

		require.NoError(t, db.WithTx(t.Context(), func(conn *sqlite.Conn) error {
			got, err = ListAreaBlobs(conn, blob.Area{Space: alice.Principal(), Kind: kind}, nil)
			return err
		}))
		return got
	}

	public := list(blob.AreaPublic)
	for _, b := range []blocks.Block{aliceProfile, contact, agent, bobProfile} {
		require.Contains(t, public, b.Cid())
	}

	require.NotContains(t, list(blob.AreaDefault), contact.Cid(), "followers come with the public area only")
}
