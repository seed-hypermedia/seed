package syncing

import (
	"context"
	"io"
	"slices"
	"strconv"
	"testing"
	"time"

	"seed/backend/blob"
	"seed/backend/core/coretest"
	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/storage"

	"github.com/ipfs/boxo/ipld/merkledag"
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"google.golang.org/grpc"
)

// A push used to send the first block of every file in the space, though the
// peer had them all: 272 MB for each document published in a big space.
func TestPushSendsOnlyFilesThePeerLacks(t *testing.T) {
	kp := coretest.NewTester("alice").Account
	area := blob.Area{Space: kp.Principal(), Kind: blob.AreaDefault}

	db := storage.MakeTestDB(t)
	idx, err := blob.OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)

	img := merkledag.NewRawNode([]byte("the image's bytes"))
	ts := time.Now().Round(blob.ClockPrecision)
	ch, err := blob.NewChange(kp, cid.Undef, nil, 0, blob.ChangeBody{OpCount: 1, Ops: []blob.OpMap{
		blob.NewOpReplaceBlock(blob.Block{ID_Good: "img", Type: "Image", Link: "ipfs://" + img.Cid().String()}),
	}}, ts)
	require.NoError(t, err)
	ref, err := blob.NewRef(kp, ts.UnixMilli(), ch.CID, kp.Principal(), "/a/b", []cid.Cid{ch.CID}, ts.Add(blob.ClockPrecision), blob.VisibilityDefault)
	require.NoError(t, err)

	require.NoError(t, idx.Place(t.Context(), blob.Send{Area: area, Origin: blob.OriginLocal}, []blocks.Block{img, ch, ref}))

	sel := PushSelection{Area: area, Paths: []string{"/a"}, PushOptions: PushOptions{Recursive: true}}
	push := func(peer *puttingPeer) []cid.Cid {
		require.NoError(t, pushArea(t.Context(), db, idx.Get, peer, sel, nil))
		require.NotEmpty(t, peer.checks, "the child document must be reconciled")

		return peer.got
	}

	require.Empty(t, push(&puttingPeer{}), "equal ranges must not replay writes or files")

	// Only the dial-only CLI needs to repair files during the push itself.
	sel.RepairFiles = true
	got := push(&puttingPeer{})
	require.NotContains(t, got, img.Cid(), "the peer has the image, so it must not come again")
	require.Contains(t, got, ch.CID, "the write that links the image asks whether the peer has it")

	got = push(&puttingPeer{lacks: map[cid.Cid][]cid.Cid{ch.CID: {img.Cid()}}})
	require.Contains(t, got, img.Cid(), "the peer must get the image it lacks")

	// Repeated links to one file must not use up the repair budget.
	comment, err := blob.NewComment(kp, "", kp.Principal(), kp.Principal(), "/a/b", []cid.Cid{ch.CID}, cid.Undef, cid.Undef,
		[]blob.CommentBlock{{Block: blob.Block{Type: "Image", Link: "ipfs://" + img.Cid().String()}}}, blob.VisibilityDefault, ts.Add(2*blob.ClockPrecision))
	require.NoError(t, err)
	require.NoError(t, idx.Place(t.Context(), blob.Send{Area: area, Origin: blob.OriginLocal}, []blocks.Block{comment}))
	require.Len(t, push(&puttingPeer{}), 1, "one probe per file across document and comment ranges")

	// The peer can report only the first page of missing parts. Only the
	// first and last are available here. Both must go, and probes don't count.
	last := merkledag.NewRawNode([]byte("last image"))
	other, err := blob.NewComment(kp, "", kp.Principal(), kp.Principal(), "/a/b", []cid.Cid{ch.CID}, cid.Undef, cid.Undef,
		[]blob.CommentBlock{{Block: blob.Block{Type: "Image", Link: "ipfs://" + last.Cid().String()}}}, blob.VisibilityDefault, ts.Add(3*blob.ClockPrecision))
	require.NoError(t, err)
	require.NoError(t, idx.Place(t.Context(), blob.Send{Area: area, Origin: blob.OriginLocal}, []blocks.Block{last, other}))
	page := []cid.Cid{img.Cid()}
	for i := range maxMissing - 1 {
		page = append(page, merkledag.NewRawNode([]byte(strconv.Itoa(i))).Cid())
	}

	for _, repair := range []bool{true, false} {
		sel.RepairFiles = repair
		peer := &puttingPeer{empty: !repair, lacks: map[cid.Cid][]cid.Cid{ch.CID: page, other.CID: {last.Cid()}}}
		var progress PushProgress

		require.NoError(t, pushArea(t.Context(), db, idx.Get, peer, sel, func(p PushProgress) error {
			progress = p
			return nil
		}))
		require.Contains(t, peer.got, img.Cid())
		require.Contains(t, peer.got, last.Cid())
		require.Equal(t, progress.Announced-progress.Known+2, progress.Wanted)
		require.Equal(t, progress.Wanted, progress.Processed)
		require.Zero(t, progress.Failed)
	}

	// Neither write fills the reply alone. Together, their unavailable
	// links hide the one image we can send.
	page[0] = merkledag.NewRawNode([]byte("unavailable")).Cid()
	sel.RepairFiles = true
	got = push(&puttingPeer{lacks: map[cid.Cid][]cid.Cid{
		ch.CID:    page[:maxMissing/2],
		other.CID: append(page[maxMissing/2:], last.Cid()),
	}})
	require.Contains(t, got, last.Cid())

	// Even one write fills the reply. Don't silently pass or loop.
	peer := &puttingPeer{lacks: map[cid.Cid][]cid.Cid{ch.CID: page}}
	require.Error(t, pushArea(t.Context(), db, idx.Get, peer, sel, nil))
}

// puttingPeer holds every write unless empty is set. It records
// the blocks put into it and reports the links it still lacks, up to the cap.
type puttingPeer struct {
	equalPeerClient
	empty bool
	lacks map[cid.Cid][]cid.Cid
	got   []cid.Cid
}

func (p *puttingPeer) Summarize(ctx context.Context, in *p2p.SummarizeRequest, opts ...grpc.CallOption) (*p2p.SummarizeResponse, error) {
	out, err := p.equalPeerClient.Summarize(ctx, in, opts...)
	if p.empty {
		for _, sum := range out.Summaries {
			sum.Status = p2p.Summary_OK
			sum.Buckets = []*p2p.Bucket{{}}
		}
	}

	return out, err
}

func (p *puttingPeer) Put(context.Context, ...grpc.CallOption) (grpc.BidiStreamingClient[p2p.PutRequest, p2p.PutResponse], error) {
	return &puttingStream{peer: p, closed: make(chan struct{})}, nil
}

type puttingStream struct {
	grpc.ClientStream
	peer   *puttingPeer
	resp   p2p.PutResponse
	closed chan struct{}
	done   bool
}

func (s *puttingStream) Send(in *p2p.PutRequest) error {
	c, err := cid.Cast(in.Cid)
	if err != nil {
		return err
	}

	s.peer.got = append(s.peer.got, c)
	s.resp.Stored++

	for _, m := range s.peer.lacks[c] {
		if len(s.resp.Missing) == maxMissing {
			break
		}

		if !slices.Contains(s.peer.got, m) {
			s.resp.Missing = append(s.resp.Missing, m.Bytes())
		}
	}

	return nil
}

func (s *puttingStream) CloseSend() error {
	close(s.closed)
	return nil
}

func (s *puttingStream) Recv() (*p2p.PutResponse, error) {
	<-s.closed

	if s.done {
		return nil, io.EOF
	}

	s.done = true

	return &s.resp, nil
}
