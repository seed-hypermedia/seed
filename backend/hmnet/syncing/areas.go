package syncing

import (
	"cmp"
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"

	"seed/backend/blob"
	"seed/backend/core"
	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/hmnet/syncing/rbsr"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"seed/backend/util/unsafeutil"

	"github.com/ipfs/go-cid"
)

// syncAreaKinds are the areas a space syncs, in the order a sync pulls them.
// The public area goes first, because it holds the space's Profiles, which
// say who reads the default area.
var syncAreaKinds = []blob.AreaKind{blob.AreaPublic, blob.AreaDefault, blob.AreaPrivate}

// areaFromProto checks an area named on the wire.
func areaFromProto(a *p2p.Area) (blob.Area, error) {
	if a == nil {
		return blob.Area{}, fmt.Errorf("area is required")
	}

	space, err := core.DecodePrincipal(a.Space)
	if err != nil {
		return blob.Area{}, fmt.Errorf("invalid area space: %w", err)
	}

	return blob.NewArea(space, a.Name)
}

func areaToProto(a blob.Area) *p2p.Area {
	return &p2p.Area{Space: a.Space.String(), Name: string(a.Kind)}
}

// areaFilter is the JSON form of a filter the area set queries read.
type areaFilter struct {
	IRI  string `json:"iri"`
	Mode string `json:"mode"`
}

// commentFilter is the JSON form of a filter for one comment, by its ID.
// Comments aren't resources yet, so their IDs match no document.
type commentFilter struct {
	Authority string `json:"authority"`
	TSID      string `json:"tsid"`
}

// commentFilters picks the filters that name a comment: an account and a
// single path segment that's a TSID. A comment lives in the area of the
// document it's on, so these match whatever area is synced.
func commentFilters(filters []*p2p.Filter) []commentFilter {
	var out []commentFilter

	for _, f := range filters {
		space, path, err := blob.IRI(f.Resource).SpacePath()
		if err != nil || len(path) < 2 || strings.Count(path, "/") != 1 {
			continue
		}

		tsid := blob.TSID(path[1:])
		if len(tsid) < blob.MinTSIDLength || len(tsid) > blob.MaxTSIDLength {
			continue
		}

		if _, _, err := tsid.Parse(); err != nil {
			continue
		}

		out = append(out, commentFilter{Authority: hex.EncodeToString(space), TSID: string(tsid)})
	}

	return out
}

const (
	filterExact     = "exact"
	filterRecursive = "recursive"
	filterDepthOne  = "depth_one"
)

// areaFilters turns wire filters into the form the queries read, keeping only
// filters for documents of the area's space, and the union of their type
// allowlists. A filter without types allows every type.
func areaFilters(a blob.Area, filters []*p2p.Filter) (out []areaFilter, types []string) {
	prefix := "hm://" + a.Space.String()
	anyType := false

	for _, f := range filters {
		iri := strings.TrimSuffix(f.Resource, "/")
		if iri != prefix && !strings.HasPrefix(iri, prefix+"/") {
			continue
		}

		mode := filterExact
		switch {
		case f.Recursive:
			mode = filterRecursive
		case f.DepthOne:
			mode = filterDepthOne
		}

		out = append(out, areaFilter{IRI: iri, Mode: mode})

		if len(f.Types) == 0 {
			anyType = true
		}

		types = append(types, f.Types...)
	}

	if anyType {
		types = nil
	}

	return out, types
}

// wholeSpace reports whether the filters cover every document of the space.
func wholeSpace(a blob.Area, filters []areaFilter) bool {
	home := "hm://" + a.Space.String()
	for _, f := range filters {
		if f.IRI == home && f.Mode == filterRecursive {
			return true
		}
	}

	return false
}

// loadAreaStore builds the reconciliation set of what is live on this node in an
// area: every live blob there, or, with filters, the blobs filed under the
// filtered documents, plus the space's Capabilities live there. Every set
// includes the space's Profiles, which are always public, so a sync of any
// area brings them.
func loadAreaStore(conn *sqlite.Conn, a blob.Area, wireFilters []*p2p.Filter) (rbsr.Store, error) {
	store := rbsr.NewSliceStore()

	if err := eachAreaBlob(conn, a, wireFilters, func(ts int64, c cid.Cid) error {
		return store.Insert(ts, unsafeutil.BytesFromString(c.KeyString()))
	}); err != nil {
		return nil, err
	}

	return store, store.Seal()
}

