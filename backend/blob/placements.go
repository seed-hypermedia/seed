package blob

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"seed/backend/core"
	"seed/backend/ipfs"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/ipfs/boxo/ipld/merkledag"
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/multiformats/go-multicodec"
)

// Origin says how a placement arrived. Only for debugging: no rule reads it.
type Origin string

// Placement origins.
const (
	// OriginLocal is a store call from the local app.
	OriginLocal Origin = "local"
	// OriginReceived is a push from a peer.
	OriginReceived Origin = "received"
	// OriginFetched is a pull from a peer.
	OriginFetched Origin = "fetched"
	// OriginLegacy is a placement the upgrade to areas worked out.
	OriginLegacy Origin = "legacy"
	// OriginCopy is a copy of a public claim in another public area it
	// concerns, placed when the claim applies.
	OriginCopy Origin = "copy"
)

// Send is one delivery of blobs into an area: a push, a pull, a local store
// call or an HTTP upload. It's the only way a blob gets placed.
type Send struct {
	Area   Area
	Origin Origin
	// Peer is the peer that sent the blobs, if any.
	Peer peer.ID
}

// ErrClaimArea fails a whole send that carries a claim naming another area.
var ErrClaimArea = errors.New("a claim in the send names another area")

// claimRule says where a claim belongs. Assets (Changes and files) name no
// area, and go wherever someone sends them.
type claimRule struct {
	claim bool
	// home is the area the claim applies in.
	home Area
	// also lists other areas the claim may sit in without applying there,
	// where it's live all the same: a writer Capability's copy in the
	// private area of the account it names, an agent Capability's copy in
	// the public area of its delegate, and a Contact's copy in the public
	// area of its subject. Copies of public claims are placed when the claim
	// applies, so an unknown session key leads to its account, and an
	// account's followers sync with it.
	also []Area
	// public claims (Profiles, agent Capabilities and Contacts) are always
	// public. Sent anywhere, they're placed in their home area.
	public bool
}

func (r claimRule) accepts(a Area) bool {
	if r.home.Equal(a) {
		return true
	}

	for _, x := range r.also {
		if x.Equal(a) {
			return true
		}
	}

	return false
}

// placeIn is the area a claim goes into when sent into a. ok is false when the
// claim names another area and the send must fail. Claims that are always
// public go to their home area wherever they're sent, since they apply only
// there; applying places their copies.
func (r claimRule) placeIn(a Area) (Area, bool) {
	if r.claim && r.public {
		return r.home, true
	}

	if !r.claim || r.accepts(a) {
		return a, true
	}

	return Area{}, false
}

// claimRuleFor reads where a blob belongs from its own content.
func claimRuleFor(c cid.Cid, data []byte) (claimRule, error) {
	codec, _ := ipfs.DecodeCID(c)

	switch routeBlob(multicodec.Code(codec), data) {
	case TypeRef:
		v := &Ref{}
		if err := cbornode.DecodeInto(data, v); err != nil {
			return claimRule{}, err
		}

		home, err := areaForVisibility(v.Space(), v.Visibility)
		return claimRule{claim: true, home: home}, err
	case TypeComment:
		v := &Comment{}
		if err := cbornode.DecodeInto(data, v); err != nil {
			return claimRule{}, err
		}

		home, err := areaForVisibility(v.Space(), v.Visibility)
		return claimRule{claim: true, home: home}, err
	case TypeProfile:
		v := &Profile{}
		if err := cbornode.DecodeInto(data, v); err != nil {
			return claimRule{}, err
		}

		return claimRule{claim: true, home: Area{Space: v.Signer, Kind: AreaPublic}, public: true}, nil
	case TypeContact:
		v := &Contact{}
		if err := cbornode.DecodeInto(data, v); err != nil {
			return claimRule{}, err
		}

		rule := claimRule{claim: true, home: Area{Space: v.AccountPrincipal(), Kind: AreaPublic}, public: true}
		if len(v.Subject) > 0 && !v.Subject.Equal(v.AccountPrincipal()) {
			rule.also = []Area{{Space: v.Subject, Kind: AreaPublic}}
		}

		return rule, nil
	case TypeCapability:
		v := &Capability{}
		if err := cbornode.DecodeInto(data, v); err != nil {
			return claimRule{}, err
		}

		if v.Role == RoleAgent {
			rule := claimRule{claim: true, home: Area{Space: v.Space(), Kind: AreaPublic}, public: true}
			if !v.Delegate.Equal(v.Space()) {
				rule.also = []Area{{Space: v.Delegate, Kind: AreaPublic}}
			}

			return rule, nil
		}

		return claimRule{
			claim: true,
			home:  Area{Space: v.Space(), Kind: AreaDefault},
			also:  []Area{{Space: v.Delegate, Kind: AreaPrivate}},
		}, nil
	case TypeInviteGrant:
		v := &InviteGrant{}
		if err := cbornode.DecodeInto(data, v); err != nil {
			return claimRule{}, err
		}

		// The same areas as the writer Capability it stands for.
		return claimRule{
			claim: true,
			home:  Area{Space: v.Space, Kind: AreaDefault},
			also:  []Area{{Space: v.Delegate, Kind: AreaPrivate}},
		}, nil
	default:
		return claimRule{}, nil
	}
}

