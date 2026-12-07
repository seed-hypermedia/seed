package syncing

import (
	"context"
	"errors"
	"fmt"
	"io"
	"runtime"
	"seed/backend/blob"
	"seed/backend/core"
	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/hmnet/syncing/rbsr"
	"seed/backend/logging"
	"time"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/libp2p/go-libp2p/core/peer"
	"go.uber.org/zap"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	rpcpeer "google.golang.org/grpc/peer"
	"google.golang.org/grpc/status"

	"seed/backend/util/longrunning"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
)

// Server is the RPC handler for the syncing service.
type Server struct {
	db               *sqlitex.Pool
	index            blobIndex
	bitswap          bitswap
	dial             netDialFunc
	log              *zap.Logger
	reconcileLimiter *inboundReconcileLimiter
}

type blobIndex interface {
	Place(context.Context, blob.Send, []blocks.Block) error
	Get(context.Context, cid.Cid) (blocks.Block, error)
	PeerCanRead(context.Context, peer.ID, blob.Area) (bool, error)
	PeerIsPrivateMember(context.Context, peer.ID, core.Principal) (bool, error)
	IsOpen(context.Context, blob.Area) (bool, error)
	ReindexInfo() blob.ReindexInfo
}

// NewServer creates a new RPC handler instance.
// It has to be further registered with the actual [grpc.Server].
// dial opens a Syncing client to a peer, which a push uses to fetch the
// pushed blobs back from the pusher.
func NewServer(db *sqlitex.Pool, index *blob.Index, bswap bitswap, dial netDialFunc, maxInboundReconciles int, inboundReconcileWait time.Duration) *Server {
	return &Server{
		db:               db,
		index:            index,
		bitswap:          bswap,
		dial:             dial,
		log:              logging.New("seed/network", logging.GetLogLevel("seed/network").String()),
		reconcileLimiter: newInboundReconcileLimiter(maxInboundReconciles, inboundReconcileWait),
	}
}

const defaultInboundReconcileWait = 3 * time.Second

type inboundReconcileLimiter struct {
	sem   chan struct{}
	wait  time.Duration
	limit int
}

func newInboundReconcileLimiter(limit int, wait time.Duration) *inboundReconcileLimiter {
	if limit < 0 {
		MReconcileServerLimiterLimit.Set(-1)
		return nil
	}
	if limit == 0 {
		limit = 2 * runtime.GOMAXPROCS(0)
		if limit < 2 {
			limit = 2
		}
	}
	if wait <= 0 {
		wait = defaultInboundReconcileWait
	}
	MReconcileServerLimiterLimit.Set(float64(limit))
	return &inboundReconcileLimiter{
		sem:   make(chan struct{}, limit),
		wait:  wait,
		limit: limit,
	}
}

func (s *Server) acquireReconcileSlot(ctx context.Context) (func(), error) {
	if s.reconcileLimiter == nil {
		MReconcileServerLimiterWaitSeconds.Observe(0)
		MReconcileServerLimiterAcceptedTotal.Inc()
		return func() {}, nil
	}
	return s.reconcileLimiter.acquire(ctx)
}

func (l *inboundReconcileLimiter) acquire(ctx context.Context) (func(), error) {
	if err := ctx.Err(); err != nil {
		return nil, status.FromContextError(err).Err()
	}

	start := time.Now()
	select {
	case l.sem <- struct{}{}:
		MReconcileServerLimiterWaitSeconds.Observe(0)
		MReconcileServerLimiterAcceptedTotal.Inc()
		MReconcileServerLimiterInFlight.Inc()
		return func() {
			<-l.sem
			MReconcileServerLimiterInFlight.Dec()
		}, nil
	default:
	}

	MReconcileServerLimiterWaiting.Inc()
	defer MReconcileServerLimiterWaiting.Dec()

	timer := time.NewTimer(l.wait)
	defer timer.Stop()

	select {
	case l.sem <- struct{}{}:
		MReconcileServerLimiterWaitSeconds.Observe(time.Since(start).Seconds())
		MReconcileServerLimiterAcceptedTotal.Inc()
		MReconcileServerLimiterInFlight.Inc()
		return func() {
			<-l.sem
			MReconcileServerLimiterInFlight.Dec()
		}, nil
	case <-timer.C:
		MReconcileServerLimiterWaitSeconds.Observe(time.Since(start).Seconds())
		MReconcileServerLimiterRejectedTotal.Inc()
		return nil, status.Errorf(codes.ResourceExhausted, "reconcile server busy: %d concurrent requests, waited %s", l.limit, l.wait)
	case <-ctx.Done():
		MReconcileServerLimiterWaitSeconds.Observe(time.Since(start).Seconds())
		return nil, status.FromContextError(ctx.Err()).Err()
	}
}

