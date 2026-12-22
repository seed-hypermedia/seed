package blob

import (
	"bytes"
	"context"
	"path"
	"seed/backend/core"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"sort"
	"strings"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// SignedMoveEntry contains a signed move redirect at the old path and a signed
// live Ref at its corresponding new path. The redirect generation is exactly
// one greater than the expected source generation; the live Ref preserves it.
type SignedMoveEntry struct {
	Redirect []byte `json:"redirect"`
	Live     []byte `json:"live"`
}

const (
	maxMoveEntries  = 256
	maxMoveRefBytes = 16 << 10
)

// CommitSignedMove atomically checks and applies a public same-space subtree move
// on this index. It does not promise atomic visibility on other peers, which
// replicate ordinary signed Refs independently.
func (idx *Index) CommitSignedMove(ctx context.Context, space, signer core.Principal, from, to string, entries []SignedMoveEntry) error {
	if idx.ReindexInfo().State == ReindexStateInProgress {
		return status.Error(codes.Unavailable, "server is reindexing blobs; retry later")
	}

	if len(entries) == 0 || len(entries) > maxMoveEntries || len(space) == 0 || len(signer) == 0 {
		return status.Error(codes.InvalidArgument, "invalid signed move size or identity")
	}

	if !validMovePath(space, from) || !validMovePath(space, to) || from == to || strings.HasPrefix(to, from+"/") || strings.HasPrefix(from, to+"/") {
		return status.Error(codes.InvalidArgument, "move requires distinct non-overlapping document paths")
	}

	type movePair struct {
		live, redirect           *Ref
		liveBlock, redirectBlock blocks.Block
	}

	pairs := make(map[IRI]movePair, len(entries))
	for _, entry := range entries {
		live, lb, err := decodeMoveRef(entry.Live, space, signer)
		if err != nil {
			return err
		}

		rd, rb, err := decodeMoveRef(entry.Redirect, space, signer)
		if err != nil {
			return err
		}

		suffix, ok := strings.CutPrefix(rd.Path, from)
		if !ok || (suffix != "" && suffix[0] != '/') || live.Path != to+suffix || rd.Redirect == nil || rd.Redirect.Republish || rd.Visibility != live.Visibility || len(rd.Heads) != 0 || live.Redirect != nil || len(live.Heads) == 0 || !live.GenesisBlob.Equals(rd.GenesisBlob) || rd.Generation <= 0 || live.Generation != rd.Generation-1 {
			return status.Error(codes.InvalidArgument, "signed refs do not describe the requested move")
		}

		target, err := rd.RedirectIRI()
		if err != nil || target != moveIRI(space, live.Path) {
			return status.Error(codes.InvalidArgument, "signed move redirect does not point to the matching destination")
		}

		oldIRI := moveIRI(space, rd.Path)
		if _, exists := pairs[oldIRI]; exists {
			return status.Error(codes.InvalidArgument, "duplicate signed source path")
		}

		pairs[oldIRI] = movePair{live, rd, lb, rb}
	}

	conn, release, err := idx.db.WriteConn(ctx)
	if err != nil {
		return err
	}
	defer release()

	opts := indexOpts{TrackUnreads: unreadsTrackingEnabled(ctx)}
	batch := newIndexBatch(idx.docFieldsDeriver())
	err = sqlitex.WithTx(conn, func() error {
		fromIRI, toIRI := moveIRI(space, from), moveIRI(space, to)

		parentIRI, err := NewIRI(space, strings.TrimSuffix(path.Dir(to), "/"))
		if err != nil {
			return err
		}

		allowed := func(iri IRI) error {
			ok, err := IsValidWriterInDB(conn, iri, signer)
			if err != nil {
				return err
			}

			if !ok {
				return status.Error(codes.PermissionDenied, "signer cannot write to the move location")
			}

			return nil
		}
		if err := allowed(fromIRI); err != nil {
			return err
		}

		if err := allowed(parentIRI); err != nil {
			return err
		}

		parent, found, err := idx.resolveLatestGeneration(conn, parentIRI)
		if status.Code(err) == codes.FailedPrecondition || (err == nil && (!found || len(parent.Heads) == 0)) {
			return status.Error(codes.FailedPrecondition, "destination parent must be a live public document")
		}

		if err != nil {
			return err
		}

		if _, closed, err := documentAccess(conn, parent.ResourceID); err != nil {
			return err
		} else if closed {
			return status.Error(codes.FailedPrecondition, "destination parent must be a live public document")
		}

		occupied, err := movePaths(conn, qMoveDestination(), toIRI, 1)
		if err != nil {
			return err
		}

		if len(occupied) != 0 {
			return status.Error(codes.AlreadyExists, "destination subtree is occupied")
		}

		sourcePaths, err := movePaths(conn, qMoveSources(), fromIRI, maxMoveEntries+1)
		if err != nil {
			return err
		}

		if len(sourcePaths) == 0 || sourcePaths[0] != fromIRI || len(sourcePaths) != len(pairs) {
			return status.Error(codes.FailedPrecondition, "live source subtree no longer matches the signed move")
		}

		lookup := NewLookupCache(conn)
		for _, iri := range sourcePaths {
			pair, ok := pairs[iri]
			if !ok {
				return status.Error(codes.FailedPrecondition, "live source subtree no longer matches the signed move")
			}

			if err := allowed(iri); err != nil {
				return err
			}

			if err := allowed(moveIRI(space, pair.live.Path)); err != nil {
				return err
			}

			dg, found, err := idx.resolveLatestGeneration(conn, iri)
			if err != nil {
				return err
			}

			match, err := matchesMoveRef(conn, lookup, dg, pair.live)
			if err != nil {
				return err
			}

			if !found || !match || pair.redirect.Ts.UnixMilli() <= dg.LastAliveRefTime {
				return status.Error(codes.FailedPrecondition, "current source generation, visibility or heads changed")
			}
		}

		for _, iri := range sourcePaths {
			pair := pairs[iri]
			for _, b := range []blocks.Block{pair.liveBlock, pair.redirectBlock} {
				id, exists, err := idx.bs.putBlock(conn, 0, cid.DagCBOR, b.Cid().Hash(), b.RawData())
				if err != nil {
					return err
				}

				rule, err := claimRuleFor(b.Cid(), b.RawData())
				if err != nil {
					return err
				}

				placed, err := batch.placeBlob(conn, id, rule.home, rule, Send{Area: rule.home, Origin: OriginLocal})
				if err != nil {
					return err
				}

				if !exists || placed {
					if err := indexBlob(opts, conn, id, b.Cid(), b.RawData(), idx.bs, idx.log, batch); err != nil {
						return err
					}
				}

				if placed {
					if err := batch.wakePlacement(opts, conn, idx.bs, b.Cid(), rule.home); err != nil {
						return err
					}
				}
			}
		}

		if err := batch.flush(opts, conn, idx.bs, idx.log); err != nil {
			return err
		}

		// Ordinary indexing may stash a ref instead of erroring. Require every
		// new generation and redirect to be visible in this transaction or abort.
		for _, iri := range sourcePaths {
			pair := pairs[iri]
			newIRI := moveIRI(space, pair.live.Path)

			dg, found, err := idx.resolveLatestGeneration(conn, newIRI)
			if err != nil {
				return err
			}

			match, err := matchesMoveRef(conn, lookup, dg, pair.live)
			if err != nil {
				return err
			}

			if !found || !match {
				return status.Error(codes.FailedPrecondition, "signed destination ref did not take effect")
			}

			dg, _, err = idx.resolveLatestGeneration(conn, iri)
			if err != nil && status.Code(err) != codes.FailedPrecondition {
				return err
			}

			redirect, ok, err := readDocumentRedirect(conn, dg.ResourceID)
			if err != nil {
				return err
			}

			if !ok || redirect != newIRI || dg.Generation != pair.redirect.Generation || dg.LastTombstoneRefTime <= dg.LastAliveRefTime {
				return status.Error(codes.FailedPrecondition, "signed move redirect did not take effect")
			}
		}

		return nil
	})
	return err
}

func validMovePath(space core.Principal, p string) bool {
	if p == "" || p == "/" || path.Clean(p) != p || strings.ContainsAny(p, "?#%") {
		return false
	}

	iri, err := NewIRI(space, p)
	if err != nil {
		return false
	}

	decoded, parsed, err := iri.SpacePath()
	return err == nil && decoded.Equal(space) && parsed == p
}

func moveIRI(space core.Principal, p string) IRI {
	// Callers have already validated all externally supplied path strings.
	return IRI("hm://" + space.String() + p)
}

func decodeMoveRef(data []byte, space, signer core.Principal) (*Ref, blocks.Block, error) {
	var ref Ref

	if len(data) == 0 || len(data) > maxMoveRefBytes {
		return nil, nil, status.Error(codes.InvalidArgument, "invalid move ref size")
	}

	if err := cbornode.DecodeInto(data, &ref); err != nil || ref.Type != TypeRef || !ref.Signer.Equal(signer) || !ref.Space().Equal(space) || (ref.Visibility != VisibilityPublic && ref.Visibility != VisibilityDefault) || !ref.GenesisBlob.Defined() || !validMovePath(space, ref.Path) || ref.Ts.UnixMilli() <= 0 {
		return nil, nil, status.Error(codes.InvalidArgument, "invalid public move ref")
	}

	if err := Verify(ref.Signer, &ref, ref.Sig); err != nil {
		return nil, nil, status.Error(codes.InvalidArgument, "invalid move ref signature")
	}

	encoded, err := encodeBlob(&ref)
	if err != nil {
		return nil, nil, err
	}

	if !bytes.Equal(encoded.Data, data) {
		return nil, nil, status.Error(codes.InvalidArgument, "move ref must use canonical encoding")
	}

	return &ref, encoded, nil
}

func matchesMoveRef(conn *sqlite.Conn, lookup *LookupCache, dg documentGeneration, ref *Ref) (bool, error) {
	if dg.ResourceID == 0 || dg.Generation != ref.Generation || dg.Genesis != ref.GenesisBlob.String() || len(dg.Heads) != len(ref.Heads) {
		return false, nil
	}

	vis, closed, err := documentAccess(conn, dg.ResourceID)
	if err != nil || closed || vis != ref.Visibility {
		return false, err
	}

	heads := make([]string, 0, len(dg.Heads))
	for id := range dg.Heads {
		c, err := lookup.CID(id)
		if err != nil {
			return false, err
		}

		heads = append(heads, c.String())
	}

	sort.Strings(heads)
	want := make([]string, len(ref.Heads))
	for i, c := range ref.Heads {
		want[i] = c.String()
	}

	sort.Strings(want)
	for i := range heads {
		if heads[i] != want[i] {
			return false, nil
		}
	}

	return true, nil
}

// The half-open range traverses descendants, but not similarly named siblings.
const movePathRange = `FROM resources r WHERE (r.iri = ?1 OR (r.iri >= ?1 || '/' AND r.iri < ?1 || '0'))`

var qMoveSources = dqb.Str(`SELECT r.iri ` + movePathRange + `
	AND (SELECT dg.is_deleted FROM document_generations dg WHERE dg.resource = r.id ORDER BY dg.generation DESC LIMIT 1) = 0
	ORDER BY r.iri LIMIT ?2`)

var qMoveDestination = dqb.Str(`SELECT r.iri ` + movePathRange + `
	AND EXISTS (SELECT 1 FROM document_generations dg WHERE dg.resource = r.id)
	LIMIT ?2`)

func movePaths(conn *sqlite.Conn, query string, root IRI, limit int) (out []IRI, err error) {
	rows, discard, check := sqlitex.Query(conn, query, root, limit).All()
	defer discard(&err)
	for row := range rows {
		out = append(out, IRI(row.ColumnText(0)))
	}

	return out, check()
}