// Place stores blobs and places them in the send's area. Claims are placed
// only in the area they name: a claim naming another area fails the whole
// send, except claims that are always public, which go to their own public
// area. Blobs already stored get the new placement too: every send records
// its own.
func (idx *Index) Place(ctx context.Context, send Send, blks []blocks.Block) error {
	if len(send.Area.Space) == 0 || send.Area.Kind == "" {
		return fmt.Errorf("a send must name an area")
	}

	if send.Origin == "" {
		return fmt.Errorf("a send must say where it came from")
	}

	// The history of a Ref the node signs is placed with it: the node holds
	// it, and signing the Ref into an area is what publishes the history
	// there, as when a document is forked or its visibility changes.
	if send.Origin == OriginLocal {
		var err error

		blks, err = idx.withRefHistory(ctx, send.Area.Space, blks)
		if err != nil {
			return err
		}
	}

	rules := make([]claimRule, len(blks))
	for i, blk := range blks {
		rule, err := claimRuleFor(blk.Cid(), blk.RawData())
		if err != nil {
			return fmt.Errorf("failed to read claim %s: %w", blk.Cid(), err)
		}

		if _, ok := rule.placeIn(send.Area); !ok {
			return fmt.Errorf("%w: %s belongs in %s, not %s", ErrClaimArea, blk.Cid(), rule.home, send.Area)
		}

		rules[i] = rule
	}

	return idx.putMany(ctx, blks, &sendState{send: send, rules: rules})
}

// PlaceLocal stores blobs the local node signed and places them in the area
// their claims name. It's for the node's own APIs, which build the claims
// themselves. Claims that are always public go to their own public area.
func (idx *Index) PlaceLocal(ctx context.Context, blks ...blocks.Block) error {
	area, err := LocalArea(blks...)
	if err != nil {
		return err
	}

	return idx.Place(ctx, Send{Area: area, Origin: OriginLocal}, blks)
}

// LocalArea is the area the claims among blks name. The claims must agree,
// apart from claims that are always public.
func LocalArea(blks ...blocks.Block) (Area, error) {
	var (
		area   Area
		public Area
	)

	for _, blk := range blks {
		rule, err := claimRuleFor(blk.Cid(), blk.RawData())
		if err != nil {
			return Area{}, err
		}

		switch {
		case !rule.claim:
		case rule.public:
			public = rule.home
		case area.Kind == "":
			area = rule.home
		case !area.Equal(rule.home):
			return Area{}, fmt.Errorf("%w: claims name both %s and %s", ErrClaimArea, area, rule.home)
		}
	}

	if area.Kind == "" {
		area = public
	}

	if area.Kind == "" {
		return Area{}, fmt.Errorf("no claim names an area for these blobs")
	}

	return area, nil
}

// sendState is the send a putMany call places its blobs with.
type sendState struct {
	send  Send
	rules []claimRule
}

