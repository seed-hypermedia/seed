package blob

import (
	"slices"
	"time"

	"seed/backend/storage"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/ipfs/boxo/ipld/merkledag"
	"github.com/ipfs/boxo/ipld/unixfs"
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/multiformats/go-multicodec"
	"go.uber.org/zap"
)

// A file bigger than one chunk is a tree: a dag-pb root links the raw chunks,
// through more dag-pb nodes when there are many. The index follows those links
// to serve the chunks wherever the root is served, and it knows a block has
// links only by its codec. Clients released before January 2027 sent every
// block of a file under a raw CID, the root too, and peers that stored it that
// way pass it on as raw. So the index doesn't trust a raw codec: a block that
// is a file node is stored as one.

// maxFileNodeSize bounds the arriving raw blocks looked at for file nodes. Some
// importers put up to 1024 links in a node, which takes about 50 KiB.
const maxFileNodeSize = 64 * 1024

// maxRepairedNodeSize bounds the stored raw blocks the repair reads. The nodes
// it's after come from our own clients, whose importer puts at most 174 links
// in a node, under 10 KiB. A wider bound reads many more blocks from disk.
const maxRepairedNodeSize = 16 * 1024

// isFileNode reports whether data is a dag-pb node of a UnixFS file that links
// to its chunks.
func isFileNode(data []byte) bool {
	// Links come first in dag-pb, as field 2 with a length. Hardly any other
	// data gets past this.
	if len(data) < 2 || len(data) > maxFileNodeSize || data[0] != 0x12 {
		return false
	}

	node, err := merkledag.DecodeProtobuf(data)
	if err != nil || len(node.Links()) == 0 {
		return false
	}

	fsn, err := unixfs.FSNodeFromBytes(node.Data())

	return err == nil && fsn.Type() == unixfs.TFile && fsn.NumChildren() == len(node.Links())
}

// withFileCodecs returns blks with the raw blocks that are file nodes under
// their dag-pb CIDs. It leaves the caller's slice as it is.
func withFileCodecs(blks []blocks.Block) ([]blocks.Block, error) {
	out := blks

	for i, blk := range blks {
		if blk.Cid().Prefix().Codec != uint64(multicodec.Raw) || !isFileNode(blk.RawData()) {
			continue
		}

		fixed, err := blocks.NewBlockWithCid(blk.RawData(), cid.NewCidV1(uint64(multicodec.DagPb), blk.Cid().Hash()))
		if err != nil {
			return nil, err
		}

		if &out[0] == &blks[0] {
			out = slices.Clone(blks)
		}

		out[i] = fixed
	}

	return out, nil
}

// correctFileCodec makes a file node stored as raw a dag-pb blob, and reports
// whether it was stored as raw.
func correctFileCodec(conn *sqlite.Conn, id int64) (bool, error) {
	if err := sqlitex.Exec(conn, qCorrectFileCodec(), nil, id); err != nil {
		return false, err
	}

	return conn.Changes() > 0, nil
}

var qCorrectFileCodec = dqb.Str(`
	UPDATE blobs SET codec = 112
	WHERE id = ?1 AND codec = 85 AND size >= 0
`)