// ListAreaBlobs lists what is live on this node in an area under the filters, the
// same set a sync of the area reconciles, oldest first.
func ListAreaBlobs(conn *sqlite.Conn, a blob.Area, filters []*p2p.Filter) ([]cid.Cid, error) {
	type item struct {
		ts int64
		c  cid.Cid
	}

	var items []item

	if err := eachAreaBlob(conn, a, filters, func(ts int64, c cid.Cid) error {
		items = append(items, item{ts, c})
		return nil
	}); err != nil {
		return nil, err
	}

	slices.SortStableFunc(items, func(x, y item) int { return cmp.Compare(x.ts, y.ts) })

	out := make([]cid.Cid, len(items))
	for i, it := range items {
		out[i] = it.c
	}

	return out, nil
}

func eachAreaBlob(conn *sqlite.Conn, a blob.Area, wireFilters []*p2p.Filter, fn func(ts int64, c cid.Cid) error) error {
	filters, types := areaFilters(a, wireFilters)
	comments := commentFilters(wireFilters)
	whole := len(wireFilters) == 0 || wholeSpace(a, filters)

	// Filters for another space select nothing here.
	if !whole && len(filters) == 0 && len(comments) == 0 {
		return nil
	}

	commentsJSON, err := json.Marshal(comments)
	if err != nil {
		return err
	}

	filtersJSON, err := json.Marshal(filters)
	if err != nil {
		return err
	}

	typesJSON, err := json.Marshal(types)
	if err != nil {
		return err
	}

	public := blob.Area{Space: a.Space, Kind: blob.AreaPublic}

	q := qAreaSetFiltered()
	args := []any{string(a.Node()), string(public.Node()), unsafeutil.StringFromBytes(filtersJSON), unsafeutil.StringFromBytes(typesJSON), len(types), unsafeutil.StringFromBytes(commentsJSON)}

	if whole {
		q = qAreaSetWhole()
		args = args[:5]
	}

	return sqlitex.Exec(conn, q, func(stmt *sqlite.Stmt) error {
		ts := stmt.ColumnInt64(0)
		c := cid.NewCidV1(uint64(stmt.ColumnInt64(1)), stmt.ColumnBytes(2)) //nolint:gosec
		return fn(ts, c)
	}, args...)
}

// The live blobs of the area ?1, the Profiles live in the public area ?2,
// and the related public blobs of sqlRelated, keeping only the types listed
// in ?4 when ?5 is non-zero. Capabilities pass any type filter: authority.
var qAreaSetWhole = dqb.Q(func() string {
	return `
	WITH RECURSIVE set_blobs (id) AS (
		SELECT p.blob
		FROM blob_placements p
		WHERE p.area = (SELECT id FROM areas WHERE node = ?1)
		AND p.live
		UNION
		SELECT p.blob
		FROM blob_placements p
		JOIN structural_blobs sb ON sb.id = p.blob AND sb.type = 'Profile'
		WHERE p.area = (SELECT id FROM areas WHERE node = ?2)
		AND p.live
	),
	` + sqlRelated + `
	SELECT COALESCE(sb.ts, 0), b.codec, b.multihash
	FROM (SELECT id FROM set_blobs UNION SELECT id FROM related) s
	JOIN blobs b ON b.id = s.id AND b.size >= 0
	LEFT JOIN structural_blobs sb ON sb.id = s.id
	WHERE (?5 = 0 OR sb.type IN (SELECT value FROM json_each(?4)) OR sb.type = 'Capability')
	AND ?3 IS NOT NULL`
})

