package syncing

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"runtime"
	"time"

	"seed/backend/blob"
	"seed/backend/core"
	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/logging"
	"seed/backend/util/dqb"
	"seed/backend/util/longrunning"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/ipfs/boxo/ipld/merkledag"
	"github.com/ipfs/boxo/ipld/unixfs"
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/libp2p/go-libp2p/core/peer"
	"go.uber.org/zap"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	rpcpeer "google.golang.org/grpc/peer"
	"google.golang.org/grpc/status"
)

// Server is the RPC handler for the syncing service.
type Server struct {
	db               *sqlitex.Pool
	index            blobIndex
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
// maxInboundReconciles bounds the Summarize calls served at once.
func NewServer(db *sqlitex.Pool, index *blob.Index, maxInboundReconciles int, inboundReconcileWait time.Duration) *Server {
	return &Server{
		db:               db,
		index:            index,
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
		return nil, status.Errorf(codes.ResourceExhausted, "sync server busy: %d concurrent requests, waited %s", l.limit, l.wait)
	case <-ctx.Done():
		MReconcileServerLimiterWaitSeconds.Observe(time.Since(start).Seconds())
		return nil, status.FromContextError(ctx.Err()).Err()
	}
}

// RegisterServer registers the instance with the gRPC server.
func (s *Server) RegisterServer(srv grpc.ServiceRegistrar) {
	p2p.RegisterSyncingServer(srv, s)
}

// readers answers, once per area within one call, whether the calling peer
// reads the area.
type readers struct {
	s    *Server
	pid  peer.ID
	seen map[string]bool
}

func (s *Server) readers(ctx context.Context) (*readers, error) {
	pid, err := getRemoteID(ctx)
	if err != nil {
		return nil, status.Errorf(codes.Unauthenticated, "unknown peer: %v", err)
	}

	return &readers{s: s, pid: pid, seen: make(map[string]bool)}, nil
}

func (r *readers) canRead(ctx context.Context, a blob.Area) (bool, error) {
	key := string(a.Node())
	if ok, found := r.seen[key]; found {
		return ok, nil
	}

	ok, err := r.s.index.PeerCanRead(ctx, r.pid, a)
	if err != nil {
		return false, err
	}

	r.seen[key] = ok
	return ok, nil
}

// checkReindex fails while the node rebuilds its indexes, which empties the
// sync tables until it's done.
func (s *Server) checkReindex() error {
	if st := s.index.ReindexInfo().State; st == blob.ReindexStatePending || st == blob.ReindexStateInProgress {
		return status.Error(codes.Unavailable, "server is reindexing blobs; retry later")
	}

	return nil
}

// Summarize implements the Syncing service.
func (s *Server) Summarize(ctx context.Context, in *p2p.SummarizeRequest) (*p2p.SummarizeResponse, error) {
	rd, err := s.readers(ctx)
	if err != nil {
		return nil, err
	}

	if err := s.checkReindex(); err != nil {
		return nil, err
	}

	release, err := s.acquireReconcileSlot(ctx)
	if err != nil {
		return nil, err
	}
	defer release()

	start := time.Now()
	defer func() {
		MReconcileServerTotalSeconds.WithLabelValues(bucketCountLog2(len(in.Checks)), "0").Observe(time.Since(start).Seconds())
	}()

	checks := in.Checks
	if len(checks) > maxChecksPerCall {
		checks = checks[:maxChecksPerCall]
	}

	listLimit := min(int(in.ListLimit), maxListLimit)
	split := min(int(in.Split), maxSplit)

	type parsed struct {
		area blob.Area
		read bool
	}

	areas := make([]parsed, len(checks))
	for i, c := range checks {
		if c.Range == nil {
			return nil, status.Errorf(codes.InvalidArgument, "check %d has no range", i)
		}

		a, err := areaFromProto(c.Range.Area)
		if err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "check %d: %v", i, err)
		}

		ok, err := rd.canRead(ctx, a)
		if err != nil {
			return nil, err
		}

		areas[i] = parsed{area: a, read: ok}
	}

	out := &p2p.SummarizeResponse{}

	if err := s.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		used := 0
		ids := make(map[string]int64)

		for i, c := range checks {
			sum := &p2p.Summary{Status: p2p.Summary_DENIED}

			if areas[i].read {
				node := string(areas[i].area.Node())

				id, ok := ids[node]
				if !ok {
					var err error

					id, err = areaID(conn, areas[i].area)
					if err != nil {
						return err
					}

					ids[node] = id
				}

				var err error

				sum, err = summarizeRange(conn, id, c.Range.Start, c.Range.End, c.Fingerprint, c.Keys, listLimit, split)
				if err != nil {
					return err
				}
			}

			next, fits := summaryFits(used, sum)
			if !fits && i > 0 {
				break
			}

			used = next
			out.Summaries = append(out.Summaries, sum)
		}

		return nil
	}); err != nil {
		return nil, err
	}

	return out, nil
}

