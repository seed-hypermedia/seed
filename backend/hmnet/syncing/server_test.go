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

	"github.com/ipfs/boxo/ipld/merkledag"
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"google.golang.org/grpc"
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

func TestPutUnavailableDuringReindex(t *testing.T) {
	db := storage.MakeTestDB(t)
	idx := &fakeServerIndex{reindexInfo: blob.ReindexInfo{State: blob.ReindexStateInProgress}}
	srv := &Server{
		db:    db,
		index: idx,
		log:   zap.NewNop(),
	}

	stream := testutil.NewMockedGRPCServerStream[*p2p.PutResponse](t.Context())
	err := srv.Put(putStream{stream})
	require.Error(t, err)

	stat, ok := status.FromError(err)
	require.True(t, ok)
	require.Equal(t, codes.Unavailable, stat.Code())
	require.Equal(t, 0, idx.placeCalls)
}

// putStream is a Put stream that never receives anything: the server must
// refuse before reading.
type putStream struct {
	*testutil.MockedGRPCServerStream[*p2p.PutResponse]
}

func (putStream) Recv() (*p2p.PutRequest, error) {
	panic("unexpected Recv during reindex rejection test")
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

// TestPutMissingStaysInTheArea checks that what a Put reports missing comes
// only from blocks held in the area put into. Otherwise a caller could put a
// block that links to a block held only in a closed area, and learn which
// blocks that one links to.
func TestPutMissingStaysInTheArea(t *testing.T) {
	db := storage.MakeTestDB(t)
	idx, err := blob.OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)

	space := coretest.NewTester("alice").Account.Principal()
	private := blob.Area{Space: space, Kind: blob.AreaPrivate}
	public := blob.Area{Space: space, Kind: blob.AreaPublic}

	// A file held in the private area, whose chunk this node lacks.
	chunk := merkledag.NewRawNode([]byte("secret chunk"))
	root := merkledag.NodeWithData([]byte("root"))
	require.NoError(t, root.AddNodeLink("chunk", chunk))
	require.NoError(t, idx.Place(t.Context(), blob.Send{Area: private, Origin: blob.OriginLocal}, []blocks.Block{root}))

	// A block in the public area that links to the private root.
	probe := merkledag.NodeWithData([]byte("probe"))
	require.NoError(t, probe.AddNodeLink("root", root))
	require.NoError(t, idx.Place(t.Context(), blob.Send{Area: public, Origin: blob.OriginLocal}, []blocks.Block{probe}))

	srv := &Server{db: db, index: idx, log: zap.NewNop()}

	missing, err := srv.missingFor(t.Context(), public, []cid.Cid{probe.Cid()})
	require.NoError(t, err)
	require.NotContains(t, missing, chunk.Cid().Bytes(), "the private file's chunk must not be reported through a public put")
	require.Contains(t, missing, cid.NewCidV1(cid.DagProtobuf, root.Cid().Hash()).Bytes(), "a file held only in another area is reported like one the node lacks, so the answer doesn't tell it exists")

	// Put into the private area, the same block reports the chunk.
	missing, err = srv.missingFor(t.Context(), private, []cid.Cid{root.Cid()})
	require.NoError(t, err)
	require.Contains(t, missing, chunk.Cid().Bytes())
}

// TestPushSkipsRangesItHoldsNothingIn checks that a push doesn't ask the peer
// about a range this node holds nothing in. Its key would tell the peer the
// path of a private document this node only names, such as one a pushed
// document links to.
func TestPushSkipsRangesItHoldsNothingIn(t *testing.T) {
	db := storage.MakeTestDB(t)

	space := coretest.NewTester("alice").Account.Principal()
	private := blob.Area{Space: space, Kind: blob.AreaPrivate}

	c := &equalPeerClient{}
	wants, announced, err := pushWants(t.Context(), db, c, []syncRange{indexRange(private, blob.SyncIndexKey(blob.IndexDoc, "/secret-plans"))})
	require.NoError(t, err)
	require.Empty(t, wants)
	require.Zero(t, announced)
	require.Empty(t, c.checks, "the peer must not hear about a range this node holds nothing in")
}

// equalPeerClient records the ranges it's asked to summarize and answers
// that they're equal.
type equalPeerClient struct {
	p2p.SyncingClient
	checks []*p2p.RangeCheck
}

func (c *equalPeerClient) Summarize(_ context.Context, in *p2p.SummarizeRequest, _ ...grpc.CallOption) (*p2p.SummarizeResponse, error) {
	c.checks = append(c.checks, in.Checks...)

	out := &p2p.SummarizeResponse{}
	for range in.Checks {
		out.Summaries = append(out.Summaries, &p2p.Summary{Status: p2p.Summary_EQUAL})
	}

	return out, nil
}

// TestRequesterKeepsToWhatItAsked checks that a peer can't make this node
// pull more than it asked for: Locate may only point at one document's doc or
// comment entry, and a summary's buckets must stay inside the range checked.
func TestRequesterKeepsToWhatItAsked(t *testing.T) {
	space := coretest.NewTester("alice").Account.Principal()
	area := blob.Area{Space: space, Kind: blob.AreaPrivate}

	doc := indexRange(area, blob.SyncIndexKey(blob.IndexDoc, "/a"))
	comments := indexRange(area, blob.SyncIndexKey(blob.IndexComment, "/a"))
	contact := indexRange(area, blob.SyncIndexKey(blob.IndexContact, ""))
	subtree := syncRange{area: area, start: blob.SyncIndexKey(blob.IndexDoc, "/a"), end: prefixEnd(blob.SyncIndexKey(blob.IndexDoc, "/b"))}
	wholeArea := syncRange{area: area}

	c := &locatingPeerClient{ranges: []*p2p.Range{doc.toProto(), comments.toProto(), contact.toProto(), subtree.toProto(), wholeArea.toProto()}}
	rq := &requester{c: c}

	got, err := rq.locate(t.Context(), []string{"hm://" + space.String() + "/zQ3shXXXXXXXXX"})
	require.NoError(t, err)
	require.Equal(t, []syncRange{doc, comments}, got)

	r := syncRange{area: area, start: []byte("b"), end: []byte("d")}

	end, err := bucketEnd(r, r.start, []byte("c"), false)
	require.NoError(t, err)
	require.Equal(t, []byte("c"), end)

	end, err = bucketEnd(r, []byte("c"), nil, true)
	require.NoError(t, err)
	require.Equal(t, r.end, end)

	_, err = bucketEnd(r, r.start, []byte("e"), true)
	require.Error(t, err, "a bucket must not end past the range")

	_, err = bucketEnd(r, []byte("c"), []byte("c"), false)
	require.Error(t, err, "a bucket must end past the one before it")

	_, err = bucketEnd(r, r.start, nil, false)
	require.Error(t, err, "only the last bucket may end where the range does")
}

// locatingPeerClient answers every Locate with the same ranges.
type locatingPeerClient struct {
	p2p.SyncingClient
	ranges []*p2p.Range
}

func (c *locatingPeerClient) Resolve(context.Context, *p2p.ResolveRequest, ...grpc.CallOption) (*p2p.ResolveResponse, error) {
	return &p2p.ResolveResponse{Ranges: c.ranges}, nil
}
