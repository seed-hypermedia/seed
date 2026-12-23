package daemon

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"testing"
	"time"

	"seed/backend/api/apitest"
	"seed/backend/blob"
	"seed/backend/core/coretest"
	daemon "seed/backend/genproto/daemon/v1alpha"
	documents "seed/backend/genproto/documents/v3alpha"
	entities "seed/backend/genproto/entities/v1alpha"
	"seed/backend/hmnet"
	"seed/backend/util/cclock"
	"seed/backend/util/must"

	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// newInviteFront stands in for what serves a site's hostname: the web app's
// invite routes, which call the site's daemon, and a proxy to that daemon's
// HTTP server for the rest.
func newInviteFront(t *testing.T, site *App) string {
	t.Helper()

	backend := must.Do2(url.Parse(fmt.Sprintf("http://127.0.0.1:%d", site.HTTPListener.Addr().(*net.TCPAddr).Port)))
	mux := http.NewServeMux()

	type invite struct {
		ID            string     `json:"id,omitempty"`
		Statement     []byte     `json:"statement,omitempty"`
		EncryptedKey  []byte     `json:"encryptedKey,omitempty"`
		ExpireSeconds int64      `json:"expireSeconds,omitempty"`
		ExpireTime    *time.Time `json:"expireTime,omitempty"`
	}

	fail := func(w http.ResponseWriter, err error) {
		code := http.StatusBadRequest
		if status.Code(err) == codes.NotFound {
			code = http.StatusNotFound
		}

		w.WriteHeader(code)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": status.Convert(err).Message()})
	}

	mux.HandleFunc("POST /hm/api/invites", func(w http.ResponseWriter, r *http.Request) {
		var in invite

		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}

		out, err := site.RPC.Daemon.StoreInvite(r.Context(), &daemon.StoreInviteRequest{
			Statement: in.Statement, EncryptedKey: in.EncryptedKey, ExpireSeconds: in.ExpireSeconds,
		})
		if err != nil {
			fail(w, err)
			return
		}

		expire := out.ExpireTime.AsTime()
		_ = json.NewEncoder(w).Encode(invite{ID: out.Id, ExpireTime: &expire})
	})

	mux.HandleFunc("GET /hm/api/invites/{id}", func(w http.ResponseWriter, r *http.Request) {
		out, err := site.RPC.Daemon.GetInvite(r.Context(), &daemon.GetInviteRequest{Id: r.PathValue("id")})
		if err != nil {
			fail(w, err)
			return
		}

		_ = json.NewEncoder(w).Encode(map[string]string{"space": out.Space})
	})

	mux.HandleFunc("POST /hm/api/invites/{id}/redeem", func(w http.ResponseWriter, r *http.Request) {
		out, err := site.RPC.Daemon.RedeemInvite(r.Context(), &daemon.RedeemInviteRequest{Id: r.PathValue("id")})
		if err != nil {
			fail(w, err)
			return
		}

		_ = json.NewEncoder(w).Encode(invite{Statement: out.Statement, EncryptedKey: out.EncryptedKey})
	})

	mux.Handle("/", httputil.NewSingleHostReverseProxy(backend))

	front := httptest.NewServer(mux)
	t.Cleanup(front.Close)

	return front.URL
}

