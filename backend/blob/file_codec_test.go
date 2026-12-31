package blob

import (
	"bytes"
	"math/rand"
	"testing"

	"seed/backend/core/coretest"
	"seed/backend/ipfs"
	"seed/backend/storage"
	"seed/backend/util/cclock"
	"seed/backend/util/must"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/ipfs/boxo/blockservice"
	"github.com/ipfs/boxo/exchange/offline"
	"github.com/ipfs/boxo/ipld/merkledag"
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/multiformats/go-multicodec"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

// makeChunkedFile returns the blocks of a file of two chunks: its dag-pb root,
// and the chunks.
func makeChunkedFile(t *testing.T, seed int64) (root blocks.Block, chunks []blocks.Block) {
	t.Helper()

	data := make([]byte, 300_000)
	_, _ = rand.New(rand.NewSource(seed)).Read(data) //nolint:gosec

	bs := makeBlockstore(t)
	dag := merkledag.NewDAGService(blockservice.New(bs, offline.Exchange(bs)))
	node := must.Do2(ipfs.WriteUnixFSFile(dag, bytes.NewReader(data)))
	require.Len(t, node.Links(), 2)

	for _, l := range node.Links() {
		chunks = append(chunks, must.Do2(bs.Get(t.Context(), l.Cid)))
	}

	return must.Do2(blocks.NewBlockWithCid(node.RawData(), node.Cid())), chunks
}

// asRaw is the block under the CID that clients used to send it with: the same
// hash, and the raw codec whatever the block is.
func asRaw(blk blocks.Block) blocks.Block {
	return must.Do2(blocks.NewBlockWithCid(blk.RawData(), cid.NewCidV1(cid.Raw, blk.Cid().Hash())))
}

func storedCodec(t *testing.T, db *sqlitex.Pool, blk blocks.Block) multicodec.Code {
	t.Helper()
	return multicodec.Code(must.Do2(sqlitex.QueryOnePool[int64](t.Context(), db, "SELECT codec FROM blobs WHERE multihash = ?", []byte(blk.Cid().Hash())))) //nolint:gosec
}

// makeFileDocument returns the blobs that publish a document linking the file.
func makeFileDocument(t *testing.T, alice coretest.Tester, clock *cclock.Clock, path string, root cid.Cid) []blocks.Block {
	t.Helper()

	change := must.Do2(NewChange(alice.Account, cid.Undef, nil, 0, ChangeBody{
		Ops: []OpMap{must.Do2(NewOpSetKey("cover", "ipfs://"+root.String()))},
	}, clock.MustNow()))
	ref := must.Do2(NewRef(alice.Account, 0, change.CID, alice.Account.Principal(), path, []cid.Cid{change.CID}, clock.MustNow(), VisibilityDefault))

	return []blocks.Block{change, ref}
}

func TestFileRootSentAsRawServesItsChunks(t *testing.T) {
	t.Parallel()

	alice := coretest.NewTester("alice")
	root, chunks := makeChunkedFile(t, 1)
	area := Area{Space: alice.Account.Principal(), Kind: AreaDefault}

	for _, tt := range []struct {
		name  string
		sends func(doc []blocks.Block) [][]blocks.Block
	}{
		{"with the document", func(doc []blocks.Block) [][]blocks.Block {
			return [][]blocks.Block{append([]blocks.Block{chunks[0], chunks[1], asRaw(root)}, doc...)}
		}},
		{"before the document", func(doc []blocks.Block) [][]blocks.Block {
			return [][]blocks.Block{{chunks[0], chunks[1], asRaw(root)}, doc}
		}},
		{"after the document", func(doc []blocks.Block) [][]blocks.Block {
			return [][]blocks.Block{doc, {asRaw(root)}, {chunks[0], chunks[1]}}
		}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			db := storage.MakeTestDB(t)
			idx := must.Do2(OpenIndex(t.Context(), db, zap.NewNop()))

			for _, blks := range tt.sends(makeFileDocument(t, alice, cclock.New(), "/doc", root.Cid())) {
				require.NoError(t, idx.Place(t.Context(), Send{Area: area, Origin: OriginLocal}, blks))
			}

			require.Equal(t, multicodec.DagPb, storedCodec(t, db, root))
			for _, blk := range append([]blocks.Block{root}, chunks...) {
				require.True(t, must.Do2(idx.IsPublicCID(t.Context(), blk.Cid())), "%s must be served", blk.Cid())
			}

			// Whoever asks for the block by its raw CID still gets the same bytes.
			got := must.Do2(idx.Get(t.Context(), asRaw(root).Cid()))
			require.Equal(t, root.RawData(), got.RawData())
			require.Equal(t, asRaw(root).Cid(), got.Cid())
		})
	}
}

func TestRawBlocksThatAreNoFileNodesStayRaw(t *testing.T) {
	t.Parallel()

	alice := coretest.NewTester("alice")
	db := storage.MakeTestDB(t)
	idx := must.Do2(OpenIndex(t.Context(), db, zap.NewNop()))
	root, _ := makeChunkedFile(t, 1)

	for _, data := range [][]byte{
		{0x12},
		[]byte("\x12plain text that starts like a link"),
		root.RawData()[:len(root.RawData())-1],
		append(bytes.Clone(root.RawData()), 'x'),
	} {
		blk := ipfs.NewBlock(multicodec.Raw, data)
		require.NoError(t, idx.Place(t.Context(), Send{Area: Area{Space: alice.Account.Principal(), Kind: AreaDefault}, Origin: OriginLocal}, []blocks.Block{blk}))
		require.Equal(t, multicodec.Raw, storedCodec(t, db, blk))
	}
}