// maxFetchBytes is how many bytes of blocks one Fetch call gives. The caller
// asks again for what's still missing.
const maxFetchBytes = 64 << 20

// maxFetchBlocks bounds the CIDs and ranges one Fetch call names.
const maxFetchBlocks = 100_000

// maxFetchScan bounds the keys and blocks one Fetch call looks at.
const maxFetchScan = 4 * maxFetchBlocks

// Fetch implements the Syncing service. Blocks the node doesn't serve in the
// named area are left out, so a caller learns nothing from asking for a CID
// it couldn't read.
func (s *Server) Fetch(in *p2p.FetchRequest, stream grpc.ServerStreamingServer[p2p.FetchResponse]) error {
	ctx := stream.Context()

	if len(in.Blocks)+len(in.Ranges)+len(in.Files) > maxFetchBlocks {
		return status.Errorf(codes.InvalidArgument, "too many blocks, ranges and files: must be <= %d", maxFetchBlocks)
	}

	rd, err := s.readers(ctx)
	if err != nil {
		return err
	}

	if err := s.checkReindex(); err != nil {
		return err
	}

	var (
		sent      = make(map[cid.Cid]struct{})
		sentBytes int
	)

	// send gives one block, and reports false when the call is out of bytes.
	send := func(c cid.Cid) (bool, error) {
		if _, ok := sent[c]; ok {
			return true, nil
		}

		blk, err := s.index.Get(ctx, c)
		if err != nil {
			return true, nil
		}

		if sentBytes > 0 && sentBytes+len(blk.RawData()) > maxFetchBytes {
			return false, nil
		}

		sent[c] = struct{}{}
		sentBytes += len(blk.RawData())

		return true, stream.Send(&p2p.FetchResponse{Cid: c.Bytes(), Data: blk.RawData()})
	}

	// scanLeft bounds the work one call does: the keys and blocks it looks
	// at, sent or not. Blocks go out as each part of the request is read, so
	// a caller naming one large range many times gets its blocks once, and
	// the call ends when it runs out of bytes or of work.
	scanLeft := maxFetchScan

	sendAll := func(cids []cid.Cid) (bool, error) {
		for _, c := range cids {
			more, err := send(c)
			if err != nil || !more {
				return false, err
			}
		}

		return true, nil
	}

	var wants []cid.Cid

	for _, b := range in.Blocks {
		a, err := areaFromProto(b.Area)
		if err != nil {
			return status.Error(codes.InvalidArgument, err.Error())
		}

		c, err := cid.Cast(b.Cid)
		if err != nil {
			return status.Errorf(codes.InvalidArgument, "invalid cid: %v", err)
		}

		ok, err := rd.canRead(ctx, a)
		if err != nil {
			return err
		}

		if !ok {
			continue
		}

		var live bool

		if err := s.db.WithSave(ctx, func(conn *sqlite.Conn) error {
			m, err := liveIn(conn, a, []cid.Cid{c})
			live = m[c]
			return err
		}); err != nil {
			return err
		}

		if live {
			wants = append(wants, c)
		}
	}

	scanLeft -= len(in.Blocks)

	if more, err := sendAll(wants); err != nil || !more {
		return err
	}

	seenRanges := make(map[string]struct{}, len(in.Ranges))

	for _, r := range in.Ranges {
		if scanLeft <= 0 {
			return nil
		}

		a, err := areaFromProto(r.Area)
		if err != nil {
			return status.Error(codes.InvalidArgument, err.Error())
		}

		key := string(a.Node()) + "\x00" + string(r.Start) + "\x00" + string(r.End)
		if _, dup := seenRanges[key]; dup {
			continue
		}

		seenRanges[key] = struct{}{}

		ok, err := rd.canRead(ctx, a)
		if err != nil {
			return err
		}

		if !ok {
			continue
		}

		wants = wants[:0]

		if err := s.db.WithSave(ctx, func(conn *sqlite.Conn) error {
			id, err := areaID(conn, a)
			if err != nil {
				return err
			}

			segs, err := rangeSegments(conn, id, r.Start, r.End)
			if err != nil {
				return err
			}

			for _, seg := range segs {
				if scanLeft <= 0 {
					return nil
				}

				items, err := segmentItems(conn, seg, scanLeft)
				if err != nil {
					return err
				}

				scanLeft -= len(items)

				for _, it := range items {
					c, err := tailCID(it.tail)
					if err != nil {
						return err
					}

					wants = append(wants, c)
				}
			}

			return nil
		}); err != nil {
			return err
		}

		if more, err := sendAll(wants); err != nil || !more {
			return err
		}
	}

	for _, f := range in.Files {
		if scanLeft <= 0 {
			return nil
		}

		a, err := areaFromProto(f.Area)
		if err != nil {
			return status.Error(codes.InvalidArgument, err.Error())
		}

		root, err := cid.Cast(f.Root)
		if err != nil {
			return status.Errorf(codes.InvalidArgument, "invalid root: %v", err)
		}

		ok, err := rd.canRead(ctx, a)
		if err != nil {
			return err
		}

		if !ok {
			continue
		}

		cids, visited, err := s.fileBlocks(ctx, a, root, f, scanLeft)
		if err != nil {
			return err
		}

		scanLeft -= visited

		if more, err := sendAll(cids); err != nil || !more {
			return err
		}
	}

	return nil
}

