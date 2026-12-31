package syncing

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"sync"
	"time"

	"seed/backend/blob"
	"seed/backend/core"
	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"seed/backend/util/syncperf"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/libp2p/go-libp2p/core/peer"
	"go.uber.org/zap"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// What a requester asks for in one Summarize call.
const (
	// requestListLimit is the bucket size below which the server sends keys.
	requestListLimit = 64

	// requestSplit is how many buckets the server cuts a differing range into.
	requestSplit = 16

	// maxReconcileRounds bounds the Summarize rounds of one reconciliation.
	maxReconcileRounds = 32

	// maxFollowUps bounds the rounds that follow what the synced writes need.
	maxFollowUps = 3

	// summarizeTimeout caps one Summarize call.
	summarizeTimeout = 15 * time.Second
)

// syncRange is a range of keys in an area, as the requester reconciles it.
type syncRange struct {
	area       blob.Area
	start, end []byte
}

func (r syncRange) id() string {
	return string(r.area.Node()) + "|" + string(r.start) + "|" + string(r.end)
}

func (r syncRange) toProto() *p2p.Range {
	return &p2p.Range{Area: areaToProto(r.area), Start: r.start, End: r.end}
}

// indexRange is the range of every key of one index.
func indexRange(a blob.Area, key []byte) syncRange {
	return syncRange{area: a, start: key, end: prefixEnd(key)}
}

// docSelection is what a scope selects in each area of its space, as ranges
// of keys with no area yet.
type docSelection struct {
	space    core.Principal
	prefixes [][]byte
	// comment is set when the IRI could name a comment, hm://<author>/<tsid>,
	// which only the peers' read models can locate.
	comment bool
}

// selectScope turns a scope into ranges: the document's own doc.1, its
// comments unless the types leave them out, and its subtree when recursive or
// asking for children (which aren't a range of their own, so the subtree
// stands in for them). Blob types other than Comment don't narrow the
// selection: a document's index holds its Refs and Changes together, and
// identity always comes along.
func selectScope(iri string, sc entityScope, blobTypes []string) (docSelection, error) {
	space, path, err := blob.IRI(iri).SpacePath()
	if err != nil {
		return docSelection{}, err
	}

	path = strings.TrimSuffix(path, "/")
	if strings.IndexByte(path, 0) >= 0 {
		return docSelection{}, fmt.Errorf("document path contains 00: %q", path)
	}

	comments := len(blobTypes) == 0
	for _, t := range blobTypes {
		if t == string(blob.TypeComment) {
			comments = true
		}
	}

	names := []string{blob.IndexDoc}
	if comments {
		names = append(names, blob.IndexComment)
	}

	out := docSelection{space: space}

	for _, name := range names {
		out.prefixes = append(out.prefixes, blob.SyncIndexKey(name, path))

		if sc.Recursive || sc.DepthOne {
			sub := blob.SyncIndexKey(name, path+"/")
			out.prefixes = append(out.prefixes, sub[:len(sub)-1])
		}
	}

	_, _, out.comment = commentID(blob.IRI(iri))

	return out, nil
}

// identityRanges are the ranges of an account's identity in an area: its
// Profiles and Capabilities, and in its public area, its contacts and
// followers when wanted.
func identityRanges(a blob.Area, contacts bool) []syncRange {
	out := []syncRange{indexRange(a, blob.SyncIndexKey(blob.IndexID, ""))}
	if contacts && a.Kind == blob.AreaPublic {
		out = append(out,
			indexRange(a, blob.SyncIndexKey(blob.IndexContact, "")),
			indexRange(a, blob.SyncIndexKey(blob.IndexFollower, "")),
		)
	}

	return out
}

// requester reconciles ranges with one peer and fetches what this node lacks.
type requester struct {
	s       *Service
	pid     peer.ID
	c       p2p.SyncingClient
	pf      *persistFeeder
	prog    *Progress
	claimed *sync.Map
	site    string
	log     *zap.Logger

	// Public identity is a prerequisite. Don't skip an advertised block just
	// because another peer has started fetching it but hasn't committed it.
	checkingIdentity bool

	// reconciled holds each range tried in this sync. Its value is true
	// only if the peer confirmed that the entire range matched.
	reconciled map[string]bool

	// fileOnly keeps commenters whose identity check was skipped. Their
	// profiles can still link to files we haven't finished downloading.
	fileOnly map[core.PrincipalUnsafeString]bool

	// fetchedWhole holds the ranges fetched whole in this sync.
	fetchedWhole map[string]bool

	// wants counts the blocks the reconciliation found missing.
	wants int

	// arrived counts the blocks the peer sent in this sync.
	arrived int

	// mayPull reports whether this node pulls the area from the peer now.
	// Writes that arrive during the sync can close an area or change its
	// server, so every round asks again before sending anything about it.
	mayPull func(context.Context, blob.Area) (bool, error)

	// perf describes this sync for a performance capture. It is nil unless
	// one is being taken.
	perf *syncperf.PeerSync
}

// allowedRanges keeps the ranges in areas this node still pulls from the peer.
func (rq *requester) allowedRanges(ctx context.Context, ranges []syncRange) ([]syncRange, error) {
	allowed := make(map[string]bool)
	out := ranges[:0:0]

	for _, r := range ranges {
		node := string(r.area.Node())

		ok, found := allowed[node]
		if !found {
			var err error

			ok, err = rq.mayPull(ctx, r.area)
			if err != nil {
				return nil, err
			}

			allowed[node] = ok
		}

		if ok {
			out = append(out, r)
		}
	}

	return out, nil
}

