package blob

import (
	"context"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
	"github.com/multiformats/go-multicodec"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// PutNewDocument atomically claims an unoccupied child address on this index.
// Only a public, live genesis Ref and its Change are accepted, so the bounded
// batch always fits in one write transaction and cannot carry other writes.
func (idx *Index) PutNewDocument(ctx context.Context, blks []blocks.Block) error {
	if len(blks) != 2 || blockType(blks[0]) != TypeChange || blockType(blks[1]) != TypeRef {
		return status.Error(codes.InvalidArgument, "expected one genesis Change followed by one Ref")
	}

	// A create has no earlier history to bundle. Keep the write to this signed pair.
	var change Change

	if err := cbornode.DecodeInto(blks[0].RawData(), &change); err != nil ||
		change.Genesis.Defined() || len(change.Deps) != 0 || change.Depth != 0 {
		return status.Error(codes.InvalidArgument, "expected a genesis Change without history")
	}

	c := blks[1].Cid()

	decoded, err := decodeRef(c, blks[1].RawData())
	if err != nil {
		return status.Error(codes.InvalidArgument, "invalid signed document Ref")
	}

	v := decoded.Decoded
	if v.Path == "" || v.Redirect != nil || v.Visibility != VisibilityPublic || len(v.Heads) != 1 ||
		!v.Heads[0].Equals(v.GenesisBlob) || !v.GenesisBlob.Equals(blks[0].Cid()) {
		return status.Error(codes.InvalidArgument, "expected a public child Ref pointing to the submitted genesis Change")
	}

	iri, err := NewIRI(v.Space(), v.Path)
	if err != nil {
		return status.Error(codes.InvalidArgument, "invalid document address")
	}

	return idx.place(ctx, Send{Area: Area{Space: v.Space(), Kind: AreaPublic}, Origin: OriginLocal}, blks, &newDocumentClaim{iri, c})
}

func blockType(b blocks.Block) Type {
	if b == nil {
		return ""
	}

	return routeBlob(multicodec.Code(b.Cid().Type()), b.RawData())
}

type newDocumentClaim struct {
	iri IRI
	ref cid.Cid
}

// Any indexed Ref occupies the address, including a tombstone or a redirect.
// A resource row alone may have been inserted by a link and is not a claim.
var newDocumentRefState = dqb.Str(`
	SELECT EXISTS (
		SELECT 1 FROM structural_blobs s JOIN resources r ON r.id = s.resource
		WHERE r.iri = ?1 AND s.type = 'Ref' AND s.id != COALESCE((SELECT id FROM blobs WHERE multihash = ?2 AND codec = ?3), 0)
	), EXISTS (
		SELECT 1 FROM blobs b JOIN structural_blobs s ON s.id = b.id JOIN resources r ON r.id = s.resource
		WHERE b.multihash = ?2 AND b.codec = ?3 AND r.iri = ?1 AND s.type = 'Ref'
	)
`)

func (c *newDocumentClaim) state(conn *sqlite.Conn) (occupied, exact bool, err error) {
	err = sqlitex.Exec(conn, newDocumentRefState(), func(s *sqlite.Stmt) error {
		occupied, exact = s.ColumnInt(0) != 0, s.ColumnInt(1) != 0
		return nil
	}, string(c.iri), []byte(c.ref.Hash()), c.ref.Type())
	return occupied, exact, err
}