// fileBlocks lists the blocks of a file cut that are live in the area, in
// DAG order. The root must be live in the area. It looks at no more than
// limit blocks, and reports how many it looked at.
func (s *Server) fileBlocks(ctx context.Context, a blob.Area, root cid.Cid, cut *p2p.FileCut, limit int) (out []cid.Cid, visited int, err error) {
	if cut.Scope == p2p.FileCut_RANGE && cut.To <= cut.From {
		return nil, 0, status.Error(codes.InvalidArgument, "file range must end after it starts")
	}

	isLive := func(c cid.Cid) (bool, error) {
		var live bool

		err := s.db.WithSave(ctx, func(conn *sqlite.Conn) error {
			ok, err := sqlitex.QueryOne[int](conn, qLiveInAreaOnly(), c.Hash(), string(a.Node()))
			live = ok == 1
			return err
		})
		return live, err
	}

	// walk visits a block that covers the file's bytes from offset off.
	var walk func(c cid.Cid, off uint64) error

	walk = func(c cid.Cid, off uint64) error {
		if visited >= limit {
			return nil
		}

		visited++

		live, err := isLive(c)
		if err != nil || !live {
			return err
		}

		out = append(out, c)

		if cut.Scope == p2p.FileCut_BLOCK || c.Type() != cid.DagProtobuf {
			return nil
		}

		blk, err := s.index.Get(ctx, c)
		if err != nil {
			return nil
		}

		node, err := merkledag.DecodeProtobuf(blk.RawData())
		if err != nil {
			return nil
		}

		if cut.Scope == p2p.FileCut_ALL {
			for _, l := range node.Links() {
				if err := walk(l.Cid, 0); err != nil {
					return err
				}
			}

			return nil
		}

		// A UnixFS node holds its own bytes first, then its children's, whose
		// sizes it lists in order.
		fsn, err := unixfs.FSNodeFromBytes(node.Data())
		if err != nil || fsn.NumChildren() != len(node.Links()) {
			return nil
		}

		pos := off + uint64(len(fsn.Data()))
		for i, l := range node.Links() {
			size := fsn.BlockSize(i)
			if pos < cut.To && pos+size > cut.From {
				if err := walk(l.Cid, pos); err != nil {
					return err
				}
			}

			pos += size
		}

		return nil
	}

	err = walk(root, 0)

	return out, visited, err
}

