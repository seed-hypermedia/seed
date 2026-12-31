package syncing

import (
	"bytes"
	"context"
	"crypto/rand"
	"fmt"
	"io"
	"sync"
	"testing"
	"time"

	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/core"
	"seed/backend/core/coretest"
	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/keyline"
	"seed/backend/storage"
	"seed/backend/util/cclock"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"seed/backend/util/syncperf"

	"github.com/ipfs/boxo/ipld/merkledag"
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/libp2p/go-libp2p/core/host"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/peerstore"
	"github.com/libp2p/go-libp2p/p2p/host/peerstore/pstoremem"
	"github.com/multiformats/go-multiaddr"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"google.golang.org/grpc"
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
		require.NoError(t, svc.syncWithPeer(t.Context(), pid, eids, &Progress{}, nil, nil, &sync.Map{}, nil))
	}

	require.NotEmpty(t, client.asked[stranger], "the stranger is still asked about the open areas")
	require.NotContains(t, client.asked[stranger], blob.AreaPrivate, "a stranger must learn nothing about the private area")
	require.Contains(t, client.asked[member], blob.AreaPrivate, "a peer speaking for a member is asked about the private area")

	rows, _ := syncperf.TakePeerSyncs()
	require.Empty(t, rows, "syncs are described only while a performance capture is taken")

	// Any scope is slow enough now, and starts one.
	sqlitex.SetPerfDebugThreshold(1)
	t.Cleanup(func() { sqlitex.SetPerfDebugThreshold(0) })
	require.NoError(t, svc.syncWithPeer(t.Context(), member, eids, &Progress{}, nil, nil, &sync.Map{}, nil))
	require.True(t, sqlitex.PerfDebugActive())
	require.NoError(t, svc.syncWithPeer(t.Context(), member, eids, &Progress{}, nil, nil, &sync.Map{}, nil))

	rows, dropped := syncperf.TakePeerSyncs()
	require.Len(t, rows, 1)
	require.Zero(t, dropped)
	require.Equal(t, member.String(), rows[0].Peer)
	require.Equal(t, alice.Account.Principal().String(), rows[0].Space)
	require.Equal(t, "background", rows[0].Trigger)
	require.Positive(t, rows[0].AccessChecks)
	require.Positive(t, rows[0].Rounds)
	require.Positive(t, rows[0].FileLookups)
	require.Positive(t, rows[0].Total)
	require.False(t, rows[0].Failed)

	svc.keyStore = nil
	clear(client.asked)
	for _, pid := range []peer.ID{stranger, member} {
		require.NoError(t, svc.syncWithPeer(contextWithHotDiscovery(t.Context()), pid, eids, &Progress{}, nil, nil, &sync.Map{}, nil))
	}
	require.NotContains(t, client.asked[stranger], blob.AreaPrivate)
	require.NotContains(t, client.asked[member], blob.AreaPrivate, "an active search alone is not consent")
}

// recordingSyncingClient records which areas each peer is asked about, and
// answers as a peer that only allows reads of the public area.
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

func (c recordingPeerClient) Summarize(_ context.Context, in *p2p.SummarizeRequest, _ ...grpc.CallOption) (*p2p.SummarizeResponse, error) {
	out := &p2p.SummarizeResponse{}
	for _, check := range in.Checks {
		c.record(check.Range.Area)

		status := p2p.Summary_DENIED
		if check.Range.Area.Name == string(blob.AreaPublic) {
			status = p2p.Summary_EQUAL
		}

		out.Summaries = append(out.Summaries, &p2p.Summary{Status: status})
	}

	return out, nil
}

func (c recordingPeerClient) Fetch(_ context.Context, in *p2p.FetchRequest, _ ...grpc.CallOption) (grpc.ServerStreamingClient[p2p.FetchResponse], error) {
	for _, r := range in.Ranges {
		c.record(r.Area)
	}

	return emptyFetch{}, nil
}

// emptyFetch is a Fetch stream with nothing in it.
type emptyFetch struct {
	grpc.ClientStream
}

func (emptyFetch) Recv() (*p2p.FetchResponse, error) { return nil, io.EOF }

