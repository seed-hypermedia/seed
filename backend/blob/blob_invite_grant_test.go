package blob

import (
	"crypto/rand"
	"seed/backend/core"
	"seed/backend/core/coretest"
	"seed/backend/storage"
	"seed/backend/util/cclock"
	"seed/backend/util/must"
	"testing"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
	"github.com/multiformats/go-multicodec"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

func newInviteKey(t *testing.T) *core.KeyPair {
	t.Helper()

	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)

	return kp
}

// An account that takes an invite is a writer and a private member of the
// space, with no Capability from the space, and what it wrote before the grant
// arrived applies once it does.
func TestInviteGrantMakesWriterAndPrivateMember(t *testing.T) {
	alice := coretest.NewTester("alice").Account
	bob := coretest.NewTester("bob").Account
	invite := newInviteKey(t)

	db := storage.MakeTestDB(t)
	idx, err := OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)
	idx.PlaceOnPutForTests()

	clock := cclock.New()

	change, err := NewChange(bob, cid.Undef, nil, 0, ChangeBody{
		Ops: []OpMap{must.Do2(NewOpSetKey("name", "Hello"))},
	}, clock.MustNow())
	require.NoError(t, err)

	ref, err := NewRef(bob, 0, change.CID, alice.Principal(), "", []cid.Cid{change.CID}, clock.MustNow(), VisibilityDefault)
	require.NoError(t, err)

	require.NoError(t, idx.PutMany(t.Context(), []blocks.Block{change, ref}))
	require.Equal(t, 1, countStashedBlobs(t, db), "Bob's Ref waits: he's no writer yet")

	st, err := NewInviteStatement(alice, invite.Principal())
	require.NoError(t, err)

	grant, err := NewInviteGrant(bob, invite, st, bob.Principal(), clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, idx.Put(t.Context(), grant))

	require.Equal(t, 0, countStashedBlobs(t, db), "the grant lets Bob's Ref apply")

	writer, err := idx.IsValidWriter(t.Context(), alice.Principal(), "/any/path", bob.Principal())
	require.NoError(t, err)
	require.True(t, writer, "the grant covers the whole space")

	member, err := idx.IsPrivateMember(t.Context(), alice.Principal(), bob.Principal())
	require.NoError(t, err)
	require.True(t, member)

	member, err = idx.IsPrivateMember(t.Context(), alice.Principal(), invite.Principal())
	require.NoError(t, err)
	require.False(t, member, "the invite key itself gets nothing")

	rule, err := claimRuleFor(grant.CID, grant.Data)
	require.NoError(t, err)
	require.Equal(t, Area{Space: alice.Principal(), Kind: AreaDefault}, rule.home)
	require.Equal(t, []Area{{Space: bob.Principal(), Kind: AreaPrivate}}, rule.also)
}

// A grant only counts when all three signatures do. Each case re-signs the
// outer blob after tampering, so only the inner checks can reject it.
func TestInviteGrantRejectsBadSignatures(t *testing.T) {
	alice := coretest.NewTester("alice").Account
	bob := coretest.NewTester("bob").Account
	carol := coretest.NewTester("carol").Account
	invite := newInviteKey(t)
	clock := cclock.New()

	st, err := NewInviteStatement(alice, invite.Principal())
	require.NoError(t, err)

	_, err = NewInviteGrant(bob, newInviteKey(t), st, bob.Principal(), clock.MustNow())
	require.Error(t, err, "another key can't take the invite")

	good, err := NewInviteGrant(bob, invite, st, bob.Principal(), clock.MustNow())
	require.NoError(t, err)

	tests := []struct {
		name   string
		tamper func(g *InviteGrant)
	}{
		{"another delegate", func(g *InviteGrant) { g.Delegate = carol.Principal() }},
		{"another space", func(g *InviteGrant) { g.Space = carol.Principal() }},
		{"another invite key", func(g *InviteGrant) { g.InviteKey = newInviteKey(t).Principal() }},
		{"another role", func(g *InviteGrant) { g.Role = RoleAgent }},
		{"space signature from the invite key", func(g *InviteGrant) {
			sig, err := invite.Sign(must.Do2(cbornode.DumpObject(g.Statement().payload())))
			require.NoError(t, err)
			g.SpaceSig = sig
		}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			g := *good.Decoded
			tt.tamper(&g)
			g.Sig = nil
			require.NoError(t, Sign(bob, &g, &g.BaseBlob.Sig))

			eb, err := encodeBlob(&g)
			require.NoError(t, err)

			db := storage.MakeTestDB(t)
			idx, err := OpenIndex(t.Context(), db, zap.NewNop())
			require.NoError(t, err)
			idx.PlaceOnPutForTests()

			require.Error(t, idx.Put(t.Context(), eb))

			member, err := idx.IsPrivateMember(t.Context(), alice.Principal(), g.Delegate)
			require.NoError(t, err)
			require.False(t, member)
		})
	}
}