// reconcile runs the requester's loop over the ranges: it summarizes what it
// holds, fetches ranges it holds nothing in, fetches the keys it lacks, and
// narrows the buckets that differ, until the ranges agree.
func (rq *requester) reconcile(ctx context.Context, ranges []syncRange) error {
	var pending []syncRange

	for _, r := range ranges {
		id := r.id()
		if _, tried := rq.reconciled[id]; tried {
			continue
		}

		rq.reconciled[id] = false
		pending = append(pending, r)
	}

	for round := 0; len(pending) > 0; round++ {
		if round >= maxReconcileRounds {
			return fmt.Errorf("too many rounds of reconciliation")
		}

		if rq.perf != nil {
			rq.perf.Rounds++
		}

		var err error

		pending, err = rq.allowedRanges(ctx, pending)
		if err != nil {
			return err
		}

		var (
			checks  []*p2p.RangeCheck
			checked []syncRange
			whole   = make(map[string][]*p2p.Range)
			areas   = make(map[string]blob.Area)
			next    []syncRange
		)

		if err := rq.s.db.WithSave(ctx, func(conn *sqlite.Conn) error {
			for _, r := range pending {
				id, err := areaID(conn, r.area)
				if err != nil {
					return err
				}

				sum, err := sumRange(conn, id, r.start, r.end)
				if err != nil {
					return err
				}

				// A range we hold nothing in comes whole, once. It's checked
				// next round, in case the server stopped at its limit.
				// Compare identity first: legacy spaces often have no Profile.
				if !rq.checkingIdentity && sum.count == 0 && !rq.fetchedWhole[r.id()] {
					rq.fetchedWhole[r.id()] = true
					node := string(r.area.Node())
					whole[node] = append(whole[node], r.toProto())
					areas[node] = r.area
					next = append(next, r)
					continue
				}

				checks = append(checks, &p2p.RangeCheck{Range: r.toProto(), Fingerprint: sum.fingerprint()})
				checked = append(checked, r)
			}

			return nil
		}); err != nil {
			return err
		}

		missing := make(map[string][]cid.Cid)

		for len(checks) > 0 {
			chunk := checks[:min(len(checks), maxChecksPerCall)]

			callCtx, cancel := context.WithTimeout(ctx, summarizeTimeout)
			resp, err := rq.c.Summarize(callCtx, &p2p.SummarizeRequest{Checks: chunk, ListLimit: requestListLimit, Split: requestSplit})
			cancel()

			if err != nil {
				return err
			}

			if len(resp.Summaries) == 0 || len(resp.Summaries) > len(chunk) {
				return fmt.Errorf("peer answered %d of %d checks", len(resp.Summaries), len(chunk))
			}

			for i, sum := range resp.Summaries {
				r := checked[i]
				if sum.Status == p2p.Summary_EQUAL {
					id := r.id()
					if _, tried := rq.reconciled[id]; tried {
						rq.reconciled[id] = true
					}

					continue
				}

				if rq.checkingIdentity && sum.Status == p2p.Summary_DENIED {
					return fmt.Errorf("peer denied public identity for %s", r.area)
				}

				more, lacks, err := rq.compare(ctx, r, sum)
				if err != nil {
					return err
				}

				next = append(next, more...)

				node := string(r.area.Node())
				missing[node] = append(missing[node], lacks...)
				areas[node] = r.area
			}

			checks = checks[len(resp.Summaries):]
			checked = checked[len(resp.Summaries):]
		}

		for node, ranges := range whole {
			for chunk := range slices.Chunk(ranges, maxChecksPerCall) {
				if err := rq.fetch(ctx, areas[node], nil, chunk, nil); err != nil {
					return err
				}
			}
		}

		for node, cids := range missing {
			if err := rq.fetchMissing(ctx, areas[node], cids); err != nil {
				return err
			}
		}

		pending = next
	}

	return nil
}

// compare reads the server's summary of a range against what this node holds,
// and returns the parts to summarize again and the CIDs this node lacks.
func (rq *requester) compare(ctx context.Context, r syncRange, sum *p2p.Summary) (next []syncRange, lacks []cid.Cid, err error) {
	if sum.Status != p2p.Summary_OK {
		return nil, nil, nil
	}

	err = rq.s.db.WithSave(ctx, func(conn *sqlite.Conn) error {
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

			if len(b.Keys) > 0 || len(b.Fingerprint) == 0 {
				for _, ik := range b.Keys {
					for _, tail := range ik.Items {
						ok, err := hasItem(conn, id, ik.Index, tail)
						if err != nil {
							return err
						}

						if ok {
							continue
						}

						c, err := tailCID(tail)
						if err != nil {
							return fmt.Errorf("peer sent a bad key: %w", err)
						}

						lacks = append(lacks, c)
					}
				}
			} else {
				local, err := sumRange(conn, id, from, end)
				if err != nil {
					return err
				}

				if !bytes.Equal(local.fingerprint(), b.Fingerprint) {
					next = append(next, syncRange{area: r.area, start: bytes.Clone(from), end: bytes.Clone(end)})
				}
			}

			from = end
		}

		// The server stopped before the range's end: the rest comes again.
		if len(sum.Buckets) > 0 && !bytes.Equal(from, r.end) {
			next = append(next, syncRange{area: r.area, start: bytes.Clone(from), end: r.end})
		}

		return nil
	})

	return next, lacks, err
}

// Keep CID lists below the message size limit even with an area per CID.
const fetchBatchSize = 10_000

// fetchMissing fetches the blocks this node lacks in the area. An unavailable
// batch must not keep the peer from being asked about later blocks.
func (rq *requester) fetchMissing(ctx context.Context, a blob.Area, cids []cid.Cid) error {
	for chunk := range slices.Chunk(cids, fetchBatchSize) {
		if err := rq.fetchBatch(ctx, a, chunk); err != nil {
			return err
		}
	}

	return nil
}