// Whether the blob is live in the area, and only that area.
var qLiveInAreaOnly = dqb.Str(`
	SELECT EXISTS (
		SELECT 1
		FROM blobs b
		JOIN blob_placements p ON p.blob = b.id AND p.live
		WHERE b.multihash = ?1
		AND p.area = (SELECT id FROM areas WHERE node = ?2)
	)
`)

// putBatch is how many blocks Put places in one go.
const putBatch = 100

// maxPutBlocks bounds the blocks one Put call sends.
const maxPutBlocks = 10_000

// Put implements the Syncing service. Anyone may put into an open area. Into
// any other, only private members may, introduced with their account keys.
func (s *Server) Put(stream grpc.BidiStreamingServer[p2p.PutRequest, p2p.PutResponse]) error {
	ctx := stream.Context()

	if err := s.checkReindex(); err != nil {
		return err
	}

	pid, err := getRemoteID(ctx)
	if err != nil {
		return status.Errorf(codes.Unauthenticated, "unknown peer: %v", err)
	}

	first, err := stream.Recv()
	if errors.Is(err, io.EOF) {
		return nil
	}

	if err != nil {
		return err
	}

	a, err := areaFromProto(first.Area)
	if err != nil {
		return status.Error(codes.InvalidArgument, err.Error())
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
			return status.Errorf(codes.PermissionDenied, "only private members put into %s: introduce yourself with a private member's account key first", a)
		}
	}

	var (
		resp     p2p.PutResponse
		batch    []blocks.Block
		received []cid.Cid
	)

	place := func() error {
		if len(batch) == 0 {
			return nil
		}

		tracker := longrunning.Start(s.log, "PutWrite", 30*time.Second,
			zap.Int("count", len(batch)),
			zap.String("peerID", pid.String()),
			zap.String("area", a.String()),
		)

		err := s.index.Place(blob.ContextWithNetworkOrigin(ctx), blob.Send{Area: a, Origin: blob.OriginReceived, Peer: pid}, batch)
		tracker.Finish(err)

		if err != nil {
			if errors.Is(err, blob.ErrClaimArea) {
				return status.Error(codes.InvalidArgument, err.Error())
			}

			return fmt.Errorf("failed to place blocks: %w", err)
		}

		resp.Stored += int64(len(batch))
		batch = batch[:0]

		return stream.Send(&p2p.PutResponse{Received: resp.Received, Stored: resp.Stored})
	}

	for msg := first; ; {
		if len(msg.Cid) > 0 {
			if resp.Received >= maxPutBlocks {
				return status.Errorf(codes.InvalidArgument, "too many blocks: must be <= %d per call", maxPutBlocks)
			}

			c, err := cid.Cast(msg.Cid)
			if err != nil {
				return status.Errorf(codes.InvalidArgument, "invalid cid: %v", err)
			}

			sum, err := c.Prefix().Sum(msg.Data)
			if err != nil || !sum.Equals(c) {
				return status.Errorf(codes.InvalidArgument, "bytes don't match %s", c)
			}

			blk, err := blocks.NewBlockWithCid(msg.Data, c)
			if err != nil {
				return err
			}

			batch = append(batch, blk)
			received = append(received, c)
			resp.Received++

			if len(batch) >= putBatch {
				if err := place(); err != nil {
					return err
				}
			}
		}

		msg, err = stream.Recv()
		if errors.Is(err, io.EOF) {
			break
		}

		if err != nil {
			return err
		}
	}

	if err := place(); err != nil {
		return err
	}

	missing, err := s.missingFor(ctx, a, received)
	if err != nil {
		return err
	}

	resp.Missing = missing
	return stream.Send(&resp)
}