// RegisterServer registers the instance with the gRPC server.
func (s *Server) RegisterServer(srv grpc.ServiceRegistrar) {
	p2p.RegisterSyncingServer(srv, s)
}

// checkRead fails unless the calling peer reads the area.
func (s *Server) checkRead(ctx context.Context, a blob.Area) error {
	pid, err := getRemoteID(ctx)
	if err != nil {
		return status.Errorf(codes.Unauthenticated, "unknown peer: %v", err)
	}

	ok, err := s.index.PeerCanRead(ctx, pid, a)
	if err != nil {
		return err
	}

	if !ok {
		return status.Errorf(codes.PermissionDenied, "peer %s doesn't read %s: introduce yourself with a reader's account key first", pid, a)
	}

	return nil
}

// ReconcileArea reconciles the set of blobs this node serves in an area with
// the caller's set.
func (s *Server) ReconcileArea(ctx context.Context, in *p2p.ReconcileAreaRequest) (*p2p.ReconcileAreaResponse, error) {
	a, err := areaFromProto(in.Area)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, err.Error())
	}

	if err := s.checkRead(ctx, a); err != nil {
		return nil, err
	}

	release, err := s.acquireReconcileSlot(ctx)
	if err != nil {
		return nil, err
	}
	defer release()

	totalStart := time.Now()
	rangesBucket := bucketCountLog2(len(in.Ranges))
	filtersBucket := bucketCountLog2(len(in.Filters))
	defer func() {
		MReconcileServerTotalSeconds.WithLabelValues(rangesBucket, filtersBucket).Observe(time.Since(totalStart).Seconds())
	}()
	MReconcileServerFilterSize.Observe(float64(len(in.Filters)))

	if st := s.index.ReindexInfo().State; st == blob.ReindexStatePending || st == blob.ReindexStateInProgress {
		return nil, status.Error(codes.Unavailable, "server is reindexing blobs; retry later")
	}

	loadStart := time.Now()
	var store rbsr.Store

	if err := s.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		var err error

		store, err = loadAreaStore(conn, a, in.Filters)
		return err
	}); err != nil {
		return nil, err
	}

	MReconcileServerPhaseSeconds.WithLabelValues("load_store").Observe(time.Since(loadStart).Seconds())
	MReconcileServerStoreSize.Observe(float64(store.Size()))

	sessionStart := time.Now()
	ne, err := rbsr.NewSession(store, rbsrMsgSizeBytes)
	MReconcileServerPhaseSeconds.WithLabelValues("rbsr_session").Observe(time.Since(sessionStart).Seconds())

	if err != nil {
		return nil, err
	}

	reconcileStart := time.Now()
	out, err := ne.Reconcile(in.Ranges)
	MReconcileServerPhaseSeconds.WithLabelValues("rbsr_reconcile").Observe(time.Since(reconcileStart).Seconds())

	if err != nil {
		return nil, err
	}

	return &p2p.ReconcileAreaResponse{Ranges: out}, nil
}

// maxBlobsPerCall bounds the CIDs one FetchBlobs or PushBlobs call names.
const maxBlobsPerCall = 200_000

// FetchBlobs gives the bytes of blobs this node serves in an area the caller
// reads. Blobs it doesn't serve there are skipped, so a caller learns nothing
// from asking for a CID it couldn't read.
func (s *Server) FetchBlobs(in *p2p.FetchBlobsRequest, stream grpc.ServerStreamingServer[p2p.FetchBlobsResponse]) error {
	ctx := stream.Context()

	a, err := areaFromProto(in.Area)
	if err != nil {
		return status.Error(codes.InvalidArgument, err.Error())
	}

	if len(in.Cids) > maxBlobsPerCall {
		return status.Errorf(codes.InvalidArgument, "too many blobs: must be <= %d", maxBlobsPerCall)
	}

	if err := s.checkRead(ctx, a); err != nil {
		return err
	}

	cids := make([]cid.Cid, 0, len(in.Cids))
	for _, cs := range in.Cids {
		c, err := cid.Decode(cs)
		if err != nil {
			return status.Errorf(codes.InvalidArgument, "invalid cid %q: %v", cs, err)
		}

		cids = append(cids, c)
	}

	var live map[cid.Cid]bool

	if err := s.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		var err error

		live, err = liveIn(conn, a, cids)
		return err
	}); err != nil {
		return err
	}

	for _, c := range cids {
		if !live[c] {
			continue
		}

		blk, err := s.index.Get(ctx, c)
		if err != nil {
			continue
		}

		if err := stream.Send(&p2p.FetchBlobsResponse{Cid: c.String(), Data: blk.RawData()}); err != nil {
			return err
		}
	}

	return nil
}

