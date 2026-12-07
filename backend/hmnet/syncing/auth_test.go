package syncing

import (
	"context"
	"crypto/rand"
	"fmt"
	"testing"

	"seed/backend/blob"
	"seed/backend/core"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/libp2p/go-libp2p/core/host"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/stretchr/testify/require"
)

func TestComputeAuthInfoUsesListKeyPairs(t *testing.T) {
	ctx := context.Background()

	spaceKey, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	space := spaceKey.Principal()

	authorizedKey, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	unauthorizedKey, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)

	store := &fakeAuthKeyStore{
		keyPairs: []core.NamedKeyPair{
			{Name: "authorized", KeyPair: authorizedKey},
			{Name: "unauthorized", KeyPair: unauthorizedKey},
		},
	}
	index := &fakeAuthIndex{
		siteURLs: map[string]string{
			space.String(): "https://site.example",
		},
		addrInfos: map[string]peer.AddrInfo{
			"https://site.example": {ID: peer.ID("peer-1")},
		},
		authorizedSpaces: map[string][]core.Principal{
			authorizedKey.Principal().String(): {space},
		},
	}

	svc := &Service{
		index:    index,
		keyStore: store,
	}

	info := svc.computeAuthInfo(ctx, map[string]entityScope{
		fmt.Sprintf("hm://%s/doc", space.String()): {Recursive: true},
	})

	require.Equal(t, 1, store.listKeyPairsCalls)
	require.Zero(t, store.listKeysCalls)
	require.Zero(t, store.getKeyCalls)
	require.Equal(t, 1, index.getSpacesByAccountCalls)
	require.Len(t, info.peerKeys, 1)
	require.Contains(t, info.peerKeys, peer.ID("peer-1"))
	require.Len(t, info.peerKeys[peer.ID("peer-1")], 1)
	require.Equal(t, authorizedKey.Principal(), info.peerKeys[peer.ID("peer-1")][0].Principal())
	require.Equal(t, peer.ID("peer-1"), info.addrInfos[peer.ID("peer-1")].ID)
}

// TestComputeAuthInfoResolvesHostsWithoutKeys is the property that peer
// selection depends on: knowing WHERE a space lives must not require holding a
// key for it. Public content needs no key, and the host is the authoritative
// source for its own space either way.
//
// This regressed silently once addrInfos started driving peer selection — the
// key checks sat in front of the host resolution, so a node with no keys
// resolved no hosts and fell back to a 20-peer random search forever.
func TestComputeAuthInfoResolvesHostsWithoutKeys(t *testing.T) {
	ctx := context.Background()

	spaceKey, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	space := spaceKey.Principal()

	index := &fakeAuthIndex{
		siteURLs: map[string]string{
			space.String(): "https://site.example",
		},
		addrInfos: map[string]peer.AddrInfo{
			"https://site.example": {ID: peer.ID("peer-1")},
		},
	}

	for _, tt := range []struct {
		name  string
		store core.KeyStore
	}{
		{"no keystore at all", nil},
		{"keystore with no keys", &fakeAuthKeyStore{}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			svc := &Service{index: index, keyStore: tt.store}

			info := svc.computeAuthInfo(ctx, map[string]entityScope{
				fmt.Sprintf("hm://%s/doc", space.String()): {Recursive: true},
			})

			require.Len(t, info.addrInfos, 1, "the host must resolve without keys")
			require.Equal(t, peer.ID("peer-1"), info.addrInfos[peer.ID("peer-1")].ID)
			require.Empty(t, info.peerKeys, "but there is nothing to authenticate with")
		})
	}
}

