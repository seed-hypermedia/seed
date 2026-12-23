package daemon

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"seed/backend/blob"
	"seed/backend/core"
	"seed/backend/core/coretest"
	daemon "seed/backend/genproto/daemon/v1alpha"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// inviteSite stands in for a site: the web app's invite routes in front of a
// daemon's StoreInvite, GetInvite and RedeemInvite, and the daemon's blob upload.
type inviteSite struct {
	*httptest.Server
	daemon *Server

	redeems    atomic.Int32
	failUpload atomic.Bool
	uploads    atomic.Int32
}

func newInviteSite(t *testing.T) *inviteSite {
	t.Helper()

	site := &inviteSite{daemon: newTestServer(t, "carol")}
	mux := http.NewServeMux()

	fail := func(w http.ResponseWriter, err error) {
		code := http.StatusInternalServerError
		switch status.Code(err) {
		case codes.InvalidArgument:
			code = http.StatusBadRequest
		case codes.NotFound:
			code = http.StatusNotFound
		case codes.AlreadyExists:
			code = http.StatusConflict
		case codes.ResourceExhausted:
			code = http.StatusTooManyRequests
		}

		w.WriteHeader(code)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": status.Convert(err).Message()})
	}

	mux.HandleFunc("POST /hm/api/invites", func(w http.ResponseWriter, r *http.Request) {
		var in storeInviteBody

		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}

		out, err := site.daemon.StoreInvite(r.Context(), &daemon.StoreInviteRequest{
			Statement: in.Statement, EncryptedKey: in.EncryptedKey, ExpireSeconds: in.ExpireSeconds,
		})
		if err != nil {
			fail(w, err)
			return
		}

		_ = json.NewEncoder(w).Encode(storeInviteResult{ID: out.Id, ExpireTime: out.ExpireTime.AsTime()})
	})

	mux.HandleFunc("GET /hm/api/invites/{id}", func(w http.ResponseWriter, r *http.Request) {
		out, err := site.daemon.GetInvite(r.Context(), &daemon.GetInviteRequest{Id: r.PathValue("id")})
		if err != nil {
			fail(w, err)
			return
		}

		_ = json.NewEncoder(w).Encode(lookupInviteResult{Space: out.Space})
	})

	mux.HandleFunc("POST /hm/api/invites/{id}/redeem", func(w http.ResponseWriter, r *http.Request) {
		site.redeems.Add(1)

		out, err := site.daemon.RedeemInvite(r.Context(), &daemon.RedeemInviteRequest{Id: r.PathValue("id")})
		if err != nil {
			fail(w, err)
			return
		}

		_ = json.NewEncoder(w).Encode(redeemInviteResult{Statement: out.Statement, EncryptedKey: out.EncryptedKey})
	})

	mux.HandleFunc("POST /ipfs/{cid}", func(w http.ResponseWriter, r *http.Request) {
		if site.failUpload.Load() {
			http.Error(w, "down for a moment", http.StatusBadGateway)
			return
		}

		c, err := cid.Decode(r.PathValue("cid"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}

		space, err := core.DecodePrincipal(r.URL.Query().Get("space"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}

		area, err := blob.NewArea(space, r.URL.Query().Get("area"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}

		data, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}

		blk, err := blocks.NewBlockWithCid(data, c)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}

		if err := site.daemon.index.Place(r.Context(), blob.Send{Area: area, Origin: blob.OriginReceived}, []blocks.Block{blk}); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}

		site.uploads.Add(1)
	})

	site.Server = httptest.NewServer(mux)
	t.Cleanup(site.Close)

	return site
}

func registerTestKey(t *testing.T, srv *Server, name string) *core.KeyPair {
	t.Helper()

	kp := coretest.NewTester(name).Account
	require.NoError(t, srv.store.KeyStore().StoreKey(t.Context(), "main", kp))

	return kp
}

