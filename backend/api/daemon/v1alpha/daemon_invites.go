package daemon

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"

	"seed/backend/blob"
	"seed/backend/core"
	daemon "seed/backend/genproto/daemon/v1alpha"
	"seed/backend/util/cclock"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"go.uber.org/zap"
	"google.golang.org/grpc/codes"
	status "google.golang.org/grpc/status"
	timestamppb "google.golang.org/protobuf/types/known/timestamppb"
)

// Invite links, as the two sides of them this daemon can be.
//
// A local daemon makes links for its spaces (CreateInvite) and takes links
// for its accounts (AcceptInvite). It talks to the space's server over the
// site's HTTP routes, the same ones a browser uses, because an account that
// isn't a member yet can't push anything into a private space peer to peer.
//
// A site's daemon keeps the invites (StoreInvite, GetInvite, RedeemInvite) for
// the web server in front of it, which decides whose invites the site takes.

// inviteHTTP talks to sites about invites.
var inviteHTTP = &http.Client{Timeout: 20 * time.Second}

// inviteUploadAttempts is how many times AcceptInvite tries to give a signed
// grant to the server before it leaves the rest to another call.
const inviteUploadAttempts = 3

// inviteUploadBackoff is the wait before the second attempt. Later attempts
// wait in proportion. A variable so tests don't wait.
var inviteUploadBackoff = time.Second

// What the site's invite routes take and return. Byte fields travel as
// standard base64, as encoding/json writes them.
type (
	storeInviteBody struct {
		Statement     []byte `json:"statement"`
		EncryptedKey  []byte `json:"encryptedKey"`
		ExpireSeconds int64  `json:"expireSeconds,omitempty"`
	}

	storeInviteResult struct {
		ID         string    `json:"id"`
		ExpireTime time.Time `json:"expireTime"`
	}

	redeemInviteResult struct {
		Statement    []byte `json:"statement"`
		EncryptedKey []byte `json:"encryptedKey"`
	}

	lookupInviteResult struct {
		Space string `json:"space"`
	}
)

// CreateInvite implements the corresponding gRPC method.
func (srv *Server) CreateInvite(ctx context.Context, in *daemon.CreateInviteRequest) (*daemon.Invite, error) {
	if srv.serverMode {
		return nil, status.Error(codes.PermissionDenied, "creating an invite link requires a local daemon")
	}

	if in.SigningKeyName == "" {
		return nil, status.Error(codes.InvalidArgument, "signing key name is required")
	}

	if in.ExpireSeconds < 0 {
		return nil, status.Error(codes.InvalidArgument, "expire_seconds can't be negative")
	}

	space, err := srv.store.KeyStore().GetKey(ctx, in.SigningKeyName)
	if err != nil {
		return nil, status.Errorf(codes.NotFound, "key %s: %v", in.SigningKeyName, err)
	}

	site := in.SiteUrl
	if site == "" {
		if site, err = srv.index.GetSiteURL(ctx, space.Principal()); err != nil {
			return nil, err
		}

		if site == "" {
			return nil, status.Error(codes.FailedPrecondition, "the space has no server to keep the invite: publish it to a server first")
		}
	}

	if site, err = blob.ParseSiteURL(site); err != nil {
		return nil, status.Error(codes.InvalidArgument, "expected an HTTP or HTTPS server URL without credentials, query or fragment")
	}

	secret, inviteKey, err := blob.NewInviteKey()
	if err != nil {
		return nil, err
	}

	st, err := blob.NewInviteStatement(space, inviteKey.Principal())
	if err != nil {
		return nil, err
	}

	linkKey := make([]byte, blob.InviteLinkKeySize)
	if _, err := rand.Read(linkKey); err != nil {
		return nil, err
	}

	body := storeInviteBody{ExpireSeconds: in.ExpireSeconds}
	if body.Statement, err = st.Encode(); err != nil {
		return nil, err
	}

	if body.EncryptedKey, err = blob.SealInviteKey(linkKey, secret); err != nil {
		return nil, err
	}

	var stored storeInviteResult

	if err := inviteRequest(ctx, site+"/hm/api/invites", body, &stored); err != nil {
		return nil, err
	}

	// The link is only good if the server filed the invite where the invitee
	// will look for it.
	if stored.ID != blob.InviteID(inviteKey.Principal()) {
		return nil, status.Error(codes.Unavailable, "the server answered with another invite's ID")
	}

	return &daemon.Invite{
		Url:        blob.InviteURL(site, stored.ID, linkKey),
		Id:         stored.ID,
		ExpireTime: timestamppb.New(stored.ExpireTime),
	}, nil
}

