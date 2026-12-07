package blob

import (
	"context"
	"fmt"
	"seed/backend/util/sqlite"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// ResourceState describes the effective, unpinned document at an address.
// Missing means there is no generation; a deleted or redirected address is
// not available for an operation that expects a never-published address.
type ResourceState struct {
	Kind       ResourceStateKind
	Generation int64
	Version    Version
	Visibility Visibility
	Redirect   IRI
}

// ResourceStateKind distinguishes all outcomes of a live document lookup.
type ResourceStateKind string

const (
	ResourceMissing           ResourceStateKind = "missing"
	ResourceLive              ResourceStateKind = "live"
	ResourceDeleted           ResourceStateKind = "deleted"
	ResourceRedirect          ResourceStateKind = "redirect"
	ResourceRepublishRedirect ResourceStateKind = "republish-redirect"
)

// ResourceCondition compares both states in the same immediate transaction
// as indexing. Equal Before and After states guard read-only dependencies.
type ResourceCondition struct {
	IRI    IRI
	Before ResourceState
	After  ResourceState
}

// PutManyConditional is a strict atomic write with compare-and-set guards.
// The caller supplies all relevant resources, including read-only dependencies.
// Conditions do not confer authority: blobs still go through signed indexing.
func (idx *Index) PutManyConditional(ctx context.Context, blks []blocks.Block, conditions []ResourceCondition) error {
	if len(blks) == 0 || len(conditions) == 0 || len(conditions) > atomicPublicationLimit {
		return status.Errorf(codes.InvalidArgument, "conditional publication requires blocks and 1–%d resource conditions", atomicPublicationLimit)
	}
	seen := make(map[IRI]bool, len(conditions))
	for _, c := range conditions {
		if !validConditionIRI(c.IRI) || seen[c.IRI] {
			return status.Errorf(codes.InvalidArgument, "invalid or duplicate conditional resource %q", c.IRI)
		}
		seen[c.IRI] = true
		if err := c.Before.validate(); err != nil {
			return status.Errorf(codes.InvalidArgument, "invalid before state for %s: %v", c.IRI, err)
		}
		if err := c.After.validate(); err != nil {
			return status.Errorf(codes.InvalidArgument, "invalid after state for %s: %v", c.IRI, err)
		}
	}
	return idx.putMany(ctx, blks, true, conditions)
}

func validConditionIRI(iri IRI) bool {
	account, path, err := iri.SpacePath()
	if err != nil {
		return false
	}
	canonical, err := NewIRI(account, path)
	return err == nil && canonical == iri
}

func (s ResourceState) validate() error {
	if s.Generation < 0 {
		return fmt.Errorf("negative generation")
	}
	switch s.Kind {
	case ResourceMissing:
		if s.Generation != 0 {
			return fmt.Errorf("missing resource cannot have a generation")
		}
	case ResourceLive:
		heads, err := s.Version.Parse()
		if err != nil || len(heads) == 0 || NewVersion(heads...) != s.Version || s.Redirect != "" ||
			(s.Visibility != VisibilityPublic && s.Visibility != VisibilityPrivate) {
			return fmt.Errorf("live resource requires a canonical version and visibility, without a redirect")
		}
		return nil
	case ResourceRedirect, ResourceRepublishRedirect:
		if !validConditionIRI(s.Redirect) || s.Version != "" || s.Visibility != "" {
			return fmt.Errorf("redirect requires a canonical target, without version or visibility")
		}
		return nil
	case ResourceDeleted:
	default:
		return fmt.Errorf("unknown resource state %q", s.Kind)
	}
	if s.Version != "" || s.Redirect != "" || s.Visibility != "" {
		return fmt.Errorf("missing/deleted resource cannot have version, redirect or visibility")
	}
	return nil
}

func checkResourceConditions(conn *sqlite.Conn, conditions []ResourceCondition, after bool) error {
	if len(conditions) == 0 {
		return nil
	}
	lookup := NewLookupCache(conn)
	for _, c := range conditions {
		actual, err := readResourceState(conn, lookup, c.IRI)
		if err != nil {
			return err
		}
		if after {
			if actual != c.After {
				return status.Errorf(codes.FailedPrecondition, "publication did not produce the requested state for %s", c.IRI)
			}
		} else if actual != c.Before {
			return status.Errorf(codes.Aborted, "resource state changed for %s", c.IRI)
		}
	}
	return nil
}

func readResourceState(conn *sqlite.Conn, lookup *LookupCache, iri IRI) (ResourceState, error) {
	dg, found, err := readLatestGeneration(conn, iri)
	if err != nil {
		return ResourceState{}, err
	}
	if !found {
		return ResourceState{Kind: ResourceMissing}, nil
	}
	redirect, redirected, err := readDocumentRedirect(conn, dg.ResourceID)
	if err != nil {
		return ResourceState{}, err
	}
	out := ResourceState{Generation: dg.Generation}
	deleted := dg.isDeleted()
	switch {
	case redirected:
		out.Kind = ResourceRepublishRedirect
		if deleted {
			out.Kind = ResourceRedirect
		}
		out.Redirect = redirect
	case deleted:
		out.Kind = ResourceDeleted
	case len(dg.Heads) == 0:
		// No readable document, but do not treat an indexed generation as
		// an unused address. Fail closed until its state can be described.
		return ResourceState{}, status.Errorf(codes.FailedPrecondition, "resource %s has an empty generation", iri)
	default:
		out.Kind = ResourceLive
		out.Visibility = dg.Visibility
		heads := make([]cid.Cid, 0, len(dg.Heads))
		for id := range dg.Heads {
			c, err := lookup.CID(id)
			if err != nil {
				return ResourceState{}, err
			}
			heads = append(heads, c)
		}
		out.Version = NewVersion(heads...)
	}
	return out, nil
}