// The blobs filed in the area ?1 under the documents the filters ?3 select,
// the comments the comment filters ?6 name, with what they link to,
// the Capabilities live there, the Profiles live in the public area ?2,
// and the related public blobs of sqlRelated, keeping only the types listed
// in ?4 when ?5 is non-zero. Capabilities pass any type filter: authority.
var qAreaSetFiltered = dqb.Q(func() string {
	return `
	WITH RECURSIVE
	filters (iri, mode) AS (
		SELECT value->>'iri', value->>'mode' FROM json_each(?3)
	),
	docs (id) AS (
		SELECT r.id
		FROM filters f
		JOIN resources r ON r.iri = f.iri
		UNION
		SELECT r.id
		FROM filters f
		JOIN resources r ON r.iri GLOB f.iri || '/*'
		WHERE f.mode = 'recursive'
		OR (f.mode = 'depth_one' AND r.iri NOT GLOB f.iri || '/*/*')
	),
	area (id) AS (SELECT id FROM areas WHERE node = ?1),
	named_comments (id, resource) AS (
		SELECT cl.blob_id, cl.resource
		FROM json_each(?6) c
		JOIN public_keys pk ON pk.principal = unhex(c.value->>'authority')
		JOIN comments_live cl ON cl.authority = pk.id AND cl.tsid = c.value->>'tsid'
		JOIN blob_placements p ON p.blob = cl.blob_id AND p.area = (SELECT id FROM area) AND p.live
	),
	-- A named comment comes with what it links to in the area, except other
	-- claims, and with the document it's on, which applying it needs.
	comment_set (id) AS (
		SELECT id FROM named_comments
		UNION
		SELECT bl.target
		FROM comment_set cs
		JOIN blob_links_with_types bl ON bl.source = cs.id
		JOIN blob_placements p ON p.blob = bl.target AND p.area = (SELECT id FROM area) AND p.live
		WHERE COALESCE(bl.target_type, '') NOT IN ('Change', 'Ref', 'Comment', 'Capability', 'Profile', 'Contact')
	),
	set_blobs (id) AS (
		SELECT rb.blob
		FROM resource_blobs rb
		WHERE rb.area = (SELECT id FROM area)
		AND (rb.resource IN (SELECT id FROM docs) OR rb.resource IN (SELECT resource FROM named_comments))
		UNION
		SELECT id FROM comment_set
		UNION
		SELECT p.blob
		FROM blob_placements p
		JOIN structural_blobs sb ON sb.id = p.blob AND sb.type = 'Capability'
		WHERE p.area = (SELECT id FROM area)
		AND p.live
		UNION
		SELECT p.blob
		FROM blob_placements p
		JOIN structural_blobs sb ON sb.id = p.blob AND sb.type = 'Profile'
		WHERE p.area = (SELECT id FROM areas WHERE node = ?2)
		AND p.live
	),
	` + sqlRelated + `
	SELECT COALESCE(sb.ts, 0), b.codec, b.multihash
	FROM (SELECT id FROM set_blobs UNION SELECT id FROM related) s
	JOIN blobs b ON b.id = s.id AND b.size >= 0
	LEFT JOIN structural_blobs sb ON sb.id = s.id
	WHERE ?5 = 0 OR sb.type IN (SELECT value FROM json_each(?4)) OR sb.type = 'Capability'`
})

// sqlRelated defines the CTE related: public blobs of other spaces that a
// receiver of set_blobs needs. They're public wherever they're placed, so
// every set may carry them:
//
//   - in the public area, the Contacts other accounts made about the space,
//     so its followers sync with it;
//   - the agent Capabilities, and those behind them, that let the signers of
//     all these sign for their accounts, without which a receiver can't apply
//     what a session key signed;
//   - the agent Capabilities those signers and accounts issued, so a new
//     session key of a known writer works before it has signed anything;
//   - the Profiles of those signers and accounts, so names show up.
var sqlRelated = `inbound (id) AS (
		SELECT sb.id
		FROM structural_blobs sb
		WHERE ?1 = ?2
		AND sb.type = 'Contact'
		AND sb.extra_attrs->>'subject' = (SELECT space FROM areas WHERE node = ?2)
		AND ` + blob.SQLBlobOpen("sb.id") + `
	),
	seeds (id) AS (
		SELECT id FROM set_blobs
		UNION
		SELECT id FROM inbound
	),
	agent_caps (id, author) AS (
		SELECT sb.id, sb.author
		FROM seeds s
		JOIN structural_blobs signed ON signed.id = s.id
		JOIN structural_blobs sb ON sb.type = 'Capability'
			AND sb.extra_attrs->>'role' = 'AGENT'
			AND sb.extra_attrs->>'del' = signed.author
		WHERE ` + blob.SQLBlobOpen("sb.id") + `
		UNION
		SELECT sb.id, sb.author
		FROM agent_caps ac
		JOIN structural_blobs sb ON sb.type = 'Capability'
			AND sb.extra_attrs->>'role' = 'AGENT'
			AND sb.extra_attrs->>'del' = ac.author
		WHERE ` + blob.SQLBlobOpen("sb.id") + `
	),
	signers (id) AS (
		SELECT signed.author FROM seeds s JOIN structural_blobs signed ON signed.id = s.id
		UNION
		SELECT author FROM agent_caps
	),
	issued (id) AS (
		SELECT sb.id
		FROM structural_blobs sb
		WHERE sb.type = 'Capability'
		AND sb.extra_attrs->>'role' = 'AGENT'
		AND sb.author IN (SELECT id FROM signers)
		AND ` + blob.SQLBlobOpen("sb.id") + `
	),
	related (id) AS (
		SELECT id FROM inbound
		UNION
		SELECT id FROM agent_caps
		UNION
		SELECT id FROM issued
		UNION
		SELECT sb.id
		FROM structural_blobs sb
		WHERE sb.type = 'Profile'
		AND sb.author IN (SELECT id FROM signers)
		AND ` + blob.SQLBlobOpen("sb.id") + `
	)`

