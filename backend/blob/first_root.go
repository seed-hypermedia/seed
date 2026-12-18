package blob

import (
	"context"
	"errors"
	"fmt"
	"seed/backend/core"
	"seed/backend/ipfs"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
	"github.com/multiformats/go-multicodec"
)

// Errors from the conditional first-root write.
var (
	ErrInvalidFirstRoot    = errors.New("invalid signed first root")
	ErrRootExists          = errors.New("space root already exists")
	ErrFirstRootNotIndexed = errors.New("signed first root did not become current")
	ErrFirstRootReindexing = errors.New("server is reindexing blobs; retry later")
)

type firstRoot struct {
	iri                  IRI
	genesis, change, ref cid.Cid
}

// CreateRootIfAbsent places an owner-signed first home in the default area.
// The three blocks must be its complete history, in genesis, change, ref order.
// Success means the attempt is current, including on a retry of the same Ref.
// This condition is local to this index, not a guarantee across all peers.
func (idx *Index) CreateRootIfAbsent(ctx context.Context, space core.Principal, blks []blocks.Block) error {
	iri, err := NewIRI(space, "")
	if err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidFirstRoot, err)
	}

	if len(blks) != 3 {
		return fmt.Errorf("%w: expected genesis, change and ref", ErrInvalidFirstRoot)
	}

	for _, b := range blks {
		codec, _ := ipfs.DecodeCID(b.Cid())
		if multicodec.Code(codec) != multicodec.DagCbor {
			return fmt.Errorf("%w: expected DAG-CBOR blocks", ErrInvalidFirstRoot)
		}
	}

	root := firstRoot{iri: iri, genesis: blks[0].Cid(), change: blks[1].Cid(), ref: blks[2].Cid()}
	var genesis, change Change
	var ref Ref

	if err := cbornode.DecodeInto(blks[0].RawData(), &genesis); err != nil {
		return fmt.Errorf("%w: decode genesis: %w", ErrInvalidFirstRoot, err)
	}

	if err := cbornode.DecodeInto(blks[1].RawData(), &change); err != nil {
		return fmt.Errorf("%w: decode change: %w", ErrInvalidFirstRoot, err)
	}

	if err := cbornode.DecodeInto(blks[2].RawData(), &ref); err != nil {
		return fmt.Errorf("%w: decode ref: %w", ErrInvalidFirstRoot, err)
	}

	if genesis.Type != TypeChange || !genesis.Signer.Equal(space) || !genesis.Ts.Equal(unixZero) ||
		genesis.Genesis.Defined() || len(genesis.Deps) != 0 || genesis.Depth != 0 || genesis.Body.OpCount != 0 || len(genesis.Body.Ops) != 0 {
		return fmt.Errorf("%w: expected an empty owner-signed home genesis", ErrInvalidFirstRoot)
	}

	if change.Type != TypeChange || !change.Signer.Equal(space) || !change.Genesis.Equals(root.genesis) ||
		len(change.Deps) != 1 || !change.Deps[0].Equals(root.genesis) || change.Depth != 1 || !change.Ts.After(genesis.Ts) {
		return fmt.Errorf("%w: expected a first change on that genesis", ErrInvalidFirstRoot)
	}

	if ref.Type != TypeRef || !ref.Signer.Equal(space) || !ref.Space().Equal(space) || ref.Path != "" ||
		ref.Generation != 1 || ref.Redirect != nil || ref.Capability.Defined() || ref.Visibility != VisibilityDefault ||
		!ref.GenesisBlob.Equals(root.genesis) || len(ref.Heads) != 1 || !ref.Heads[0].Equals(root.change) || ref.Ts.Before(change.Ts) {
		return fmt.Errorf("%w: expected an owner-signed default-area root ref for that change", ErrInvalidFirstRoot)
	}

	if err := Verify(space, &genesis, genesis.Sig); err != nil {
		return fmt.Errorf("%w: verify genesis: %w", ErrInvalidFirstRoot, err)
	}

	if err := Verify(space, &change, change.Sig); err != nil {
		return fmt.Errorf("%w: verify change: %w", ErrInvalidFirstRoot, err)
	}

	if err := Verify(space, &ref, ref.Sig); err != nil {
		return fmt.Errorf("%w: verify ref: %w", ErrInvalidFirstRoot, err)
	}

	return idx.place(ctx, Send{Area: Area{Space: space, Kind: AreaDefault}, Origin: OriginLocal}, blks, &root)
}

// A resource row alone does not imply a home: links or account-related blobs
// can allocate it. Check generations and any indexed redirect instead.
var qFirstRootState = dqb.Str(`
	SELECT r.id,
		(SELECT count(*) FROM document_generations WHERE resource = r.id),
		EXISTS (
			SELECT 1 FROM document_generations dg
			JOIN blobs h ON h.multihash = ?3
			JOIN blobs ref ON ref.multihash = ?4
			JOIN structural_blobs sb ON sb.id = ref.id AND sb.resource = r.id AND sb.type = 'Ref'
			WHERE dg.resource = r.id AND dg.generation = 1 AND dg.genesis = ?2
			AND dg.heads = json_array(h.id) AND NOT dg.is_deleted
		)
	FROM resources r WHERE r.iri = ?1;
`)

func (r *firstRoot) lookup(conn *sqlite.Conn) (occupied, exact bool, err error) {
	var resource int64
	var generations int

	if err := sqlitex.Exec(conn, qFirstRootState(), func(row *sqlite.Stmt) error {
		resource = row.ColumnInt64(0)
		generations = row.ColumnInt(1)
		exact = row.ColumnInt(2) != 0
		return nil
	}, string(r.iri), r.genesis.String(), []byte(r.change.Hash()), []byte(r.ref.Hash())); err != nil || resource == 0 {
		return false, false, err
	}

	_, redirect, err := readDocumentRedirect(conn, resource)
	return generations != 0 || redirect, generations == 1 && exact && !redirect, err
}
