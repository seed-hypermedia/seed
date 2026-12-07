package blob

import (
	"cmp"
	"maps"
	"slices"
	"strconv"
	"strings"

	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
)

// A blob is live in an area when it's a claim that applies there, or when
// such a claim reaches it through links, by the rules in blob_visibility_rules,
// with every step placed in that same area. Links never leave an area: a claim
// makes live only what was sent into its own area.
//
// The walk that sets the live flag also files each blob under the resource
// of the claim it started from, in resource_blobs, so one document syncs with
// one lookup. A blob reached from several resources gets a row for each.
// Profiles and Capabilities belong to no resource, so they only get the flag.

// liveSeed starts the walk from blob, in area, for resource (0 for none).
type liveSeed struct {
	area     int64
	resource int64
	blob     int64
}

// placement is a (blob, area) pair placed in the current batch.
type placement struct {
	blob int64
	area int64
}

// markLive brings the live flag and resource_blobs up to date with what
// the batch changed: the claims it applied, the placements it added, and the
// blobs it indexed, which may now match link rules they didn't before.
//
// In legacy mode, used once by the upgrade, the walk places the blobs it
// reaches instead of requiring them to be placed. That's how the upgrade
// stands in for the sends that put Changes and files in their areas.
func (b *indexBatch) markLive(conn *sqlite.Conn) error {
	seeds := b.liveSeeds
	b.liveSeeds = nil

	placed := b.placed
	b.placed = nil

	indexed := b.indexed
	b.indexed = nil

	// A blob placed, or indexed, after something live in its area already
	// links to it continues those walks.
	candidates := make(map[placement]struct{}, len(placed))
	for _, p := range placed {
		candidates[p] = struct{}{}
	}

	// The upgrade also places a blob that arrives after what links to it.
	areasQuery := qBlobPlacementAreas()
	if b.legacy {
		areasQuery = qBlobLinkedAreas()
	}

	for _, id := range indexed {
		if err := sqlitex.Exec(conn, areasQuery, func(stmt *sqlite.Stmt) error {
			candidates[placement{blob: id, area: stmt.ColumnInt64(0)}] = struct{}{}
			return nil
		}, id); err != nil {
			return err
		}
	}

	for _, c := range slices.SortedFunc(maps.Keys(candidates), comparePlacements) {
		if err := sqlitex.Exec(conn, qLiveSources(), func(stmt *sqlite.Stmt) error {
			seeds = append(seeds, liveSeed{area: c.area, resource: stmt.ColumnInt64(0), blob: c.blob})
			return nil
		}, c.blob, c.area); err != nil {
			return err
		}
	}

	return walkLive(conn, seeds, b.legacy)
}

func comparePlacements(a, b placement) int {
	return cmp.Or(cmp.Compare(a.area, b.area), cmp.Compare(a.blob, b.blob))
}

var qBlobPlacementAreas = dqb.Str(`SELECT area FROM blob_placements WHERE blob = ?1`)

// The areas the blob is placed in, and those where a live blob links to it
// by a rule.
var qBlobLinkedAreas = dqb.Str(`
	SELECT area FROM blob_placements WHERE blob = ?1
	UNION
	SELECT sp.area
	FROM blob_links_with_types bl
	JOIN blob_visibility_rules bvr
		ON (bvr.source_type = bl.source_type OR bvr.source_type = '*')
		AND (bvr.link_type = bl.link_type OR bvr.link_type = '*')
		AND (bvr.target_type = bl.target_type OR bvr.target_type = '*')
	JOIN blob_placements sp ON sp.blob = bl.source AND sp.live
	WHERE bl.target = ?1
`)

// The resources of live blobs in the area that link to the blob by a rule.
// A live source filed under no resource yields 0.
var qLiveSources = dqb.Str(`
	SELECT DISTINCT COALESCE(rb.resource, 0)
	FROM blob_links_with_types bl
	JOIN blob_visibility_rules bvr
		ON (bvr.source_type = bl.source_type OR bvr.source_type = '*')
		AND (bvr.link_type = bl.link_type OR bvr.link_type = '*')
		AND (bvr.target_type = bl.target_type OR bvr.target_type = '*')
	JOIN blob_placements sp ON sp.blob = bl.source AND sp.area = ?2 AND sp.live
	LEFT JOIN resource_blobs rb ON rb.area = ?2 AND rb.blob = bl.source
	WHERE bl.target = ?1
`)

