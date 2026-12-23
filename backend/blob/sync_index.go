package blob

import (
	"bytes"
	"cmp"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"

	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/ipfs/go-cid"
)

// Sync indexes file the writes peers reconcile. Within an area, every synced
// write has a key, index ‖ ts ‖ cid, and an index key is name ‖ 00 ‖ param ‖ 00.
// An index must give the same keys on every node that holds the same writes,
// whatever order they arrived in, or fingerprints never converge. Changing
// what an index files means a new name.
const (
	// IndexID holds the Profiles and Capabilities live in an area. No parameter.
	IndexID = "id.1"
	// IndexInvite holds the InviteGrants live in an area. No parameter. They
	// have an index of their own and not IndexID's: a node from before the
	// grants existed keeps one without filing it, so IndexID would never
	// converge between that node and a newer one.
	IndexInvite = "invite.1"
	// IndexDoc holds a document's Refs, the Changes their heads reach, and the
	// Objects those reach. The parameter is the document's path in its space.
	IndexDoc = "doc.1"
	// IndexComment holds the Comments on a document, and the Objects they
	// reach. The parameter is the document's path in its space.
	IndexComment = "comment.1"
	// IndexContact holds the Contacts an account made, in its public area.
	// No parameter: a deleted Contact names no subject.
	IndexContact = "contact.1"
	// IndexFollower holds the Contacts other accounts made about an account,
	// in its public area. No parameter.
	IndexFollower = "follower.1"
)

// SyncIndexKey is the key of an index: name ‖ 00 ‖ param ‖ 00. Every key in
// the index starts with it. It panics when name or param contain a 00 byte,
// which would let one index key be a prefix of another.
func SyncIndexKey(name, param string) []byte {
	if strings.IndexByte(name, 0) >= 0 || strings.IndexByte(param, 0) >= 0 {
		panic(fmt.Sprintf("BUG: sync index name or parameter contains 00: %q %q", name, param))
	}

	out := make([]byte, 0, len(name)+len(param)+2)
	out = append(out, name...)
	out = append(out, 0)
	out = append(out, param...)
	out = append(out, 0)

	return out
}

// SplitSyncIndexKey splits an index key into its name and parameter.
func SplitSyncIndexKey(key []byte) (name, param string, ok bool) {
	i := bytes.IndexByte(key, 0)
	if i < 0 || len(key) < i+2 || key[len(key)-1] != 0 {
		return "", "", false
	}

	param = string(key[i+1 : len(key)-1])
	if strings.IndexByte(param, 0) >= 0 {
		return "", "", false
	}

	return string(key[:i]), param, true
}

// SyncItemTail is the part of an item's key after its index key:
// the timestamp in milliseconds as 8 bytes big-endian, then the binary CID.
func SyncItemTail(ts int64, c cid.Cid) []byte {
	out := make([]byte, 8, 8+c.ByteLen())
	binary.BigEndian.PutUint64(out, uint64(ts)) //nolint:gosec // Timestamps are never negative.
	return append(out, c.Bytes()...)
}

// ParseSyncItemTail reads the CID from an item's tail.
func ParseSyncItemTail(tail []byte) (ts int64, c cid.Cid, err error) {
	if len(tail) < 9 {
		return 0, cid.Undef, fmt.Errorf("sync item tail too short")
	}

	n, c, err := cid.CidFromBytes(tail[8:])
	if err != nil {
		return 0, cid.Undef, err
	}

	if n != len(tail)-8 {
		return 0, cid.Undef, fmt.Errorf("sync item tail has trailing bytes")
	}

	return int64(binary.BigEndian.Uint64(tail[:8])), c, nil //nolint:gosec
}

// SyncItemHash is the hash of an item, which fingerprints add up:
// SHA-256 of its whole key.
func SyncItemHash(indexKey, tail []byte) [32]byte {
	h := sha256.New()
	h.Write(indexKey)
	h.Write(tail)

	var out [32]byte

	h.Sum(out[:0])

	return out
}

// itemSeed files blob, and the Changes and Objects it reaches in the area,
// under the index key of the area.
type itemSeed struct {
	area int64
	key  string
	blob int64
}

