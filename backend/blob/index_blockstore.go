package blob

import (
	"bytes"
	"context"
	"seed/backend/ipfs"
	"seed/backend/util/must"
	"seed/backend/util/sqlite"
	"seed/backend/util/syncperf"
	"time"

	"seed/backend/util/sqlite/sqlitex"

	"github.com/fxamacker/cbor/v2"
	"github.com/ipfs/boxo/blockservice"
	"github.com/ipfs/boxo/exchange/offline"
	"github.com/ipfs/boxo/ipld/merkledag"
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	format "github.com/ipfs/go-ipld-format"
	"github.com/multiformats/go-multicodec"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// Put adds a block to the blockstore. It's PutMany with a single block, so a
// blob indexes the same way whether it arrives alone or in a batch.
func (idx *Index) Put(ctx context.Context, blk blocks.Block) error {
	return idx.PutMany(ctx, []blocks.Block{blk})
}

// capabilityTypeMatch is the CBOR encoding of the `type: "Capability"` pair.
var capabilityTypeMatch = func() []byte {
	var b bytes.Buffer

	must.Do(cbor.MarshalToBuffer("type", &b))
	must.Do(cbor.MarshalToBuffer(TypeCapability, &b))
	return b.Bytes()
}()

// mayBeCapability reports whether a blob could be a Capability. PutMany and
// Reindex index in two passes, capabilities first, so that the blobs after
// them are authorized against complete grants; this picks the pass.
//
// It only orders the work. routeBlob still decides each blob's type, so it is
// deliberately a byte search for the `type: "Capability"` pair rather than a
// call to routeBlob:
//
//   - It runs on every blob in both passes, and Reindex streams the blobs
//     table once per pass, so a route can't be carried from one to the other.
//     On a large Change the search takes about 3µs with no allocations, and
//     reading the header with routeBlob about 18µs.
//   - A false positive, such as plain data that mentions a Capability, only
//     gets indexed in the first pass, as whatever routeBlob makes of it.
//   - A false negative can't happen: a Capability carries the pair at its top
//     level.
func mayBeCapability(codec multicodec.Code, data []byte) bool {
	return codec == multicodec.DagCbor && bytes.Contains(data, capabilityTypeMatch)
}

// PutMany adds multiple blocks to the blockstore and indexes them, but places
// none of them in any area. It's the blockstore interface bitswap and the DAG
// service use: a blob fetched that way is used locally and served to nobody.
// Claims among them wait in the stash until a send places them. Use
// [Index.Place] to deliver blobs into an area.
func (idx *Index) PutMany(ctx context.Context, blks []blocks.Block) error {
	return idx.putMany(ctx, blks, nil)
}

// putMany stores and indexes blocks, and places them when send is not nil.
// Blocks are processed in batches to avoid holding the SQLite write lock
// for too long, which would block other writers (e.g. document publish).
func (idx *Index) putMany(ctx context.Context, blks []blocks.Block, send *sendState) error {
	// Chunk size caps how long a single write transaction holds the RESERVED
	// SQLite lock, and amortizes the per-tx overhead (BEGIN/COMMIT, WriteConn
	// acquire, and the coalesced visibility-propagation pass) across more blobs.
	// It was 10 when bulk sync ran many concurrent writers AND indexBlob cost
	// ~20-30ms/blob (pre cap-check + writer-cache optimizations), so 100/tx held
	// the lock for seconds and triggered SQLITE_BUSY everywhere. Now sync persists
	// through a single daemon-wide feeder (the only heavy writer) and indexBlob is
	// ~1.5ms/blob, so 100/tx holds the lock ~150ms — fewer commits, far less
	// per-tx overhead, and no contention to starve. Other PutMany callers (publish,
	// device-link, push) pass only a handful of blobs, so they're unaffected.
	const batchSize = 100

	var claim *newDocumentClaim

	if send != nil {
		claim = send.claim
	}

	fromNetwork := networkOrigin(ctx)
	// Raw media never reaches the indexer, so it can't learn its space the way
	// structural blobs do. The syncing session that pulled it does know, and
	// passes it down here — see blob.ContextWithSyncSite.
	mediaSite := syncSite(ctx)
	opts := indexOpts{
		TrackUnreads: unreadsTrackingEnabled(ctx),
		FromNetwork:  fromNetwork,
	}
	derive := idx.docFieldsDeriver()

	for start := 0; start < len(blks); start += batchSize {
		batch := blks[start:min(start+batchSize, len(blks))]

		var rules []claimRule

		if send != nil {
			rules = send.rules[start : start+len(batch)]
		}

		conn, release, err := idx.db.WriteConn(ctx)
		if err != nil {
			return err
		}

		// One arrival timestamp per batch transaction rather than per blob:
		// the batch holds the write lock ~150ms while delays are measured in
		// seconds, so the extra precision would be noise.
		if fromNetwork {
			opts.ObservedAt = time.Now()
		}

		// One indexing state per batch transaction, shared with the unstash
		// cascades it triggers. See indexBatch.
		wc := newIndexBatch(derive)
		wc.legacy = send == nil && idx.placeOnPut.Load()
		// putBlock already tells us which blobs actually reached the disk, so
		// throughput accounting is a pair of adds in a loop we already run —
		// no extra query, and blobs bounced as "exists" (which wrote nothing)
		// are excluded for free.
		var wroteBlobs, wroteBytes int64
		// kinds is filled by SaveBlob for indexable blobs (which know their type
		// and space) and here for raw media (which never reaches the indexer).
		// Flushed only after the commit.
		var kinds []syncperf.KindSample
		if fromNetwork {
			opts.Kinds = &kinds
		}
		err = sqlitex.WithTx(conn, func() error {
			if claim != nil {
				occupied, exact, err := claim.state(conn)
				if err != nil || exact {
					return err // Exact signed replay is a no-op, even after a later edit.
				}

				if occupied {
					return status.Error(codes.AlreadyExists, "document address is already occupied")
				}
			}

			// Capabilities go first, so the batch's authority is in place
			// before other blobs are authorized against it.
			// Capabilities depend on no other blob, and the rest keep their order.
			// Every blob is stored and placed before any is indexed, so claims
			// see the placements of the history and files sent with them.
			ids := make([]int64, len(batch))
			exists := make([]bool, len(batch))
			newlyPlaced := make([]bool, len(batch))
			var wakes []stashWake

			for i, blk := range batch {
				codec, hash := ipfs.DecodeCID(blk.Cid())

				id, existed, err := idx.bs.putBlock(conn, 0, uint64(codec), hash, blk.RawData())
				if err != nil {
					return err
				}

				ids[i], exists[i] = id, existed

				if send == nil {
					if !wc.legacy {
						continue
					}

					// Tests that load fixtures with Put get each claim placed
					// in the area it names, as if someone sent it there.
					rule, err := claimRuleFor(blk.Cid(), blk.RawData())
					if err != nil || !rule.claim {
						continue
					}

					for _, area := range append([]Area{rule.home}, rule.also...) {
						if _, err := wc.placeBlob(conn, id, area, rule, Send{Area: area, Origin: OriginLegacy}); err != nil {
							return err
						}
					}

					continue
				}

				area, _ := rules[i].placeIn(send.send.Area)

				placed, err := wc.placeBlob(conn, id, area, rules[i], send.send)
				if err != nil {
					return err
				}

				if placed {
					newlyPlaced[i] = true
					wakes = append(wakes, stashWake{c: blk.Cid(), area: area})
				}
			}

			index := func(i int, blk blocks.Block) error {
				codec, _ := ipfs.DecodeCID(blk.Cid())
				id, exists := ids[i], exists[i]
				indexable := isIndexable(multicodec.Code(codec))
				if !exists {
					wroteBlobs++
					wroteBytes += int64(len(blk.RawData()))
					// Raw media never reaches the indexer, so this is its only
					// chance to be counted. It carries no space either: a raw
					// block is reached by walking links out of a document, and
					// that document isn't in scope by the time it lands here.
					if !indexable && fromNetwork {
						kinds = append(kinds, syncperf.KindSample{
							Site:  mediaSite,
							Kind:  syncperf.KindMedia,
							Bytes: int64(len(blk.RawData())),
						})
					}

				}

				// A blob we held before is indexed again only when this send
				// placed it somewhere new: a claim may have waited for that.
				if !indexable || (exists && !newlyPlaced[i]) {
					return nil
				}

				return indexBlob(opts, conn, id, blk.Cid(), blk.RawData(), idx.bs, idx.log, wc)
			}

			for _, capabilities := range []bool{true, false} {
				for i, blk := range batch {
					codec, _ := ipfs.DecodeCID(blk.Cid())
					if mayBeCapability(multicodec.Code(codec), blk.RawData()) != capabilities {
						continue
					}

					if err := index(i, blk); err != nil {
						return err
					}
				}

				// New placements wake the claims that waited for them: a Ref
				// whose history was missing from its area, or a claim stored
				// before anyone placed it.
				if !capabilities {
					for _, w := range wakes {
						if err := wc.wakePlacement(opts, conn, idx.bs, w.c, w.area); err != nil {
							return err
						}
					}
				}

				if err := wc.flush(opts, conn, idx.bs, idx.log); err != nil {
					return err
				}
			}

			if claim != nil {
				occupied, exact, err := claim.state(conn)
				if err != nil {
					return err
				}

				// The normal indexer can stash an unauthorized or incomplete Ref
				// without returning an error. A create must not acknowledge that.
				if !exact {
					return status.Error(codes.FailedPrecondition, "signed document Ref was not indexed")
				}

				// The incoming change might also have unstashed a competing Ref.
				if occupied {
					return status.Error(codes.AlreadyExists, "document address is already occupied")
				}
			}

			return nil
		})
		release()
		if err != nil {
			return err
		}

		// Only after the commit: a rolled-back batch wrote nothing.
		if fromNetwork {
			syncperf.Default.RecordWrite(wroteBlobs, wroteBytes)
			syncperf.Default.RecordKinds(kinds)
		}
	}

	return nil
}

// DeleteBlock removes a block. It fails while derived data cites the block,
// such as Keyline facts from a Capability, or links from other blobs.
func (idx *Index) DeleteBlock(ctx context.Context, c cid.Cid) error {
	return idx.bs.DeleteBlock(ctx, c)
}

// Has checks if a block is in the blockstore.
func (idx *Index) Has(ctx context.Context, c cid.Cid) (bool, error) {
	return idx.bs.Has(ctx, c)
}

// Get retrieves a block from the blockstore.
func (idx *Index) Get(ctx context.Context, c cid.Cid) (blocks.Block, error) {
	return idx.bs.Get(ctx, c)
}

// IsPublicCID reports whether a stored blob is live in an area everyone
// reads.
func (idx *Index) IsPublicCID(ctx context.Context, c cid.Cid) (bool, error) {
	return sqlitex.Read(ctx, idx.db, func(conn *sqlite.Conn) (bool, error) {
		res, err := dbBlobsGet(conn, c.Hash(), false)
		if err != nil {
			return false, err
		}
		return res.ID != 0 && res.IsPublic, nil
	})
}

// stashWake is a new placement whose waiting claims a batch retries.
type stashWake struct {
	c    cid.Cid
	area Area
}

// GetMany retrieves multiple blocks from the blockstore.
func (idx *Index) GetMany(ctx context.Context, cc []cid.Cid) ([]blocks.Block, error) {
	return idx.bs.GetMany(ctx, cc)
}

// GetSize returns the size of a block.
func (idx *Index) GetSize(ctx context.Context, c cid.Cid) (int, error) {
	return idx.bs.GetSize(ctx, c)
}

// AllKeysChan implements the IPFS Blockstore interface.
func (idx *Index) AllKeysChan(ctx context.Context) (<-chan cid.Cid, error) {
	return idx.bs.AllKeysChan(ctx)
}

// Decompress decodes a compress blob content using the same codec as the underlying blockstore.
//
// TODO(burdiyan): this should probably not be exposed, but it is right now for convenience.
func (idx *Index) Decompress(in, out []byte) ([]byte, error) {
	return idx.bs.decoder.DecodeAll(in, out)
}

// DAGService creates a DAGService instance from the underlying blockstore.
func (idx *Index) DAGService() format.DAGService {
	bsvc := blockservice.New(idx, offline.Exchange(idx))
	return merkledag.NewDAGService(bsvc)
}