// AcceptInvite implements the corresponding gRPC method.
func (srv *Server) AcceptInvite(ctx context.Context, in *daemon.AcceptInviteRequest) (*daemon.AcceptInviteResponse, error) {
	if srv.serverMode {
		return nil, status.Error(codes.PermissionDenied, "taking an invite link requires a local daemon")
	}

	if in.SigningKeyName == "" {
		return nil, status.Error(codes.InvalidArgument, "signing key name is required")
	}

	site, id, linkKey, err := blob.ParseInviteURL(in.Url)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, err.Error())
	}

	account, err := srv.store.KeyStore().GetKey(ctx, in.SigningKeyName)
	if err != nil {
		return nil, status.Errorf(codes.NotFound, "key %s: %v", in.SigningKeyName, err)
	}

	// A link is redeemed once. If an earlier call got that far but couldn't
	// give the grant to the server, the grant is here, and this call finishes
	// the job instead of finding the link used up.
	grant, space, err := srv.inviteGrantFor(ctx, account.Principal(), id)
	if err != nil {
		return nil, err
	}

	if grant == nil {
		if grant, space, err = srv.redeemInvite(ctx, site, id, linkKey, account); err != nil {
			return nil, err
		}
	}

	if err := uploadInviteGrant(ctx, site, space, grant); err != nil {
		return nil, status.Errorf(codes.Unavailable, "the grant is signed and saved, but the server didn't take it: %v. Call AcceptInvite again with the same link to retry", err)
	}

	// The server now knows the account as a member. Introducing the account
	// lets this node fetch a private space from it. Failing here doesn't undo
	// the join, and the app can introduce the account again.
	signedIn := false

	if srv.sync != nil {
		if err := srv.sync.AuthenticateToSite(ctx, account.Principal(), site); err != nil {
			srv.log.Warn("InviteSiteSignInFailed", zap.String("site", site), zap.Error(err))
		} else {
			signedIn = true
		}
	}

	return &daemon.AcceptInviteResponse{
		Space:    space.String(),
		Grant:    grant.Cid().String(),
		SignedIn: signedIn,
	}, nil
}

// inviteGrantFor finds the grant this node already holds for an account from
// the invite with the given ID, if any.
func (srv *Server) inviteGrantFor(ctx context.Context, account core.Principal, id string) (blocks.Block, core.Principal, error) {
	var (
		found cid.Cid
		space core.Principal
	)

	if err := srv.index.WalkInviteGrantsForDelegate(ctx, account, func(c cid.Cid, g *blob.InviteGrant) error {
		if blob.InviteID(g.InviteKey) == id {
			found, space = c, g.Space
		}

		return nil
	}); err != nil {
		return nil, nil, err
	}

	if !found.Defined() {
		return nil, nil, nil
	}

	blk, err := srv.index.Get(ctx, found)
	return blk, space, err
}