// An owner invites somebody whose account they don't know, by a link. The
// owner is offline when the link is opened: the space's server and the link
// are enough for the invitee to become a member, read the space and write to
// it. The link works once.
func TestPrivateSpaceInviteLink(t *testing.T) {
	ctx := t.Context()
	cfg := makeTestConfig(t)
	cfg.Base.ServerMode = true
	site := makeTestApp(t, "carol", cfg, false)
	siteURL := newInviteFront(t, site)

	owner := coretest.NewTester("alice").Account
	space := owner.Principal()
	member := coretest.NewTester("bob").Account.Principal()

	var (
		doc  *documents.Document
		link string
	)

	// The owner's daemon shuts down with the subtest.
	t.Run("owner publishes the space and makes a link", func(t *testing.T) {
		ctx := t.Context()
		alice := makeTestApp(t, "alice", makeTestConfig(t), true)
		clock := cclock.New()
		profile := must.Do2(blob.NewProfile(owner, "Alice", "", "", blob.ProfileSettings{Private: true, SiteURL: siteURL}, clock.MustNow()))
		require.NoError(t, alice.Index.PlaceLocal(ctx, profile))

		var err error

		doc, err = createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
			SigningKeyName: "main", Account: space.String(), Path: "/notes",
			Changes: []*documents.DocumentChange{{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Members only"},
			}}},
		})
		require.NoError(t, err)

		require.NoError(t, site.Net.ForceConnect(ctx, alice.Net.AddrInfo()))
		pushResources(t, alice, &documents.PushResourcesToPeerRequest{
			Addrs:     hmnet.AddrInfoToStrings(site.Net.AddrInfo()),
			Resources: []string{"hm://" + space.String()},
			Recursive: true,
		})

		// No server URL in the request: the link goes to the space's own server.
		invite, err := alice.RPC.Daemon.CreateInvite(ctx, &daemon.CreateInviteRequest{SigningKeyName: "main"})
		require.NoError(t, err)
		link = invite.Url
	})

	if t.Failed() || doc == nil || link == "" {
		return
	}

	require.Contains(t, link, siteURL+"/hm/invite/")
	require.False(t, must.Do2(site.Index.IsPrivateMember(ctx, space, member)))

	// The invitee's node has never heard of the space or its server.
	desktop := makeTestApp(t, "bob", makeTestConfig(t), true)
	joined, err := desktop.RPC.Daemon.AcceptInvite(ctx, &daemon.AcceptInviteRequest{Url: link, SigningKeyName: "main"})
	require.NoError(t, err)
	require.Equal(t, space.String(), joined.Space)
	require.True(t, joined.SignedIn)
	require.True(t, must.Do2(site.Index.IsPrivateMember(ctx, space, member)))
	require.True(t, must.Do2(site.Index.Has(ctx, must.Do2(cid.Decode(joined.Grant)))))

	// The link is used up for everybody else.
	resp, err := http.Post(siteURL+"/hm/api/invites/"+must.Do2(inviteIDOf(link))+"/redeem", "application/json", nil)
	require.NoError(t, err)
	require.NoError(t, resp.Body.Close())
	require.Equal(t, http.StatusNotFound, resp.StatusCode)

	// The member reads the private space from the server.
	req := &entities.DiscoverEntityRequest{Id: "hm://" + doc.Account + doc.Path + "/**", Version: doc.Version, Refresh: true}
	require.Eventually(t, func() bool {
		resp, err := desktop.RPC.Entities.DiscoverEntity(ctx, req)
		req.Refresh = false
		return err == nil && resp.Version == doc.Version
	}, 8*time.Second, 100*time.Millisecond)
	got, err := desktop.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{Account: doc.Account, Path: doc.Path})
	require.NoError(t, err)
	require.Equal(t, doc.Version, got.Version)

	// And writes to it. The server takes the change, which it only does from
	// a writer of the space.
	edited, err := createTestDocumentChange(ctx, t, desktop, &apitest.DocumentChangeRequest{
		SigningKeyName: "main", Account: space.String(), Path: "/notes", BaseVersion: doc.Version,
		Changes: []*documents.DocumentChange{{Op: &documents.DocumentChange_SetMetadata_{
			SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Members only, edited by a new member"},
		}}},
	})
	require.NoError(t, err)
	require.NotEqual(t, doc.Version, edited.Version)

	pushResources(t, desktop, &documents.PushResourcesToPeerRequest{
		Addrs:     hmnet.AddrInfoToStrings(site.Net.AddrInfo()),
		Resources: []string{"hm://" + doc.Account + doc.Path},
	})

	memberCtx := blob.WithAuthenticatedCaller(ctx, member)
	require.Eventually(t, func() bool {
		onSite, err := site.RPC.DocumentsV3.GetDocument(memberCtx, &documents.GetDocumentRequest{Account: doc.Account, Path: doc.Path})
		return err == nil && onSite.Version == edited.Version
	}, 8*time.Second, 100*time.Millisecond)

	// Nobody else reads it there.
	_, err = site.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{Account: doc.Account, Path: doc.Path})
	require.Equal(t, codes.PermissionDenied, status.Code(err))
}

func inviteIDOf(link string) (string, error) {
	_, id, _, err := blob.ParseInviteURL(link)
	return id, err
}
