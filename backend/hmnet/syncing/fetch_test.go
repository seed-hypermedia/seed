package syncing

import (
	"context"
	"fmt"
	"io"
	"sync"
	"testing"
	"time"

	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/core/coretest"
	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/storage"
	"seed/backend/util/cclock"

	blocks "github.com/ipfs/go-block-format"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/multiformats/go-multiaddr"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestSyncWithPeerContinuesActiveFetch(t *testing.T) {
	testPeerFetch(t, peerFetchCase{mode: "progress", downloaded: 8})
}

func TestSyncWithPeerFetchStops(t *testing.T) {
	for _, tc := range []peerFetchCase{
		{mode: "stall", err: context.DeadlineExceeded},
		{mode: "progress_then_stall", downloaded: 1, err: context.DeadlineExceeded},
		{mode: "duplicates", downloaded: 1, err: context.DeadlineExceeded},
		{mode: "other_peer_progress", err: context.DeadlineExceeded},
		{mode: "cancel_parent", downloaded: 1, code: codes.Canceled},
		{mode: "parent_deadline", err: context.DeadlineExceeded},
		{mode: "dial_stall", err: context.DeadlineExceeded},
		{mode: "closed", downloaded: 1},
		{mode: "empty"},
		{mode: "fetch_error", code: codes.Unavailable},
		{mode: "stream_error", downloaded: 1, code: codes.Unavailable},
	} {
		t.Run(tc.mode, func(t *testing.T) { testPeerFetch(t, tc) })
	}
}

type peerFetchCase struct {
	mode       string
	downloaded int
	err        error
	code       codes.Code
}

// Run the actual requester with a real index and a controlled Fetch stream.
// A peer budget is shorter than the full stream, but longer than each gap.
func testPeerFetch(t *testing.T, tc peerFetchCase) {
	t.Helper()

	const peerTimeout = 200 * time.Millisecond

	alice := coretest.NewTester("alice")
	db := storage.MakeTestDB(t)
	idx, err := blob.OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)

	prog := &Progress{}

	parentTimeout := 3 * time.Second
	if tc.mode == "parent_deadline" {
		parentTimeout = 350 * time.Millisecond
	}

	parent, cancel := context.WithTimeout(t.Context(), parentTimeout)
	defer cancel()

	client := &peerFetchClient{mode: tc.mode, cancelParent: cancel, prog: prog}
	clock := cclock.New()
	for i := range 8 {
		profile, err := blob.NewProfile(alice.Account, fmt.Sprintf("Alice %d", i), "", "", blob.ProfileSettings{}, clock.MustNow())
		require.NoError(t, err)
		client.blocks = append(client.blocks, profile)
	}

	svc := &Service{
		cfg:         config.Syncing{TimeoutPerPeer: peerTimeout},
		log:         zap.NewNop(),
		db:          db,
		index:       idx,
		host:        &fakeSelfHost{id: coretest.NewTester("bob").Device.PeerID()},
		peerBackoff: newPeerBackoff(),
		rbsrClient: func(ctx context.Context, _ peer.ID, _ ...multiaddr.Multiaddr) (p2p.SyncingClient, error) {
			if tc.mode == "dial_stall" {
				<-ctx.Done()
				return nil, ctx.Err()
			}

			return client, nil
		},
	}

	pf := startPersistFeeder(t.Context(), idx, zap.NewNop())
	t.Cleanup(func() { close(pf.ch) })
	start := time.Now()
	err = svc.syncWithPeer(parent, coretest.NewTester("carol").Device.PeerID(), map[string]entityScope{
		"hm://" + alice.Account.Principal().String(): {Recursive: true},
	}, prog, nil, nil, &sync.Map{}, pf)

	switch {
	case tc.err != nil:
		require.ErrorIs(t, err, tc.err)
	case tc.code != codes.OK:
		require.Equal(t, tc.code, status.Code(err))
	default:
		require.NoError(t, err)
	}

	if tc.mode != "cancel_parent" && tc.mode != "parent_deadline" {
		require.NoError(t, parent.Err(), "a stalled peer must stop before the discovery budget ends")
	}

	if tc.mode == "cancel_parent" {
		require.ErrorIs(t, parent.Err(), context.Canceled)
	}

	persisted := 0
	for _, b := range client.blocks {
		has, err := idx.Has(t.Context(), b.Cid())
		require.NoError(t, err)

		if has {
			persisted++
		}
	}

	if tc.mode == "other_peer_progress" {
		// Progress is shared across peers, but another peer must not renew this
		// stalled peer's budget.
		require.Positive(t, prog.BlobsDownloaded.Load())
		require.Zero(t, persisted)
	} else {
		require.EqualValues(t, prog.BlobsDownloaded.Load(), persisted, "received blocks must be persisted before returning")

		if tc.mode == "parent_deadline" {
			require.ErrorIs(t, parent.Err(), context.DeadlineExceeded)
			require.Positive(t, persisted)
			require.Less(t, persisted, len(client.blocks))
		} else {
			require.Equal(t, tc.downloaded, persisted)
		}
	}

	if tc.mode == "progress" {
		require.Greater(t, time.Since(start), peerTimeout, "the fetch must outlive the original peer deadline")
	}

	if tc.mode == "progress_then_stall" || tc.mode == "duplicates" {
		require.GreaterOrEqual(t, time.Since(client.firstBlock), peerTimeout, "progress must grant a fresh peer budget")
	}

	svc.inflight.Range(func(key, _ any) bool {
		t.Errorf("inflight claim %v was not released", key)
		return true
	})
}