func (c recordingPeerClient) record(area *p2p.Area) {
	a, err := areaFromProto(area)
	if err != nil {
		panic(err)
	}

	c.r.mu.Lock()
	c.r.asked[c.pid] = append(c.r.asked[c.pid], a.Kind)
	c.r.mu.Unlock()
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
	siteURLs         map[string]string
	addrInfos        map[string]peer.AddrInfo
	authorizedSpaces map[string][]core.Principal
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

func (f *fakeAuthIndex) CanRead(context.Context, blob.Area, ...keyline.Node) (bool, error) {
	panic("unexpected CanRead call")
}

func (f *fakeAuthIndex) IsPrivateMember(_ context.Context, space core.Principal, keys ...core.Principal) (bool, error) {
	for _, key := range keys {
		for _, granted := range f.authorizedSpaces[key.String()] {
			if space.Equal(granted) {
				return true, nil
			}
		}
	}

	return false, nil
}

func (f *fakeAuthIndex) PrivateMembers(ctx context.Context, spaces, keys []core.Principal) ([]bool, error) {
	out := make([]bool, len(keys))

	for i, key := range keys {
		for _, space := range spaces {
			if ok, _ := f.IsPrivateMember(ctx, space, key); ok {
				out[i] = true
			}
		}
	}

	return out, nil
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

func (f *fakeAuthIndex) BeginSiteSignIn(peer.ID) func() {
	panic("unexpected explicit sign-in")
}

func (f *fakeAuthIndex) SignedInToSite(peer.ID) bool { return false }

func (f *fakeAuthIndex) FindProvidersAsync(context.Context, cid.Cid, int) <-chan peer.AddrInfo {
	panic("unexpected FindProvidersAsync call")
}

func TestPullChecksProfileBeforeDefaultArea(t *testing.T) {
	alice := coretest.NewTester("alice")
	self := coretest.NewTester("bob").Device.PeerID()
	stranger := coretest.NewTester("carol").Device.PeerID()

	db := storage.MakeTestDB(t)
	idx, err := blob.OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)

	// We hold Alice's home document, in her default area, open for now.
	idx.PlaceOnPutForTests()
	clock := cclock.New()
	change, err := blob.NewChange(alice.Account, cid.Undef, nil, 0, blob.ChangeBody{}, clock.MustNow())
	require.NoError(t, err)
	ref, err := blob.NewRef(alice.Account, 0, change.CID, alice.Account.Principal(), "", []cid.Cid{change.CID}, clock.MustNow(), blob.VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, idx.PutMany(t.Context(), []blocks.Block{change, ref}))

	profile, err := blob.NewProfile(alice.Account, "Alice", "", "", blob.ProfileSettings{Private: true}, clock.MustNow())
	require.NoError(t, err)

	peerClient := &closingPeerClient{profile: profile}
	svc := &Service{
		cfg:         config.Syncing{TimeoutPerPeer: time.Minute},
		log:         zap.NewNop(),
		db:          db,
		index:       idx,
		host:        &fakeSelfHost{id: self},
		keyStore:    &fakeAuthKeyStore{keyPairs: []core.NamedKeyPair{{Name: "main", KeyPair: alice.Account}}},
		peerBackoff: newPeerBackoff(),
		rbsrClient: func(context.Context, peer.ID, ...multiaddr.Multiaddr) (p2p.SyncingClient, error) {
			return peerClient, nil
		},
	}

	eids := map[string]entityScope{"hm://" + alice.Account.Principal().String(): {}}
	t.Run("failed Profile placement", func(t *testing.T) {
		pf := startPersistFeeder(t.Context(), failingPlacement{idx}, zap.NewNop())
		defer close(pf.ch)
		require.ErrorContains(t, svc.syncWithPeer(t.Context(), stranger, eids, &Progress{}, nil, nil, &sync.Map{}, pf), "placement failed")
		require.Zero(t, peerClient.defaultChecks)
	})
	pf := startPersistFeeder(t.Context(), idx, zap.NewNop())
	defer close(pf.ch)
	require.NoError(t, svc.syncWithPeer(t.Context(), stranger, eids, &Progress{}, nil, nil, &sync.Map{}, pf))

	open, err := idx.IsOpen(t.Context(), blob.Area{Space: alice.Account.Principal(), Kind: blob.AreaDefault})
	require.NoError(t, err)
	require.False(t, open, "the Profile must have closed the default area")
	require.Zero(t, peerClient.defaultChecks, "the peer must never be asked about the closed area")
}

type failingPlacement struct{ Index }

func (failingPlacement) Place(context.Context, blob.Send, []blocks.Block) error {
	return fmt.Errorf("placement failed")
}

// A sync follows everyone who signed something in the space, so what it does
// per person runs thousands of times a second on a node with many spaces.
// When nothing is new, more people must not mean more reads.
func TestSyncReadsDontGrowWithSigners(t *testing.T) {
	readsWith := func(signers int) uint64 {
		svc, eids := newSignerSync(t, signers, signers)
		peerID := coretest.NewTester("carol").Device.PeerID()
		client := &recordingSyncingClient{asked: make(map[peer.ID][]blob.AreaKind)}
		svc.rbsrClient = func(_ context.Context, pid peer.ID, _ ...multiaddr.Multiaddr) (p2p.SyncingClient, error) {
			return client.forPeer(pid), nil
		}
		before := sqlitex.ReadsForTests()
		require.NoError(t, svc.syncWithPeer(t.Context(), peerID, eids, &Progress{}, nil, nil, &sync.Map{}, nil))
		require.Greater(t, len(client.asked[peerID]), signers, "the sync must have followed every signer")
		return sqlitex.ReadsForTests() - before
	}

	few, many := readsWith(2), readsWith(60)
	require.Equal(t, few, many, "a sync that finds nothing new must not read more because more people signed")
}

// A sync asks whether a local key is a member of each closed area it meets, so
// that it may pull it. Somebody with twenty accounts must not pay twenty reads
// where somebody with two pays two.
func TestSyncReadsDontGrowWithLocalKeys(t *testing.T) {
	readsWith := func(keys int) uint64 {
		svc, eids := newSignerSync(t, 2, 2)

		store := &fakeAuthKeyStore{}
		for i := range keys {
			kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
			require.NoError(t, err)
			store.keyPairs = append(store.keyPairs, core.NamedKeyPair{Name: fmt.Sprintf("key-%d", i), KeyPair: kp})
		}

		svc.keyStore = store

		peerID := coretest.NewTester("carol").Device.PeerID()
		client := &recordingSyncingClient{asked: make(map[peer.ID][]blob.AreaKind)}
		svc.rbsrClient = func(_ context.Context, pid peer.ID, _ ...multiaddr.Multiaddr) (p2p.SyncingClient, error) {
			return client.forPeer(pid), nil
		}

		before := sqlitex.ReadsForTests()
		require.NoError(t, svc.syncWithPeer(t.Context(), peerID, eids, &Progress{}, nil, nil, &sync.Map{}, nil))
		require.Positive(t, store.listKeyPairsCalls, "the sync must have met a closed area")
		require.NotContains(t, client.asked[peerID], blob.AreaPrivate, "none of the keys is a member")

		return sqlitex.ReadsForTests() - before
	}

	few, many := readsWith(2), readsWith(20)
	require.Equal(t, few, many, "a sync must not read more because this node holds more keys")
}

func newSignerSync(t testing.TB, signers, profiles int) (*Service, map[string]entityScope) {
	t.Helper()
	alice := coretest.NewTester("alice").Account
	self := coretest.NewTester("bob").Device.PeerID()
	clock := cclock.New()

	db := storage.MakeTestDB(t)
	idx, err := blob.OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)
	idx.PlaceOnPutForTests()

	change, err := blob.NewChange(alice, cid.Undef, nil, 0, blob.ChangeBody{}, clock.MustNow())
	require.NoError(t, err)
	ref, err := blob.NewRef(alice, 0, change.CID, alice.Principal(), "", []cid.Cid{change.CID}, clock.MustNow(), blob.VisibilityDefault)
	require.NoError(t, err)

	blks := []blocks.Block{change, ref}

	for i := range signers {
		kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
		require.NoError(t, err)

		if i < profiles {
			profile, err := blob.NewProfile(kp, "Someone", "", "", blob.ProfileSettings{}, clock.MustNow())
			require.NoError(t, err)
			blks = append(blks, profile)
		}
		comment, err := blob.NewComment(kp, "", kp.Principal(), alice.Principal(), "", []cid.Cid{change.CID}, cid.Undef, cid.Undef,
			[]blob.CommentBlock{{Block: blob.Block{Type: "paragraph", Text: "hi"}}}, blob.VisibilityDefault, clock.MustNow())
		require.NoError(t, err)

		blks = append(blks, comment)
	}

	require.NoError(t, idx.PutMany(t.Context(), blks))

	svc := &Service{
		cfg:         config.Syncing{TimeoutPerPeer: time.Minute},
		log:         zap.NewNop(),
		db:          db,
		index:       idx,
		host:        &fakeSelfHost{id: self},
		peerBackoff: newPeerBackoff(),
	}

	eids := map[string]entityScope{"hm://" + alice.Principal().String(): {Recursive: true}}
	return svc, eids
}