// Blocks placed here already need nothing, and blocks served openly are
// placed by hash. Release claims before moving to the next batch.
func (rq *requester) fetchBatch(ctx context.Context, a blob.Area, cids []cid.Cid) error {
	var (
		known []blocks.Block
		wants []cid.Cid
	)

	for _, c := range cids {
		placed, openly, err := localPlacement(ctx, rq.s.db, a, c)
		if err != nil {
			return err
		}

		if placed {
			continue
		}

		if openly {
			if blk, err := rq.s.index.Get(ctx, c); err == nil {
				known = append(known, blk)
				continue
			}
		}

		wants = append(wants, c)
	}

	if len(known) > 0 {
		var wg persistResult

		rq.pf.submit(&wg, rq.pid, a, rq.site, known)
		wg.Wait()

		if wg.err != nil {
			return wg.err
		}
	}

	// A concurrent fetch isn't proof that a Profile has committed. Only
	// deduplicate across peers once we start pulling content.
	claimed := wants
	if !rq.checkingIdentity {
		claimed = wants[:0]
		for _, w := range wants {
			if _, dup := rq.s.inflight.LoadOrStore(claimKey(w, a), struct{}{}); !dup {
				claimed = append(claimed, w)
			}
		}

		defer func() {
			for _, w := range claimed {
				rq.s.inflight.Delete(claimKey(w, a))
			}
		}()
	}

	rq.wants += len(claimed)
	rq.prog.BlobsDiscovered.Add(int32(len(claimed))) //nolint:gosec

	// A peer stops at its limits, so ask again for what didn't come, as long
	// as each call brings something. What a peer never sends, it doesn't
	// serve.
	rest := claimed
	for len(rest) > 0 {
		if err := rq.fetch(ctx, a, rest, nil, nil); err != nil {
			return err
		}

		var next []cid.Cid

		for _, c := range rest {
			placed, _, err := localPlacement(ctx, rq.s.db, a, c)
			if err != nil {
				return err
			}

			if !placed {
				next = append(next, c)
			}
		}

		// Downloads by other peers count toward shared progress, but only
		// placements in this area can satisfy this request.
		if len(next) == len(rest) {
			if rq.checkingIdentity {
				return fmt.Errorf("missing advertised identity blocks for %s", a)
			}

			return nil
		}

		rest = next
	}

	return nil
}

// persistBatchSize is how many fetched blocks go to the persist feeder at
// once, one write transaction each.
const persistBatchSize = 100

// fetch takes blocks of one area from the peer and places them there. Every
// block must match its CID. When only CIDs are asked for, every block must be
// one of them.
func (rq *requester) fetch(ctx context.Context, a blob.Area, cids []cid.Cid, ranges []*p2p.Range, files []*p2p.FileCut) (err error) {
	if len(cids) == 0 && len(ranges) == 0 && len(files) == 0 {
		return nil
	}

	req := &p2p.FetchRequest{Ranges: ranges, Files: files}

	wanted := make(map[cid.Cid]struct{}, len(cids))
	for _, c := range cids {
		wanted[c] = struct{}{}
		req.Blocks = append(req.Blocks, &p2p.Block{Area: areaToProto(a), Cid: c.Bytes()})
	}

	// A Profile arriving from another peer can close the area between
	// batches, or while we prepare a retry. Even the CIDs are private.
	ok, err := rq.mayPull(ctx, a)
	if err != nil || !ok {
		return err
	}

	stream, err := rq.c.Fetch(ctx, req)
	if err != nil {
		return err
	}

	var (
		wg    persistResult
		batch []blocks.Block
	)

	defer func() {
		wg.Wait()

		if err == nil {
			err = wg.err
		}
	}()

	flush := func() {
		if len(batch) == 0 {
			return
		}

		rq.pf.submit(&wg, rq.pid, a, rq.site, batch)
		batch = nil
	}

	defer flush()

	for {
		msg, err := stream.Recv()
		if errors.Is(err, io.EOF) {
			return nil
		}

		if err != nil {
			return err
		}

		c, err := cid.Cast(msg.Cid)
		if err != nil {
			return fmt.Errorf("peer sent an invalid cid: %w", err)
		}

		if len(ranges) == 0 && len(files) == 0 {
			if _, ok := wanted[c]; !ok {
				return fmt.Errorf("peer sent a block nobody asked for: %s", c)
			}
		}

		sum, err := c.Prefix().Sum(msg.Data)
		if err != nil || !sum.Equals(c) {
			return fmt.Errorf("peer sent bytes that don't match %s", c)
		}

		// Another peer of this sync already got the block for the area.
		if !rq.checkingIdentity {
			if _, dup := rq.claimed.LoadOrStore(claimKey(c, a), struct{}{}); dup {
				continue
			}
		}

		blk, err := blocks.NewBlockWithCid(msg.Data, c)
		if err != nil {
			return err
		}

		rq.arrived++
		rq.prog.BlobsDownloaded.Add(1)
		rq.prog.BytesDownloaded.Add(int64(len(msg.Data)))

		batch = append(batch, blk)
		if len(batch) >= persistBatchSize {
			flush()
		}
	}
}

// rangeMemo remembers what the follow-ups and the file wants of each range
// found, with the sum of the range's indexes when they looked. While the sum
// stays the same, so do the answers, so a periodic sync that brought nothing
// new reads the stored sums in sync_indexes instead of every item of every
// range. The zero value is ready to use.
type rangeMemo struct {
	mu sync.Mutex
	// signers holds the accounts a range's follow-ups asked about.
	signers map[string]signersMemo
	// complete holds the sums at which a range lacked no file block.
	complete map[string]itemSum
}