// PushBlobs places blobs a peer pushes into an area. Anyone may push into an
// open area. Into any other, only private members may, introduced with their account
// keys; the space's server never pushes. The node takes the bytes of what it
// lacks from the pusher, over bitswap for an open area and through FetchBlobs
// otherwise. A blob the node already holds counts as delivered only if the
// node serves it where the pusher could read it anyway: in this area, or in
// an open one. Otherwise its bytes are fetched again.
func (s *Server) PushBlobs(in *p2p.PushBlobsRequest, stream grpc.ServerStreamingServer[p2p.PushBlobsProgress]) error {
	ctx := stream.Context()

	a, err := areaFromProto(in.Area)
	if err != nil {
		return status.Error(codes.InvalidArgument, err.Error())
	}

	if len(in.Cids) == 0 {
		return nil
	}

	if len(in.Cids) > maxBlobsPerCall {
		return status.Errorf(codes.InvalidArgument, "too many blobs announced: must be <= %d", maxBlobsPerCall)
	}

	if s.index.ReindexInfo().State == blob.ReindexStateInProgress {
		return status.Error(codes.Unavailable, "server is reindexing blobs; retry later")
	}

	pid, err := getRemoteID(ctx)
	if err != nil {
		return status.Errorf(codes.Unauthenticated, "unknown peer: %v", err)
	}

	open, err := s.index.IsOpen(ctx, a)
	if err != nil {
		return err
	}

	if !open {
		member, err := s.index.PeerIsPrivateMember(ctx, pid, a.Space)
		if err != nil {
			return err
		}

		if !member {
			return status.Errorf(codes.PermissionDenied, "only private members push into %s: introduce yourself with a private member's account key first", a)
		}
	}

	announced := make([]cid.Cid, 0, len(in.Cids))
	for _, cs := range in.Cids {
		c, err := cid.Decode(cs)
		if err != nil {
			return status.Errorf(codes.InvalidArgument, "failed to parse cid %q: %v", cs, err)
		}

		announced = append(announced, c)
	}

	// Sort the announced blobs into those already placed here, those whose
	// hash is enough, and those whose bytes we need.
	var (
		known  int
		byHash []cid.Cid
		wants  []cid.Cid
	)

	if err := s.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		for _, c := range announced {
			placed, err := placedIn(conn, a, c)
			if err != nil {
				return err
			}

			if placed {
				known++
				continue
			}

			hashOnly, err := liveOpenly(conn, c)
			if err != nil {
				return err
			}

			if hashOnly {
				byHash = append(byHash, c)
				continue
			}

			wants = append(wants, c)
		}

		return nil
	}); err != nil {
		return err
	}

	prog := &p2p.PushBlobsProgress{
		BlobsAnnounced: int32(len(announced)),           //nolint:gosec
		BlobsKnown:     int32(known),                    //nolint:gosec
		BlobsWanted:    int32(len(wants) + len(byHash)), //nolint:gosec
	}

	if err := stream.Send(prog); err != nil {
		return err
	}

	got := make(map[cid.Cid]blocks.Block, len(wants)+len(byHash))

	for _, c := range byHash {
		blk, err := s.index.Get(ctx, c)
		if err != nil {
			wants = append(wants, c)
			continue
		}

		got[c] = blk
		prog.BlobsProcessed++
	}

	if len(wants) > 0 {
		MSyncingWantedBlobs.WithLabelValues("syncing").Add(float64(len(wants)))
		defer MSyncingWantedBlobs.WithLabelValues("syncing").Sub(float64(len(wants)))

		if err := s.fetchPushed(ctx, pid, a, open, wants, func(blk blocks.Block) error {
			got[blk.Cid()] = blk
			prog.BlobsProcessed++
			return stream.Send(prog)
		}); err != nil {
			return fmt.Errorf("failed to fetch pushed blobs: %w", err)
		}
	}

	// Keep the pusher's order, which puts claims first.
	downloaded := make([]blocks.Block, 0, len(got))
	for _, c := range announced {
		if blk, ok := got[c]; ok {
			downloaded = append(downloaded, blk)
		}
	}

	prog.BlobsFailed = prog.BlobsWanted - int32(len(downloaded)) //nolint:gosec
	prog.BlobsProcessed = prog.BlobsWanted

	if len(downloaded) > 0 {
		tracker := longrunning.Start(s.log, "PushBlobsWrite", 30*time.Second,
			zap.Int("announcedCount", len(announced)),
			zap.Int("downloadedCount", len(downloaded)),
			zap.String("peerID", pid.String()),
			zap.String("area", a.String()),
		)

		err := s.index.Place(blob.ContextWithNetworkOrigin(ctx), blob.Send{Area: a, Origin: blob.OriginReceived, Peer: pid}, downloaded)
		tracker.Finish(err)

		if err != nil {
			if errors.Is(err, blob.ErrClaimArea) {
				return status.Error(codes.InvalidArgument, err.Error())
			}

			return fmt.Errorf("failed to place pushed blobs: %w", err)
		}
	}

	return stream.Send(prog)
}

