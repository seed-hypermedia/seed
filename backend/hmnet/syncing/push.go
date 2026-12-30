package syncing

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"slices"

	"seed/backend/blob"
	"seed/backend/core"
	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/libp2p/go-libp2p/core/peer"
)

// PushProgress counts what a push did so far.
type PushProgress struct {
	// Announced is how many keys the pushed ranges hold here.
	Announced int
	// Known is how many of them the peer already held.
	Known int
	// Wanted is how many blocks the peer lacked, file blocks included.
	Wanted int
	// Processed is how many wanted blocks the peer has taken.
	Processed int
	// Failed is how many wanted blocks the peer didn't take.
	Failed int
}

// PushSelection names what to push from one area: the area's identity, and
// documents by path, with their comments and, when Recursive, the documents
// below them.
type PushSelection struct {
	Area      blob.Area
	Paths     []string
	Recursive bool
}

func (sel PushSelection) ranges() []syncRange {
	out := identityRanges(sel.Area, true)

	for _, path := range sel.Paths {
		for _, name := range []string{blob.IndexDoc, blob.IndexComment} {
			out = append(out, indexRange(sel.Area, blob.SyncIndexKey(name, path)))

			if sel.Recursive {
				sub := blob.SyncIndexKey(name, path+"/")
				sub = sub[:len(sub)-1]
				out = append(out, syncRange{area: sel.Area, start: sub, end: prefixEnd(sub)})
			}
		}
	}

	return out
}

// maxPutRounds bounds the rounds of Put calls that send what the peer still
// misses. Each round sends only blocks no earlier round sent, so rounds stop
// on their own once the peer lacks nothing this node serves. One round goes
// one link deeper, such as from a Ref to its Changes to a file's root to its
// chunks, so the bound only stops pathological depth.
const maxPutRounds = 32

// SpacePaths names documents of one space by path.
type SpacePaths struct {
	Space core.Principal
	Paths []string
}

// PushToPeer pushes documents to the peer area by area, with their comments,
// the identity of their spaces, and when recursive, the documents below
// them. Every peer gets the open areas. Closed areas go only to the space's
// server, after this node authenticates with the keys it holds of the
// space's private members, so the server takes the puts. onProgress gets the
// progress added up over the areas.
func (s *Service) PushToPeer(ctx context.Context, info peer.AddrInfo, spaces []SpacePaths, recursive bool, onProgress func(PushProgress) error) error {
	c, err := s.rbsrClient(ctx, info.ID, info.Addrs...)
	if err != nil {
		return fmt.Errorf("could not get p2p client: %w", err)
	}

	// done holds the progress of the areas finished.
	var done PushProgress

	for _, sp := range spaces {
		authenticated := false

		for _, kind := range syncAreaKinds {
			a := blob.Area{Space: sp.Space, Kind: kind}

			open, err := s.index.IsOpen(ctx, a)
			if err != nil {
				return err
			}

			if !open {
				if !s.isSpaceServer(ctx, sp.Space, info.ID) {
					continue
				}

				if !authenticated {
					if err := s.authenticateMembers(ctx, sp.Space, info); err != nil {
						return err
					}

					authenticated = true
				}
			}

			var total PushProgress

			sel := PushSelection{Area: a, Paths: sp.Paths, Recursive: recursive}
			if err := pushArea(ctx, s.db, s.index.Get, c, sel, func(p PushProgress) error {
				total = PushProgress{
					Announced: done.Announced + p.Announced,
					Known:     done.Known + p.Known,
					Wanted:    done.Wanted + p.Wanted,
					Processed: done.Processed + p.Processed,
					Failed:    done.Failed + p.Failed,
				}

				if onProgress == nil {
					return nil
				}

				return onProgress(total)
			}); err != nil {
				return fmt.Errorf("failed to push %s: %w", a, err)
			}

			done = total
		}
	}

	return nil
}

// isSpaceServer reports whether the peer is the server the space's siteUrl names.
func (s *Service) isSpaceServer(ctx context.Context, space core.Principal, pid peer.ID) bool {
	siteURL, err := s.index.GetSiteURL(ctx, space)
	if err != nil || siteURL == "" {
		return false
	}

	resolved, err := s.index.ResolveSiteURL(ctx, siteURL)
	if err != nil {
		return false
	}

	return resolved.ID == pid
}