// fileItems brings the sync indexes up to date with what the batch made live:
// the claims, under the index their type and area give, and the blobs placed
// or indexed in an area after a filed item already linked to them. It runs
// after the live walk, so everything it reaches in the area is live there.
func (b *indexBatch) fileItems(conn *sqlite.Conn, claims, candidates []placement) error {
	var seeds []itemSeed

	for _, c := range claims {
		keys, err := claimIndexKeys(conn, c.area, c.blob)
		if err != nil {
			return err
		}

		for _, k := range keys {
			seeds = append(seeds, itemSeed{area: c.area, key: string(k), blob: c.blob})
		}
	}

	for _, c := range candidates {
		if err := sqlitex.Exec(conn, qLinkingIndexes(), func(stmt *sqlite.Stmt) error {
			seeds = append(seeds, itemSeed{area: c.area, key: string(stmt.ColumnBytes(0)), blob: c.blob})
			return nil
		}, c.blob, c.area); err != nil {
			return err
		}
	}

	if len(seeds) == 0 {
		return nil
	}

	type group struct {
		area int64
		key  string
	}

	groups := make(map[group][]int64)
	for _, s := range seeds {
		g := group{s.area, s.key}
		groups[g] = append(groups[g], s.blob)
	}

	keys := slices.SortedFunc(maps.Keys(groups), func(x, y group) int {
		return cmp.Or(cmp.Compare(x.area, y.area), cmp.Compare(x.key, y.key))
	})

	// Each seed is a bound parameter, and SQLite caps how many one statement
	// takes, which a reindex's single batch would exceed.
	const seedsPerWalk = 1000

	touched := make(map[int64]struct{})

	for _, g := range keys {
		idx, err := ensureSyncIndex(conn, g.area, []byte(g.key))
		if err != nil {
			return err
		}

		ids := slices.Compact(slices.Sorted(slices.Values(groups[g])))
		for chunk := range slices.Chunk(ids, seedsPerWalk) {
			n, err := walkItems(conn, g.area, idx, []byte(g.key), chunk)
			if err != nil {
				return err
			}

			if n > 0 {
				touched[idx] = struct{}{}
			}
		}
	}

	for _, idx := range slices.Sorted(maps.Keys(touched)) {
		if err := sqlitex.Exec(conn, qResumIndex(), nil, idx); err != nil {
			return err
		}
	}

	return nil
}

// The keys of the indexes in the area ?2 holding items whose blobs link to
// the blob ?1 by a rule, when ?1 is a Change or an Object placed in the area.
// Every blob a batch places asks this, so the blob's backlinks drive it:
// compared as +ix.area, the area can't make SQLite go through every index of
// the area first.
var qLinkingIndexes = dqb.Str(`
	SELECT DISTINCT ix.key
	FROM blob_links_with_types bl
	JOIN blob_visibility_rules bvr
		ON (bvr.source_type = bl.source_type OR bvr.source_type = '*')
		AND (bvr.link_type = bl.link_type OR bvr.link_type = '*')
		AND (bvr.target_type = bl.target_type OR bvr.target_type = '*')
	JOIN sync_items si ON si.blob = bl.source
	JOIN sync_indexes ix ON ix.id = si.idx AND +ix.area = ?2
	WHERE bl.target = ?1
	AND bl.target_type IN ('Change', 'Object')
	AND EXISTS (SELECT 1 FROM blob_placements WHERE blob = ?1 AND area = ?2)
`)

func ensureSyncIndex(conn *sqlite.Conn, area int64, key []byte) (int64, error) {
	if err := sqlitex.Exec(conn, qEnsureSyncIndex(), nil, area, key); err != nil {
		return 0, err
	}

	return sqlitex.QueryOne[int64](conn, qSyncIndexID(), area, key)
}

var qEnsureSyncIndex = dqb.Str(`
	INSERT OR IGNORE INTO sync_indexes (area, key, sum, count)
	VALUES (?1, ?2, zeroblob(32), 0)
`)

var qSyncIndexID = dqb.Str(`SELECT id FROM sync_indexes WHERE area = ?1 AND key = ?2`)

// Recounts an index's sum and count from its items.
var qResumIndex = dqb.Str(`
	UPDATE sync_indexes
	SET sum = (SELECT substr(rbsr_sum(hash), 1, 32) FROM sync_items WHERE idx = ?1),
		count = (SELECT count(*) FROM sync_items WHERE idx = ?1)
	WHERE id = ?1
`)