// Each sync used to repeat every signer of the space to the peer, though
// nothing was new: 218 KB sent per second on a desktop, all day.
func TestSyncAsksAboutSignersOnceInAWhile(t *testing.T) {
	const signers = maxFollowedAccounts + 1

	svc, eids := newSignerSync(t, signers, signers)
	client := &unchangedPeer{}
	svc.rbsrClient = func(context.Context, peer.ID, ...multiaddr.Multiaddr) (p2p.SyncingClient, error) {
		return client, nil
	}

	checks := func(ctx context.Context, pid peer.ID) int {
		before := client.ranges
		require.NoError(t, svc.syncWithPeer(ctx, pid, eids, &Progress{}, nil, nil, &sync.Map{}, nil))

		return client.ranges - before
	}

	age := func(d time.Duration) {
		svc.signerAsks.mu.Lock()
		defer svc.signerAsks.mu.Unlock()

		for _, known := range svc.signerAsks.peers {
			for account, at := range known {
				known[account] = at.Add(-d)
			}
		}
	}

	first := checks(t.Context(), "one")
	require.Greater(t, first, signers, "a peer is asked about every signer the first time")

	again := checks(t.Context(), "one")
	require.Equal(t, first-signers, again, "then only about the space itself")
	require.Positive(t, again)

	require.Equal(t, first, checks(t.Context(), "two"), "what one peer said is nothing about another")

	refresh := context.WithValue(t.Context(), explicitRefreshKey{}, true)
	require.Equal(t, first, checks(refresh, "one"), "a refresh the user asked for asks about everyone")

	// Somebody new writes in the space.
	alice := coretest.NewTester("alice").Account
	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)

	var home cid.Cid

	require.NoError(t, svc.db.WithSave(t.Context(), func(conn *sqlite.Conn) error {
		return sqlitex.Exec(conn, `SELECT b.codec, b.multihash FROM structural_blobs sb JOIN blobs b ON b.id = sb.id WHERE sb.type = 'Change'`, func(stmt *sqlite.Stmt) error {
			home = cid.NewCidV1(uint64(stmt.ColumnInt64(0)), bytes.Clone(stmt.ColumnBytes(1))) //nolint:gosec
			return nil
		})
	}))

	clock := cclock.New()
	comment, err := blob.NewComment(kp, "", kp.Principal(), alice.Principal(), "", []cid.Cid{home}, cid.Undef, cid.Undef,
		[]blob.CommentBlock{{Block: blob.Block{Type: "paragraph", Text: "new here"}}}, blob.VisibilityDefault, clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, svc.index.Place(t.Context(), blob.Send{Area: blob.Area{Space: alice.Principal(), Kind: blob.AreaDefault}, Origin: blob.OriginLocal}, []blocks.Block{comment}))
	require.Equal(t, again+1, checks(t.Context(), "one"), "a new signer is asked about at once, and nobody else")

	age(signerAskInterval)
	require.Equal(t, first+1, checks(t.Context(), "one"), "after a while everyone is asked about again")

	// A concurrent sync claims this signer's new profile, then fails. The
	// next ordinary sync must still fetch it, even if we had a cached answer.
	avatar := merkledag.NewRawNode([]byte("new avatar"))
	profile, err := blob.NewProfile(kp, "New here", blob.URI("ipfs://"+avatar.Cid().String()), "", blob.ProfileSettings{}, clock.MustNow())
	require.NoError(t, err)
	updated := &profilePeer{account: kp.Principal(), profile: profile}
	svc.rbsrClient = func(context.Context, peer.ID, ...multiaddr.Multiaddr) (p2p.SyncingClient, error) {
		return updated, nil
	}
	pf := startPersistFeeder(t.Context(), svc.index, svc.log)
	defer close(pf.ch)
	key := claimKey(profile.CID, blob.Area{Space: kp.Principal(), Kind: blob.AreaPublic})
	svc.inflight.Store(key, struct{}{})
	require.NoError(t, svc.syncWithPeer(refresh, "one", eids, &Progress{}, nil, nil, &sync.Map{}, pf))
	svc.inflight.Delete(key)
	_, err = svc.index.Get(t.Context(), profile.CID)
	require.Error(t, err)
	require.NoError(t, svc.syncWithPeer(t.Context(), "one", eids, &Progress{}, nil, nil, &sync.Map{}, pf))
	_, err = svc.index.Get(t.Context(), profile.CID)
	require.NoError(t, err)

	// Both sides now have the profile, but the peer still lacks the avatar.
	// When it becomes available, an ordinary sync should fetch it without
	// asking about the matching profile again.
	updated.profile = nil
	require.NoError(t, svc.syncWithPeer(t.Context(), "one", eids, &Progress{}, nil, nil, &sync.Map{}, pf))
	_, err = svc.index.Get(t.Context(), avatar.Cid())
	require.Error(t, err)
	updated.avatar = avatar
	updated.checks = nil
	require.NoError(t, svc.syncWithPeer(t.Context(), "one", eids, &Progress{}, nil, nil, &sync.Map{}, pf))
	for _, check := range updated.checks {
		require.NotEqual(t, kp.Principal().String(), check.Range.Area.Space)
	}

	got, err := svc.index.Get(t.Context(), avatar.Cid())
	require.NoError(t, err)
	require.Equal(t, avatar.RawData(), got.RawData())
}