// signersMemo is what qRangeSigners returned for a range. A Capability can
// make an account the agent of a signer from anywhere, so a newer one voids it.
type signersMemo struct {
	sum      itemSum
	newest   int64
	accounts []signer
}

// signer is an account whose identity a range needs. One that writes there,
// or that gave its authority to one that does, is a writer: the Capabilities
// in its identity decide who else may write. Others only commented.
type signer struct {
	account core.Principal
	writer  bool
}

func (m *rangeMemo) signersOf(r syncRange, sum itemSum, newest int64) ([]signer, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()

	got, ok := m.signers[r.id()]
	if !ok || got.sum != sum || got.newest != newest {
		return nil, false
	}

	return got.accounts, true
}

func (m *rangeMemo) setSigners(r syncRange, v signersMemo) {
	m.mu.Lock()
	defer m.mu.Unlock()

	if m.signers == nil {
		m.signers = make(map[string]signersMemo)
	}

	m.signers[r.id()] = v
}

// lacksNoFiles reports whether the range lacked no file block when its
// indexes added up to sum. Blocks only arrive, so it still lacks none.
func (m *rangeMemo) lacksNoFiles(r syncRange, sum itemSum) bool {
	m.mu.Lock()
	defer m.mu.Unlock()

	got, ok := m.complete[r.id()]
	return ok && got == sum
}

func (m *rangeMemo) setFiles(r syncRange, sum itemSum, complete bool) {
	m.mu.Lock()
	defer m.mu.Unlock()

	if !complete {
		delete(m.complete, r.id())
		return
	}

	if m.complete == nil {
		m.complete = make(map[string]itemSum)
	}

	m.complete[r.id()] = sum
}

// indexesSum adds up the stored sums of the indexes that the statements
// reading a range go through, such as qRangeSigners and qFileWants: the whole
// indexes of the area with keys from the index prefix of start up to end.
func indexesSum(conn *sqlite.Conn, area int64, r syncRange) (itemSum, error) {
	var out itemSum

	q, args := indexesQuery(area, r.start, r.end)
	err := sqlitex.Exec(conn, q, func(stmt *sqlite.Stmt) error {
		s := itemSum{count: stmt.ColumnInt64(3)}
		copy(s.sum[:], stmt.ColumnBytes(2))
		out.add(s)

		return nil
	}, args...)

	return out, err
}

// followUps finds what the synced writes need from outside the ranges synced
// so far: the identity of every account that signed them, or issued agent
// Capabilities to their signers; the identity of signers whose writes wait
// for their authority; and blobs that waiting writes miss.
//
// Accounts that only commented, and that the peer was asked about lately, are
// left out, unless this sync brought something or the user asked for it.
// Writers never are, since a new Capability of theirs must work at once, and
// neither are signers with waiting writes, which stay hidden without it.
func (rq *requester) followUps(ctx context.Context, synced []syncRange, areas []blob.Area) (ranges []syncRange, missing map[string][]cid.Cid, err error) {
	accounts := make(map[core.PrincipalUnsafeString]core.Principal)
	missing = make(map[string][]cid.Cid)
	askAll := rq.arrived > 0 || ctx.Value(explicitRefreshKey{}) == true
	now := time.Now()

	err = rq.s.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		newest, err := sqlitex.QueryOne[int64](conn, qNewestCapability())
		if err != nil {
			return err
		}

		for _, r := range synced {
			id, err := areaID(conn, r.area)
			if err != nil {
				return err
			}

			if id == 0 {
				continue
			}

			sum, err := indexesSum(conn, id, r)
			if err != nil {
				return err
			}

			found, ok := rq.s.memo.signersOf(r, sum, newest)
			if !ok {
				found = nil

				if err := sqlitex.Exec(conn, qRangeSigners(), func(stmt *sqlite.Stmt) error {
					found = append(found, signer{
						account: core.Principal(bytes.Clone(stmt.ColumnBytes(0))),
						writer:  stmt.ColumnInt(1) != 0,
					})

					return nil
				}, id, nilIfEmpty(indexPrefix(r.start)), nilIfEmpty(r.end)); err != nil {
					return err
				}

				rq.s.memo.setSigners(r, signersMemo{sum: sum, newest: newest, accounts: found})
			}

			for _, p := range found {
				if askAll || p.writer || !rq.s.signerAsks.recent(rq.pid, p.account, now) {
					accounts[p.account.UnsafeString()] = p.account
					continue
				}

				if rq.fileOnly == nil {
					rq.fileOnly = make(map[core.PrincipalUnsafeString]bool)
				}

				rq.fileOnly[p.account.UnsafeString()] = true
			}
		}

		for _, a := range areas {
			id, err := areaID(conn, a)
			if err != nil {
				return err
			}

			if id == 0 {
				continue
			}

			if err := sqlitex.Exec(conn, qAreaStash(), func(stmt *sqlite.Stmt) error {
				if stmt.ColumnType(0) != sqlite.SQLITE_NULL {
					p := core.Principal(stmt.ColumnBytes(0))
					accounts[p.UnsafeString()] = p
					return nil
				}

				var cids []cid.Cid

				if err := json.Unmarshal(stmt.ColumnBytes(1), &cids); err != nil {
					return nil
				}

				node := string(a.Node())
				missing[node] = append(missing[node], cids...)
				return nil
			}, id); err != nil {
				return err
			}
		}

		return nil
	})
	if err != nil {
		return nil, nil, err
	}

	for _, p := range accounts {
		ranges = append(ranges, identityRanges(blob.Area{Space: p, Kind: blob.AreaPublic}, false)...)
	}

	return ranges, missing, nil
}

// maxFollowedAccounts bounds a batch, not the set cached for a range.
const maxFollowedAccounts = 512

