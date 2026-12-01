package blob

import (
	"seed/backend/ipfs"

	"github.com/fxamacker/cbor/v2"
	"github.com/ipfs/go-cid"
	"github.com/multiformats/go-multicodec"
)

// TypeObject is the type for plain DAG-CBOR objects: data that is not one of
// our signed blobs, such as a Hypermedia schema.
const TypeObject Type = "Object"

func init() {
	registerIndexer(TypeObject,
		func(c cid.Cid, data []byte) (eb Encoded[struct{}], err error) {
			if !isPlainObject(c, data) {
				return eb, errSkipIndexing
			}

			eb.CID = c
			eb.Data = data
			return eb, nil
		},
		indexObject,
	)
}

// isPlainObject reports whether data is DAG-CBOR that claims neither a signer
// nor a signature.
//
// Every signed blob carries both. One of a type this version doesn't know must
// not pass for plain data, because plain data inherits visibility from whatever
// links to it, and a signed blob may be private. So a blob that claims to be
// signed is left for its own indexer, or stays without a type.
func isPlainObject(c cid.Cid, data []byte) bool {
	if codec, _ := ipfs.DecodeCID(c); codec != multicodec.DagCbor {
		return false
	}

	var fields map[string]cbor.RawMessage

	if err := cbor.Unmarshal(data, &fields); err != nil {
		// Not a map with string keys, so it has no fields to sign with. Any other
		// well-formed value (a list, a string) is plain data too.
		return cbor.Wellformed(data) == nil
	}

	_, hasSigner := fields["signer"]
	_, hasSig := fields["sig"]

	return !hasSigner && !hasSig
}

func indexObject(ictx *indexingCtx, _ int64, eb Encoded[struct{}]) error {
	// Like media, an object has no author and no visibility of its own. It starts
	// out private, and takes the visibility of the blobs that link to it.
	return ictx.SaveBlob(newSimpleStructuralBlob(eb.CID, TypeObject, VisibilityPrivate))
}