// maybeRepairFileCodecs corrects the file nodes this node stored as raw before
// it checked, when a migration asked for it. The upgrade to areas couldn't see
// their links, so it left their chunks in no area, served to nobody. This
// places them where their roots are, as the upgrade would have.
//
// Unlike the upgrade, it leaves alone chunks that sit only in areas not
// everyone reads. Anyone can publish a root that names another space's private
// chunks, which must not make them public.
func (idx *Index) maybeRepairFileCodecs(conn *sqlite.Conn) error {
	pending, err := sqlitex.QueryOne[int](conn, qFileCodecRepairPending(), storage.FileCodecRepairKey)
	if err != nil || pending == 0 {
		return err
	}

	type fileNode struct {
		id   int64
		cid  cid.Cid
		data []byte
	}

	var (
		start  = time.Now()
		nodes  []fileNode
		placed int
	)

	err = sqlitex.WithTx(conn, func() error {
		if err := sqlitex.Exec(conn, qSmallRawBlobs(), func(stmt *sqlite.Stmt) error {
			data, err := idx.bs.decompress(stmt.ColumnBytesUnsafe(3), stmt.ColumnInt(2))
			if err != nil {
				return err
			}

			if isFileNode(data) {
				nodes = append(nodes, fileNode{
					id:   stmt.ColumnInt64(0),
					cid:  cid.NewCidV1(uint64(multicodec.DagPb), stmt.ColumnBytes(1)),
					data: data,
				})
			}

			return nil
		}, maxRepairedNodeSize); err != nil {
			return err
		}

		batch := newIndexBatch(idx.docFieldsDeriver())

		for _, n := range nodes {
			if _, err := correctFileCodec(conn, n.id); err != nil {
				return err
			}

			if err := indexBlob(indexOpts{}, conn, n.id, n.cid, n.data, idx.bs, idx.log, batch); err != nil {
				return err
			}
		}

		// Every node has its links by now, so one walk from each reaches the
		// chunks under the nodes below it. All walks run before any placement:
		// what one node places must not count as placed for the next.
		var chunks []placement

		for _, n := range nodes {
			if err := sqlitex.Exec(conn, qUnplacedChunks(), func(stmt *sqlite.Stmt) error {
				chunks = append(chunks, placement{blob: stmt.ColumnInt64(0), area: stmt.ColumnInt64(1)})
				return nil
			}, n.id); err != nil {
				return err
			}
		}

		for _, c := range chunks {
			if err := sqlitex.Exec(conn, qInsertPlacement(), nil, c.blob, c.area, 0, string(OriginLegacy), nil, start.UnixMilli()); err != nil {
				return err
			}

			if conn.Changes() > 0 {
				batch.placed = append(batch.placed, c)
				placed++
			}
		}

		if err := batch.flush(indexOpts{}, conn, idx.bs, idx.log); err != nil {
			return err
		}

		return sqlitex.Exec(conn, qFileCodecRepairDone(), nil, storage.FileCodecRepairKey)
	})

	idx.log.Info("FileCodecRepairFinished",
		zap.Error(err),
		zap.Int("nodesCorrected", len(nodes)),
		zap.Int("placementsAdded", placed),
		zap.String("duration", time.Since(start).String()),
	)

	return err
}

var qFileCodecRepairPending = dqb.Str(`SELECT EXISTS (SELECT 1 FROM kv WHERE key = ?1)`)

var qFileCodecRepairDone = dqb.Str(`DELETE FROM kv WHERE key = ?1`)

// The raw blobs held of up to ?1 bytes. The CROSS JOIN picks them from
// blobs_metadata, so the data of bigger blobs is never read.
var qSmallRawBlobs = dqb.Str(`
	SELECT b.id, b.multihash, b.size, b.data
	FROM blobs m INDEXED BY blobs_metadata
	CROSS JOIN blobs b ON b.id = m.id
	WHERE m.codec = 85 AND m.size BETWEEN 1 AND ?1
`)

// The held blobs under the file node ?1 that are missing from an area the node
// is placed in, with that area. The walk only steps into blobs that are in the
// area already, in no area at all, or in one everyone reads.
var qUnplacedChunks = dqb.Q(func() string {
	return `
	WITH RECURSIVE walk (id, area) AS (
		SELECT blob, area FROM blob_placements WHERE blob = ?1
		UNION
		SELECT bl.target, w.area
		FROM walk w
		CROSS JOIN blob_links bl ON bl.source = w.id
		CROSS JOIN blobs t INDEXED BY blobs_metadata ON t.id = bl.target AND t.codec IN (85, 112) AND t.size >= 0
		WHERE EXISTS (SELECT 1 FROM blob_placements p WHERE p.blob = t.id AND p.area = w.area)
		OR NOT EXISTS (SELECT 1 FROM blob_placements p WHERE p.blob = t.id)
		OR ` + SQLBlobOpen("t.id") + `
	)
	SELECT w.id, w.area
	FROM walk w
	WHERE NOT EXISTS (SELECT 1 FROM blob_placements p WHERE p.blob = w.id AND p.area = w.area)`
})