// The signers of the writes filed in the indexes of the area ?1 from ?2 up to
// ?3 (NULL for no end), and the accounts that issued agent Capabilities to them.
// A comment can name an account several grants away from its signer. Include
// it directly so a cached identity in the middle doesn't hide its avatar.
//
// The Capabilities are looked up per signer, through the index by delegate.
// Left to itself, SQLite reads every Capability of the database on each call
// and parses its attributes. The index holds the delegate without a type, so
// the signer is compared without one too (+s.id), or the index goes unused.
var qRangeSigners = dqb.Str(`
	WITH signers (id, account, writer) AS (
		SELECT sb.author, CASE WHEN sb.type = 'Comment' THEN sb.extra_attrs->>'account' END,
			MAX(sb.type IN ('Ref', 'Change', 'Capability'))
		FROM sync_indexes ix
		JOIN sync_items si ON si.idx = ix.id
		JOIN structural_blobs sb ON sb.id = si.blob
		WHERE ix.area = ?1 AND (?2 IS NULL OR ix.key >= ?2) AND (?3 IS NULL OR ix.key < ?3)
		AND sb.author IS NOT NULL
		GROUP BY 1, 2
	),
	accounts (principal, writer) AS (
	SELECT pk.principal, s.writer FROM signers s JOIN public_keys pk ON pk.id = s.id
	UNION ALL
	SELECT pk.principal, 0 FROM signers s JOIN public_keys pk ON pk.id = s.account
	UNION ALL
	SELECT pk.principal, s.writer
	FROM signers s
	CROSS JOIN structural_blobs cap INDEXED BY capabilities_by_delegate ON cap.extra_attrs->>'del' = +s.id
	JOIN public_keys pk ON pk.id = cap.author
	WHERE cap.type = 'Capability'
	AND cap.extra_attrs->>'role' = 'AGENT'
	)
	SELECT principal, MAX(writer) FROM accounts GROUP BY principal
`)

// The ID of the newest Capability this node has indexed, or 0.
var qNewestCapability = dqb.Str(`
	SELECT COALESCE(MAX(id), 0) FROM structural_blobs WHERE type = 'Capability'
`)

// What the writes waiting in area ?1 need. Follow known AGENT grants back
// from each denied signer so the next sync can pick up where maxFollowUps
// stopped. UNION visits each account once, even for mutual grants. Start
// with the signer itself: it may have no public_keys row until a grant arrives.
var qAreaStash = dqb.Str(`
	WITH RECURSIVE waiting (meta) AS (
		SELECT sb.extra_attrs
		FROM stashed_blobs sb
		CROSS JOIN blob_placements p ON p.blob = sb.id AND p.area = ?1
	),
	accounts (principal) AS (
		SELECT base58btc_decode(substr(s.value, 2)) FROM waiting, json_each(meta, '$.deniedSigners') s
		UNION
		SELECT issuer.principal
		FROM accounts a
		CROSS JOIN public_keys delegate ON delegate.principal = a.principal
		CROSS JOIN structural_blobs cap INDEXED BY capabilities_by_delegate ON cap.extra_attrs->>'del' = +delegate.id
		JOIN public_keys issuer ON issuer.id = cap.author
		WHERE cap.type = 'Capability' AND cap.extra_attrs->>'role' = 'AGENT'
	)
	SELECT principal, NULL FROM accounts
	UNION ALL
	SELECT NULL, meta->'missingBlobs' FROM waiting WHERE meta->'missingBlobs' IS NOT NULL
`)

// fileWant is a file block this node lacks, and the root it belongs to.
type fileWant struct {
	root, block cid.Cid
}

// fileScan resumes after a (root, block) pair in the first remaining range.
// An offset would skip rows when a download removes them from the result.
type fileScan struct {
	ranges      []syncRange
	root, block int64
}

// areaWants is the file blocks this node lacks in an area.
type areaWants struct {
	area  blob.Area
	wants []fileWant
}

// fileWants reads one batch of missing file blocks across all the areas,
// releasing the database before the requester goes to the network.
func (rq *requester) fileWants(ctx context.Context, scan *fileScan, limit int) ([]areaWants, error) {
	var out []areaWants
	byArea := make(map[int64]int)
	err := rq.s.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		for i, r := range scan.ranges {
			id, err := areaID(conn, r.area)
			if err != nil {
				return err
			}

			if id == 0 {
				continue
			}

			sum, err := indexesSum(conn, id, r)
			if err != nil {
				return err
			}

			if rq.s.memo.lacksNoFiles(r, sum) {
				continue
			}

			var root, block int64

			if i == 0 {
				root, block = scan.root, scan.block
			}

			before := limit

			err = sqlitex.Exec(conn, qFileWants(), func(stmt *sqlite.Stmt) error {
				pos, ok := byArea[id]
				if !ok {
					pos = len(out)
					byArea[id] = pos
					out = append(out, areaWants{area: r.area})
				}

				out[pos].wants = append(out[pos].wants, fileWant{
					root:  cid.NewCidV1(uint64(stmt.ColumnInt64(0)), bytes.Clone(stmt.ColumnBytes(1))), //nolint:gosec
					block: cid.NewCidV1(uint64(stmt.ColumnInt64(2)), bytes.Clone(stmt.ColumnBytes(3))), //nolint:gosec
				})

				limit--
				if limit == 0 {
					scan.ranges = scan.ranges[i:]
					scan.root, scan.block = stmt.ColumnInt64(4), stmt.ColumnInt64(5)
				}

				return nil
			}, id, nilIfEmpty(indexPrefix(r.start)), nilIfEmpty(r.end), root, block, limit)
			if err != nil {
				return err
			}

			// An empty last page says nothing about earlier pages.
			if root == 0 {
				rq.s.memo.setFiles(r, sum, before == limit)
			}

			if limit == 0 {
				return nil
			}
		}

		*scan = fileScan{}
		return nil
	})

	return out, err
}