func TestSyncRetriesDelegatedCommentersAvatar(t *testing.T) {
	svc, eids := newSignerSync(t, 0, 0)
	alice := coretest.NewTester("alice").Account
	bob := coretest.NewTester("bob").Account
	carol := coretest.NewTester("carol")
	clock := cclock.New()
	avatar := merkledag.NewRawNode([]byte("Bob's avatar"))
	profile, err := blob.NewProfile(bob, "Bob", blob.URI("ipfs://"+avatar.Cid().String()), "", blob.ProfileSettings{}, clock.MustNow())
	require.NoError(t, err)
	agent, err := blob.NewCapability(bob, carol.Account.Principal(), bob.Principal(), "", blob.RoleAgent, "", clock.MustNow())
	require.NoError(t, err)
	session, err := blob.NewCapability(carol.Account, carol.Device.Principal(), carol.Account.Principal(), "", blob.RoleAgent, "", clock.MustNow())
	require.NoError(t, err)
	change, err := blob.NewChange(alice, cid.Undef, nil, 0, blob.ChangeBody{}, clock.MustNow())
	require.NoError(t, err)
	ref, err := blob.NewRef(alice, 0, change.CID, alice.Principal(), "/doc", []cid.Cid{change.CID}, clock.MustNow(), blob.VisibilityDefault)
	require.NoError(t, err)
	comment, err := blob.NewComment(carol.Device, "", bob.Principal(), alice.Principal(), "/doc", []cid.Cid{change.CID}, cid.Undef, cid.Undef,
		[]blob.CommentBlock{{Block: blob.Block{Type: "paragraph", Text: "hi"}}}, blob.VisibilityDefault, clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, svc.index.(*blob.Index).PutMany(t.Context(), []blocks.Block{profile, agent, session, change, ref, comment}))

	client := &profilePeer{}
	svc.rbsrClient = func(context.Context, peer.ID, ...multiaddr.Multiaddr) (p2p.SyncingClient, error) { return client, nil }
	pf := startPersistFeeder(t.Context(), svc.index, svc.log)
	defer close(pf.ch)
	require.NoError(t, svc.syncWithPeer(t.Context(), "one", eids, &Progress{}, nil, nil, &sync.Map{}, pf))
	client.avatar = avatar
	client.checks = nil
	require.NoError(t, svc.syncWithPeer(t.Context(), "one", eids, &Progress{}, nil, nil, &sync.Map{}, pf))
	for _, check := range client.checks {
		require.NotEqual(t, bob.Principal().String(), check.Range.Area.Space)
	}

	got, err := svc.index.Get(t.Context(), avatar.Cid())
	require.NoError(t, err)
	require.Equal(t, avatar.RawData(), got.RawData())
}

type profilePeer struct {
	equalPeerClient
	account core.Principal
	profile blocks.Block
	avatar  blocks.Block
}

func (c *profilePeer) Summarize(ctx context.Context, in *p2p.SummarizeRequest, opts ...grpc.CallOption) (*p2p.SummarizeResponse, error) {
	out, err := c.equalPeerClient.Summarize(ctx, in, opts...)
	for i, check := range in.Checks {
		if c.profile != nil && check.Range.Area.Space == c.account.String() && bytes.Equal(check.Range.Start, blob.SyncIndexKey(blob.IndexID, "")) {
			keys := &p2p.IndexKeys{Index: check.Range.Start, Items: [][]byte{blob.SyncItemTail(1, c.profile.Cid())}}
			out.Summaries[i] = &p2p.Summary{Status: p2p.Summary_OK, Buckets: []*p2p.Bucket{{Count: 1, Keys: []*p2p.IndexKeys{keys}}}}
		}
	}

	return out, err
}

func (c *profilePeer) Fetch(_ context.Context, in *p2p.FetchRequest, _ ...grpc.CallOption) (grpc.ServerStreamingClient[p2p.FetchResponse], error) {
	for _, b := range in.Blocks {
		if c.profile != nil && bytes.Equal(b.Cid, c.profile.Cid().Bytes()) {
			return &oneBlockFetch{blk: c.profile}, nil
		}
	}

	for _, f := range in.Files {
		if c.avatar != nil && bytes.Equal(f.Root, c.avatar.Cid().Bytes()) {
			return &oneBlockFetch{blk: c.avatar}, nil
		}
	}

	return emptyFetch{}, nil
}