// placeBlob records that blobID sits in the area, and reports whether that's
// new. A writer Capability's copy in its delegate's private area is live
// there as it's placed: it can't apply there, so no claim would make it live.
func (b *indexBatch) placeBlob(conn *sqlite.Conn, blobID int64, area Area, rule claimRule, send Send) (bool, error) {
	areaID, err := b.areaID(conn, area)
	if err != nil {
		return false, err
	}

	live := 0
	if rule.claim && !rule.home.Equal(area) {
		live = 1
	}

	var peerID any

	if send.Peer != "" {
		peerID = send.Peer.String()
	}

	if err := sqlitex.Exec(conn, qInsertPlacement(), nil, blobID, areaID, live, string(send.Origin), peerID, time.Now().UnixMilli()); err != nil {
		return false, err
	}

	if conn.Changes() == 0 {
		return false, nil
	}

	b.placed = append(b.placed, placement{blob: blobID, area: areaID})

	if live == 1 {
		b.copies = append(b.copies, placement{blob: blobID, area: areaID})
	}

	return true, nil
}

var qInsertPlacement = dqb.Str(`
	INSERT OR IGNORE INTO blob_placements (blob, area, live, origin, peer, ts)
	VALUES (?1, ?2, ?3, ?4, ?5, ?6)
`)

// areaID memoizes area IDs for the batch.
func (b *indexBatch) areaID(conn *sqlite.Conn, a Area) (int64, error) {
	key := a.Node()
	if id, ok := b.areas[key]; ok {
		return id, nil
	}

	id, err := ensureArea(conn, a)
	if err != nil {
		return 0, err
	}

	b.areas[key] = id

	return id, nil
}

// placementKey identifies a placement in stash metadata, so a new placement
// wakes exactly the blobs that wait for it.
func placementKey(c cid.Cid, a Area) string {
	return c.String() + "@" + string(a.Node())
}

// wakePlacement retries the blobs waiting for c to be placed in a.
func (b *indexBatch) wakePlacement(opts indexOpts, conn *sqlite.Conn, bs *blockStore, c cid.Cid, a Area) error {
	return reindexStashedBlobs(opts, conn, stashReasonFailedPrecondition, placementKey(c, a), bs, bs.log, b)
}

// checkClaimPlacement holds a claim back until it's placed in its home area,
// and records the area for its indexer. In legacy mode the upgrade places it
// there instead, standing in for a send.
func (idx *indexingCtx) checkClaimPlacement(c cid.Cid, data []byte) error {
	rule, err := claimRuleFor(c, data)
	if err != nil {
		return err
	}

	if !rule.claim {
		return nil
	}

	areaID, err := idx.batch.areaID(idx.conn, rule.home)
	if err != nil {
		return err
	}

	idx.claimArea = rule.home
	idx.claimAreaID = areaID

	// A copy where the claim can't apply is live all the same. Reindexing
	// clears live flag, so this restores it. Copies of public claims are
	// placed here: everyone reads them anyway.
	for _, a := range rule.also {
		alsoID, err := idx.batch.areaID(idx.conn, a)
		if err != nil {
			return err
		}

		switch {
		case rule.public:
			if err := sqlitex.Exec(idx.conn, qInsertPlacement(), nil, idx.blobID, alsoID, 1, string(OriginCopy), nil, time.Now().UnixMilli()); err != nil {
				return err
			}
		case idx.batch.legacy:
			// The upgrade places every copy, standing in for a send.
			if err := sqlitex.Exec(idx.conn, qInsertPlacement(), nil, idx.blobID, alsoID, 1, string(OriginLegacy), nil, time.Now().UnixMilli()); err != nil {
				return err
			}
		}

		if err := sqlitex.Exec(idx.conn, qServeCopy(), nil, idx.blobID, alsoID); err != nil {
			return err
		}

		// Only a copy someone placed there is served there. A writer
		// Capability is copied to its delegate's private area only when sent
		// there, so it reaches no reader of that area who doesn't read the
		// area it applies in.
		placed, err := sqlitex.QueryOne[int](idx.conn, qIsPlaced(), idx.blobID, alsoID)
		if err != nil {
			return err
		}

		if placed == 1 {
			idx.batch.copies = append(idx.batch.copies, placement{blob: idx.blobID, area: alsoID})
		}
	}

	if idx.batch.legacy {
		return sqlitex.Exec(idx.conn, qInsertPlacement(), nil, idx.blobID, areaID, 0, string(OriginLegacy), nil, time.Now().UnixMilli())
	}

	placed, err := sqlitex.QueryOne[int](idx.conn, qIsPlaced(), idx.blobID, areaID)
	if err != nil {
		return err
	}

	if placed == 0 {
		return stashError{
			Reason:   stashReasonFailedPrecondition,
			Metadata: stashMetadata{MissingPlacements: []string{placementKey(c, rule.home)}},
		}
	}

	return nil
}

