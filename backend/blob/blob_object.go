package blob

import (
	"seed/backend/ipfs"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
	"github.com/multiformats/go-multicodec"
)

// TypeObject is the type for plain DAG-CBOR objects: data that is not one of
// our signed blobs, such as a Hypermedia schema.
const TypeObject Type = "Object"

// objectLinkType is the blob link type for the CIDs an Object links to.
const objectLinkType = "object/link"

func init() {
	registerIndexer(TypeObject, decodeObject, indexObject)
}

// decodeObject accepts DAG-CBOR that claims neither a signer nor a signature,
// and returns the CIDs it links to.
//
// Every signed blob carries both. One of a type this version doesn't know must
// not pass for plain data, because plain data inherits visibility from whatever
// links to it, and a signed blob may be private. So a blob that claims to be
// signed is left for its own indexer, or stays without a type. Bytes that don't
// decode as DAG-CBOR are skipped too: they're not data we can vouch for.
func decodeObject(c cid.Cid, data []byte) (eb Encoded[[]cid.Cid], err error) {
	if codec, _ := ipfs.DecodeCID(c); codec != multicodec.DagCbor {
		return eb, errSkipIndexing
	}

	blk, err := blocks.NewBlockWithCid(data, c)
	if err != nil {
		return eb, errSkipIndexing
	}

	nd, err := cbornode.DecodeBlock(blk)
	if err != nil {
		return eb, errSkipIndexing
	}

	// The top-level field names. A value that isn't a map (a list, a string)
	// has none, so it can't be signed.
	for _, field := range nd.Tree("", 1) {
		if field == "signer" || field == "sig" {
			return eb, errSkipIndexing
		}
	}

	links := nd.Links()
	eb.Decoded = make([]cid.Cid, len(links))
	for i, l := range links {
		eb.Decoded[i] = l.Cid
	}

	eb.CID = c
	eb.Data = data
	return eb, nil
}

func indexObject(ictx *indexingCtx, _ int64, eb Encoded[[]cid.Cid]) error {
	// Like media, an object has no author and no visibility of its own. It starts
	// out private, and takes the visibility of the blobs that link to it.
	sb := newSimpleStructuralBlob(eb.CID, TypeObject, VisibilityPrivate)

	// It passes that visibility on to the media and objects it links to, as a
	// DagPB node does to its chunks. The visibility rules never let it reach a
	// Change: only Changes and Refs pass visibility to those.
	for _, target := range eb.Decoded {
		sb.AddBlobLink(objectLinkType, target)
	}

	return ictx.SaveBlob(sb)
}
