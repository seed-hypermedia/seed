package syncing

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/core"
	"seed/backend/core/coretest"
	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/storage"
	"seed/backend/testutil"
	"seed/backend/util/cclock"

	blocks "github.com/ipfs/go-block-format"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/multiformats/go-multiaddr"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	rpcpeer "google.golang.org/grpc/peer"
	"google.golang.org/grpc/status"
)

func TestAuthenticateToSite(t *testing.T) {
	ctx := t.Context()
	alice := coretest.NewTester("alice")
	bob := coretest.NewTester("bob")
	carol := coretest.NewTester("carol")
	space := alice.Account.Principal()
	server := alice.Device.PeerID()
	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(blob.SiteConfigResponse{PeerID: server.String()})
	}))
	defer site.Close()

	localDB, remoteDB := storage.MakeTestDB(t), storage.MakeTestDB(t)
	local, err := blob.OpenIndex(ctx, localDB, zap.NewNop())
	require.NoError(t, err)
	remote, err := blob.OpenIndex(ctx, remoteDB, zap.NewNop())
	require.NoError(t, err)
	clock := cclock.New()
	public := blob.Send{Area: blob.Area{Space: space, Kind: blob.AreaPublic}, Origin: blob.OriginLocal}
	profile, err := blob.NewProfile(alice.Account, "Alice", "", "", blob.ProfileSettings{Private: true, SiteURL: site.URL}, clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, remote.Place(ctx, public, []blocks.Block{profile}))
	grant, err := blob.NewCapability(alice.Account, bob.Account.Principal(), space, "", blob.RoleWriter, "", clock.MustNow())
	require.NoError(t, err)
	area := blob.Area{Space: space, Kind: blob.AreaDefault}
	require.NoError(t, remote.Place(ctx, blob.Send{Area: area, Origin: blob.OriginLocal}, []blocks.Block{grant}))

	client := &siteClient{idx: remote, server: NewServer(remoteDB, remote, -1, 0), caller: bob.Device.PeerID(), host: server}
	other := carol.Device.PeerID()
	alternate := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(blob.SiteConfigResponse{PeerID: other.String()})
	}))
	defer alternate.Close()
	otherDB := storage.MakeTestDB(t)
	otherIndex, err := blob.OpenIndex(ctx, otherDB, zap.NewNop())
	require.NoError(t, err)
	require.NoError(t, otherIndex.Place(ctx, public, []blocks.Block{profile}))
	otherClient := &siteClient{idx: otherIndex, server: NewServer(otherDB, otherIndex, -1, 0), caller: client.caller, host: other}
	keys := &fakeAuthKeyStore{keyPairs: []core.NamedKeyPair{{KeyPair: carol.Account}}}
	svc := &Service{
		cfg: config.Syncing{TimeoutPerPeer: time.Minute}, log: zap.NewNop(),
		scheduler:   newScheduler(nil, testConfig(time.Minute, 1)),
		peerBackoff: newPeerBackoff(),
		db:          localDB, index: local, host: &fakeSelfHost{id: client.caller}, keyStore: keys,
		p2pClient: func(_ context.Context, id peer.ID, _ ...multiaddr.Multiaddr) (p2p.P2PClient, error) {
			if id == other {
				return otherClient, nil
			}
			require.Equal(t, server, id)
			return client, nil
		},
		rbsrClient: func(_ context.Context, id peer.ID, _ ...multiaddr.Multiaddr) (p2p.SyncingClient, error) {
			if id == other {
				return otherClient, nil
			}
			require.Equal(t, server, id)
			return client, nil
		},
	}
	defer func() { close(svc.globalPersistFeeder().ch) }()
	signIn := func(key *core.KeyPair, url string) error {
		return svc.AuthenticateToSite(ctx, key.Principal(), url)
	}
	svc.cfg.NoPull = true
	require.Equal(t, codes.FailedPrecondition, status.Code(signIn(carol.Account, site.URL)))
	svc.cfg.NoPull, svc.cfg.NoDiscovery = false, true
	require.Equal(t, codes.FailedPrecondition, status.Code(signIn(carol.Account, site.URL)))
	svc.cfg.NoDiscovery = false
	require.Equal(t, codes.NotFound, status.Code(signIn(bob.Account, site.URL)))
	require.Empty(t, client.introduced)

	eids := map[string]entityScope{"hm://" + space.String() + "/notes": {Recursive: true}}
	pull := func(ctx context.Context) bool {
		t.Helper()
		require.NoError(t, svc.syncWithPeer(ctx, server, eids, &Progress{}, svc.computeAuthInfo(ctx, eids), nil, &sync.Map{}, svc.globalPersistFeeder()))
		member, err := local.IsPrivateMember(ctx, space, bob.Account.Principal())
		require.NoError(t, err)
		return member
	}
	hot := contextWithHotDiscovery(ctx)
	refresh := context.WithValue(hot, explicitRefreshKey{}, true)
	pullOther := func() {
		t.Helper()
		otherClient.fetches = nil
		require.NoError(t, svc.syncWithPeer(refresh, other, eids, &Progress{}, svc.computeAuthInfo(refresh, eids), nil, &sync.Map{}, svc.globalPersistFeeder()))
		require.Empty(t, otherClient.introduced)
		require.Equal(t, []string{"public"}, otherClient.fetches)
	}
	require.False(t, pull(hot), "discovery retrieves the Profile without a grant")
	require.Empty(t, client.introduced)
	pullOther()
	pathGrant, err := blob.NewCapability(alice.Account, carol.Account.Principal(), space, "/elsewhere", blob.RoleWriter, "", clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, local.Place(ctx, blob.Send{Area: area, Origin: blob.OriginLocal}, []blocks.Block{pathGrant}))
	client.fetches = nil
	require.False(t, pull(hot))
	require.Empty(t, client.introduced, "a path writer is not a private member")
	require.Equal(t, []string{"public"}, client.fetches)
	require.NoError(t, signIn(carol.Account, site.URL))
	require.False(t, pull(refresh), "authentication does not grant membership")
	keys.keyPairs = append(keys.keyPairs, core.NamedKeyPair{KeyPair: bob.Account})
	require.NoError(t, signIn(bob.Account, site.URL))
	pullOther()
	require.False(t, pull(ctx), "periodic sync waits for local membership")
	client.fetches = nil
	require.False(t, pull(hot), "a hot subscription still waits for membership")
	require.Equal(t, []string{"public"}, client.fetches)
	remote.ClearPeer(client.caller)
	local.ClearPeer(server)
	client.fetches = nil
	require.False(t, pull(refresh), "a disconnect loses the introduction")
	require.Equal(t, []string{"public"}, client.fetches)
	require.Equal(t, []core.Principal{carol.Account.Principal(), bob.Account.Principal()}, client.introduced)
	require.NoError(t, signIn(bob.Account, site.URL))
	client.fetches = nil
	require.True(t, pull(refresh), "explicit rediscovery retrieves the invitation")
	require.ElementsMatch(t, []string{"public", "default", "private"}, client.fetches)
	remote.ClearPeer(client.caller)
	local.ClearPeer(server)
	client.introduced = nil
	require.True(t, pull(ctx))
	require.Equal(t, []core.Principal{bob.Account.Principal()}, client.introduced, "known membership enables automatic sign-in")
	pullOther()

	// The explicitly chosen peer can differ from the Profile's server.
	require.NoError(t, signIn(bob.Account, alternate.URL))
	require.Equal(t, []core.Principal{bob.Account.Principal()}, otherClient.introduced)
}