var qServeCopy = dqb.Str(`
	UPDATE blob_placements SET live = 1
	WHERE blob = ?1 AND area = ?2 AND live = 0
`)

var qIsPlaced = dqb.Str(`SELECT EXISTS (SELECT 1 FROM blob_placements WHERE blob = ?1 AND area = ?2)`)

// checkHistoryPlaced holds a Ref back until every Change in its history is
// placed in the Ref's own area. Changes already on disk from another area
// don't count: they get there by a send, which a hash is enough for when the
// sender reads them where they are.
func (idx *indexingCtx) checkHistoryPlaced(heads []int64) error {
	if idx.batch.legacy || len(heads) == 0 {
		return nil
	}

	var missing cid.Cid

	if err := sqlitex.Exec(idx.conn, qFirstUnplacedChange(), func(stmt *sqlite.Stmt) error {
		missing = cid.NewCidV1(uint64(stmt.ColumnInt64(0)), stmt.ColumnBytes(1))
		return nil
	}, int64sJSON(heads...), idx.claimAreaID); err != nil {
		return err
	}

	if !missing.Defined() {
		return nil
	}

	return stashError{
		Reason:   stashReasonFailedPrecondition,
		Metadata: stashMetadata{MissingPlacements: []string{placementKey(missing, idx.claimArea)}},
	}
}

var qFirstUnplacedChange = dqb.Str(`
	WITH RECURSIVE history (id) AS (
		SELECT value FROM json_each(?1)
		UNION
		SELECT bl.target
		FROM history h
		JOIN blob_links bl ON bl.source = h.id AND bl.type = 'change/dep'
	)
	SELECT b.codec, b.multihash
	FROM history h
	JOIN blobs b ON b.id = h.id
	WHERE NOT EXISTS (SELECT 1 FROM blob_placements p WHERE p.blob = h.id AND p.area = ?2)
	LIMIT 1
`)

func int64sJSON(ids ...int64) string {
	data, err := json.Marshal(ids)
	if err != nil {
		panic(err)
	}

	return string(data)
}

// withRefHistory adds to blks the history this node holds of the Refs among
// them: the Changes their heads reach, including through the new Changes sent
// along with them, and the files of the space those Changes link. The history
// goes first, so it's placed before the Refs.
func (idx *Index) withRefHistory(ctx context.Context, space core.Principal, blks []blocks.Block) ([]blocks.Block, error) {
	var (
		roots  []cid.Cid
		hasRef bool
	)

	for _, blk := range blks {
		codec, _ := ipfs.DecodeCID(blk.Cid())
		switch routeBlob(multicodec.Code(codec), blk.RawData()) {
		case TypeRef:
			v := &Ref{}
			if err := cbornode.DecodeInto(blk.RawData(), v); err != nil {
				return nil, err
			}

			hasRef = true

			// A Ref's history is what its heads reach, genesis included. A Ref
			// without heads, such as a republish, only names its genesis: it
			// may be another space's document, and sending it along would file
			// that document's first Change in this area.
			roots = append(roots, v.Heads...)
		case TypeChange:
			v := &Change{}
			if err := cbornode.DecodeInto(blk.RawData(), v); err != nil {
				return nil, err
			}

			roots = append(roots, v.Deps...)
			if v.Genesis.Defined() {
				roots = append(roots, v.Genesis)
			}
		}
	}

	if !hasRef || len(roots) == 0 {
		return blks, nil
	}

	have := make(map[string]struct{}, len(blks))
	for _, blk := range blks {
		have[string(blk.Cid().Hash())] = struct{}{}
	}

	var history []cid.Cid

	// A server takes Refs from anyone, so there a Ref brings along only the
	// history its uploader could have sent: what already sits in the Ref's
	// space, and what everyone reads.
	query := qLocalHistory()
	if IsServerMode(ctx) {
		query = qLocalHistoryServer()
	}

	if err := idx.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		for _, root := range roots {
			if err := sqlitex.Exec(conn, query, func(stmt *sqlite.Stmt) error {
				c := cid.NewCidV1(uint64(stmt.ColumnInt64(0)), stmt.ColumnBytes(1)) //nolint:gosec
				if _, ok := have[string(c.Hash())]; ok {
					return nil
				}

				have[string(c.Hash())] = struct{}{}
				history = append(history, c)
				return nil
			}, []byte(root.Hash()), []byte(space)); err != nil {
				return err
			}
		}

		return nil
	}); err != nil {
		return nil, err
	}

	if len(history) == 0 {
		return blks, nil
	}

	// The node reads the history for itself, to place it. Most of it isn't
	// live yet, because the Ref being placed is what makes it live, so a
	// server would refuse it to the caller. The query above has already
	// chosen what the caller may bring along.
	held, err := idx.GetMany(serverModeCtxKey.WithValue(ctx, false), history)
	if err != nil {
		return nil, err
	}

	return append(held, blks...), nil
}

