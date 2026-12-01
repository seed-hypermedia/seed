package blob

import (
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
)

// TypeObject is the type for plain DAG-CBOR objects: data that is not one of
// our signed blobs, such as a Hypermedia schema.
const TypeObject Type = "Object"

// objectLinkType is the blob link type for the CIDs an Object links to.
const objectLinkType = "object/link"

func init() {
	registerIndexer(TypeObject, decodeObject, indexObject)
}

// decodeObject decodes a blob that routeBlob took for plain data, and returns
// the CIDs it links to. Bytes that don't decode as DAG-CBOR are skipped: they're
// not data we can vouch for.
func decodeObject(c cid.Cid, data []byte) (eb Encoded[[]cid.Cid], err error) {
	blk, err := blocks.NewBlockWithCid(data, c)
	if err != nil {
		return eb, errSkipIndexing
	}

	nd, err := cbornode.DecodeBlock(blk)
	if err != nil {
		return eb, errSkipIndexing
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