// When a sync brings something, whoever signed may have changed too.
func TestSyncThatBringsSomethingAsksAboutSigners(t *testing.T) {
	svc, _ := newSignerSync(t, 5, 5)
	alice := coretest.NewTester("alice").Account.Principal()
	space := blob.Area{Space: alice, Kind: blob.AreaDefault}
	synced := []syncRange{indexRange(space, blob.SyncIndexKey(blob.IndexComment, ""))}

	rq := &requester{s: svc, pid: "one"}
	all, _, err := rq.followUps(t.Context(), synced, nil)
	require.NoError(t, err)
	require.NotEmpty(t, all)

	for _, r := range all {
		svc.signerAsks.asked(rq.pid, r.area.Space, true, time.Now())
	}

	none, _, err := rq.followUps(t.Context(), synced, nil)
	require.NoError(t, err)
	require.Empty(t, none)

	rq.arrived = 1
	again, _, err := rq.followUps(t.Context(), synced, nil)
	require.NoError(t, err)
	require.ElementsMatch(t, all, again)
}

func TestSignerAsksForgetsOldPeers(t *testing.T) {
	var asks signerAsks

	now := time.Now()
	alice := coretest.NewTester("alice").Account.Principal()

	asks.asked("gone", alice, true, now)
	require.True(t, asks.recent("gone", alice, now.Add(signerAskInterval-time.Second)))
	require.False(t, asks.recent("gone", alice, now.Add(signerAskInterval)))

	asks.asked("here", alice, true, now.Add(2*signerAskInterval))
	require.Len(t, asks.peers, 1, "peers nobody asked lately take no memory")
}

// One iteration is a full round across the listed peers, without transport or responder costs.
func BenchmarkUnchangedSignerSync(b *testing.B) {
	for _, profiles := range []int{60, 55, 0} {
		for _, peers := range []int{1, 10} {
			b.Run(fmt.Sprintf("profiles=%d/peers=%d", profiles, peers), func(b *testing.B) {
				svc, eids := newSignerSync(b, 60, profiles)
				client := &unchangedPeer{}
				svc.rbsrClient = func(context.Context, peer.ID, ...multiaddr.Multiaddr) (p2p.SyncingClient, error) {
					return client, nil
				}
				ids := make([]peer.ID, peers)
				for i := range ids {
					ids[i] = peer.ID(fmt.Sprintf("peer-%d", i))
				}

				round := func() {
					var claimed sync.Map

					for _, id := range ids {
						if err := svc.syncWithPeer(b.Context(), id, eids, &Progress{}, nil, nil, &claimed, nil); err != nil {
							b.Fatal(err)
						}
					}
				}
				round()
				*client = unchangedPeer{}
				before := sqlitex.ReadsForTests()
				for b.Loop() {
					round()
				}

				b.ReportMetric(float64(sqlitex.ReadsForTests()-before)/float64(b.N), "reads/op")
				b.ReportMetric(float64(client.fetches)/float64(b.N), "fetch/op")
				b.ReportMetric(float64(client.summaries)/float64(b.N), "summarize/op")
				b.ReportMetric(float64(client.ranges)/float64(b.N), "checks/op")
			})
		}
	}
}

type unchangedPeer struct {
	equalPeerClient
	fetches, summaries, ranges int
}

func (c *unchangedPeer) Summarize(ctx context.Context, in *p2p.SummarizeRequest, opts ...grpc.CallOption) (*p2p.SummarizeResponse, error) {
	c.summaries++
	c.ranges += len(in.Checks)
	c.checks = c.checks[:0]
	return c.equalPeerClient.Summarize(ctx, in, opts...)
}

func (c *unchangedPeer) Fetch(context.Context, *p2p.FetchRequest, ...grpc.CallOption) (grpc.ServerStreamingClient[p2p.FetchResponse], error) {
	c.fetches++
	return emptyFetch{}, nil
}

// closingPeerClient answers a sync as a peer whose public area holds a
// Profile, and whose default area never matches the requester's.
type closingPeerClient struct {
	p2p.SyncingClient
	profile       blocks.Block
	defaultChecks int
}

func (c *closingPeerClient) Summarize(_ context.Context, in *p2p.SummarizeRequest, _ ...grpc.CallOption) (*p2p.SummarizeResponse, error) {
	out := &p2p.SummarizeResponse{}
	for _, check := range in.Checks {
		sum := &p2p.Summary{Status: p2p.Summary_DENIED}

		if check.Range.Area.Name == string(blob.AreaPublic) && bytes.Equal(check.Range.Start, blob.SyncIndexKey(blob.IndexID, "")) {
			keys := &p2p.IndexKeys{Index: check.Range.Start, Items: [][]byte{blob.SyncItemTail(1, c.profile.Cid())}}
			sum = &p2p.Summary{Status: p2p.Summary_OK, Buckets: []*p2p.Bucket{{Count: 1, Keys: []*p2p.IndexKeys{keys}}}}
		}

		if check.Range.Area.Name == string(blob.AreaDefault) {
			c.defaultChecks++
			sum = &p2p.Summary{Status: p2p.Summary_OK, Buckets: []*p2p.Bucket{{Count: 5, Fingerprint: []byte("never equal")}}}
		}

		out.Summaries = append(out.Summaries, sum)
	}

	return out, nil
}