// The history reachable from the blob with multihash ?1, itself included,
// that this node holds: Changes, and the files they link that sit in an area
// of the space ?2 or that everyone reads. Files from elsewhere stay where they
// are, so signing a Ref never moves another space's private files. The CROSS
// JOIN drives the query from the history, which otherwise SQLite looks up for
// every row of blobs, and blobs_metadata holds what it needs in fewer pages.
var qLocalHistory = dqb.Q(func() string {
	return localHistoryQuery(false)
})

// qLocalHistory for a server, which places history for callers it doesn't
// trust: it keeps only the blobs placed in an area of the space ?2, live or
// not, and the blobs everyone reads. Without that, a Ref naming another
// space's private Change would publish it.
var qLocalHistoryServer = dqb.Q(func() string {
	return localHistoryQuery(true)
})

func localHistoryQuery(server bool) string {
	inSpace := func(blob string) string {
		return `EXISTS (
			SELECT 1
			FROM blob_placements p
			JOIN areas a ON a.id = p.area
			JOIN public_keys pk ON pk.id = a.space
			WHERE p.blob = ` + blob + `
			AND pk.principal = ?2
		)`
	}

	q := `
	WITH RECURSIVE history (id) AS (
		SELECT id FROM blobs WHERE multihash = ?1 AND size >= 0
		UNION
		SELECT bl.target
		FROM history h
		JOIN blob_links_with_types bl ON bl.source = h.id
		JOIN blob_visibility_rules bvr
			ON (bvr.source_type = bl.source_type OR bvr.source_type = '*')
			AND (bvr.link_type = bl.link_type OR bvr.link_type = '*')
			AND (bvr.target_type = bl.target_type OR bvr.target_type = '*')
		WHERE bl.target_type = 'Change'
		OR ` + inSpace("bl.target") + `
		OR ` + SQLBlobOpen("bl.target") + `
	)
	SELECT b.codec, b.multihash
	FROM history h
	CROSS JOIN blobs b INDEXED BY blobs_metadata ON b.id = h.id AND b.size >= 0
`
	if server {
		q += `	WHERE ` + inSpace("h.id") + `
	OR ` + SQLBlobOpen("h.id") + `
`
	}

	return q
}

// HeldFiles loads the blobs this node holds under the roots, following the
// links of UnixFS directories and chunked files, so a whole file can be
// placed by naming its root. Every blob must be held.
func (idx *Index) HeldFiles(ctx context.Context, roots []cid.Cid) ([]blocks.Block, error) {
	var (
		out  []blocks.Block
		seen = make(map[string]struct{})
	)

	queue := slices.Clone(roots)
	for len(queue) > 0 {
		c := queue[0]
		queue = queue[1:]

		if _, ok := seen[c.KeyString()]; ok {
			continue
		}

		seen[c.KeyString()] = struct{}{}

		blk, err := idx.Get(ctx, c)
		if err != nil {
			return nil, fmt.Errorf("blob %s: %w", c, err)
		}

		out = append(out, blk)

		if c.Prefix().Codec != uint64(multicodec.DagPb) {
			continue
		}

		node, err := merkledag.DecodeProtobufBlock(blk)
		if err != nil {
			return nil, fmt.Errorf("blob %s: %w", c, err)
		}

		for _, l := range node.Links() {
			queue = append(queue, l.Cid)
		}
	}

	return out, nil
}

// PlaceOnPutForTests makes Put and PutMany place what they store as the
// upgrade does: each claim in the area it names, and what claims link in their
// areas. Only tests use it, to load fixtures without spelling out sends. Real
// writes go through Place, and Put places nothing.
func (idx *Index) PlaceOnPutForTests() {
	idx.placeOnPut.Store(true)
}