// authenticateMembers authenticates with the peer as every private member
// of the space whose key this node holds.
func (s *Service) authenticateMembers(ctx context.Context, space core.Principal, info peer.AddrInfo) error {
	if s.keyStore == nil {
		return nil
	}
	local, err := s.keyStore.ListKeyPairs(ctx)
	if err != nil {
		return err
	}
	keys, err := s.memberKeys(ctx, local, space)
	if err != nil {
		return err
	}

	for _, kp := range keys {
		if err := s.authenticateWithPeer(ctx, info, kp); err != nil {
			return fmt.Errorf("failed to authenticate as %s: %w", kp.Principal(), err)
		}
	}

	return nil
}

// pushArea reconciles the selection with the peer the other way around: it
// asks the peer to summarize the ranges, and puts the blocks the peer lacks.
// The peer must let this node read the area, and take puts into it. get
// reads a block from the local store.
func pushArea(ctx context.Context, db *sqlitex.Pool, get func(context.Context, cid.Cid) (blocks.Block, error), c p2p.SyncingClient, sel PushSelection, onProgress func(PushProgress) error) error {
	var prog PushProgress

	report := func() error {
		if onProgress == nil {
			return nil
		}

		return onProgress(prog)
	}

	wants, announced, err := pushWants(ctx, db, c, sel.ranges())
	if err != nil {
		return err
	}

	prog.Announced = announced
	prog.Known = announced - len(wants)
	prog.Wanted = len(wants)

	if err := report(); err != nil {
		return err
	}

	sent := make(map[cid.Cid]struct{})

	// Files have no keys, so equal ranges say nothing about them: the peer
	// may hold a document and lack its images, after an interrupted push.
	// Putting the writes that link files makes the peer report which blocks
	// of those files it lacks. The writes are small and the files are not, so
	// a file goes only when the peer asks for it. The writes the peer lacks
	// go below, and count; these count as neither wanted nor processed,
	// since the peer holds them already.
	linking, err := pushFileWrites(ctx, db, sel, wants)
	if err != nil {
		return err
	}

	for chunk := range slices.Chunk(linking, pushFileWritesBatch) {
		_, missing, err := put(ctx, get, c, sel.Area, chunk, nil)
		if err != nil {
			return err
		}

		for _, r := range chunk {
			sent[r] = struct{}{}
		}

		more, err := liveWants(ctx, db, sel.Area, missing, sent)
		if err != nil {
			return err
		}

		for _, m := range more {
			if !slices.Contains(wants, m) {
				wants = append(wants, m)
				prog.Wanted++
			}
		}
	}

	counted := len(sent)

	for round := 0; len(wants) > 0 && round < maxPutRounds; round++ {
		var batch []cid.Cid

		for _, w := range wants {
			if _, ok := sent[w]; !ok {
				sent[w] = struct{}{}
				batch = append(batch, w)
			}
		}

		if len(batch) == 0 {
			break
		}

		var missing []cid.Cid

		done := len(sent) - counted - len(batch)
		for chunk := range slices.Chunk(batch, maxPutBlocks) {
			stored, lacks, err := put(ctx, get, c, sel.Area, chunk, func(stored int64) error {
				prog.Processed = done + int(stored)
				return report()
			})
			if err != nil {
				return err
			}

			done += int(stored)
			prog.Processed = done
			missing = append(missing, lacks...)
		}

		wants, err = liveWants(ctx, db, sel.Area, missing, sent)
		if err != nil {
			return err
		}

		prog.Wanted += len(wants)
	}

	prog.Failed = prog.Wanted - prog.Processed
	prog.Processed = prog.Wanted

	return report()
}

// liveWants keeps the CIDs the peer misses that no round sent yet and that
// this node serves in the area: a block the peer asks for may sit in another
// area here.
func liveWants(ctx context.Context, db *sqlitex.Pool, a blob.Area, missing []cid.Cid, sent map[cid.Cid]struct{}) ([]cid.Cid, error) {
	var out []cid.Cid

	err := db.WithSave(ctx, func(conn *sqlite.Conn) error {
		live, err := liveIn(conn, a, missing)
		if err != nil {
			return err
		}

		for _, m := range missing {
			if _, ok := sent[m]; !ok && live[m] {
				out = append(out, m)
			}
		}

		return nil
	})

	return out, err
}

const (
	// maxPushFileWrites bounds the writes with files one push of an area sends.
	maxPushFileWrites = 10_000

	// pushFileWritesBatch is how many of them one Put sends. The peer reports
	// at most maxMissing blocks per call, and a write can link many files.
	pushFileWritesBatch = 1000
)

