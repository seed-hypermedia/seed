package syncing

import (
	"context"
	"runtime"
	"testing"
	"time"

	"seed/backend/blob"
	"seed/backend/core"
	"seed/backend/core/coretest"
	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/storage"
	"seed/backend/testutil"

	"github.com/ipfs/boxo/exchange"
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestInboundReconcileLimiterAutoScalesWithGOMAXPROCS(t *testing.T) {
	old := runtime.GOMAXPROCS(2)
	defer runtime.GOMAXPROCS(old)

	l := newInboundReconcileLimiter(0, time.Second)
	require.NotNil(t, l)
	require.Equal(t, 4, l.limit)
}

func TestInboundReconcileLimiterHasMinimumAutoLimit(t *testing.T) {
	old := runtime.GOMAXPROCS(1)
	defer runtime.GOMAXPROCS(old)

	l := newInboundReconcileLimiter(0, time.Second)
	require.NotNil(t, l)
	require.Equal(t, 2, l.limit)
}

func TestInboundReconcileLimiterDefaultsToThreeSecondWait(t *testing.T) {
	l := newInboundReconcileLimiter(1, 0)
	require.NotNil(t, l)
	require.Equal(t, 3*time.Second, l.wait)
}

func TestInboundReconcileLimiterUnlimited(t *testing.T) {
	require.Nil(t, newInboundReconcileLimiter(-1, time.Second))
}

func TestInboundReconcileLimiterRejectsAfterWait(t *testing.T) {
	l := &inboundReconcileLimiter{
		sem:   make(chan struct{}, 1),
		wait:  0,
		limit: 1,
	}

	release, err := l.acquire(t.Context())
	require.NoError(t, err)
	defer release()

	_, err = l.acquire(t.Context())
	require.Error(t, err)

	stat, ok := status.FromError(err)
	require.True(t, ok)
	require.Equal(t, codes.ResourceExhausted, stat.Code())
}

func TestInboundReconcileLimiterReleaseFreesSlot(t *testing.T) {
	l := &inboundReconcileLimiter{
		sem:   make(chan struct{}, 1),
		wait:  time.Second,
		limit: 1,
	}

	release, err := l.acquire(t.Context())
	require.NoError(t, err)
	release()

	release, err = l.acquire(t.Context())
	require.NoError(t, err)
	release()
}

func TestPushBlobsUnavailableDuringReindex(t *testing.T) {
	db := storage.MakeTestDB(t)
	idx := &fakeServerIndex{reindexInfo: blob.ReindexInfo{State: blob.ReindexStateInProgress}}
	srv := &Server{
		db:      db,
		index:   idx,
		bitswap: fakeBitswap{},
		log:     zap.NewNop(),
	}
	stream := testutil.NewMockedGRPCServerStream[*p2p.PushBlobsProgress](t.Context())
	blk := blocks.NewBlock([]byte("hello"))
	space := coretest.NewTester("alice").Account.Principal()

	err := srv.PushBlobs(&p2p.PushBlobsRequest{
		Area: &p2p.Area{Space: space.String(), Name: string(blob.AreaPublic)},
		Cids: []string{blk.Cid().String()},
	}, stream)
	require.Error(t, err)

	stat, ok := status.FromError(err)
	require.True(t, ok)
	require.Equal(t, codes.Unavailable, stat.Code())
	require.Equal(t, 0, idx.placeCalls)
}

type fakeServerIndex struct {
	reindexInfo blob.ReindexInfo
	placeCalls  int
}

func (f *fakeServerIndex) Place(context.Context, blob.Send, []blocks.Block) error {
	f.placeCalls++
	return nil
}

func (f *fakeServerIndex) Get(context.Context, cid.Cid) (blocks.Block, error) {
	panic("unexpected Get call")
}

func (f *fakeServerIndex) PeerCanRead(context.Context, peer.ID, blob.Area) (bool, error) {
	return false, nil
}

func (f *fakeServerIndex) PeerIsPrivateMember(context.Context, peer.ID, core.Principal) (bool, error) {
	return false, nil
}

func (f *fakeServerIndex) IsOpen(context.Context, blob.Area) (bool, error) {
	return true, nil
}

func (f *fakeServerIndex) ReindexInfo() blob.ReindexInfo {
	return f.reindexInfo
}

type fakeBitswap struct{}

func (fakeBitswap) NewSession(context.Context) exchange.Fetcher {
	panic("unexpected bitswap session during reindex rejection test")
}

func (fakeBitswap) FindProvidersAsync(context.Context, cid.Cid, int) <-chan peer.AddrInfo {
	panic("unexpected provider lookup during reindex rejection test")
}