// TestComputeAuthInfoSkipsSelfAsHost: when we ARE the site server for a space,
// we must not appear in our own peer set. Beyond being a no-op, counting
// ourselves as the authority narrows the speculative sample away, so a site
// daemon would stop syncing its own space and never see anyone else's
// contributions to it.
func TestComputeAuthInfoSkipsSelfAsHost(t *testing.T) {
	ctx := context.Background()

	spaceKey, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	space := spaceKey.Principal()

	self := peer.ID("me")
	svc := &Service{
		index: &fakeAuthIndex{
			siteURLs:  map[string]string{space.String(): "https://site.example"},
			addrInfos: map[string]peer.AddrInfo{"https://site.example": {ID: self}},
		},
		host: &fakeSelfHost{id: self},
	}

	info := svc.computeAuthInfo(ctx, map[string]entityScope{
		fmt.Sprintf("hm://%s/doc", space.String()): {Recursive: true},
	})

	require.Empty(t, info.addrInfos, "we must never be our own sync peer")
	require.Empty(t, info.peerKeys)
	require.True(t, info.serving[space.UnsafeString()], "we serve every area of the space we host")
}

// fakeSelfHost only needs ID(); embedding the interface covers the rest, which
// computeAuthInfo never touches.
type fakeSelfHost struct {
	host.Host
	id peer.ID
}

func (f *fakeSelfHost) ID() peer.ID { return f.id }

type fakeAuthKeyStore struct {
	listKeyPairsCalls int
	listKeysCalls     int
	getKeyCalls       int
	keyPairs          []core.NamedKeyPair
}

func (f *fakeAuthKeyStore) GetKey(context.Context, string) (*core.KeyPair, error) {
	f.getKeyCalls++
	return nil, fmt.Errorf("unexpected GetKey call")
}

func (f *fakeAuthKeyStore) StoreKey(context.Context, string, *core.KeyPair) error {
	panic("unexpected StoreKey call")
}

func (f *fakeAuthKeyStore) ListKeys(context.Context) ([]core.NamedKey, error) {
	f.listKeysCalls++
	return nil, fmt.Errorf("unexpected ListKeys call")
}

func (f *fakeAuthKeyStore) DeleteKey(context.Context, string) error {
	panic("unexpected DeleteKey call")
}

func (f *fakeAuthKeyStore) DeleteAllKeys(context.Context) error {
	panic("unexpected DeleteAllKeys call")
}

func (f *fakeAuthKeyStore) ChangeKeyName(context.Context, string, string) error {
	panic("unexpected ChangeKeyName call")
}

func (f *fakeAuthKeyStore) ListKeyPairs(context.Context) ([]core.NamedKeyPair, error) {
	f.listKeyPairsCalls++
	return f.keyPairs, nil
}

type fakeAuthIndex struct {
	getSpacesByAccountCalls int
	siteURLs                map[string]string
	addrInfos               map[string]peer.AddrInfo
	authorizedSpaces        map[string][]core.Principal
}

func (f *fakeAuthIndex) Place(context.Context, blob.Send, []blocks.Block) error {
	panic("unexpected Place call")
}

func (f *fakeAuthIndex) Get(context.Context, cid.Cid) (blocks.Block, error) {
	panic("unexpected Get call")
}

func (f *fakeAuthIndex) IsOpen(context.Context, blob.Area) (bool, error) {
	panic("unexpected IsOpen call")
}

func (f *fakeAuthIndex) IsPrivateMember(context.Context, core.Principal, core.Principal) (bool, error) {
	panic("unexpected IsPrivateMember call")
}

func (f *fakeAuthIndex) GetSiteURL(_ context.Context, space core.Principal) (string, error) {
	return f.siteURLs[space.String()], nil
}

func (f *fakeAuthIndex) ResolveSiteURL(_ context.Context, siteURL string) (peer.AddrInfo, error) {
	addrInfo, ok := f.addrInfos[siteURL]
	if !ok {
		return peer.AddrInfo{}, fmt.Errorf("missing site URL %q", siteURL)
	}
	return addrInfo, nil
}

func (f *fakeAuthIndex) GetSpacesByAccount(_ context.Context, accounts []core.Principal) (map[core.PrincipalUnsafeString][]core.Principal, error) {
	f.getSpacesByAccountCalls++
	out := make(map[core.PrincipalUnsafeString][]core.Principal, len(accounts))
	for _, account := range accounts {
		out[account.UnsafeString()] = f.authorizedSpaces[account.String()]
	}
	return out, nil
}

func (f *fakeAuthIndex) FindProvidersAsync(context.Context, cid.Cid, int) <-chan peer.AddrInfo {
	panic("unexpected FindProvidersAsync call")
}