// The file roots (Raw or DagPB) that writes in the indexes of the area ?1 from
// ?2 up to ?3 link to, and the blocks under them this node lacks or holds only
// in other areas: the root itself when it lacks the root. A block held
// elsewhere is fetched again, so the area serves only what its peers sent
// into it.
//
// The last step starts from the walk (CROSS JOIN). Left to itself, SQLite
// starts from the blobs: it reads every blob of the database on each call,
// whatever the range holds. Blobs are read through blobs_metadata, which holds
// what the statement needs in far fewer pages than the table.
var qFileWants = dqb.Str(`
	WITH RECURSIVE
	roots (id) AS (
		SELECT DISTINCT bl.target
		FROM sync_indexes ix
		JOIN sync_items si ON si.idx = ix.id
		JOIN blob_links bl ON bl.source = si.blob
		JOIN blobs t INDEXED BY blobs_metadata ON t.id = bl.target AND t.codec IN (85, 112)
		WHERE ix.area = ?1 AND (?2 IS NULL OR ix.key >= ?2) AND (?3 IS NULL OR ix.key < ?3)
		AND bl.target >= ?4
	),
	walk (root, id) AS (
		SELECT id, id FROM roots
		UNION
		SELECT w.root, bl.target
		FROM walk w
		JOIN blobs s INDEXED BY blobs_metadata ON s.id = w.id AND s.size >= 0
		JOIN blob_links bl ON bl.source = w.id
		JOIN blobs t INDEXED BY blobs_metadata ON t.id = bl.target AND t.codec IN (85, 112)
	)
	SELECT r.codec, r.multihash, t.codec, t.multihash, w.root, w.id
	FROM walk w
	CROSS JOIN blobs t INDEXED BY blobs_metadata ON t.id = w.id
	CROSS JOIN blobs r INDEXED BY blobs_metadata ON r.id = w.root
	WHERE (w.root, w.id) > (?4, ?5)
	AND (t.size < 0 OR NOT EXISTS (SELECT 1 FROM blob_placements p WHERE p.blob = t.id AND p.area = ?1))
	ORDER BY w.root, w.id
	LIMIT ?6
`)

// fetchFiles finishes a tier across all pages before starting the next:
// covers, icons and avatars first, then inline images, then bulk files.
func (rq *requester) fetchFiles(ctx context.Context, synced []syncRange, bulk bool) error {
	remaining, err := rq.fetchFileTier(ctx, synced, 2)
	if err != nil {
		return err
	}

	if remaining[3] > 0 {
		remaining, err = rq.fetchFileTier(ctx, synced, 3)
		if err != nil {
			return err
		}
	}

	if !bulk || remaining[4] == 0 {
		return nil
	}

	if !mediaSlot.tryAcquire() {
		MSyncMediaDeferred.Add(float64(remaining[4]))
		return nil
	}

	defer mediaSlot.release()

	_, err = rq.fetchFileTier(ctx, synced, 4)
	return err
}

// Count lower-priority blocks rather than keeping them in memory while
// downloading this tier. A caught-up sync needs just one scan.
func (rq *requester) fetchFileTier(ctx context.Context, synced []syncRange, tier int) (remaining [5]int, err error) {
	scan := fileScan{ranges: synced}
	before := rq.arrived
	for len(scan.ranges) > 0 {
		if rq.perf != nil {
			rq.perf.FileLookups++
		}

		page, err := rq.fileWants(ctx, &scan, fetchBatchSize)
		if err != nil {
			return remaining, err
		}

		var roots []cid.Cid

		for _, l := range page {
			for _, w := range l.wants {
				roots = append(roots, w.root)
			}
		}

		tiers, err := rq.s.classifyMediaTiers(ctx, slices.Compact(roots))
		if err != nil {
			return remaining, err
		}

		for _, l := range page {
			var files []*p2p.FileCut
			var blocks []cid.Cid

			for _, w := range l.wants {
				t := tiers[w.root]
				if t == 0 {
					t = 4
				}

				if t != tier {
					remaining[t]++
					continue
				}

				if w.root.Equals(w.block) {
					files = append(files, &p2p.FileCut{Area: areaToProto(l.area), Root: w.root.Bytes(), Scope: p2p.FileCut_ALL})
				} else {
					blocks = append(blocks, w.block)
				}
			}

			if err := rq.fetch(ctx, l.area, nil, nil, files); err != nil {
				return remaining, err
			}

			if err := rq.fetchMissing(ctx, l.area, blocks); err != nil {
				return remaining, err
			}
		}

		// A capped reply may have revealed more children. Finish the
		// scan first, so unavailable blocks don't hold up later pages.
		if len(scan.ranges) == 0 && rq.arrived > before {
			scan = fileScan{ranges: synced}
			before = rq.arrived
			remaining = [5]int{}
		}
	}
	return remaining, nil
}