func (c *closingPeerClient) Fetch(_ context.Context, in *p2p.FetchRequest, _ ...grpc.CallOption) (grpc.ServerStreamingClient[p2p.FetchResponse], error) {
	for _, b := range in.Blocks {
		if b.Area.Name == string(blob.AreaPublic) && bytes.Equal(b.Cid, c.profile.Cid().Bytes()) {
			return &oneBlockFetch{blk: c.profile}, nil
		}
	}
	for _, r := range in.Ranges {
		if r.Area.Name == string(blob.AreaDefault) {
			c.defaultChecks++
		}
	}

	return emptyFetch{}, nil
}

// oneBlockFetch is a Fetch stream with one block.
type oneBlockFetch struct {
	grpc.ClientStream
	blk  blocks.Block
	sent bool
}

func (f *oneBlockFetch) Recv() (*p2p.FetchResponse, error) {
	if f.sent {
		return nil, io.EOF
	}

	f.sent = true

	return &p2p.FetchResponse{Cid: f.blk.Cid().Bytes(), Data: f.blk.RawData()}, nil
}

// TestFetchMissingAsksAgainForWhatDidntCome checks that when a peer stops a
// Fetch early, at its byte limit, the requester asks again for the rest.
func TestFetchMissingAsksAgainForWhatDidntCome(t *testing.T) {
	db := storage.MakeTestDB(t)
	idx, err := blob.OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)

	area := blob.Area{Space: coretest.NewTester("alice").Account.Principal(), Kind: blob.AreaDefault}

	peerClient := &stingyPeerClient{blocks: make(map[cid.Cid]blocks.Block)}
	var cids []cid.Cid

	for _, text := range []string{"one", "two", "three"} {
		blk := merkledag.NewRawNode([]byte(text))
		peerClient.blocks[blk.Cid()] = blk
		cids = append(cids, blk.Cid())
	}

	rq := &requester{
		s:       &Service{db: db, index: idx, log: zap.NewNop()},
		c:       peerClient,
		pf:      startPersistFeeder(t.Context(), idx, zap.NewNop()),
		prog:    &Progress{},
		claimed: &sync.Map{},
		log:     zap.NewNop(),
		mayPull: idx.IsOpen,
	}
	defer close(rq.pf.ch)

	require.NoError(t, rq.fetchMissing(t.Context(), area, cids))

	for _, c := range cids {
		placed, _, err := localPlacement(t.Context(), db, area, c)
		require.NoError(t, err)
		require.True(t, placed, "every block the peer has must arrive")
	}

	require.Equal(t, 3, peerClient.calls)
}

func TestFetchStopsWhenAreaClosesBetweenBatches(t *testing.T) {
	svc, _ := newSignerSync(t, 0, 0)
	alice := coretest.NewTester("alice").Account
	area := blob.Area{Space: alice.Principal(), Kind: blob.AreaDefault}
	profile, err := blob.NewProfile(alice, "Alice", "", "", blob.ProfileSettings{Private: true}, cclock.New().MustNow())
	require.NoError(t, err)
	client := &wavePeerClient{onFirstFetch: func() {
		require.NoError(t, svc.index.(*blob.Index).Put(t.Context(), profile))
	}}
	rq := &requester{s: svc, c: client, prog: &Progress{}, mayPull: svc.index.IsOpen}
	var cids []cid.Cid

	for i := range fetchBatchSize + 1 {
		cids = append(cids, merkledag.NewRawNode([]byte(fmt.Sprint(i))).Cid())
	}

	require.NoError(t, rq.fetchMissing(t.Context(), area, cids))
	require.Equal(t, fetchBatchSize, len(client.blocks), "the peer must not learn the last CID after the area closes")
}

// A FileCut can end at the byte limit after the root but before its children.
// The same discovery must fetch the remaining parts, without repeating the root.
func TestSyncFinishesPartialFile(t *testing.T) {
	svc, eids := newSignerSync(t, 0, 0)
	alice := coretest.NewTester("alice").Account
	part := merkledag.NewRawNode([]byte("last chunk"))
	root := merkledag.NodeWithData([]byte("image"))
	require.NoError(t, root.AddNodeLink("part", part))
	rootID := cid.NewCidV1(cid.DagProtobuf, root.Cid().Hash())
	clock := cclock.New()
	change, err := blob.NewChange(alice, cid.Undef, nil, 0, blob.ChangeBody{OpCount: 1, Ops: []blob.OpMap{
		blob.NewOpReplaceBlock(blob.Block{ID_Good: "img", Type: "Image", Link: "ipfs://" + rootID.String()}),
	}}, clock.MustNow())
	require.NoError(t, err)
	ref, err := blob.NewRef(alice, 0, change.CID, alice.Principal(), "/doc", []cid.Cid{change.CID}, clock.MustNow(), blob.VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, svc.index.(*blob.Index).PutMany(t.Context(), []blocks.Block{change, ref}))

	client := &stingyPeerClient{blocks: map[cid.Cid]blocks.Block{rootID: root, part.Cid(): part}}
	svc.rbsrClient = func(context.Context, peer.ID, ...multiaddr.Multiaddr) (p2p.SyncingClient, error) { return client, nil }
	pf := startPersistFeeder(t.Context(), svc.index, svc.log)
	defer close(pf.ch)
	require.NoError(t, svc.syncWithPeer(t.Context(), "one", eids, &Progress{}, nil, nil, &sync.Map{}, pf))
	got, err := svc.index.Get(t.Context(), part.Cid())
	require.NoError(t, err)
	require.Equal(t, part.RawData(), got.RawData())
}