// siteClient replaces the wire while keeping signature verification and the
// server's normal read checks on both RPCs.
type siteClient struct {
	p2p.P2PClient
	p2p.SyncingClient
	idx          *blob.Index
	server       *Server
	caller, host peer.ID
	introduced   []core.Principal
	fetches      []string
}

func (c *siteClient) Authenticate(_ context.Context, in *p2p.AuthenticateRequest, _ ...grpc.CallOption) (*p2p.AuthenticateResponse, error) {
	c.introduced = append(c.introduced, in.Account)
	return &p2p.AuthenticateResponse{}, c.idx.AuthenticatePeer(c.caller, in.Account, c.host, time.UnixMilli(in.Timestamp), in.Signature)
}

func (c *siteClient) incoming(ctx context.Context) context.Context {
	return rpcpeer.NewContext(ctx, &rpcpeer.Peer{Addr: &net.UnixAddr{Name: c.caller.String()}})
}

func (c *siteClient) Summarize(ctx context.Context, in *p2p.SummarizeRequest, _ ...grpc.CallOption) (*p2p.SummarizeResponse, error) {
	return c.server.Summarize(c.incoming(ctx), in)
}

func (c *siteClient) Fetch(ctx context.Context, in *p2p.FetchRequest, _ ...grpc.CallOption) (grpc.ServerStreamingClient[p2p.FetchResponse], error) {
	if len(in.Ranges) > 0 {
		c.fetches = append(c.fetches, in.Ranges[0].Area.Name)
	}
	stream := testutil.NewMockedGRPCServerStream[*p2p.FetchResponse](c.incoming(ctx))
	err := c.server.Fetch(in, stream)
	close(stream.C)
	return siteStream{responses: stream.C}, err
}

type siteStream struct {
	grpc.ClientStream
	responses <-chan *p2p.FetchResponse
}

func (s siteStream) Recv() (*p2p.FetchResponse, error) {
	if msg, ok := <-s.responses; ok {
		return msg, nil
	}
	return nil, io.EOF
}