// syncWithPeer syncs the scopes with one peer: in each area of their spaces
// this node pulls and the peer serves it, it reconciles the scopes' ranges and
// the spaces' identity, follows what the synced writes need, and fetches the
// files they link to.
func (s *Service) syncWithPeer(ctx context.Context, pid peer.ID, eids map[string]entityScope, prog *Progress, auth *authInfo, blobTypes []string, claimedBlocks *sync.Map, pf *persistFeeder) (err error) {
	// lastPhase tracks the most recent phase we entered. On error it's used to
	// classify the failure into an outcome counter label.
	lastPhase := "dial"
	defer func() {
		MSyncOutcomeTotal.WithLabelValues(classifySyncOutcome(lastPhase, err)).Inc()
	}()

	// Only while a performance capture is being taken. Otherwise this one
	// check is all that it costs.
	var perf *syncperf.PeerSync

	if sqlitex.PerfDebugActive() {
		perf = &syncperf.PeerSync{
			Start:   time.Now(),
			Peer:    pid.String(),
			Space:   commonSpace(eids),
			Trigger: syncTrigger(ctx),
			Scopes:  len(eids),
		}

		defer func() {
			perf.Phase, perf.Total, perf.Failed = lastPhase, time.Since(perf.Start), err != nil
			syncperf.RecordPeerSync(*perf)
		}()
	}

	// Can't sync with self.
	if s.host.Network().LocalPeer() == pid {
		return fmt.Errorf("can't sync with self")
	}

	prog.PeersFound.Add(1)

	{
		var cancel context.CancelFunc

		ctx, cancel = context.WithTimeout(ctx, s.cfg.TimeoutPerPeer)
		defer cancel()
	}

	ctx = blob.ContextWithUnreadsTracking(ctx)

	dialStart := time.Now()

	// Authenticate with the peer when it's the site server of a space we have
	// a key for, so it gives us the closed areas that key reads.
	if auth != nil {
		for _, kp := range auth.peerKeys[pid] {
			if err := s.authenticateWithPeer(ctx, auth.addrInfos[pid], kp); err != nil {
				s.log.Debug("Auto-authentication failed", zap.String("account", kp.Principal().String()), zap.Error(err))
			}
		}
	}

	c, err := func() (p2p.SyncingClient, error) {
		dialCtx, dialCancel := context.WithTimeout(ctx, dialTimeout)
		defer dialCancel()
		return s.rbsrClient(dialCtx, pid)
	}()
	MSyncPeerPhaseSeconds.WithLabelValues("dial").Observe(time.Since(dialStart).Seconds())

	if err != nil {
		// Only a genuine dial failure benches a peer. A cancelled context means
		// we tore the wave down, which says nothing about the peer.
		if !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded) {
			s.peerBackoff.Fail(pid)
		}

		return err
	}

	s.peerBackoff.Succeed(pid)
	lastPhase = "auth"

	skipBulk := false
	contacts := len(blobTypes) == 0

	type spaceSel struct {
		space    core.Principal
		prefixes [][]byte
	}

	spaces := make(map[core.PrincipalUnsafeString]*spaceSel)
	var comments []string

	for eid, sc := range eids {
		sel, err := selectScope(eid, sc, blobTypes)
		if err != nil {
			return err
		}

		if sc.StructureOnly {
			skipBulk = true
		}

		ss := spaces[sel.space.UnsafeString()]
		if ss == nil {
			ss = &spaceSel{space: sel.space}
			spaces[sel.space.UnsafeString()] = ss
		}

		ss.prefixes = append(ss.prefixes, sel.prefixes...)

		if sel.comment {
			comments = append(comments, eid)
		}
	}

	// pullable caches whether this node pulls an area from this peer.
	pulled := make(map[string]bool)
	var areas []blob.Area

	// Our fingerprints describe what we hold, so a closed area goes only to
	// peers that read it.
	mayPull := func(ctx context.Context, a blob.Area) (bool, error) {
		open, pull, err := s.shouldPull(ctx, pid, a, auth)
		if err != nil || !pull || open {
			return pull, err
		}

		return s.index.PeerCanRead(ctx, pid, a)
	}

	if perf != nil {
		ask := mayPull
		mayPull = func(ctx context.Context, a blob.Area) (bool, error) {
			start := time.Now()
			ok, err := ask(ctx, a)
			perf.AccessChecks++
			perf.AccessTime += time.Since(start)

			return ok, err
		}
	}

	pullable := func(a blob.Area) (bool, error) {
		key := string(a.Node())
		if ok, found := pulled[key]; found {
			return ok, nil
		}

		pull, err := mayPull(ctx, a)
		if err != nil {
			return false, err
		}

		pulled[key] = pull
		if pull {
			areas = append(areas, a)
		}

		return pull, nil
	}

	rq := &requester{
		s:          s,
		pid:        pid,
		c:          c,
		pf:         pf,
		prog:       prog,
		claimed:    claimedBlocks,
		site:       commonSpace(eids),
		log:        s.log.With(zap.String("peer", pid.String())),
		reconciled: make(map[string]bool),
		mayPull:    mayPull,
		perf:       perf,

		fetchedWhole: make(map[string]bool),
	}

	var identities, located []syncRange

	for _, ss := range spaces {
		identities = append(identities, identityRanges(blob.Area{Space: ss.space, Kind: blob.AreaPublic}, false)...)
	}

	// A comment's ID names neither its document nor its space, so the peer's
	// read model points at the ranges that hold it.
	if len(comments) > 0 {
		lastPhase = "resolve"

		found, err := rq.locate(ctx, comments)
		if err != nil {
			return err
		}

		located = found
		for _, r := range located {
			identities = append(identities, identityRanges(blob.Area{Space: r.area.Space, Kind: blob.AreaPublic}, false)...)
		}
	}

	lastPhase = "reconcile_rpc"
	reconcileStart := time.Now()

	// A space's Profile decides whether its default area is open. Finish
	// the public identity ranges before even computing content fingerprints.
	rq.checkingIdentity = true
	if err := rq.reconcile(ctx, identities); err != nil {
		return err
	}

	rq.checkingIdentity = false

	var ranges []syncRange

	for _, ss := range spaces {
		for _, kind := range syncAreaKinds {
			a := blob.Area{Space: ss.space, Kind: kind}

			ok, err := pullable(a)
			if err != nil {
				return err
			}

			if !ok {
				continue
			}

			ranges = append(ranges, identityRanges(a, contacts)...)
			for _, p := range ss.prefixes {
				ranges = append(ranges, syncRange{area: a, start: p, end: prefixEnd(p)})
			}
		}
	}
	for _, r := range located {
		ok, err := pullable(r.area)
		if err != nil {
			return err
		}

		if ok {
			ranges = append(ranges, r)
		}
	}

	if perf != nil {
		perf.Areas, perf.Ranges = len(areas), len(ranges)
	}

	synced := ranges
	if err := rq.reconcile(ctx, ranges); err != nil {
		return err
	}

	// Each round looks for signers only in the ranges the round before added.
	// The ranges it looked in already are looked in again by the next sync.
	follow := synced

	for range maxFollowUps {
		more, missing, err := rq.followUps(ctx, follow, areas)
		if err != nil {
			return err
		}

		var fresh []syncRange

		for _, r := range more {
			if _, tried := rq.reconciled[r.id()]; !tried {
				fresh = append(fresh, r)
			}
		}

		if len(fresh) == 0 && len(missing) == 0 {
			break
		}

		// Another fetch can claim a missing profile and then fail. Only an
		// equal summary confirms we can skip this signer next time.
		for batch := range slices.Chunk(fresh, maxFollowedAccounts) {
			err = rq.reconcile(ctx, batch)
			now := time.Now()
			for _, r := range batch {
				s.signerAsks.asked(pid, r.area.Space, rq.reconciled[r.id()], now)
			}

			if err != nil {
				return err
			}
		}

		synced = append(synced, fresh...)
		follow = fresh

		fetched := false
		for _, a := range areas {
			cids := missing[string(a.Node())]
			if len(cids) == 0 {
				continue
			}

			// The area may have closed to the peer since the first round.
			ok, err := rq.mayPull(ctx, a)
			if err != nil {
				return err
			}

			if !ok {
				continue
			}

			before := prog.BlobsDownloaded.Load()

			if err := rq.fetchMissing(ctx, a, cids); err != nil {
				return err
			}

			fetched = fetched || prog.BlobsDownloaded.Load() != before
		}

		if len(fresh) == 0 && !fetched {
			break
		}
	}

	MSyncPeerPhaseSeconds.WithLabelValues("reconcile_rpc").Observe(time.Since(reconcileStart).Seconds())

	lastPhase = "file_fetch"
	fileStart := time.Now()

	for account := range rq.fileOnly {
		for _, r := range identityRanges(blob.Area{Space: account.Unwrap(), Kind: blob.AreaPublic}, false) {
			if _, tried := rq.reconciled[r.id()]; !tried {
				synced = append(synced, r)
			}
		}
	}

	if err := rq.fetchFiles(ctx, synced, !skipBulk); err != nil {
		return err
	}

	if perf != nil {
		perf.FileTime, perf.Missing = time.Since(fileStart), rq.wants
	}

	MSyncPeerPhaseSeconds.WithLabelValues("file_fetch").Observe(time.Since(fileStart).Seconds())
	MSyncWantedBlobsPerPeer.Observe(float64(rq.wants))
	prog.recordReconcile(rq.wants)

	return nil
}