// maxMissing bounds the CIDs a Put reports missing.
const maxMissing = 10_000

// missingFor lists what the node lacks to apply the blocks received into the
// area: blocks they link to that it doesn't hold, through the blocks it holds
// in the area, and the blobs those still waiting to apply say they miss. The
// walk stays inside the area, so a caller can't learn the links of blocks
// held only in areas it doesn't read by putting a block that links to them.
func (s *Server) missingFor(ctx context.Context, a blob.Area, received []cid.Cid) ([][]byte, error) {
	if len(received) == 0 {
		return nil, nil
	}

	hashes := make([]string, len(received))
	for i, c := range received {
		hashes[i] = hex.EncodeToString(c.Hash())
	}

	in, err := json.Marshal(hashes)
	if err != nil {
		return nil, err
	}

	seen := make(map[cid.Cid]struct{})

	var out [][]byte

	add := func(c cid.Cid) {
		if _, ok := seen[c]; ok || len(out) >= maxMissing {
			return
		}

		seen[c] = struct{}{}
		out = append(out, c.Bytes())
	}

	err = s.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		areaID, err := areaID(conn, a)
		if err != nil {
			return err
		}

		if err := sqlitex.Exec(conn, qMissingLinked(), func(stmt *sqlite.Stmt) error {
			add(cid.NewCidV1(uint64(stmt.ColumnInt64(0)), stmt.ColumnBytes(1))) //nolint:gosec
			return nil
		}, string(in), maxMissing, areaID); err != nil {
			return err
		}

		return sqlitex.Exec(conn, qStashMissing(), func(stmt *sqlite.Stmt) error {
			c, err := cid.Decode(stmt.ColumnText(0))
			if err == nil {
				add(c)
			}

			return nil
		}, string(in))
	})

	return out, err
}

// ?1 is a JSON list of hex multihashes, placed in the area ?3.
// The blocks they link to that the node doesn't hold, through blocks it holds
// in the area, and the file blocks (Raw or DagPB) they link to that sit only
// in other areas. Files belong to every area that links them, so the caller
// sends those again, and the answer doesn't tell whether another area holds
// them. The CROSS JOINs start each part from the list and the walk:
// otherwise SQLite goes through every placement in the area for each block
// walked, and through every row of blobs at the end. Blobs are read through
// blobs_metadata, which holds what the statement needs in fewer pages.
var qMissingLinked = dqb.Str(`
	WITH RECURSIVE
	got (id) AS (
		SELECT b.id
		FROM json_each(?1) j
		CROSS JOIN blobs b ON b.multihash = unhex(j.value)
		CROSS JOIN blob_placements p ON p.blob = b.id AND p.area = ?3
	),
	walk (id) AS (
		SELECT id FROM got
		UNION
		SELECT bl.target
		FROM walk w
		CROSS JOIN blob_links bl ON bl.source = w.id
		CROSS JOIN blobs t INDEXED BY blobs_metadata ON t.id = bl.target
		CROSS JOIN blob_placements p ON p.blob = t.id AND p.area = ?3
		WHERE t.size >= 0
	)
	SELECT DISTINCT t.codec, t.multihash
	FROM walk w
	CROSS JOIN blob_links bl ON bl.source = w.id
	CROSS JOIN blobs t INDEXED BY blobs_metadata ON t.id = bl.target
	WHERE t.size < 0
	OR (t.codec IN (85, 112) AND NOT EXISTS (
		SELECT 1 FROM blob_placements p WHERE p.blob = t.id AND p.area = ?3
	))
	LIMIT ?2
`)

// The blobs that received blobs still waiting to apply say they miss.
var qStashMissing = dqb.Str(`
	SELECT DISTINCT m.value->>'/'
	FROM json_each(?1) j
	JOIN blobs b ON b.multihash = unhex(j.value)
	JOIN stashed_blobs sb ON sb.id = b.id
	JOIN json_each(sb.extra_attrs, '$.missingBlobs') m
`)

// maxResolveRanges bounds the ranges one Resolve answer holds.
const maxResolveRanges = 1024