type peerFetchClient struct {
	p2p.SyncingClient
	mode         string
	blocks       []blocks.Block
	cancelParent context.CancelFunc
	prog         *Progress
	firstBlock   time.Time
}

func (c *peerFetchClient) Summarize(_ context.Context, in *p2p.SummarizeRequest, _ ...grpc.CallOption) (*p2p.SummarizeResponse, error) {
	out := &p2p.SummarizeResponse{}
	for range in.Checks {
		out.Summaries = append(out.Summaries, &p2p.Summary{Status: p2p.Summary_DENIED})
	}

	return out, nil
}

func (c *peerFetchClient) Fetch(ctx context.Context, in *p2p.FetchRequest, _ ...grpc.CallOption) (grpc.ServerStreamingClient[p2p.FetchResponse], error) {
	if c.mode == "fetch_error" {
		return nil, status.Error(codes.Unavailable, "fetch failed")
	}

	for _, r := range in.Ranges {
		if r.Area.Name == string(blob.AreaPublic) {
			return &peerFetchStream{ctx: ctx, client: c}, nil
		}
	}

	return emptyFetch{}, nil
}

type peerFetchStream struct {
	grpc.ClientStream
	ctx    context.Context
	client *peerFetchClient
	sent   int
}

func (s *peerFetchStream) Recv() (*p2p.FetchResponse, error) {
	c := s.client
	if c.mode == "empty" || (c.mode == "closed" && s.sent > 0) || s.sent == len(c.blocks) {
		return nil, io.EOF
	}

	if c.mode == "stream_error" && s.sent > 0 {
		return nil, status.Error(codes.Unavailable, "stream failed")
	}

	if c.mode == "stall" || (c.mode == "progress_then_stall" && s.sent > 0) {
		<-s.ctx.Done()
		return nil, status.FromContextError(s.ctx.Err()).Err()
	}

	timer := time.NewTimer(60 * time.Millisecond)
	defer timer.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return nil, status.FromContextError(s.ctx.Err()).Err()
		case <-timer.C:
		}

		if c.mode == "other_peer_progress" {
			c.prog.BlobsDownloaded.Add(1)
			timer.Reset(60 * time.Millisecond)
			continue
		}

		break
	}

	b := c.blocks[s.sent]
	if c.firstBlock.IsZero() {
		c.firstBlock = time.Now()
	}

	if c.mode != "duplicates" {
		s.sent++
	}

	if c.mode == "cancel_parent" {
		c.cancelParent()
	}

	return &p2p.FetchResponse{Cid: b.Cid().Bytes(), Data: b.RawData()}, nil
}