// walkLive walks from the seeds, one walk per area and resource, marking
// what it reaches live and filing it under the resource. The walk is
// monotonic and its writes idempotent, so the result is the closure of the
// seeds whatever order they come in. It collects each walk in the live_walk
// temp table, which storage.OpenSQLite creates on every write connection.
func walkLive(conn *sqlite.Conn, seeds []liveSeed, legacy bool) error {
	if len(seeds) == 0 {
		return nil
	}

	type group struct{ area, resource int64 }

	groups := make(map[group][]int64)
	for _, s := range seeds {
		g := group{s.area, s.resource}
		groups[g] = append(groups[g], s.blob)
	}

	// Each seed is a bound parameter, and SQLite caps how many one statement
	// takes, which a reindex's single batch would exceed.
	const seedsPerWalk = 1000

	keys := slices.SortedFunc(maps.Keys(groups), func(a, b group) int {
		return cmp.Or(cmp.Compare(a.area, b.area), cmp.Compare(a.resource, b.resource))
	})

	for _, g := range keys {
		ids := slices.Compact(slices.Sorted(slices.Values(groups[g])))
		for chunk := range slices.Chunk(ids, seedsPerWalk) {
			if err := walkLiveChunk(conn, g.area, g.resource, chunk, legacy); err != nil {
				return err
			}
		}
	}

	return nil
}

func walkLiveChunk(conn *sqlite.Conn, area, resource int64, seeds []int64, legacy bool) error {
	var values strings.Builder

	args := make([]any, 0, len(seeds)+2)
	for i, id := range seeds {
		if i > 0 {
			values.WriteString(", ")
		}

		values.WriteString("(?)")
		args = append(args, id)
	}

	args = append(args, area)
	if resource != 0 {
		args = append(args, resource)
	}

	// In normal mode the walk only steps into blobs placed in the area. In
	// legacy mode it steps into any blob we hold, and places it.
	step := `JOIN blob_placements p ON p.blob = bl.target AND p.area = :area`
	if legacy {
		step = `JOIN blobs b ON b.id = bl.target AND b.size >= 0`
	}

	// A walk for a resource continues until it meets what that resource
	// already reached. A walk for no resource stops at anything live.
	prune := `NOT EXISTS (SELECT 1 FROM resource_blobs rb WHERE rb.area = :area AND rb.resource = :resource AND rb.blob = bl.target)`
	if resource == 0 {
		prune = `NOT EXISTS (SELECT 1 FROM blob_placements sp WHERE sp.blob = bl.target AND sp.area = :area AND sp.live)`
	}

	q := `INSERT OR IGNORE INTO live_walk (id)
	WITH RECURSIVE walk (id) AS (
		SELECT column1 FROM (VALUES ` + values.String() + `)
		UNION
		SELECT bl.target
		FROM walk w
		JOIN blob_links_with_types bl ON bl.source = w.id
		JOIN blob_visibility_rules bvr
			ON (bvr.source_type = bl.source_type OR bvr.source_type = '*')
			AND (bvr.link_type = bl.link_type OR bvr.link_type = '*')
			AND (bvr.target_type = bl.target_type OR bvr.target_type = '*')
		` + step + `
		WHERE ` + prune + `
	)
	SELECT id FROM walk`

	q = strings.ReplaceAll(q, ":area", "?"+strconv.Itoa(len(seeds)+1))
	q = strings.ReplaceAll(q, ":resource", "?"+strconv.Itoa(len(seeds)+2))

	if err := sqlitex.ExecTransient(conn, q, nil, args...); err != nil {
		return err
	}

	if legacy {
		if err := sqlitex.Exec(conn, qPlaceWalkedLegacy, nil, area); err != nil {
			return err
		}
	}

	if err := sqlitex.Exec(conn, qMarkWalkedLive, nil, area); err != nil {
		return err
	}

	if resource != 0 {
		if err := sqlitex.Exec(conn, qFileWalked, nil, area, resource); err != nil {
			return err
		}
	}

	return sqlitex.ExecTransient(conn, `DELETE FROM live_walk`, nil)
}