// storeMislabelled leaves a file as nodes did before they checked: its root is
// stored as raw, with no links, and nothing places its blocks.
func storeMislabelled(t *testing.T, db *sqlitex.Pool, idx *Index, root blocks.Block, chunks []blocks.Block) {
	t.Helper()

	require.NoError(t, idx.PutMany(t.Context(), chunks))
	require.NoError(t, db.WithTx(t.Context(), func(conn *sqlite.Conn) error {
		_, _, err := idx.bs.putBlock(conn, 0, uint64(multicodec.Raw), root.Cid().Hash(), root.RawData())
		return err
	}))
}

// placeStored places a blob the node holds without storing it again, which
// would correct its codec.
func placeStored(t *testing.T, db *sqlitex.Pool, blk blocks.Block, a Area) {
	t.Helper()

	require.NoError(t, db.WithTx(t.Context(), func(conn *sqlite.Conn) error {
		areaID, err := ensureArea(conn, a)
		if err != nil {
			return err
		}

		return sqlitex.Exec(conn, "INSERT OR IGNORE INTO blob_placements (blob, area, live, origin, ts) SELECT id, ?, 1, 'legacy', 0 FROM blobs WHERE multihash = ?", nil, areaID, []byte(blk.Cid().Hash()))
	}))
}

func TestRepairFileCodecs(t *testing.T) {
	t.Parallel()

	for _, reindex := range []bool{false, true} {
		t.Run(map[bool]string{false: "alone", true: "after a reindex"}[reindex], func(t *testing.T) {
			t.Parallel()

			ctx := t.Context()
			alice := coretest.NewTester("alice")
			bob := coretest.NewTester("bob")
			clock := cclock.New()
			db := storage.MakeTestDB(t)
			idx := must.Do2(OpenIndex(ctx, db, zap.NewNop()))
			aliceDefault := Area{Space: alice.Account.Principal(), Kind: AreaDefault}
			bobPrivate := Area{Space: bob.Account.Principal(), Kind: AreaPrivate}

			publish := func(path string, root blocks.Block) {
				require.NoError(t, idx.Place(ctx, Send{Area: aliceDefault, Origin: OriginLocal}, makeFileDocument(t, alice, clock, path, root.Cid())))
				placeStored(t, db, root, aliceDefault)
			}

			// A public file whose chunks nothing placed.
			root, chunks := makeChunkedFile(t, 1)
			storeMislabelled(t, db, idx, root, chunks)
			publish("/doc", root)

			// A public root naming chunks another space keeps private.
			stolen, private := makeChunkedFile(t, 2)
			storeMislabelled(t, db, idx, stolen, private)
			publish("/stolen", stolen)
			for _, blk := range private {
				placeStored(t, db, blk, bobPrivate)
			}

			// A public file this node lacks a chunk of.
			partial, some := makeChunkedFile(t, 3)
			storeMislabelled(t, db, idx, partial, some[:1])
			publish("/partial", partial)

			public := func(blk blocks.Block) bool { return must.Do2(idx.IsPublicCID(ctx, blk.Cid())) }

			// Nothing asks for the repair yet, so nothing happens.
			require.NoError(t, idx.MaybeReindex(ctx))
			require.True(t, public(root))
			require.False(t, public(chunks[0]), "the bug: the root is served and its chunks aren't")
			require.Equal(t, multicodec.Raw, storedCodec(t, db, root))

			require.NoError(t, db.WithTx(ctx, func(conn *sqlite.Conn) error {
				if reindex {
					if err := storage.SetKV(ctx, conn, "last_reindex_time", "", true); err != nil {
						return err
					}
				}

				return storage.SetKV(ctx, conn, storage.FileCodecRepairKey, "pending", true)
			}))
			require.NoError(t, idx.MaybeReindex(ctx))

			require.Equal(t, multicodec.DagPb, storedCodec(t, db, root))
			for _, blk := range append([]blocks.Block{root, partial, some[0]}, chunks...) {
				require.True(t, public(blk), "%s must be served", blk.Cid())
			}

			for _, blk := range private {
				require.False(t, public(blk), "a root must not publish chunks another area keeps private")
			}

			missing := must.Do2(sqlitex.QueryOnePool[int64](ctx, db, "SELECT size FROM blobs WHERE multihash = ?", []byte(some[1].Cid().Hash())))
			require.Equal(t, int64(-1), missing, "a chunk the node lacks is known, so sync asks for it")

			pending := must.Do2(sqlitex.QueryOnePool[int64](ctx, db, "SELECT count(*) FROM kv WHERE key = ?", storage.FileCodecRepairKey))
			require.Zero(t, pending, "the repair runs once")
		})
	}
}

// A corrected client sends the root again under its own CID.
func TestSendingFileRootAgainCorrectsItsCodec(t *testing.T) {
	t.Parallel()

	alice := coretest.NewTester("alice")
	db := storage.MakeTestDB(t)
	idx := must.Do2(OpenIndex(t.Context(), db, zap.NewNop()))
	area := Area{Space: alice.Account.Principal(), Kind: AreaDefault}
	root, chunks := makeChunkedFile(t, 1)

	storeMislabelled(t, db, idx, root, chunks)
	require.NoError(t, idx.Place(t.Context(), Send{Area: area, Origin: OriginLocal}, makeFileDocument(t, alice, cclock.New(), "/doc", root.Cid())))
	placeStored(t, db, root, area)

	require.NoError(t, idx.Place(t.Context(), Send{Area: area, Origin: OriginLocal}, append([]blocks.Block{root}, chunks...)))

	require.Equal(t, multicodec.DagPb, storedCodec(t, db, root))
	for _, blk := range chunks {
		require.True(t, must.Do2(idx.IsPublicCID(t.Context(), blk.Cid())))
	}
}