// pushFileWrites lists the writes in the selection's ranges that link to
// files this node holds live in the area, without the ones in skip.
func pushFileWrites(ctx context.Context, db *sqlitex.Pool, sel PushSelection, skip []cid.Cid) ([]cid.Cid, error) {
	var (
		out  []cid.Cid
		seen = make(map[cid.Cid]struct{}, len(skip))
	)

	for _, c := range skip {
		seen[c] = struct{}{}
	}

	err := db.WithSave(ctx, func(conn *sqlite.Conn) error {
		id, err := areaID(conn, sel.Area)
		if err != nil || id == 0 {
			return err
		}

		for _, r := range sel.ranges() {
			if err := sqlitex.Exec(conn, qPushFileWrites(), func(stmt *sqlite.Stmt) error {
				c := cid.NewCidV1(uint64(stmt.ColumnInt64(0)), bytes.Clone(stmt.ColumnBytes(1))) //nolint:gosec
				if _, ok := seen[c]; !ok && len(out) < maxPushFileWrites {
					seen[c] = struct{}{}
					out = append(out, c)
				}

				return nil
			}, id, nilIfEmpty(indexPrefix(r.start)), nilIfEmpty(r.end), maxPushFileWrites+len(skip)); err != nil {
				return err
			}
		}

		return nil
	})

	return out, err
}

// The writes in the indexes of the area ?1 from ?2 up to ?3 that link to file
// roots (Raw or DagPB) held and live in the area. The CROSS JOINs start from
// the range: otherwise SQLite goes through every placement in the area on
// each call.
var qPushFileWrites = dqb.Str(`
	SELECT DISTINCT w.codec, w.multihash
	FROM sync_indexes ix
	CROSS JOIN sync_items si ON si.idx = ix.id
	CROSS JOIN blob_links bl ON bl.source = si.blob
	CROSS JOIN blobs t INDEXED BY blobs_metadata ON t.id = bl.target AND t.codec IN (85, 112) AND t.size >= 0
	CROSS JOIN blob_placements p ON p.blob = t.id AND p.area = ?1 AND p.live
	CROSS JOIN blobs w INDEXED BY blobs_metadata ON w.id = si.blob
	WHERE ix.area = ?1 AND (?2 IS NULL OR ix.key >= ?2) AND (?3 IS NULL OR ix.key < ?3)
	LIMIT ?4
`)

// pushWants finds the keys of the ranges the peer lacks, by narrowing the
// ranges that differ until the peer lists its keys. It returns their CIDs and
// how many keys the ranges hold here.
func pushWants(ctx context.Context, db *sqlitex.Pool, c p2p.SyncingClient, ranges []syncRange) ([]cid.Cid, int, error) {
	var (
		out       []cid.Cid
		seen      = make(map[cid.Cid]struct{})
		announced int
	)

	pending := ranges

	for round := 0; len(pending) > 0; round++ {
		if round >= maxReconcileRounds {
			return nil, 0, fmt.Errorf("too many rounds of reconciliation")
		}

		var (
			checks  []*p2p.RangeCheck
			checked []syncRange
			counts  []int64
		)

		if err := db.WithSave(ctx, func(conn *sqlite.Conn) error {
			for _, r := range pending {
				id, err := areaID(conn, r.area)
				if err != nil {
					return err
				}

				sum, err := sumRange(conn, id, r.start, r.end)
				if err != nil {
					return err
				}

				// Nothing to send from a range this node holds nothing in,
				// and asking about it would tell the peer its key, such as
				// the path of a document this node only names.
				if sum.count == 0 {
					continue
				}

				checks = append(checks, &p2p.RangeCheck{Range: r.toProto(), Fingerprint: sum.fingerprint()})
				checked = append(checked, r)
				counts = append(counts, sum.count)
			}

			return nil
		}); err != nil {
			return nil, 0, err
		}

		var next []syncRange

		for i := 0; i < len(checks); {
			chunk := checks[i:min(len(checks), i+maxChecksPerCall)]

			callCtx, cancel := context.WithTimeout(ctx, summarizeTimeout)
			resp, err := c.Summarize(callCtx, &p2p.SummarizeRequest{Checks: chunk, ListLimit: requestListLimit, Split: requestSplit})
			cancel()

			if err != nil {
				return nil, 0, err
			}

			if len(resp.Summaries) == 0 || len(resp.Summaries) > len(chunk) {
				return nil, 0, fmt.Errorf("peer answered %d of %d checks", len(resp.Summaries), len(chunk))
			}

			for j, sum := range resp.Summaries {
				r := checked[i+j]

				// Only the first round's ranges count, since later ones are
				// parts of them.
				if round == 0 {
					announced += int(counts[i+j])
				}

				switch sum.Status {
				case p2p.Summary_EQUAL:
					continue
				case p2p.Summary_DENIED:
					return nil, 0, fmt.Errorf("peer doesn't let this node read %s", r.area)
				}

				more, lacks, err := pushCompare(ctx, db, r, sum)
				if err != nil {
					return nil, 0, err
				}

				next = append(next, more...)

				for _, l := range lacks {
					if _, ok := seen[l]; !ok {
						seen[l] = struct{}{}
						out = append(out, l)
					}
				}
			}

			i += len(resp.Summaries)
		}

		pending = next
	}

	return out, announced, nil
}