// redeemInvite takes the invite off the server, signs the grant for the
// account, and saves it on this node.
func (srv *Server) redeemInvite(ctx context.Context, site, id string, linkKey []byte, account *core.KeyPair) (blocks.Block, core.Principal, error) {
	const used = "this invite link was already used, or it expired"

	// Looking first costs the link nothing. Redeeming uses it up, so what
	// can be refused is refused here.
	var waiting lookupInviteResult

	if err := inviteHTTPRequest(ctx, http.MethodGet, site+"/hm/api/invites/"+id, "", nil, &waiting); err != nil {
		if status.Code(err) == codes.NotFound {
			return nil, nil, status.Error(codes.NotFound, used)
		}

		return nil, nil, err
	}

	space, err := core.DecodePrincipal(waiting.Space)
	if err != nil {
		return nil, nil, status.Errorf(codes.DataLoss, "the server named a bad space: %v", err)
	}

	if space.Equal(account.Principal()) {
		return nil, nil, status.Error(codes.FailedPrecondition, "this account owns the space. The link still works for somebody else")
	}

	var stored redeemInviteResult

	if err := inviteRequest(ctx, site+"/hm/api/invites/"+id+"/redeem", struct{}{}, &stored); err != nil {
		if status.Code(err) == codes.NotFound {
			return nil, nil, status.Error(codes.NotFound, used)
		}

		return nil, nil, err
	}

	// From here on the link is used up, whatever happens.
	st, err := blob.DecodeInviteStatement(stored.Statement)
	if err != nil {
		return nil, nil, status.Errorf(codes.DataLoss, "the server returned a bad invite: %v", err)
	}

	if blob.InviteID(st.InviteKey) != id {
		return nil, nil, status.Error(codes.DataLoss, "the server returned another invite")
	}

	inviteKey, err := blob.OpenInviteKey(linkKey, stored.EncryptedKey)
	if err != nil {
		return nil, nil, status.Errorf(codes.DataLoss, "%v", err)
	}

	// The server said which space before the link was used. The signed
	// statement is what counts, and it must say the same.
	if !st.Space.Equal(space) {
		return nil, nil, status.Error(codes.DataLoss, "the server returned an invite for another space")
	}

	grant, err := blob.NewInviteGrant(account, inviteKey, st, account.Principal(), cclock.New().MustNow())
	if err != nil {
		return nil, nil, status.Errorf(codes.DataLoss, "%v", err)
	}

	if err := srv.index.PlaceLocal(ctx, grant); err != nil {
		return nil, nil, err
	}

	return grant, st.Space, nil
}

// uploadInviteGrant gives a grant to the space's server through the site's
// blob upload, into the area the grant applies in.
func uploadInviteGrant(ctx context.Context, site string, space core.Principal, grant blocks.Block) error {
	q := url.Values{"space": {space.String()}, "area": {string(blob.AreaDefault)}}
	target := site + "/ipfs/" + grant.Cid().String() + "?" + q.Encode()

	var err error

	for attempt := range inviteUploadAttempts {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(attempt) * inviteUploadBackoff):
			}
		}

		if err = postInviteBytes(ctx, target, "application/octet-stream", grant.RawData(), nil); err == nil {
			return nil
		}
	}

	return err
}

// inviteRequest posts JSON to a site's invite route and reads JSON back.
func inviteRequest(ctx context.Context, target string, in, out any) error {
	body, err := json.Marshal(in)
	if err != nil {
		return err
	}

	return postInviteBytes(ctx, target, "application/json", body, out)
}

// postInviteBytes posts to a site.
func postInviteBytes(ctx context.Context, target, contentType string, body []byte, out any) error {
	return inviteHTTPRequest(ctx, http.MethodPost, target, contentType, body, out)
}