// fetchPushed takes the bytes of pushed blobs from the pusher: over bitswap
// for an open area, where any node gives them out, and through FetchBlobs
// for any other area, where only the session's peer may.
func (s *Server) fetchPushed(ctx context.Context, pid peer.ID, a blob.Area, open bool, wants []cid.Cid, onBlock func(blocks.Block) error) error {
	const idleTimeout = 40 * time.Second

	if open {
		ch, err := s.bitswap.NewSession(ctx).GetBlocks(ctx, wants)
		if err != nil {
			return fmt.Errorf("failed to initiate bitswap session: %w", err)
		}

		t := time.NewTimer(idleTimeout)
		defer t.Stop()

		for {
			select {
			case blk, ok := <-ch:
				if !ok {
					return nil
				}

				t.Reset(idleTimeout)

				if err := onBlock(blk); err != nil {
					return err
				}
			case <-t.C:
				return nil
			}
		}
	}

	return fetchFromPeer(ctx, s.dial, pid, a, wants, onBlock)
}

// fetchFromPeer takes blob bytes for an area from one peer, checking each one
// against its CID.
func fetchFromPeer(ctx context.Context, dial netDialFunc, pid peer.ID, a blob.Area, wants []cid.Cid, onBlock func(blocks.Block) error) error {
	if dial == nil {
		return fmt.Errorf("BUG: no dialer to fetch blobs from %s", pid)
	}

	c, err := dial(ctx, pid)
	if err != nil {
		return err
	}

	req := &p2p.FetchBlobsRequest{Area: areaToProto(a), Cids: make([]string, 0, len(wants))}
	for _, w := range wants {
		req.Cids = append(req.Cids, w.String())
	}

	stream, err := c.FetchBlobs(ctx, req)
	if err != nil {
		return err
	}

	wanted := make(map[cid.Cid]struct{}, len(wants))
	for _, w := range wants {
		wanted[w] = struct{}{}
	}

	for {
		msg, err := stream.Recv()
		if errors.Is(err, io.EOF) {
			return nil
		}

		if err != nil {
			return err
		}

		want, err := cid.Decode(msg.Cid)
		if err != nil {
			return fmt.Errorf("peer sent an invalid cid %q: %w", msg.Cid, err)
		}

		if _, ok := wanted[want]; !ok {
			return fmt.Errorf("peer sent a blob nobody asked for: %s", want)
		}

		sum, err := want.Prefix().Sum(msg.Data)
		if err != nil || !sum.Equals(want) {
			return fmt.Errorf("peer sent bytes that don't match %s", want)
		}

		blk, err := blocks.NewBlockWithCid(msg.Data, want)
		if err != nil {
			return err
		}

		if err := onBlock(blk); err != nil {
			return err
		}
	}
}

// getRemoteID extracts the remote peer ID from the gRPC context.
func getRemoteID(ctx context.Context) (peer.ID, error) {
	info, ok := rpcpeer.FromContext(ctx)
	if !ok {
		return "", fmt.Errorf("no peer info in context")
	}

	pid, err := peer.Decode(info.Addr.String())
	if err != nil {
		return "", err
	}

	return pid, nil
}

// bucketCountLog2 maps a non-negative count into a coarse log2 bucket label
// suitable for low-cardinality Prometheus dimensions. The fixed-string return
// values keep the cardinality bounded regardless of input magnitude.
func bucketCountLog2(n int) string {
	switch {
	case n <= 0:
		return "0"
	case n == 1:
		return "1"
	case n <= 3:
		return "2-3"
	case n <= 9:
		return "4-9"
	case n <= 31:
		return "10-31"
	case n <= 99:
		return "32-99"
	default:
		return "100+"
	}
}
