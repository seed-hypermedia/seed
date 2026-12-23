package documents

import (
	"context"
	"fmt"
	"seed/backend/blob"
	"seed/backend/core"
	documents "seed/backend/genproto/documents/v3alpha"
	"seed/backend/util/cclock"
	"seed/backend/util/colx"
	"seed/backend/util/errutil"
	"slices"

	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/timestamppb"
)

var (
	roleFromProto = map[documents.Role]blob.Role{
		documents.Role_WRITER: blob.RoleWriter,
		documents.Role_AGENT:  blob.RoleAgent,
	}

	roleToProto = colx.TransposeMap(roleFromProto)
)

// CreateCapability implements Access Control API.
func (srv *Server) CreateCapability(ctx context.Context, in *documents.CreateCapabilityRequest) (*documents.Capability, error) {
	{
		if in.SigningKeyName == "" {
			return nil, errutil.MissingArgument("signing_key_name")
		}

		if in.Delegate == "" {
			return nil, errutil.MissingArgument("delegate")
		}

		if in.Account == "" {
			return nil, errutil.MissingArgument("account")
		}

		if in.NoRecursive {
			return nil, status.Error(codes.Unimplemented, "TODO: no_recursive is not implemented yet")
		}
	}

	kp, err := srv.keys.GetKey(ctx, in.SigningKeyName)
	if err != nil {
		return nil, err
	}

	acc, err := core.DecodePrincipal(in.Account)
	if err != nil {
		return nil, err
	}

	del, err := core.DecodePrincipal(in.Delegate)
	if err != nil {
		return nil, err
	}

	// TODO(burdiyan): Implement nested capability delegations when we have roles which allow that.
	if !acc.Equal(kp.Principal()) {
		return nil, status.Errorf(codes.PermissionDenied, "signing key '%s' cannot create capabilities for account '%s'", kp.Principal(), acc)
	}

	// TODO(burdiyan): Get rid of this IRI stuff probably, and just make it a validation function.
	// Still unsure whether we'll keep the idea of a resource and IRI in the database.
	if _, err := makeIRI(acc, in.Path); err != nil {
		return nil, err
	}

	role, ok := roleFromProto[in.Role]
	if !ok {
		return nil, status.Errorf(codes.InvalidArgument, "unsupported role '%s'", in.Role)
	}

	cpb, err := blob.NewCapability(kp, del, acc, in.Path, role, in.Label, cclock.New().MustNow())
	if err != nil {
		return nil, err
	}

	if err := srv.idx.PlaceLocal(ctx, cpb); err != nil {
		return nil, err
	}

	return capToProto(cpb.CID, cpb.Decoded)
}

// GetCapability implements Access Control API.
func (srv *Server) GetCapability(ctx context.Context, in *documents.GetCapabilityRequest) (*documents.Capability, error) {
	c, err := cid.Decode(in.Id)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to parse capability ID %s as CID: %v", in.Id, err)
	}

	blk, err := srv.idx.Get(srv.blobReadContext(ctx), c)
	if blob.IsServerModeDenied(err) {
		return nil, status.Error(codes.NotFound, "capability not found")
	}

	if err != nil {
		return nil, err
	}

	// An InviteGrant is listed as the writer capability it stands for, so it
	// can be fetched like one too.
	grant := &blob.InviteGrant{}
	if err := cbornode.DecodeInto(blk.RawData(), grant); err == nil && grant.Type == blob.TypeInviteGrant {
		return grantToProto(blk.Cid(), grant)
	}

	cpb := &blob.Capability{}
	if err := cbornode.DecodeInto(blk.RawData(), cpb); err != nil {
		return nil, err
	}

	return capToProto(blk.Cid(), cpb)
}