// pushCompare reads the peer's summary of a range against what this node
// holds, and returns the parts to summarize again and the CIDs of the keys
// this node holds and the peer lacks.
func pushCompare(ctx context.Context, db *sqlitex.Pool, r syncRange, sum *p2p.Summary) (next []syncRange, lacks []cid.Cid, err error) {
	err = db.WithSave(ctx, func(conn *sqlite.Conn) error {
		id, err := areaID(conn, r.area)
		if err != nil {
			return err
		}

		from := r.start
		for i, b := range sum.Buckets {
			end, err := bucketEnd(r, from, b.End, i == len(sum.Buckets)-1)
			if err != nil {
				return err
			}

			if len(b.Fingerprint) > 0 {
				local, err := sumRange(conn, id, from, end)
				if err != nil {
					return err
				}

				if !bytes.Equal(local.fingerprint(), b.Fingerprint) {
					next = append(next, syncRange{area: r.area, start: bytes.Clone(from), end: bytes.Clone(end)})
				}

				from = end
				continue
			}

			theirs := make(map[string]struct{})
			for _, ik := range b.Keys {
				for _, tail := range ik.Items {
					theirs[string(ik.Index)+string(tail)] = struct{}{}
				}
			}

			segs, err := rangeSegments(conn, id, from, end)
			if err != nil {
				return err
			}

			for _, seg := range segs {
				items, err := segmentItems(conn, seg, 0)
				if err != nil {
					return err
				}

				for _, it := range items {
					if _, ok := theirs[string(seg.key)+string(it.tail)]; ok {
						continue
					}

					c, err := tailCID(it.tail)
					if err != nil {
						return err
					}

					lacks = append(lacks, c)
				}
			}

			from = end
		}

		if len(sum.Buckets) > 0 && !bytes.Equal(from, r.end) {
			next = append(next, syncRange{area: r.area, start: bytes.Clone(from), end: r.end})
		}

		return nil
	})

	return next, lacks, err
}

// put sends blocks into an area of the peer in one Put call, and returns how
// many it stored and what it still lacks.
func put(ctx context.Context, get func(context.Context, cid.Cid) (blocks.Block, error), c p2p.SyncingClient, a blob.Area, cids []cid.Cid, onStored func(int64) error) (stored int64, missing []cid.Cid, err error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	stream, err := c.Put(ctx)
	if err != nil {
		return 0, nil, err
	}

	sendErr := make(chan error, 1)
	go func() {
		sendErr <- func() error {
			first := true
			for _, w := range cids {
				blk, err := get(ctx, w)
				if err != nil {
					continue
				}

				msg := &p2p.PutRequest{Cid: w.Bytes(), Data: blk.RawData()}
				if first {
					msg.Area = areaToProto(a)
					first = false
				}

				if err := stream.Send(msg); err != nil {
					// The server ended the call; Recv says why.
					if errors.Is(err, io.EOF) {
						return nil
					}

					return err
				}
			}

			if first {
				if err := stream.Send(&p2p.PutRequest{Area: areaToProto(a)}); err != nil && !errors.Is(err, io.EOF) {
					return err
				}
			}

			return stream.CloseSend()
		}()
	}()

	var last *p2p.PutResponse

	for {
		resp, err := stream.Recv()
		if errors.Is(err, io.EOF) {
			break
		}

		if err != nil {
			return 0, nil, err
		}

		last = resp
		if onStored != nil {
			if err := onStored(resp.Stored); err != nil {
				return 0, nil, err
			}
		}
	}

	if err := <-sendErr; err != nil {
		return 0, nil, err
	}

	if last == nil {
		return 0, nil, nil
	}

	for _, m := range last.Missing {
		c, err := cid.Cast(m)
		if err != nil {
			return 0, nil, fmt.Errorf("peer sent an invalid cid: %w", err)
		}

		missing = append(missing, c)
	}

	return last.Stored, missing, nil
}