// The owner makes a link, the server keeps what it can't read, and the first
// account to take the link becomes a writer and a member on its own node and
// on the server. The link works once.
func TestInviteLinkJoinsSpace(t *testing.T) {
	ctx := t.Context()
	site := newInviteSite(t)

	owner := newTestServer(t, "alice")
	space := registerTestKey(t, owner, "alice").Principal()

	invite, err := owner.CreateInvite(ctx, &daemon.CreateInviteRequest{SigningKeyName: "main", SiteUrl: site.URL, ExpireSeconds: 3600})
	require.NoError(t, err)
	require.True(t, strings.HasPrefix(invite.Url, site.URL+"/hm/invite/"+invite.Id+"#"), invite.Url)
	require.WithinDuration(t, time.Now().Add(time.Hour), invite.ExpireTime.AsTime(), 5*time.Second)

	// The link's key never reaches the server.
	_, _, linkKey, err := blob.ParseInviteURL(invite.Url)
	require.NoError(t, err)

	var stored struct{ Statement, EncryptedKey []byte }

	require.NoError(t, site.daemon.store.DB().WithTx(ctx, func(conn *sqlite.Conn) error {
		return sqlitex.Exec(conn, "SELECT statement, encrypted_key FROM invites", func(stmt *sqlite.Stmt) error {
			stored.Statement, stored.EncryptedKey = stmt.ColumnBytes(0), stmt.ColumnBytes(1)
			return nil
		})
	}))
	require.NotEmpty(t, stored.EncryptedKey)
	require.NotContains(t, string(stored.Statement)+string(stored.EncryptedKey), string(linkKey))

	invitee := newTestServer(t, "bob")
	member := registerTestKey(t, invitee, "bob").Principal()

	require.False(t, mustMember(t, site.daemon, space, member))

	joined, err := invitee.AcceptInvite(ctx, &daemon.AcceptInviteRequest{Url: invite.Url, SigningKeyName: "main"})
	require.NoError(t, err)
	require.Equal(t, space.String(), joined.Space)
	require.False(t, joined.SignedIn, "this test server has no network to sign in with")

	for name, node := range map[string]*Server{"invitee": invitee, "site": site.daemon} {
		require.True(t, mustMember(t, node, space, member), name)
	}

	// Somebody else who gets the link finds it used.
	other := newTestServer(t, "david")
	registerTestKey(t, other, "david")
	_, err = other.AcceptInvite(ctx, &daemon.AcceptInviteRequest{Url: invite.Url, SigningKeyName: "main"})
	require.Equal(t, codes.NotFound, status.Code(err), "%v", err)

	// The member can open the link again, and nothing changes.
	redeems, uploads := site.redeems.Load(), site.uploads.Load()
	again, err := invitee.AcceptInvite(ctx, &daemon.AcceptInviteRequest{Url: invite.Url, SigningKeyName: "main"})
	require.NoError(t, err)
	require.Equal(t, joined.Grant, again.Grant)
	require.Equal(t, redeems, site.redeems.Load(), "it didn't try to redeem a used link")
	require.Equal(t, uploads+1, site.uploads.Load())
}

// The link is used up when it's redeemed. If the server then doesn't take the
// grant, the grant waits on the invitee's node and the same link finishes the
// join later.
func TestInviteLinkFinishesAfterFailedUpload(t *testing.T) {
	old := inviteUploadBackoff
	inviteUploadBackoff = time.Millisecond
	t.Cleanup(func() { inviteUploadBackoff = old })

	ctx := t.Context()
	site := newInviteSite(t)

	owner := newTestServer(t, "alice")
	space := registerTestKey(t, owner, "alice").Principal()
	invite, err := owner.CreateInvite(ctx, &daemon.CreateInviteRequest{SigningKeyName: "main", SiteUrl: site.URL})
	require.NoError(t, err)

	invitee := newTestServer(t, "bob")
	member := registerTestKey(t, invitee, "bob").Principal()

	site.failUpload.Store(true)
	_, err = invitee.AcceptInvite(ctx, &daemon.AcceptInviteRequest{Url: invite.Url, SigningKeyName: "main"})
	require.Equal(t, codes.Unavailable, status.Code(err), "%v", err)
	require.True(t, mustMember(t, invitee, space, member))
	require.False(t, mustMember(t, site.daemon, space, member))

	site.failUpload.Store(false)
	_, err = invitee.AcceptInvite(ctx, &daemon.AcceptInviteRequest{Url: invite.Url, SigningKeyName: "main"})
	require.NoError(t, err)
	require.True(t, mustMember(t, site.daemon, space, member))
	require.Equal(t, int32(1), site.redeems.Load())
}