func TestSyncPrioritizesImagesBeyondFirstFileBatch(t *testing.T) {
	svc, eids := newSignerSync(t, 0, 0)
	alice := coretest.NewTester("alice").Account
	clock := cclock.New()
	video := merkledag.NodeWithData([]byte("video"))
	for i := range fetchBatchSize {
		require.NoError(t, video.AddNodeLink("", merkledag.NewRawNode([]byte(fmt.Sprint(i)))))
	}

	videoID := cid.NewCidV1(cid.DagProtobuf, video.Cid().Hash())
	change, err := blob.NewChange(alice, cid.Undef, nil, 0, blob.ChangeBody{OpCount: 1, Ops: []blob.OpMap{
		blob.NewOpReplaceBlock(blob.Block{ID_Good: "video", Type: "Video", Link: "ipfs://" + videoID.String()}),
	}}, clock.MustNow())
	require.NoError(t, err)
	ref, err := blob.NewRef(alice, 0, change.CID, alice.Principal(), "/doc", []cid.Cid{change.CID}, clock.MustNow(), blob.VisibilityDefault)
	require.NoError(t, err)
	image := merkledag.NewRawNode([]byte("inline image"))
	comment, err := blob.NewComment(alice, "", alice.Principal(), alice.Principal(), "/doc", []cid.Cid{change.CID}, cid.Undef, cid.Undef,
		[]blob.CommentBlock{{Block: blob.Block{Type: "Image", Link: "ipfs://" + image.Cid().String()}}}, blob.VisibilityDefault, clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, svc.index.(*blob.Index).PutMany(t.Context(), []blocks.Block{video, change, ref, comment}))

	client := &stingyPeerClient{blocks: map[cid.Cid]blocks.Block{image.Cid(): image}}
	svc.rbsrClient = func(context.Context, peer.ID, ...multiaddr.Multiaddr) (p2p.SyncingClient, error) { return client, nil }
	pf := startPersistFeeder(t.Context(), svc.index, svc.log)
	defer close(pf.ch)
	require.NoError(t, svc.syncWithPeer(t.Context(), "one", eids, &Progress{}, nil, nil, &sync.Map{}, pf))
	require.Equal(t, image.Cid(), client.first, "the comment's inline image must precede the video's chunks")
}

// stingyPeerClient sends one of the blocks asked for per Fetch, as a peer
// does when it stops at its limit.
type stingyPeerClient struct {
	equalPeerClient
	blocks map[cid.Cid]blocks.Block
	calls  int
	first  cid.Cid
}

func (c *stingyPeerClient) Fetch(_ context.Context, in *p2p.FetchRequest, _ ...grpc.CallOption) (grpc.ServerStreamingClient[p2p.FetchResponse], error) {
	c.calls++

	for _, f := range in.Files {
		in.Blocks = append(in.Blocks, &p2p.Block{Area: f.Area, Cid: f.Root})
	}

	for _, b := range in.Blocks {
		id, err := cid.Cast(b.Cid)
		if err != nil {
			return nil, err
		}

		if !c.first.Defined() {
			c.first = id
		}

		if blk, ok := c.blocks[id]; ok {
			return &oneBlockFetch{blk: blk}, nil
		}
	}

	return emptyFetch{}, nil
}

// TestFollowUpsAskOnlyAboutAreasStillOpen checks that a follow-up doesn't ask
// a peer for what writes in an area miss once the area closed to that peer.
// Here the space turns private while the sync with a stranger runs, because
// another peer of the same wave delivered its Profile and a Ref whose Change
// hasn't arrived. The stranger must not learn the Change's CID.
func TestFollowUpsAskOnlyAboutAreasStillOpen(t *testing.T) {
	alice := coretest.NewTester("alice")
	self := coretest.NewTester("bob").Device.PeerID()
	stranger := coretest.NewTester("carol").Device.PeerID()

	db := storage.MakeTestDB(t)
	idx, err := blob.OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)

	clock := cclock.New()

	profile, err := blob.NewProfile(alice.Account, "Alice", "", "", blob.ProfileSettings{Private: true}, clock.MustNow())
	require.NoError(t, err)
	change, err := blob.NewChange(alice.Account, cid.Undef, nil, 0, blob.ChangeBody{}, clock.MustNow())
	require.NoError(t, err)
	ref, err := blob.NewRef(alice.Account, 0, change.CID, alice.Account.Principal(), "", []cid.Cid{change.CID}, clock.MustNow(), blob.VisibilityDefault)
	require.NoError(t, err)

	space := alice.Account.Principal()
	public := blob.Area{Space: space, Kind: blob.AreaPublic}
	def := blob.Area{Space: space, Kind: blob.AreaDefault}

	client := &wavePeerClient{}
	client.onFirstFetch = func() {
		// A reader peer of the same wave delivers the Profile and a Ref
		// whose Change hasn't arrived yet.
		require.NoError(t, idx.Place(t.Context(), blob.Send{Area: public, Origin: blob.OriginFetched}, []blocks.Block{profile}))
		require.NoError(t, idx.Place(t.Context(), blob.Send{Area: def, Origin: blob.OriginFetched}, []blocks.Block{ref}))
	}

	svc := &Service{
		cfg:         config.Syncing{TimeoutPerPeer: time.Minute},
		log:         zap.NewNop(),
		db:          db,
		index:       idx,
		host:        &fakeSelfHost{id: self},
		keyStore:    &fakeAuthKeyStore{keyPairs: []core.NamedKeyPair{{Name: "main", KeyPair: alice.Account}}},
		peerBackoff: newPeerBackoff(),
		rbsrClient: func(_ context.Context, _ peer.ID, _ ...multiaddr.Multiaddr) (p2p.SyncingClient, error) {
			return client, nil
		},
	}

	eids := map[string]entityScope{"hm://" + space.String(): {Recursive: true}}
	require.NoError(t, svc.syncWithPeer(t.Context(), stranger, eids, &Progress{}, nil, nil, &sync.Map{}, nil))

	canRead, err := idx.PeerCanRead(t.Context(), stranger, def)
	require.NoError(t, err)
	require.False(t, canRead, "the stranger doesn't read the default area")

	var leaked int

	for _, b := range client.blocks {
		if b.Area.Name == string(blob.AreaDefault) && bytes.Equal(b.Cid, change.CID.Bytes()) {
			leaked++
		}
	}

	require.Zero(t, leaked, "a peer that doesn't read a closed area must not learn the CIDs its writes name")
}