// syncTrigger names the kind of discovery ctx belongs to.
func syncTrigger(ctx context.Context) string {
	switch {
	case isExhaustiveWave(ctx):
		return "exhaustive"
	case isHotDiscovery(ctx):
		return "on screen"
	default:
		return "background"
	}
}

// memberKeys selects each local key that belongs to at least one requested space.
func (s *Service) memberKeys(ctx context.Context, keys []core.NamedKeyPair, spaces ...core.Principal) ([]*core.KeyPair, error) {
	var (
		pairs      []*core.KeyPair
		principals []core.Principal
	)

	for _, kp := range keys {
		if kp.KeyPair != nil {
			pairs = append(pairs, kp.KeyPair)
			principals = append(principals, kp.Principal())
		}
	}

	members, err := s.index.PrivateMembers(ctx, spaces, principals)
	if err != nil {
		return nil, err
	}

	var out []*core.KeyPair

	for i, ok := range members {
		if ok {
			out = append(out, pairs[i])
		}
	}

	return out, nil
}

// locate asks the peer where the comments with the IDs are, and returns the
// ranges it points at. A peer that doesn't know the query gives nothing.
func (rq *requester) locate(ctx context.Context, iris []string) ([]syncRange, error) {
	var out []syncRange

	// Each comment found takes up to four ranges: its comment range and its
	// document's range in each area. Batches stay small enough that the
	// server's range limit never cuts an answer, since no server sets a
	// cursor yet.
	for chunk := range slices.Chunk(iris, maxResolveRanges/4) {
		callCtx, cancel := context.WithTimeout(ctx, summarizeTimeout)
		resp, err := rq.c.Resolve(callCtx, &p2p.ResolveRequest{Query: &p2p.ResolveRequest_Locate{Locate: &p2p.Locate{Iris: chunk}}})
		cancel()

		if status.Code(err) == codes.Unimplemented {
			return nil, nil
		}

		if err != nil {
			return nil, err
		}

		for _, r := range resp.Ranges {
			a, err := areaFromProto(r.Area)
			if err != nil || !locatedRange(r) {
				continue
			}

			out = append(out, syncRange{area: a, start: r.Start, end: r.End})
		}
	}

	return out, nil
}

// locatedRange reports whether a range Locate answered is what it may
// answer: one document's whole entry in the doc or comment index. Anything
// else, such as a whole area, would make this node pull more than it asked
// for.
func locatedRange(r *p2p.Range) bool {
	name, _, ok := blob.SplitSyncIndexKey(r.Start)
	if !ok || (name != blob.IndexDoc && name != blob.IndexComment) {
		return false
	}

	return bytes.Equal(r.End, prefixEnd(r.Start))
}
