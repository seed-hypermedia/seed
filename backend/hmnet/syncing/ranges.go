package syncing

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"fmt"

	"seed/backend/blob"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/ipfs/go-cid"
)

// A range is the keys of one area from start (inclusive) up to end
// (exclusive, empty for past the last key). Keys are index ‖ tail, see
// blob.SyncIndexKey and blob.SyncItemTail. The items of one index are
// contiguous in key order, because no index key is a prefix of another.

// fingerprintSize is how many bytes of the hash a fingerprint keeps.
const fingerprintSize = 16

// itemSum is the 256-bit little-endian sum of item hashes, mod 2^256, and how
// many items it adds up. Sums of disjoint sets add up to the sum of their
// union, so a range's sum is the sum of its parts.
type itemSum struct {
	sum   [32]byte
	count int64
}

func (s *itemSum) add(o itemSum) {
	var carry uint64

	for i := 0; i < 32; i += 8 {
		a := binary.LittleEndian.Uint64(s.sum[i:])
		b := binary.LittleEndian.Uint64(o.sum[i:])
		v := a + b

		c1 := uint64(0)
		if v < a {
			c1 = 1
		}

		v2 := v + carry
		if v2 < v {
			c1 = 1
		}

		binary.LittleEndian.PutUint64(s.sum[i:], v2)
		carry = c1
	}

	s.count += o.count
}

// fingerprint is SHA-256 of the sum followed by the count as 8 bytes
// little-endian, cut to 16 bytes.
func (s itemSum) fingerprint() []byte {
	var buf [40]byte

	copy(buf[:], s.sum[:])
	binary.LittleEndian.PutUint64(buf[32:], uint64(s.count)) //nolint:gosec
	h := sha256.Sum256(buf[:])

	return h[:fingerprintSize]
}

// segment is the part of one index a range covers: all of it, or the items
// whose tails are in [lo, hi), where nil means unbounded.
type segment struct {
	idx    int64
	key    []byte
	lo, hi []byte
	itemSum
}

func (s segment) whole() bool { return s.lo == nil && s.hi == nil }

// keyAt is the full key of a tail in the segment's index.
func (s segment) keyAt(tail []byte) []byte {
	out := make([]byte, 0, len(s.key)+len(tail))
	out = append(out, s.key...)
	return append(out, tail...)
}

// indexPrefix is the longest prefix of k that is a whole index key
// (name 00 param 00), or k itself when it has none.
func indexPrefix(k []byte) []byte {
	i := bytes.IndexByte(k, 0)
	if i < 0 {
		return k
	}

	j := bytes.IndexByte(k[i+1:], 0)
	if j < 0 {
		return k
	}

	return k[:i+1+j+1]
}

// areaID is the local ID of an area, or 0 when this node has never placed
// anything in it.
func areaID(conn *sqlite.Conn, a blob.Area) (int64, error) {
	return sqlitex.QueryOne[int64](conn, qAreaID(), string(a.Node()))
}

var qAreaID = dqb.Str(`SELECT COALESCE((SELECT id FROM areas WHERE node = ?1), 0)`)

// rangeSegments finds the segments of the indexes the range covers, in key
// order, with their sums. A whole index takes its stored sum; only an index
// the range cuts sums its items.
func rangeSegments(conn *sqlite.Conn, area int64, start, end []byte) ([]segment, error) {
	if area == 0 || (len(end) > 0 && bytes.Compare(start, end) >= 0) {
		return nil, nil
	}

	q, args := indexesQuery(area, start, end)

	var out []segment

	if err := sqlitex.Exec(conn, q, func(stmt *sqlite.Stmt) error {
		seg := segment{idx: stmt.ColumnInt64(0), key: bytes.Clone(stmt.ColumnBytes(1))}
		copy(seg.sum[:], stmt.ColumnBytes(2))
		seg.count = stmt.ColumnInt64(3)

		if bytes.HasPrefix(start, seg.key) && len(start) > len(seg.key) {
			seg.lo = start[len(seg.key):]
		}

		if len(end) > 0 && bytes.HasPrefix(end, seg.key) {
			seg.hi = end[len(seg.key):]
		}

		out = append(out, seg)
		return nil
	}, args...); err != nil {
		return nil, err
	}

	keep := out[:0]

	for _, seg := range out {
		if !seg.whole() {
			s, err := sumItems(conn, seg.idx, seg.lo, seg.hi)
			if err != nil {
				return nil, err
			}

			seg.itemSum = s
		}

		if seg.count > 0 {
			keep = append(keep, seg)
		}
	}

	return keep, nil
}

// indexesQuery includes the index containing start even when start cuts it.
// Omit open bounds: nullable OR predicates make SQLite seek by area alone.
func indexesQuery(area int64, start, end []byte) (string, []any) {
	lo := indexPrefix(start)
	switch {
	case len(lo) > 0 && len(end) > 0:
		return qIndexes(), []any{area, lo, end}
	case len(lo) > 0:
		return qIndexesFrom(), []any{area, lo}
	case len(end) > 0:
		return qIndexesBefore(), []any{area, end}
	default:
		return qAllIndexes(), []any{area}
	}
}

var qIndexes = dqb.Str(`
	SELECT id, key, sum, count FROM sync_indexes
	WHERE area = ?1 AND key >= ?2 AND key < ?3
	ORDER BY key
`)

var qIndexesFrom = dqb.Str(`
	SELECT id, key, sum, count FROM sync_indexes
	WHERE area = ?1 AND key >= ?2
	ORDER BY key
`)

var qIndexesBefore = dqb.Str(`
	SELECT id, key, sum, count FROM sync_indexes
	WHERE area = ?1 AND key < ?2
	ORDER BY key
`)