// On the web the account key stays in the vault, so a session key signs the
// grant for the account. The grant waits until the Capability that lets that
// key act for the account arrives, and a key with no such Capability can't
// take an invite for somebody else.
func TestInviteGrantSignedBySessionKey(t *testing.T) {
	alice := coretest.NewTester("alice").Account
	bob := coretest.NewTester("bob").Account
	session := newInviteKey(t)
	invite := newInviteKey(t)

	db := storage.MakeTestDB(t)
	idx, err := OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)
	idx.PlaceOnPutForTests()

	clock := cclock.New()

	st, err := NewInviteStatement(alice, invite.Principal())
	require.NoError(t, err)

	grant, err := NewInviteGrant(session, invite, st, bob.Principal(), clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, idx.Put(t.Context(), grant))

	member, err := idx.IsPrivateMember(t.Context(), alice.Principal(), bob.Principal())
	require.NoError(t, err)
	require.False(t, member, "nothing says the session key acts for Bob")
	require.Equal(t, 1, countStashedBlobs(t, db))

	agent, err := NewCapability(bob, session.Principal(), bob.Principal(), "", RoleAgent, "", clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, idx.Put(t.Context(), agent))

	require.Equal(t, 0, countStashedBlobs(t, db))

	member, err = idx.IsPrivateMember(t.Context(), alice.Principal(), bob.Principal())
	require.NoError(t, err)
	require.True(t, member, "the account is the member")

	member, err = idx.IsPrivateMember(t.Context(), alice.Principal(), session.Principal())
	require.NoError(t, err)
	require.False(t, member, "not the session key")

	writer, err := idx.IsValidWriter(t.Context(), alice.Principal(), "", session.Principal())
	require.NoError(t, err)
	require.True(t, writer, "the session key writes through the account")

	// Membership belongs to the delegate's own key. A session key writes for
	// the account, but reads a closed area only with a grant of its own, as
	// with a Capability. The space is private from its Profile on, and the
	// grant came first, as it may.
	profile, err := NewProfile(alice, "Alice", "", "", ProfileSettings{Private: true}, clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, idx.Put(t.Context(), profile))

	area := Area{Space: alice.Principal(), Kind: AreaDefault}
	for name, want := range map[string]struct {
		key  core.Principal
		read bool
	}{
		"the member":         {bob.Principal(), true},
		"its session key":    {session.Principal(), false},
		"a key nobody named": {coretest.NewTester("carol").Account.Principal(), false},
	} {
		got, err := idx.CanRead(t.Context(), area, KeyNode(want.key))
		require.NoError(t, err)
		require.Equal(t, want.read, got, name)
	}

	open, err := idx.IsOpen(t.Context(), area)
	require.NoError(t, err)
	require.False(t, open)
}

// The statement travels to the space's server and back, so it must survive
// encoding and still reject a changed field.
func TestInviteStatementRoundTrip(t *testing.T) {
	alice := coretest.NewTester("alice").Account
	invite := newInviteKey(t)

	st, err := NewInviteStatement(alice, invite.Principal())
	require.NoError(t, err)

	data, err := st.Encode()
	require.NoError(t, err)

	got, err := DecodeInviteStatement(data)
	require.NoError(t, err)
	require.Equal(t, st, got)

	st.InviteKey = newInviteKey(t).Principal()
	data, err = st.Encode()
	require.NoError(t, err)

	_, err = DecodeInviteStatement(data)
	require.Error(t, err)
}

func TestIdentityBlobsIncludeGrants(t *testing.T) {
	alice := coretest.NewTester("alice").Account
	bob := coretest.NewTester("bob").Account
	invite := newInviteKey(t)
	clock := cclock.New()

	st, err := NewInviteStatement(alice, invite.Principal())
	require.NoError(t, err)

	grant, err := NewInviteGrant(bob, invite, st, bob.Principal(), clock.MustNow())
	require.NoError(t, err)

	capability, err := NewCapability(alice, bob.Principal(), alice.Principal(), "", RoleWriter, "", clock.MustNow())
	require.NoError(t, err)

	change, err := NewChange(bob, cid.Undef, nil, 0, ChangeBody{}, clock.MustNow())
	require.NoError(t, err)

	for _, tt := range []struct {
		blk  blocks.Block
		want bool
	}{{grant, true}, {capability, true}, {change, false}} {
		require.Equal(t, tt.want, isIdentityBlob(multicodec.Code(tt.blk.Cid().Prefix().Codec), tt.blk.RawData()))
	}
}