func TestInviteRequestsAreChecked(t *testing.T) {
	ctx := t.Context()
	site := newInviteSite(t)
	srv := newTestServer(t, "alice")
	space := registerTestKey(t, srv, "alice").Principal()

	_, err := srv.CreateInvite(ctx, &daemon.CreateInviteRequest{SiteUrl: site.URL})
	require.Equal(t, codes.InvalidArgument, status.Code(err))

	_, err = srv.CreateInvite(ctx, &daemon.CreateInviteRequest{SigningKeyName: "nobody", SiteUrl: site.URL})
	require.Equal(t, codes.NotFound, status.Code(err))

	_, err = srv.CreateInvite(ctx, &daemon.CreateInviteRequest{SigningKeyName: "main", SiteUrl: site.URL, ExpireSeconds: -1})
	require.Equal(t, codes.InvalidArgument, status.Code(err))

	_, err = srv.CreateInvite(ctx, &daemon.CreateInviteRequest{SigningKeyName: "main", SiteUrl: "ftp://example.com"})
	require.Equal(t, codes.InvalidArgument, status.Code(err))

	// A space nobody published has no server to keep an invite.
	_, err = srv.CreateInvite(ctx, &daemon.CreateInviteRequest{SigningKeyName: "main"})
	require.Equal(t, codes.FailedPrecondition, status.Code(err))

	_, err = srv.AcceptInvite(ctx, &daemon.AcceptInviteRequest{Url: site.URL + "/hm/invite/abc", SigningKeyName: "main"})
	require.Equal(t, codes.InvalidArgument, status.Code(err))

	invite, err := srv.CreateInvite(ctx, &daemon.CreateInviteRequest{SigningKeyName: "main", SiteUrl: site.URL})
	require.NoError(t, err)

	_, err = srv.AcceptInvite(ctx, &daemon.AcceptInviteRequest{Url: invite.Url})
	require.Equal(t, codes.InvalidArgument, status.Code(err))

	// An owner who opens their own link is told so before the link is used:
	// it still waits for the person it was made for.
	_, err = srv.AcceptInvite(ctx, &daemon.AcceptInviteRequest{Url: invite.Url, SigningKeyName: "main"})
	require.Equal(t, codes.FailedPrecondition, status.Code(err))
	require.Zero(t, site.redeems.Load())

	waiting, err := site.daemon.GetInvite(ctx, &daemon.GetInviteRequest{Id: invite.Id})
	require.NoError(t, err)
	require.Equal(t, space.String(), waiting.Space)
	require.Equal(t, invite.ExpireTime.AsTime().Unix(), waiting.ExpireTime.AsTime().Unix())

	// Redeemed, it's not found, like an ID nothing was ever stored under.
	_, err = site.daemon.RedeemInvite(ctx, &daemon.RedeemInviteRequest{Id: invite.Id})
	require.NoError(t, err)

	for _, id := range []string{invite.Id, "AAAAAAAAAAAAAAAAAAAAAA", "not an id"} {
		_, err = site.daemon.GetInvite(ctx, &daemon.GetInviteRequest{Id: id})
		require.Equal(t, codes.NotFound, status.Code(err), id)
	}

	// A site's own daemon holds no user keys, and makes and takes no links.
	site.daemon.serverMode = true
	_, err = site.daemon.CreateInvite(ctx, &daemon.CreateInviteRequest{SigningKeyName: "main", SiteUrl: site.URL})
	require.Equal(t, codes.PermissionDenied, status.Code(err))
	_, err = site.daemon.AcceptInvite(ctx, &daemon.AcceptInviteRequest{Url: invite.Url, SigningKeyName: "main"})
	require.Equal(t, codes.PermissionDenied, status.Code(err))

	_, err = site.daemon.StoreInvite(ctx, &daemon.StoreInviteRequest{Statement: []byte("junk"), EncryptedKey: make([]byte, 72)})
	require.Equal(t, codes.InvalidArgument, status.Code(err))

	_, err = site.daemon.StoreInvite(ctx, &daemon.StoreInviteRequest{ExpireSeconds: -5})
	require.Equal(t, codes.InvalidArgument, status.Code(err))
}

func mustMember(t *testing.T, srv *Server, space, account core.Principal) bool {
	t.Helper()

	ok, err := srv.index.IsPrivateMember(t.Context(), space, account)
	require.NoError(t, err)

	return ok
}
