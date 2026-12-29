package blob

import (
	"bytes"
	"crypto/rand"
	"seed/backend/core/coretest"
	"seed/backend/storage"
	"seed/backend/util/sqlite/sqlitex"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

func newStoredInvite(t *testing.T, spaceName string) (linkKey []byte, inv StoredInvite, st InviteStatement) {
	t.Helper()

	space := coretest.NewTester(spaceName).Account
	secret, key, err := NewInviteKey()
	require.NoError(t, err)

	st, err = NewInviteStatement(space, key.Principal())
	require.NoError(t, err)

	linkKey = make([]byte, InviteLinkKeySize)
	_, err = rand.Read(linkKey)
	require.NoError(t, err)

	inv.Statement, err = st.Encode()
	require.NoError(t, err)
	inv.EncryptedKey, err = SealInviteKey(linkKey, secret)
	require.NoError(t, err)

	return linkKey, inv, st
}

func newInviteIndex(t *testing.T) *Index {
	t.Helper()

	idx, err := OpenIndex(t.Context(), storage.MakeTestDB(t), zap.NewNop())
	require.NoError(t, err)

	return idx
}

// What the owner stores comes back to the first to redeem the link, whose
// link key opens the invite key the statement names. Nobody gets it twice.
func TestInviteRedeemedOnce(t *testing.T) {
	idx := newInviteIndex(t)
	linkKey, inv, st := newStoredInvite(t, "alice")
	now := time.Now()

	id, expire, err := idx.storeInviteAt(t.Context(), now, inv, 0)
	require.NoError(t, err)
	require.Equal(t, InviteID(st.InviteKey), id)
	require.Regexp(t, inviteIDFormat, id)
	require.Equal(t, now.Add(InviteDefaultTTL).Unix(), expire.Unix())

	got, err := idx.redeemInviteAt(t.Context(), now, id)
	require.NoError(t, err)
	require.Equal(t, inv, got)

	key, err := OpenInviteKey(linkKey, got.EncryptedKey)
	require.NoError(t, err)
	require.True(t, key.Principal().Equal(st.InviteKey))

	wrong := bytes.Repeat([]byte{1}, InviteLinkKeySize)
	_, err = OpenInviteKey(wrong, got.EncryptedKey)
	require.Error(t, err, "another link key opens nothing")

	_, err = idx.redeemInviteAt(t.Context(), now, id)
	require.ErrorIs(t, err, ErrInviteNotFound)

	_, err = idx.redeemInviteAt(t.Context(), now, "not an id")
	require.ErrorIs(t, err, ErrInviteNotFound)
}

// Looking an invite up tells its space and when it expires, as often as asked,
// and the link still works afterwards. A redeemed or expired invite is not
// found, like one that never was.
func TestInviteLookupLeavesItWaiting(t *testing.T) {
	idx := newInviteIndex(t)
	_, inv, st := newStoredInvite(t, "alice")
	now := time.Now()

	id, expire, err := idx.storeInviteAt(t.Context(), now, inv, time.Hour)
	require.NoError(t, err)

	for range 2 {
		info, err := idx.lookupInviteAt(t.Context(), now, id)
		require.NoError(t, err)
		require.True(t, info.Space.Equal(st.Space))
		require.Equal(t, expire.Unix(), info.ExpireTime.Unix())
	}

	_, err = idx.lookupInviteAt(t.Context(), now.Add(time.Hour), id)
	require.ErrorIs(t, err, ErrInviteNotFound, "an expired invite is not found")

	_, err = idx.lookupInviteAt(t.Context(), now, "not an id")
	require.ErrorIs(t, err, ErrInviteNotFound)

	_, err = idx.redeemInviteAt(t.Context(), now, id)
	require.NoError(t, err, "looking it up didn't use it")

	_, err = idx.lookupInviteAt(t.Context(), now, id)
	require.ErrorIs(t, err, ErrInviteNotFound, "a redeemed invite is not found")
}

// However many callers redeem a link at once, one of them gets the invite.
func TestInviteRedeemedOnceUnderRace(t *testing.T) {
	idx := newInviteIndex(t)
	_, inv, _ := newStoredInvite(t, "alice")

	id, _, err := idx.StoreInvite(t.Context(), inv, 0)
	require.NoError(t, err)

	var (
		wg   sync.WaitGroup
		mu   sync.Mutex
		wins int
	)

	for range 16 {
		wg.Go(func() {
			if _, err := idx.RedeemInvite(t.Context(), id); err == nil {
				mu.Lock()
				wins++
				mu.Unlock()
			}
		})
	}

	wg.Wait()
	require.Equal(t, 1, wins)
}

func TestInviteExpires(t *testing.T) {
	idx := newInviteIndex(t)
	_, inv, _ := newStoredInvite(t, "alice")
	now := time.Now()

	id, expire, err := idx.storeInviteAt(t.Context(), now, inv, time.Hour)
	require.NoError(t, err)
	require.Equal(t, now.Add(time.Hour).Unix(), expire.Unix())

	_, err = idx.redeemInviteAt(t.Context(), now.Add(time.Hour), id)
	require.ErrorIs(t, err, ErrInviteNotFound, "an invite doesn't work from its expiry on")

	_, err = idx.redeemInviteAt(t.Context(), now, id)
	require.ErrorIs(t, err, ErrInviteNotFound, "and trying deleted it")

	_, other, _ := newStoredInvite(t, "bob")
	long, expire, err := idx.storeInviteAt(t.Context(), now, other, 365*24*time.Hour)
	require.NoError(t, err)
	require.Equal(t, now.Add(InviteMaxTTL).Unix(), expire.Unix(), "a lifetime over the maximum is the maximum")

	// Storing an invite deletes the expired ones, whoever they belong to.
	_, third, _ := newStoredInvite(t, "carol")
	_, _, err = idx.storeInviteAt(t.Context(), now.Add(InviteMaxTTL), third, 0)
	require.NoError(t, err)

	left, err := sqlitex.QueryOnePool[int](t.Context(), idx.db, "SELECT count(*) FROM invites WHERE id = ?", long)
	require.NoError(t, err)
	require.Zero(t, left)
}

func TestStoreInviteRejects(t *testing.T) {
	idx := newInviteIndex(t)
	_, inv, st := newStoredInvite(t, "alice")
	ctx := t.Context()

	_, _, err := idx.StoreInvite(ctx, inv, -time.Second)
	require.ErrorIs(t, err, ErrBadInvite)

	bad := inv
	bad.EncryptedKey = append(bytes.Clone(inv.EncryptedKey), 0)
	_, _, err = idx.StoreInvite(ctx, bad, 0)
	require.ErrorIs(t, err, ErrBadInvite, "the encrypted key has one size")

	// A statement somebody else signed for the space.
	forged := st
	forged.Space = coretest.NewTester("bob").Account.Principal()
	bad = inv
	bad.Statement, err = forged.Encode()
	require.NoError(t, err)
	_, _, err = idx.StoreInvite(ctx, bad, 0)
	require.ErrorIs(t, err, ErrBadInvite)

	_, _, err = idx.StoreInvite(ctx, inv, 0)
	require.NoError(t, err)

	_, _, err = idx.StoreInvite(ctx, inv, 0)
	require.ErrorIs(t, err, ErrInviteExists, "an invite key has one invite waiting")
}

// A space has a bounded number of invites waiting, and redeeming one makes
// room. Another space's invites don't count.
func TestInvitesPerSpaceAreBounded(t *testing.T) {
	old := maxInvitesPerSpace
	maxInvitesPerSpace = 2
	t.Cleanup(func() { maxInvitesPerSpace = old })

	idx := newInviteIndex(t)
	ctx := t.Context()

	var first string

	for range 2 {
		_, inv, _ := newStoredInvite(t, "alice")
		id, _, err := idx.StoreInvite(ctx, inv, 0)
		require.NoError(t, err)
		first = id
	}

	_, third, _ := newStoredInvite(t, "alice")
	_, _, err := idx.StoreInvite(ctx, third, 0)
	require.ErrorIs(t, err, ErrTooManyInvites)

	_, bobs, _ := newStoredInvite(t, "bob")
	_, _, err = idx.StoreInvite(ctx, bobs, 0)
	require.NoError(t, err)

	_, err = idx.RedeemInvite(ctx, first)
	require.NoError(t, err)

	_, _, err = idx.StoreInvite(ctx, third, 0)
	require.NoError(t, err)
}

func TestInviteURLRoundTrip(t *testing.T) {
	linkKey := bytes.Repeat([]byte{7}, InviteLinkKeySize)
	id := InviteID(coretest.NewTester("alice").Account.Principal())

	link := InviteURL("https://example.com", id, linkKey)
	require.Equal(t, "https://example.com/hm/invite/"+id+"#BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc", link)

	site, gotID, gotKey, err := ParseInviteURL(link)
	require.NoError(t, err)
	require.Equal(t, "https://example.com", site)
	require.Equal(t, id, gotID)
	require.Equal(t, linkKey, gotKey)

	site, _, _, err = ParseInviteURL(InviteURL("http://127.0.0.1:8080", id, linkKey))
	require.NoError(t, err)
	require.Equal(t, "http://127.0.0.1:8080", site)

	for name, bad := range map[string]string{
		"no key":       "https://example.com/hm/invite/" + id,
		"short key":    "https://example.com/hm/invite/" + id + "#BwcH",
		"another path": "https://example.com/docs/" + id + "#BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
		"a path below": link[:len("https://example.com/hm/invite/"+id)] + "/x#BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
		"a query":      "https://example.com/hm/invite/" + id + "?a=1#BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
		"not http":     "ftp://example.com/hm/invite/" + id + "#BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
		"credentials":  "https://user:pass@example.com/hm/invite/" + id + "#BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
		"not a link":   "hello",
	} {
		_, _, _, err := ParseInviteURL(bad)
		require.Error(t, err, name)
	}
}
