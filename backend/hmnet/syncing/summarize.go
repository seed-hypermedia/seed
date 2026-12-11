package syncing

import (
	"bytes"

	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/util/sqlite"

	"google.golang.org/protobuf/proto"
)

// Limits of one Summarize call.
const (
	// maxChecksPerCall is how many checks a server answers in one call.
	maxChecksPerCall = 256

	// maxSummarizeBytes is the size a server keeps a Summarize response
	// under, far below the p2p gRPC message limit. It answers the checks
	// that fit, and the caller sends the rest again.
	maxSummarizeBytes = 4 << 20

	// maxListLimit caps how many keys a bucket may come with.
	maxListLimit = 1024

	// maxSplit caps how many buckets a range may be cut into.
	maxSplit = 64

	// defaultKeysPage is the page size of a check that asks for keys with
	// no list limit.
	defaultKeysPage = 1024
)

// summarizeRange answers one check over this node's items in the area.
// end is empty for past the last key.
func summarizeRange(conn *sqlite.Conn, area int64, start, end, fp []byte, keys bool, listLimit, split int) (*p2p.Summary, error) {
	segs, err := rangeSegments(conn, area, start, end)
	if err != nil {
		return nil, err
	}

	var total itemSum

	for _, s := range segs {
		total.add(s.itemSum)
	}

	totalFP := total.fingerprint()

	if len(fp) > 0 && bytes.Equal(fp, totalFP) {
		return &p2p.Summary{Status: p2p.Summary_EQUAL}, nil
	}

	out := &p2p.Summary{Status: p2p.Summary_OK, Fingerprint: totalFP}

	if keys {
		page := listLimit
		if page <= 0 {
			page = defaultKeysPage
		}

		b, err := keysPage(conn, segs, page, end)
		if err != nil {
			return nil, err
		}

		out.Buckets = []*p2p.Bucket{b}
		return out, nil
	}

	if total.count <= int64(listLimit) || split <= 1 {
		b, err := bucketOf(conn, segs, total, end, listLimit)
		if err != nil {
			return nil, err
		}

		out.Buckets = []*p2p.Bucket{b}
		return out, nil
	}

	target := (total.count + int64(split) - 1) / int64(split)

	pieces, err := cutPieces(conn, segs, target)
	if err != nil {
		return nil, err
	}

	var (
		cur    []segment
		curSum itemSum
	)

	flush := func(bucketEnd []byte) error {
		b, err := bucketOf(conn, cur, curSum, bucketEnd, listLimit)
		if err != nil {
			return err
		}

		out.Buckets = append(out.Buckets, b)
		cur, curSum = nil, itemSum{}
		return nil
	}

	for _, p := range pieces {
		if len(cur) > 0 && curSum.count+p.count > target {
			if err := flush(p.startKey()); err != nil {
				return nil, err
			}
		}

		cur = append(cur, p)
		curSum.add(p.itemSum)
	}

	if len(cur) > 0 {
		if err := flush(end); err != nil {
			return nil, err
		}
	}

	return out, nil
}

// startKey is the smallest key a segment may hold, which ends the bucket
// before it.
func (s segment) startKey() []byte {
	if s.lo == nil {
		return bytes.Clone(s.key)
	}

	return s.keyAt(s.lo)
}

// cutPieces cuts every segment larger than target into pieces of at most
// target items, each with its own sum.
func cutPieces(conn *sqlite.Conn, segs []segment, target int64) ([]segment, error) {
	out := make([]segment, 0, len(segs))

	for _, s := range segs {
		if s.count <= target {
			out = append(out, s)
			continue
		}

		lo := s.lo
		for off := target; ; off += target {
			piece := s
			piece.lo = lo

			if off < s.count {
				cut, err := tailAt(conn, s, off)
				if err != nil {
					return nil, err
				}

				piece.hi = cut
				lo = cut
			}

			sum, err := sumItems(conn, piece.idx, piece.lo, piece.hi)
			if err != nil {
				return nil, err
			}

			piece.itemSum = sum
			out = append(out, piece)

			if off >= s.count {
				break
			}
		}
	}

	return out, nil
}

// bucketOf makes a bucket of segments ending at end: with its keys when they
// number at most listLimit, otherwise with its fingerprint.
func bucketOf(conn *sqlite.Conn, segs []segment, sum itemSum, end []byte, listLimit int) (*p2p.Bucket, error) {
	b := &p2p.Bucket{End: end, Count: uint64(sum.count)} //nolint:gosec

	if sum.count > int64(listLimit) {
		b.Fingerprint = sum.fingerprint()
		return b, nil
	}

	for _, s := range segs {
		items, err := segmentItems(conn, s, 0)
		if err != nil {
			return nil, err
		}

		b.Keys = appendIndexKeys(b.Keys, s.key, items)
	}

	return b, nil
}

// keysPage lists up to page keys from the segments. When more remain, the
// bucket ends right after the last key listed.
func keysPage(conn *sqlite.Conn, segs []segment, page int, end []byte) (*p2p.Bucket, error) {
	b := &p2p.Bucket{End: end}

	left := page
	for i, s := range segs {
		items, err := segmentItems(conn, s, left+1)
		if err != nil {
			return nil, err
		}

		more := len(items) > left || (len(items) == left && i < len(segs)-1)
		if len(items) > left {
			items = items[:left]
		}

		b.Keys = appendIndexKeys(b.Keys, s.key, items)
		b.Count += uint64(len(items))
		left -= len(items)

		if more && left == 0 {
			b.End = afterKey(s.keyAt(items[len(items)-1].tail))
			return b, nil
		}
	}

	return b, nil
}

func appendIndexKeys(out []*p2p.IndexKeys, key []byte, items []item) []*p2p.IndexKeys {
	if len(items) == 0 {
		return out
	}

	var group *p2p.IndexKeys

	if n := len(out); n > 0 && bytes.Equal(out[n-1].Index, key) {
		group = out[n-1]
	} else {
		group = &p2p.IndexKeys{Index: key}
		out = append(out, group)
	}

	for _, it := range items {
		group.Items = append(group.Items, it.tail)
	}

	return out
}

// summaryFits reports whether adding the summary keeps a response of size
// used under the limit.
func summaryFits(used int, s *p2p.Summary) (int, bool) {
	n := proto.Size(s) + 8
	return used + n, used+n <= maxSummarizeBytes
}