// wavePeerClient reports equal ranges, records what it's asked to fetch, and
// runs onFirstFetch on the first Fetch, as if another peer synced meanwhile.
type wavePeerClient struct {
	p2p.SyncingClient
	mu           sync.Mutex
	once         sync.Once
	onFirstFetch func()
	blocks       []*p2p.Block
}

func (c *wavePeerClient) Summarize(_ context.Context, in *p2p.SummarizeRequest, _ ...grpc.CallOption) (*p2p.SummarizeResponse, error) {
	c.mu.Lock()
	defer c.mu.Unlock()

	out := &p2p.SummarizeResponse{}
	for range in.Checks {
		out.Summaries = append(out.Summaries, &p2p.Summary{Status: p2p.Summary_EQUAL})
	}

	return out, nil
}

func (c *wavePeerClient) Fetch(_ context.Context, in *p2p.FetchRequest, _ ...grpc.CallOption) (grpc.ServerStreamingClient[p2p.FetchResponse], error) {
	c.mu.Lock()
	c.blocks = append(c.blocks, in.Blocks...)
	c.mu.Unlock()
	c.once.Do(c.onFirstFetch)
	return emptyFetch{}, nil
}

// siteIndex resolves every site URL to one server.
type siteIndex struct {
	*blob.Index
	server peer.ID
}

func (s siteIndex) ResolveSiteURL(context.Context, string) (peer.AddrInfo, error) {
	return peer.AddrInfo{ID: s.server}, nil
}

// peerstoreHost is a fakeSelfHost with a peerstore.
type peerstoreHost struct {
	*fakeSelfHost
	ps peerstore.Peerstore
}

func (h *peerstoreHost) Peerstore() peerstore.Peerstore { return h.ps }

// TestFetchBlockAsksForClosedAreasOnlyForReaders checks that in server mode a
// caller gets a missing block of a closed area fetched only when it reads the
// area, so an anonymous /ipfs request can't make the node fetch private files.
func TestFetchBlockAsksForClosedAreasOnlyForReaders(t *testing.T) {
	alice := coretest.NewTester("alice")
	self := coretest.NewTester("bob").Device.PeerID()
	server := coretest.NewTester("carol").Device.PeerID()

	db := storage.MakeTestDB(t)
	idx, err := blob.OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)

	space := alice.Account.Principal()
	clock := cclock.New()

	profile, err := blob.NewProfile(alice.Account, "Alice", "", "", blob.ProfileSettings{Private: true, SiteURL: "https://alice.example"}, clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, idx.Place(t.Context(), blob.Send{Area: blob.Area{Space: space, Kind: blob.AreaPublic}, Origin: blob.OriginLocal}, []blocks.Block{profile}))

	// A private document links an image this node lacks.
	img := merkledag.NewRawNode([]byte("a private image"))

	ts := clock.MustNow()
	change, err := blob.NewChange(alice.Account, cid.Undef, nil, 0, blob.ChangeBody{OpCount: 1, Ops: []blob.OpMap{
		blob.NewOpReplaceBlock(blob.Block{ID_Good: "img", Type: "Image", Link: "ipfs://" + img.Cid().String()}),
	}}, ts)
	require.NoError(t, err)
	ref, err := blob.NewRef(alice.Account, ts.UnixMilli(), change.CID, space, "/a", []cid.Cid{change.CID}, clock.MustNow(), blob.VisibilityPrivate)
	require.NoError(t, err)
	require.NoError(t, idx.Place(t.Context(), blob.Send{Area: blob.Area{Space: space, Kind: blob.AreaPrivate}, Origin: blob.OriginLocal}, []blocks.Block{change, ref}))

	ps, err := pstoremem.NewPeerstore()
	require.NoError(t, err)
	t.Cleanup(func() { _ = ps.Close() })

	var asked []peer.ID

	svc := &Service{
		log:   zap.NewNop(),
		db:    db,
		index: siteIndex{Index: idx, server: server},
		host:  &peerstoreHost{fakeSelfHost: &fakeSelfHost{id: self}, ps: ps},
		rbsrClient: func(_ context.Context, pid peer.ID, _ ...multiaddr.Multiaddr) (p2p.SyncingClient, error) {
			asked = append(asked, pid)
			return &stingyPeerClient{blocks: map[cid.Cid]blocks.Block{img.Cid(): img}}, nil
		},
	}

	anonymous := blob.WithServerMode(t.Context())
	_, err = svc.FetchBlock(anonymous, img.Cid())
	require.Error(t, err)
	require.Empty(t, asked, "an anonymous caller must not make the node fetch a private block")

	member := blob.WithAuthenticatedCaller(blob.WithServerMode(t.Context()), space)
	blk, err := svc.FetchBlock(member, img.Cid())
	require.NoError(t, err)
	require.Equal(t, img.RawData(), blk.RawData())
	require.Equal(t, []peer.ID{server}, asked)
}

// PeerCanRead lets the server read every area.
func (s siteIndex) PeerCanRead(_ context.Context, pid peer.ID, _ blob.Area) (bool, error) {
	return pid == s.server, nil
}

// Network is a network with no connected peers.
func (h *peerstoreHost) Network() network.Network { return peerlessNetwork{h.fakeSelfHost.Network()} }

type peerlessNetwork struct {
	network.Network
}

func (peerlessNetwork) Peers() []peer.ID { return nil }
