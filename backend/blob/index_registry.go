package blob

import (
	"bytes"
	"errors"
	"fmt"
	"seed/backend/util/must"

	"github.com/fxamacker/cbor/v2"
	"github.com/ipfs/go-cid"
	"github.com/multiformats/go-multicodec"
)

var errSkipIndexing = errors.New("skip indexing")

// indexFunc is a type of function that indexes a blob.
// Different blob types can register their own index function with the globa registry.
type indexFunc func(ictx *indexingCtx, id int64, c cid.Cid, data []byte) error

// indexers is the global registry of indexers by blob type. See registerIndexer.
var indexers = map[Type]indexFunc{}

// registerIndexer registers an indexing function for the given blob type.
// A blob only reaches the decodeFunc of the type routeBlob picks for it, so
// decodeFunc can trust the blob's codec and top-level type, and should return
// an error if the blob fails to decode. It may return errSkipIndexing to leave
// the blob without a type.
// The indexFunc does the actual indexing work with the concrete type.
func registerIndexer[T any](
	bt Type,
	decodeFunc func(cid.Cid, []byte) (eb Encoded[T], err error),
	indexFunc func(ictx *indexingCtx, id int64, eb Encoded[T]) error,
) {
	if _, ok := indexers[bt]; ok {
		panic(fmt.Sprintf("RegisterIndexer: already registered: %s", bt))
	}

	indexers[bt] = func(ictx *indexingCtx, id int64, c cid.Cid, data []byte) error {
		decoded, err := decodeFunc(c, data)
		if errors.Is(err, errSkipIndexing) {
			return nil
		}
		if err != nil {
			return err
		}

		return indexFunc(ictx, id, decoded)
	}
}

// blobHeader holds a DAG-CBOR blob's top-level fields that decide its type. The
// decoder skips every other field without decoding it, so reading the header
// is cheap next to a blob's full decode.
type blobHeader struct {
	// Type stays raw: a type that isn't a string must not fail the whole header.
	Type   cbor.RawMessage `cbor:"type"`
	Signer cbor.RawMessage `cbor:"signer"`
	Sig    cbor.RawMessage `cbor:"sig"`
}

// blobHeaderDecoder matches field names exactly, as DAG-CBOR does: "Signer"
// is not "signer".
var blobHeaderDecoder = must.Do2(cbor.DecOptions{
	FieldNameMatching: cbor.FieldNameMatchingCaseSensitive,
}.DecMode())

// routeBlob returns the type of the indexer a blob goes to, or "" when none
// does.
//
//   - DAG-PB goes to DagPB.
//   - DAG-CBOR with a signer and a sig goes to the indexer its top-level type
//     names. A signed blob of a type we don't know goes nowhere.
//   - DAG-CBOR with neither is an Object: plain data, such as a schema.
//     A value that isn't a map has no fields, so it is one too.
//   - DAG-CBOR with only one of them goes nowhere.
//
// Plain data inherits visibility from whatever links to it, and a signed blob
// may be private, so anything that claims a signature must never be an Object.
func routeBlob(codec multicodec.Code, data []byte) Type {
	switch codec {
	case multicodec.DagPb:
		return TypeDagPB
	case multicodec.DagCbor:
	default:
		return ""
	}

	var h blobHeader
	if err := blobHeaderDecoder.Unmarshal(data, &h); err != nil {
		// Not a map, or not CBOR at all, which the Object decoder rejects.
		return TypeObject
	}

	switch signed := h.Signer != nil && h.Sig != nil; {
	case h.Signer == nil && h.Sig == nil:
		return TypeObject
	case !signed:
		return ""
	}

	var bt Type
	if err := cbor.Unmarshal(h.Type, &bt); err != nil {
		return ""
	}

	if bt == TypeObject || bt == TypeDagPB {
		return ""
	}

	if _, ok := indexers[bt]; !ok {
		return ""
	}

	return bt
}

// makeCBORTypeMatch returns a subslice of CBOR bytes that could be used to match
// our CBOR blob types with `type` field. If we find this subslice
// we can attempt to decode the blob as CBOR data into the corresponding concrete type.
func makeCBORTypeMatch(blobType Type) []byte {
	var b bytes.Buffer
	if err := cbor.MarshalToBuffer("type", &b); err != nil {
		panic(err)
	}

	if err := cbor.MarshalToBuffer(blobType, &b); err != nil {
		panic(err)
	}

	return b.Bytes()
}