// inviteHTTPRequest asks a site. A failure comes back as a gRPC status that
// matches the HTTP one, with the site's own message when it gave one.
func inviteHTTPRequest(ctx context.Context, method, target, contentType string, body []byte, out any) error {
	req, err := http.NewRequestWithContext(ctx, method, target, bytes.NewReader(body))
	if err != nil {
		return status.Error(codes.InvalidArgument, err.Error())
	}

	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}

	resp, err := inviteHTTP.Do(req)
	if err != nil {
		return status.Errorf(codes.Unavailable, "can't reach the server: %v", err)
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return status.Errorf(codes.Unavailable, "can't read the server's answer: %v", err)
	}

	if resp.StatusCode != http.StatusOK {
		var failure struct {
			Error string `json:"error"`
		}

		msg := string(bytes.TrimSpace(data))
		if json.Unmarshal(data, &failure) == nil && failure.Error != "" {
			msg = failure.Error
		}

		return status.Errorf(inviteHTTPCode(resp.StatusCode), "the server answered %d: %s", resp.StatusCode, msg)
	}

	if out == nil {
		return nil
	}

	if err := json.Unmarshal(data, out); err != nil {
		return status.Errorf(codes.Unavailable, "can't read the server's answer: %v", err)
	}

	return nil
}

func inviteHTTPCode(httpStatus int) codes.Code {
	switch httpStatus {
	case http.StatusBadRequest:
		return codes.InvalidArgument
	case http.StatusForbidden:
		return codes.PermissionDenied
	case http.StatusNotFound:
		return codes.NotFound
	case http.StatusConflict:
		return codes.AlreadyExists
	case http.StatusTooManyRequests:
		return codes.ResourceExhausted
	default:
		return codes.Unavailable
	}
}

// StoreInvite implements the corresponding gRPC method.
func (srv *Server) StoreInvite(ctx context.Context, in *daemon.StoreInviteRequest) (*daemon.StoreInviteResponse, error) {
	if in.ExpireSeconds < 0 {
		return nil, status.Error(codes.InvalidArgument, "expire_seconds can't be negative")
	}

	// Bounded before it becomes a duration, which a large number of seconds overflows.
	ttl := blob.InviteMaxTTL
	if in.ExpireSeconds < int64(blob.InviteMaxTTL/time.Second) {
		ttl = time.Duration(in.ExpireSeconds) * time.Second
	}

	id, expire, err := srv.index.StoreInvite(ctx, blob.StoredInvite{Statement: in.Statement, EncryptedKey: in.EncryptedKey}, ttl)
	switch {
	case errors.Is(err, blob.ErrBadInvite):
		return nil, status.Error(codes.InvalidArgument, err.Error())
	case errors.Is(err, blob.ErrInviteExists):
		return nil, status.Error(codes.AlreadyExists, err.Error())
	case errors.Is(err, blob.ErrTooManyInvites):
		return nil, status.Error(codes.ResourceExhausted, err.Error())
	case err != nil:
		return nil, fmt.Errorf("failed to store invite: %w", err)
	}

	return &daemon.StoreInviteResponse{Id: id, ExpireTime: timestamppb.New(expire)}, nil
}

// GetInvite implements the corresponding gRPC method.
func (srv *Server) GetInvite(ctx context.Context, in *daemon.GetInviteRequest) (*daemon.GetInviteResponse, error) {
	info, err := srv.index.LookupInvite(ctx, in.Id)
	if errors.Is(err, blob.ErrInviteNotFound) {
		return nil, status.Error(codes.NotFound, err.Error())
	}

	if err != nil {
		return nil, fmt.Errorf("failed to look up invite: %w", err)
	}

	return &daemon.GetInviteResponse{Space: info.Space.String(), ExpireTime: timestamppb.New(info.ExpireTime)}, nil
}

// RedeemInvite implements the corresponding gRPC method.
func (srv *Server) RedeemInvite(ctx context.Context, in *daemon.RedeemInviteRequest) (*daemon.RedeemInviteResponse, error) {
	inv, err := srv.index.RedeemInvite(ctx, in.Id)
	if errors.Is(err, blob.ErrInviteNotFound) {
		return nil, status.Error(codes.NotFound, err.Error())
	}

	if err != nil {
		return nil, fmt.Errorf("failed to redeem invite: %w", err)
	}

	return &daemon.RedeemInviteResponse{Statement: inv.Statement, EncryptedKey: inv.EncryptedKey}, nil
}