// Not a dqb query: live_walk is a temp table the schema check can't see.
const qPlaceWalkedLegacy = `
	INSERT OR IGNORE INTO blob_placements (blob, area, origin, ts)
	SELECT id, ?1, 'legacy', CAST(unixepoch('subsec') * 1000 AS INTEGER) FROM live_walk
`

// Not a dqb query: live_walk is a temp table the schema check can't see.
const qMarkWalkedLive = `
	UPDATE blob_placements SET live = 1
	WHERE area = ?1 AND live = 0 AND blob IN (SELECT id FROM live_walk)
`

// Not a dqb query: live_walk is a temp table the schema check can't see.
const qFileWalked = `
	INSERT OR IGNORE INTO resource_blobs (area, resource, blob)
	SELECT ?1, ?2, id FROM live_walk
`

// documentAccess says which area a document is in and who may read it on this
// node. Both hold for good once so, whatever later Refs say: nothing
// un-places a Ref.
//
// Visibility is VisibilityPrivate once any applied Ref of the document sits
// in a private area, otherwise VisibilityDefault once any sits in a default
// area, otherwise VisibilityPublic once any sits in a public area. A document
// with no placed Ref is VisibilityDefault. Closed is true when any sits in an
// area that not everyone reads, which also covers every default-area document
// of a private space.
func documentAccess(conn *sqlite.Conn, resource int64) (vis Visibility, closed bool, err error) {
	if resource == 0 {
		return VisibilityDefault, false, nil
	}

	err = sqlitex.Exec(conn, qDocumentAccess(), func(stmt *sqlite.Stmt) error {
		vis = Visibility(stmt.ColumnText(0))
		closed = stmt.ColumnInt(1) != 0
		return nil
	}, resource)

	return vis, closed, err
}

var qDocumentAccess = dqb.Q(func() string {
	return `SELECT ` + SQLDocumentVisibility("?1") + `, ` + SQLDocumentClosed("?1")
})

// SQLDocumentVisibility is an SQL expression for the Visibility of the
// resource whose ID the SQL expression resource holds, as documentAccess
// describes it: Private, Public, or the empty string for the default area.
func SQLDocumentVisibility(resource string) string {
	return `COALESCE((
		SELECT CASE MIN(CASE dv_a.kind WHEN 'private' THEN 0 WHEN 'default' THEN 1 ELSE 2 END)
			WHEN 0 THEN 'Private'
			WHEN 2 THEN 'Public'
			ELSE ''
		END
		FROM structural_blobs dv_sb
		JOIN blob_placements dv_p ON dv_p.blob = dv_sb.id
		JOIN areas dv_a ON dv_a.id = dv_p.area
		WHERE dv_sb.resource = ` + resource + `
		AND dv_sb.type = 'Ref'
	), '')`
}

// SQLDocumentClosed is an SQL expression that is true when not everyone may
// read the resource whose ID the SQL expression resource holds: some applied
// Ref of it sits in an area that not everyone reads.
func SQLDocumentClosed(resource string) string {
	return `EXISTS (
		SELECT 1
		FROM structural_blobs dc_sb
		JOIN blob_placements dc_p ON dc_p.blob = dc_sb.id
		JOIN areas dc_a ON dc_a.id = dc_p.area
		WHERE dc_sb.resource = ` + resource + `
		AND dc_sb.type = 'Ref'
		AND NOT ` + sqlAreaOpen("dc_a.node") + `
	)`
}

// sqlAreaOpen is an SQL expression that is true when everyone reads the area
// whose Keyline node name the SQL expression node holds.
func sqlAreaOpen(node string) string {
	return `EXISTS (
		SELECT 1
		FROM keyline_nodes ao_n
		JOIN keyline_edges ao_e ON ao_e.subject = ao_n.id
		WHERE ao_n.name = ` + node + `
		AND ao_e.audience = (SELECT id FROM keyline_nodes WHERE name = 'anyone')
		AND ao_e.power >= 2
	)`
}

// SQLBlobOpen is an SQL expression that is true when the blob whose ID the SQL
// expression blob holds is live in an area everyone reads: the only blobs a
// node gives to anyone who asks.
func SQLBlobOpen(blob string) string {
	return `EXISTS (SELECT 1 FROM open_placements WHERE blob = ` + blob + `)`
}