var qAllIndexes = dqb.Str(`
	SELECT id, key, sum, count FROM sync_indexes
	WHERE area = ?1
	ORDER BY key
`)

// sumItems adds up the items of an index with tails in [lo, hi).
func sumItems(conn *sqlite.Conn, idx int64, lo, hi []byte) (itemSum, error) {
	var out itemSum

	err := sqlitex.Exec(conn, qSumItems(), func(stmt *sqlite.Stmt) error {
		raw := stmt.ColumnBytes(0)
		copy(out.sum[:], raw[:32])
		out.count = int64(binary.LittleEndian.Uint64(raw[32:40])) //nolint:gosec
		return nil
	}, idx, nilIfEmpty(lo), nilIfEmpty(hi))

	return out, err
}

// nilIfEmpty turns an empty bound into NULL for the queries, which read NULL
// as unbounded. The SQLite binding turns an empty BLOB into NULL anyway, so
// every query must treat NULL that way.
func nilIfEmpty(b []byte) any {
	if len(b) == 0 {
		return nil
	}

	return b
}

var qSumItems = dqb.Str(`
	SELECT rbsr_sum(hash) FROM sync_items
	WHERE idx = ?1 AND (?2 IS NULL OR tail >= ?2) AND (?3 IS NULL OR tail < ?3)
`)

// item is one key of a segment and the blob it files.
type item struct {
	tail []byte
	blob int64
}

// segmentItems lists up to limit items of a segment from its lower bound, in
// order. limit <= 0 means all.
func segmentItems(conn *sqlite.Conn, seg segment, limit int) ([]item, error) {
	var out []item

	if limit <= 0 {
		limit = -1
	}

	err := sqlitex.Exec(conn, qListItems(), func(stmt *sqlite.Stmt) error {
		out = append(out, item{tail: bytes.Clone(stmt.ColumnBytes(0)), blob: stmt.ColumnInt64(1)})
		return nil
	}, seg.idx, nilIfEmpty(seg.lo), nilIfEmpty(seg.hi), limit)

	return out, err
}

var qListItems = dqb.Str(`
	SELECT tail, blob FROM sync_items
	WHERE idx = ?1 AND (?2 IS NULL OR tail >= ?2) AND (?3 IS NULL OR tail < ?3)
	ORDER BY tail
	LIMIT ?4
`)

// tailAt is the tail of the item at offset n of a segment.
func tailAt(conn *sqlite.Conn, seg segment, n int64) ([]byte, error) {
	var out []byte

	err := sqlitex.Exec(conn, qTailAt(), func(stmt *sqlite.Stmt) error {
		out = bytes.Clone(stmt.ColumnBytes(0))
		return nil
	}, seg.idx, nilIfEmpty(seg.lo), nilIfEmpty(seg.hi), n)

	return out, err
}

var qTailAt = dqb.Str(`
	SELECT tail FROM sync_items
	WHERE idx = ?1 AND (?2 IS NULL OR tail >= ?2) AND (?3 IS NULL OR tail < ?3)
	ORDER BY tail
	LIMIT 1 OFFSET ?4
`)

// sumRange adds up the items in a range.
func sumRange(conn *sqlite.Conn, area int64, start, end []byte) (itemSum, error) {
	segs, err := rangeSegments(conn, area, start, end)
	if err != nil {
		return itemSum{}, err
	}

	var out itemSum

	for _, s := range segs {
		out.add(s.itemSum)
	}

	return out, nil
}

// hasItem reports whether this node files the key in the area.
func hasItem(conn *sqlite.Conn, area int64, index, tail []byte) (bool, error) {
	if area == 0 {
		return false, nil
	}

	ok, err := sqlitex.QueryOne[int](conn, qHasItem(), area, index, tail)
	return ok == 1, err
}

var qHasItem = dqb.Str(`
	SELECT EXISTS (
		SELECT 1 FROM sync_indexes ix
		JOIN sync_items si ON si.idx = ix.id
		WHERE ix.area = ?1 AND ix.key = ?2 AND si.tail = ?3
	)
`)

// prefixEnd is the exclusive end of the range of keys that start with p:
// p with its last byte below 0xFF incremented, and what follows dropped.
// Empty when every byte is 0xFF, which means past the last key.
func prefixEnd(p []byte) []byte {
	out := bytes.Clone(p)
	for i := len(out) - 1; i >= 0; i-- {
		if out[i] < 0xFF {
			out[i]++
			return out[:i+1]
		}
	}

	return nil
}

// afterKey is the exclusive end of a range whose last key is k: the
// smallest key above it.
func afterKey(k []byte) []byte {
	out := make([]byte, len(k)+1)
	copy(out, k)

	return out
}

// bucketEnd checks the end of a bucket the peer sent for the range r, after
// the bucket that ended at from, and returns it. An empty end is the range's
// end, and only the last bucket may have it. A bucket must end past the one
// before it and within the range, so a peer can't widen what this node asks
// about or keep it asking forever.
func bucketEnd(r syncRange, from, end []byte, last bool) ([]byte, error) {
	if len(end) == 0 {
		if !last {
			return nil, fmt.Errorf("peer sent buckets past the end of a range")
		}

		end = r.end
	}

	if (len(end) > 0 && bytes.Compare(end, from) <= 0) || (len(r.end) > 0 && (len(end) == 0 || bytes.Compare(end, r.end) > 0)) {
		return nil, fmt.Errorf("peer sent a bucket ending outside its range")
	}

	return end, nil
}

// tailCID reads the CID from an item's tail.
func tailCID(tail []byte) (cid.Cid, error) {
	_, c, err := blob.ParseSyncItemTail(tail)
	return c, err
}