// maxResolveIRIs bounds the IRIs one Locate names.
const maxResolveIRIs = 1024

// Resolve implements the Syncing service.
func (s *Server) Resolve(ctx context.Context, in *p2p.ResolveRequest) (*p2p.ResolveResponse, error) {
	rd, err := s.readers(ctx)
	if err != nil {
		return nil, err
	}

	locate := in.GetLocate()
	if locate == nil {
		return nil, status.Error(codes.Unimplemented, "unknown query")
	}

	if len(locate.Iris) > maxResolveIRIs {
		return nil, status.Errorf(codes.InvalidArgument, "too many IRIs: must be <= %d", maxResolveIRIs)
	}

	limit := int(in.Limit)
	if limit <= 0 || limit > maxResolveRanges {
		limit = maxResolveRanges
	}

	out := &p2p.ResolveResponse{}
	seen := make(map[string]struct{})

	addRange := func(a blob.Area, index []byte) {
		key := string(a.Node()) + "|" + string(index)
		if _, ok := seen[key]; ok || len(out.Ranges) >= limit {
			return
		}

		seen[key] = struct{}{}
		out.Ranges = append(out.Ranges, &p2p.Range{Area: areaToProto(a), Start: index, End: prefixEnd(index)})
	}

	for _, iri := range locate.Iris {
		if len(out.Ranges) >= limit {
			break
		}

		author, tsid, ok := commentID(blob.IRI(iri))
		if !ok {
			continue
		}

		type found struct {
			area blob.Area
			path string
		}

		var hits []found

		if err := s.db.WithSave(ctx, func(conn *sqlite.Conn) error {
			return sqlitex.Exec(conn, qLocateComment(), func(stmt *sqlite.Stmt) error {
				target := blob.IRI(stmt.ColumnText(0))

				a, err := blob.NewArea(core.Principal(stmt.ColumnBytes(1)), stmt.ColumnText(2))
				if err != nil {
					return nil
				}

				_, path, err := target.SpacePath()
				if err != nil {
					return nil
				}

				hits = append(hits, found{area: a, path: path})
				return nil
			}, []byte(author), tsid)
		}); err != nil {
			return nil, err
		}

		for _, h := range hits {
			ok, err := rd.canRead(ctx, h.area)
			if err != nil {
				return nil, err
			}

			if !ok {
				continue
			}

			addRange(h.area, blob.SyncIndexKey(blob.IndexComment, h.path))

			for _, kind := range syncAreaKinds {
				a := blob.Area{Space: h.area.Space, Kind: kind}

				ok, err := rd.canRead(ctx, a)
				if err != nil {
					return nil, err
				}

				if ok {
					addRange(a, blob.SyncIndexKey(blob.IndexDoc, h.path))
				}
			}
		}
	}

	return out, nil
}

// The target document's IRI, and the areas, by space and kind, where the
// comment by the author ?1 with TSID ?2 is live.
var qLocateComment = dqb.Str(`
	SELECT r.iri, pk.principal, a.kind
	FROM comments_live cl
	JOIN public_keys au ON au.id = cl.authority
	JOIN resources r ON r.id = cl.resource
	JOIN blob_placements p ON p.blob = cl.blob_id AND p.live
	JOIN areas a ON a.id = p.area
	JOIN public_keys pk ON pk.id = a.space
	WHERE au.principal = ?1 AND cl.tsid = ?2
`)

// commentID reads a comment's ID, hm://<author>/<tsid>, from an IRI: an
// account and a single path segment that's a TSID.
func commentID(iri blob.IRI) (author core.Principal, tsid string, ok bool) {
	space, path, err := iri.SpacePath()
	if err != nil || len(path) < 2 || path[0] != '/' {
		return nil, "", false
	}

	t := blob.TSID(path[1:])
	if len(t) < blob.MinTSIDLength || len(t) > blob.MaxTSIDLength {
		return nil, "", false
	}

	for _, ch := range t {
		if ch == '/' {
			return nil, "", false
		}
	}

	if _, _, err := t.Parse(); err != nil {
		return nil, "", false
	}

	return space, string(t), true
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
