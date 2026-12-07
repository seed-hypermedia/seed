package blob

import (
	"context"
	"errors"
	"fmt"

	"seed/backend/ipfs"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite/sqlitex"

	blocks "github.com/ipfs/go-block-format"
	cbornode "github.com/ipfs/go-ipld-cbor"
)

// ErrUnmarkedPrivateRef is returned for a local Ref that doesn't say Private for a
// document this node holds a private Ref for. Indexing such a Ref would make the
// document public and expose its history.
var ErrUnmarkedPrivateRef = errors.New("a Ref for a private document must be marked Private")

// HasPrivateRef reports whether this node has indexed any Ref marked Private for the resource.
func (idx *Index) HasPrivateRef(ctx context.Context, resource IRI) (bool, error) {
	found, err := sqlitex.QueryOnePool[int](ctx, idx.db, qHasPrivateRef(), resource)
	return found == 1, err
}

var qHasPrivateRef = dqb.Str(`
	SELECT EXISTS (
		SELECT 1
		FROM structural_blobs sb
		JOIN resources r ON r.id = sb.resource
		WHERE r.iri = :iri
		AND sb.type = 'Ref'
		AND sb.extra_attrs->>'visibility' = 'Private'
	)
`)

// CheckLocalRefs refuses a local send that carries a Ref which doesn't say Private
// for a path where this node already holds a private Ref.
//
// It's a deliberately naive guard against apps that forget to mark edits of private
// documents. Private documents get random single-segment paths that nobody reuses,
// so checking the path is enough. Blobs from sync are not checked here.
func (idx *Index) CheckLocalRefs(ctx context.Context, blks []blocks.Block) error {
	for _, blk := range blks {
		codec, _ := ipfs.DecodeCID(blk.Cid())

		data := blk.RawData()
		if routeBlob(codec, data) != TypeRef {
			continue
		}

		ref := &Ref{}
		if err := cbornode.DecodeInto(data, ref); err != nil {
			return fmt.Errorf("failed to decode Ref %s: %w", blk.Cid(), err)
		}

		if ref.Visibility == VisibilityPrivate {
			continue
		}

		iri, err := NewIRI(ref.Space(), ref.Path)
		if err != nil {
			return err
		}

		private, err := idx.HasPrivateRef(ctx, iri)
		if err != nil {
			return err
		}

		if private {
			return fmt.Errorf("%w: %s", ErrUnmarkedPrivateRef, iri)
		}
	}

	return nil
}