// walkItems files the seeds under the index, and every Change and Object they
// reach by a rule through Changes and Objects placed in the area. It stops at
// what the index already holds, and never steps through files: a file can't
// link to anything another node would file the same way. It returns how many
// items it added.
func walkItems(conn *sqlite.Conn, area, idx int64, key []byte, seeds []int64) (int, error) {
	var values strings.Builder

	args := make([]any, 0, len(seeds)+2)
	for i, id := range seeds {
		if i > 0 {
			values.WriteString(", ")
		}

		values.WriteString("(?)")
		args = append(args, id)
	}

	args = append(args, area, idx)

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
		JOIN blob_placements p ON p.blob = bl.target AND p.area = :area
		WHERE bl.target_type IN ('Change', 'Object')
		AND NOT EXISTS (SELECT 1 FROM sync_items si WHERE si.blob = bl.target AND si.idx = :idx)
	)
	SELECT id FROM walk`

	q = strings.ReplaceAll(q, ":area", "?"+strconv.Itoa(len(seeds)+1))
	q = strings.ReplaceAll(q, ":idx", "?"+strconv.Itoa(len(seeds)+2))

	if err := sqlitex.ExecTransient(conn, q, nil, args...); err != nil {
		return 0, err
	}

	type item struct {
		blob int64
		tail []byte
	}

	var items []item

	if err := sqlitex.Exec(conn, qWalkedItems, func(stmt *sqlite.Stmt) error {
		c := cid.NewCidV1(uint64(stmt.ColumnInt64(2)), stmt.ColumnBytes(3)) //nolint:gosec
		items = append(items, item{blob: stmt.ColumnInt64(0), tail: SyncItemTail(stmt.ColumnInt64(1), c)})
		return nil
	}); err != nil {
		return 0, err
	}

	var added int

	for _, it := range items {
		hash := SyncItemHash(key, it.tail)
		if err := sqlitex.Exec(conn, qInsertSyncItem(), nil, idx, it.tail, it.blob, hash[:]); err != nil {
			return 0, err
		}

		added += conn.Changes()
	}

	return added, sqlitex.ExecTransient(conn, `DELETE FROM live_walk`, nil)
}

// Not a dqb query: live_walk is a temp table the schema check can't see.
// Only blobs we hold the bytes of get items. SQLite has no estimate of the
// walk's size, so the CROSS JOIN keeps it from reading every row of blobs,
// and blobs_metadata holds what it needs in fewer pages than the table.
const qWalkedItems = `
	SELECT w.id, COALESCE(sb.ts, 0), b.codec, b.multihash
	FROM live_walk w
	CROSS JOIN blobs b INDEXED BY blobs_metadata ON b.id = w.id AND b.size >= 0
	LEFT JOIN structural_blobs sb ON sb.id = w.id
`

var qInsertSyncItem = dqb.Str(`
	INSERT OR IGNORE INTO sync_items (idx, tail, blob, hash)
	VALUES (?1, ?2, ?3, ?4)
`)

// claimIndexKeys gives the index keys a claim live in an area is filed under.
// A claim the node hasn't indexed yet gets none; it's filed once it applies.
func claimIndexKeys(conn *sqlite.Conn, area, blob int64) ([][]byte, error) {
	var (
		typ       string
		iri       string
		inAccount bool
		found     bool
	)

	if err := sqlitex.Exec(conn, qClaimIndexInfo(), func(stmt *sqlite.Stmt) error {
		found = true
		typ = stmt.ColumnText(0)
		iri = stmt.ColumnText(1)
		inAccount = stmt.ColumnInt(2) != 0
		return nil
	}, blob, area); err != nil {
		return nil, err
	}

	if !found {
		return nil, nil
	}

	switch Type(typ) {
	case TypeProfile, TypeCapability:
		return [][]byte{SyncIndexKey(IndexID, "")}, nil
	case TypeInviteGrant:
		return [][]byte{SyncIndexKey(IndexInvite, "")}, nil
	case TypeContact:
		if inAccount {
			return [][]byte{SyncIndexKey(IndexContact, "")}, nil
		}

		return [][]byte{SyncIndexKey(IndexFollower, "")}, nil
	case TypeRef, TypeComment:
		// The parameter is the document's path: empty for the home
		// document, otherwise /a/b.
		_, path, err := IRI(iri).SpacePath()
		if err != nil {
			return nil, fmt.Errorf("can't file %s %d: %w", typ, blob, err)
		}

		// No key can hold a path with a 00 byte, so such a document doesn't sync.
		if strings.IndexByte(path, 0) >= 0 {
			return nil, nil
		}

		name := IndexDoc
		if Type(typ) == TypeComment {
			name = IndexComment
		}

		return [][]byte{SyncIndexKey(name, path)}, nil
	default:
		return nil, nil
	}
}

// The claim's type, its resource's IRI, and for a Contact whether the area
// ?2 is its account's.
var qClaimIndexInfo = dqb.Str(`
	SELECT
		sb.type,
		COALESCE(r.iri, ''),
		(SELECT space FROM areas WHERE id = ?2) = COALESCE(sb.extra_attrs->>'account', sb.author)
	FROM structural_blobs sb
	LEFT JOIN resources r ON r.id = sb.resource
	WHERE sb.id = ?1
`)
