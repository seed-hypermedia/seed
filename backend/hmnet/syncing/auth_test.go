package syncing

import (
	"context"
	"crypto/rand"
	"fmt"
	"sync"
	"testing"
	"time"

	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/core"
	"seed/backend/core/coretest"
	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/storage"
	"seed/backend/util/cclock"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/libp2p/go-libp2p/core/host"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/multiformats/go-multiaddr"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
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

// A pull opens a closed area only with peers that read it, because the first
// reconcile message already describes what we hold there. A stranger is asked
// only about the open areas; a peer that introduced itself with a reader's key
// is asked about the private area too.
func TestPullAsksAboutClosedAreasOnlyPeersThatReadThem(t *testing.T) {
	alice := coretest.NewTester("alice")
	self := coretest.NewTester("bob").Device.PeerID()
	stranger := coretest.NewTester("carol").Device.PeerID()
	member := coretest.NewTester("david").Device.PeerID()

	db := storage.MakeTestDB(t)
	idx, err := blob.OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)

	// We hold Alice's space: her home document and a private one.
	idx.PlaceOnPutForTests()
	clock := cclock.New()
	for _, doc := range []struct {
		path       string
		visibility blob.Visibility
	}{
		{"", blob.VisibilityDefault},
		{"/secret", blob.VisibilityPrivate},
	} {
		change, err := blob.NewChange(alice.Account, cid.Undef, nil, 0, blob.ChangeBody{}, clock.MustNow())
		require.NoError(t, err)
		ref, err := blob.NewRef(alice.Account, 0, change.CID, alice.Account.Principal(), doc.path, []cid.Cid{change.CID}, clock.MustNow(), doc.visibility)
		require.NoError(t, err)
		require.NoError(t, idx.PutMany(t.Context(), []blocks.Block{change, ref}))
	}

	// The member peer introduces itself to us with Alice's key.
	now := time.Now().Round(blob.ClockPrecision)
	token, err := blob.NewEphemeralCapability(member, alice.Account.Principal(), self, now, nil)
	require.NoError(t, err)
	require.NoError(t, blob.Sign(alice.Account, token, &token.Sig))
	require.NoError(t, idx.AuthenticatePeer(member, alice.Account.Principal(), self, now, token.Sig))

	client := &recordingSyncingClient{asked: make(map[peer.ID][]blob.AreaKind)}
	svc := &Service{
		cfg:         config.Syncing{TimeoutPerPeer: time.Minute},
		log:         zap.NewNop(),
		db:          db,
		index:       idx,
		host:        &fakeSelfHost{id: self},
		keyStore:    &fakeAuthKeyStore{keyPairs: []core.NamedKeyPair{{Name: "main", KeyPair: alice.Account}}},
		peerBackoff: newPeerBackoff(),
		rbsrClient: func(_ context.Context, pid peer.ID, _ ...multiaddr.Multiaddr) (p2p.SyncingClient, error) {
			return client.forPeer(pid), nil
		},
	}

	eids := map[string]entityScope{"hm://" + alice.Account.Principal().String(): {Recursive: true}}
	for _, pid := range []peer.ID{stranger, member} {
		require.NoError(t, svc.syncWithPeer(t.Context(), pid, eids, newAreaStores(db), &Progress{}, nil, nil, nil, &sync.Map{}, nil))
	}

	require.NotEmpty(t, client.asked[stranger], "the stranger is still asked about the open areas")
	require.NotContains(t, client.asked[stranger], blob.AreaPrivate, "a stranger must learn nothing about the private area")
	require.Contains(t, client.asked[member], blob.AreaPrivate, "a peer speaking for a member is asked about the private area")
}

// recordingSyncingClient records which areas each peer is asked to reconcile
// and refuses them all, so a sync never gets past its first message.
type recordingSyncingClient struct {
	mu    sync.Mutex
	asked map[peer.ID][]blob.AreaKind
}

func (r *recordingSyncingClient) forPeer(pid peer.ID) p2p.SyncingClient {
	return recordingPeerClient{r: r, pid: pid}
}

type recordingPeerClient struct {
	p2p.SyncingClient
	r   *recordingSyncingClient
	pid peer.ID
}

func (c recordingPeerClient) ReconcileArea(_ context.Context, in *p2p.ReconcileAreaRequest, _ ...grpc.CallOption) (*p2p.ReconcileAreaResponse, error) {
	a, err := areaFromProto(in.Area)
	if err != nil {
		return nil, err
	}

	c.r.mu.Lock()
	c.r.asked[c.pid] = append(c.r.asked[c.pid], a.Kind)
	c.r.mu.Unlock()

	return nil, status.Error(codes.PermissionDenied, "refused")
}

// fakeSelfHost only needs ID() and Network().LocalPeer(); embedding the
// interfaces covers the rest, which these tests never touch.
type fakeSelfHost struct {
	host.Host
	id peer.ID
}

func (f *fakeSelfHost) ID() peer.ID { return f.id }

func (f *fakeSelfHost) Network() network.Network { return fakeSelfNetwork{id: f.id} }

type fakeSelfNetwork struct {
	network.Network
	id peer.ID
}

func (n fakeSelfNetwork) LocalPeer() peer.ID { return n.id }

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

func (f *fakeAuthIndex) PeerCanRead(context.Context, peer.ID, blob.Area) (bool, error) {
	panic("unexpected PeerCanRead call")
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