// liveIn reports which of the blobs, by multihash, this node holds live in the
// area, or in an area everyone reads. Profiles are live everywhere their
// space's public area holds them live.
func liveIn(conn *sqlite.Conn, a blob.Area, cids []cid.Cid) (map[cid.Cid]bool, error) {
	out := make(map[cid.Cid]bool, len(cids))

	for _, c := range cids {
		ok, err := sqlitex.QueryOne[int](conn, qLiveInArea(), c.Hash(), string(a.Node()))
		if err != nil {
			return nil, err
		}

		out[c] = ok == 1
	}

	return out, nil
}

var qLiveInArea = dqb.Q(func() string {
	return `
	SELECT EXISTS (
		SELECT 1
		FROM blobs b
		JOIN blob_placements p ON p.blob = b.id AND p.live
		WHERE b.multihash = ?1
		AND (p.area = (SELECT id FROM areas WHERE node = ?2) OR ` + blob.SQLBlobOpen("b.id") + `)
	)`
})

// placedIn reports whether this node holds the blob in the area.
func placedIn(conn *sqlite.Conn, a blob.Area, c cid.Cid) (bool, error) {
	ok, err := sqlitex.QueryOne[int](conn, qPlacedIn(), c.Hash(), string(a.Node()))
	return ok == 1, err
}

var qPlacedIn = dqb.Str(`
	SELECT EXISTS (
		SELECT 1
		FROM blobs b
		JOIN blob_placements p ON p.blob = b.id
		WHERE b.multihash = ?1
		AND p.area = (SELECT id FROM areas WHERE node = ?2)
	)
`)

// liveOpenly reports whether the blob is live on this node in an area everyone
// reads. Under the Move rule, its hash is then enough to place it in any other
// area: anyone, the sender included, could read it already.
func liveOpenly(conn *sqlite.Conn, c cid.Cid) (bool, error) {
	ok, err := sqlitex.QueryOne[int](conn, qLiveOpenly(), c.Hash())
	return ok == 1, err
}

var qLiveOpenly = dqb.Q(func() string {
	return `
	SELECT EXISTS (
		SELECT 1 FROM blobs b WHERE b.multihash = ?1 AND ` + blob.SQLBlobOpen("b.id") + `
	)`
})

// areaStores builds each area's local reconciliation set once, for every peer
// a wave syncs with. The sets are sealed, so peers share them.
type areaStores struct {
	db *sqlitex.Pool

	mu     sync.Mutex
	stores map[string]rbsr.Store
}

func newAreaStores(db *sqlitex.Pool) *areaStores {
	return &areaStores{db: db, stores: make(map[string]rbsr.Store)}
}

func (as *areaStores) get(ctx context.Context, a blob.Area, filters []*p2p.Filter) (rbsr.Store, error) {
	key := string(a.Node())
	for _, f := range filters {
		key += fmt.Sprintf("|%s:%t:%t:%v", f.Resource, f.Recursive, f.DepthOne, f.Types)
	}

	as.mu.Lock()
	defer as.mu.Unlock()

	if st, ok := as.stores[key]; ok {
		return st, nil
	}

	var st rbsr.Store

	if err := as.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		var err error

		st, err = loadAreaStore(conn, a, filters)
		return err
	}); err != nil {
		return nil, err
	}

	as.stores[key] = st
	return st, nil
}
