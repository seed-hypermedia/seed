package syncing

import (
	"context"
	"io"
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
	ref, err := blob.NewRef(kp, ts.UnixMilli(), ch.CID, kp.Principal(), "/a", []cid.Cid{ch.CID}, ts.Add(blob.ClockPrecision), blob.VisibilityDefault)
	require.NoError(t, err)

	require.NoError(t, idx.Place(t.Context(), blob.Send{Area: area, Origin: blob.OriginLocal}, []blocks.Block{img, ch, ref}))

	push := func(peer *puttingPeer) []cid.Cid {
		sel := PushSelection{Area: area, Paths: []string{"/a"}}
		require.NoError(t, pushArea(t.Context(), db, idx.Get, peer, sel, nil))

		return peer.got
	}

	got := push(&puttingPeer{})
	require.NotContains(t, got, img.Cid(), "the peer has the image, so it must not come again")
	require.Contains(t, got, ch.CID, "the write that links the image asks whether the peer has it")

	got = push(&puttingPeer{lacks: map[cid.Cid]cid.Cid{ch.CID: img.Cid()}})
	require.Contains(t, got, img.Cid(), "the peer must get the image it lacks")
}

// puttingPeer holds every write of the ranges it's asked about. It records
// the blocks put into it, and for each key of lacks, says it misses the value.
type puttingPeer struct {
	equalPeerClient
	lacks map[cid.Cid]cid.Cid
	got   []cid.Cid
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

	if m, ok := s.peer.lacks[c]; ok {
		s.resp.Missing = append(s.resp.Missing, m.Bytes())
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
