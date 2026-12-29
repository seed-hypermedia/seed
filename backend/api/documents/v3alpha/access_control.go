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

	return resp, nil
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

// CheckBlobReaders implements Access Control API.
func (srv *Server) CheckBlobReaders(ctx context.Context, in *documents.CheckBlobReadersRequest) (*documents.CheckBlobReadersResponse, error) {
	if in.Cid == "" {
		return nil, errutil.MissingArgument("cid")
	}

	c, err := cid.Decode(in.Cid)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to parse '%s' as CID: %v", in.Cid, err)
	}

	accounts := make([]core.Principal, len(in.Accounts))
	for i, a := range in.Accounts {
		accounts[i], err = core.DecodePrincipal(a)
		if err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "failed to parse account '%s': %v", a, err)
		}
	}

	open, readers, err := srv.idx.BlobReaders(ctx, c, accounts, srv.cfg.ServerMode)
	if err != nil {
		return nil, err
	}

	resp := &documents.CheckBlobReadersResponse{Open: open}
	for i, ok := range readers {
		if ok {
			resp.Readers = append(resp.Readers, in.Accounts[i])
		}
	}

	return resp, nil
}

// CheckPrivateAccess implements Access Control API.
func (srv *Server) CheckPrivateAccess(ctx context.Context, in *documents.CheckPrivateAccessRequest) (*documents.CheckPrivateAccessResponse, error) {
	if in.Account == "" {
		return nil, errutil.MissingArgument("account")
	}

	space, err := core.DecodePrincipal(in.Account)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to parse account '%s': %v", in.Account, err)
	}

	if !srv.cfg.ServerMode {
		return &documents.CheckPrivateAccessResponse{Allowed: true}, nil
	}

	nodes, _ := blob.CallerNodes(ctx)
	if len(nodes) == 0 {
		return &documents.CheckPrivateAccessResponse{}, nil
	}

	allowed, err := srv.idx.CanRead(ctx, blob.Area{Space: space, Kind: blob.AreaPrivate}, nodes...)
	if err != nil {
		return nil, err
	}

	return &documents.CheckPrivateAccessResponse{Allowed: allowed}, nil
}