// ListCapabilities implements Access Control API.
func (srv *Server) ListCapabilities(ctx context.Context, in *documents.ListCapabilitiesRequest) (*documents.ListCapabilitiesResponse, error) {
	{
		if in.IgnoreInherited {
			return nil, status.Error(codes.Unimplemented, "TODO: ignore_inherited is not implemented yet, permissions are inherited by default")
		}

		if in.Account == "" {
			return nil, errutil.MissingArgument("account")
		}
	}

	acc, err := core.DecodePrincipal(in.Account)
	if err != nil {
		return nil, err
	}

	// TODO(burdiyan): implement pagination.
	resp := &documents.ListCapabilitiesResponse{}

	collectCaps := func(c cid.Cid, cpb *blob.Capability) error {
		pb, err := capToProto(c, cpb)
		if err != nil {
			return err
		}
		resp.Capabilities = append(resp.Capabilities, pb)
		return nil
	}

	ctx = srv.blobReadContext(ctx)
	if in.Path == "*" {
		// Site-wide listing: return all capabilities for this account across all document paths.
		accountIRI, err := makeIRI(acc, "")
		if err != nil {
			return nil, err
		}
		if err := srv.idx.WalkAllAccountCapabilities(ctx, accountIRI, acc, collectCaps); err != nil {
			return nil, err
		}
	} else {
		iri, err := makeIRI(acc, in.Path)
		if err != nil {
			return nil, err
		}
		if err := srv.idx.WalkCapabilities(ctx, iri, acc, collectCaps); err != nil {
			return nil, err
		}
	}

	// Accounts that joined through an invite link are writers of the whole
	// space, so they're listed for every path, like inherited capabilities.
	if err := srv.idx.WalkInviteGrants(ctx, acc, func(c cid.Cid, grant *blob.InviteGrant) error {
		pb, err := grantToProto(c, grant)
		if err != nil {
			return err
		}

		resp.Capabilities = append(resp.Capabilities, pb)

		return nil
	}); err != nil {
		return nil, err
	}

	sortCapabilities(resp.Capabilities)

	return resp, nil
}

// ListCapabilitiesForDelegate implements Access Control API.
func (srv *Server) ListCapabilitiesForDelegate(ctx context.Context, in *documents.ListCapabilitiesForDelegateRequest) (*documents.ListCapabilitiesResponse, error) {
	if in.Delegate == "" {
		return nil, errutil.MissingArgument("delegate")
	}

	del, err := core.DecodePrincipal(in.Delegate)
	if err != nil {
		return nil, err
	}

	// TODO: implement pagination.
	resp := &documents.ListCapabilitiesResponse{}

	if err := srv.idx.WalkCapabilitiesForDelegate(srv.blobReadContext(ctx), del, func(c cid.Cid, cpb *blob.Capability) error {
		pb, err := capToProto(c, cpb)
		if err != nil {
			return err
		}

		resp.Capabilities = append(resp.Capabilities, pb)

		return nil
	}); err != nil {
		return nil, err
	}

	if err := srv.idx.WalkInviteGrantsForDelegate(ctx, del, func(c cid.Cid, grant *blob.InviteGrant) error {
		pb, err := grantToProto(c, grant)
		if err != nil {
			return err
		}

		resp.Capabilities = append(resp.Capabilities, pb)

		return nil
	}); err != nil {
		return nil, err
	}

	sortCapabilities(resp.Capabilities)

	return resp, nil
}

// sortCapabilities keeps a listing oldest first after grants join it.
func sortCapabilities(caps []*documents.Capability) {
	slices.SortStableFunc(caps, func(a, b *documents.Capability) int {
		return a.CreateTime.AsTime().Compare(b.CreateTime.AsTime())
	})
}

// grantToProto shows an InviteGrant as what it is to the space: a writer
// capability for the whole space, issued by the space.
func grantToProto(c cid.Cid, grant *blob.InviteGrant) (*documents.Capability, error) {
	role, ok := roleToProto[grant.Role]
	if !ok {
		return nil, fmt.Errorf("unknown role '%s'", grant.Role)
	}

	return &documents.Capability{
		Id:         c.String(),
		Issuer:     grant.Space.String(),
		Delegate:   grant.Delegate.String(),
		Account:    grant.Space.String(),
		Role:       documents.Role(role),
		CreateTime: timestamppb.New(grant.Ts),
	}, nil
}

func capToProto(c cid.Cid, cpb *blob.Capability) (*documents.Capability, error) {
	role, ok := roleToProto[cpb.Role]
	if !ok {
		return nil, fmt.Errorf("unknown role '%s'", cpb.Role)
	}

	pb := &documents.Capability{
		Id:         c.String(),
		Issuer:     cpb.Signer.String(),
		Delegate:   cpb.Delegate.String(),
		Account:    cpb.Space().String(),
		Path:       cpb.Path,
		Role:       documents.Role(role),
		IsExact:    false,
		CreateTime: timestamppb.New(cpb.Ts),
		Label:      cpb.Label,
	}

	return pb, nil
}
