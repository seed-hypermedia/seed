package daemon

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/core/coretest"
	"seed/backend/hmnet"
	"seed/backend/keyline"
	"seed/backend/storage"
	"seed/backend/util/cleanup"
	"seed/backend/util/colx"
	"strings"
	"testing"
	"time"

	"seed/backend/util/must"

	"github.com/ipfs/boxo/exchange/offline"
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/multiformats/go-multihash"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"golang.org/x/sync/errgroup"
	"google.golang.org/grpc"
	"google.golang.org/grpc/health"
	"google.golang.org/grpc/health/grpc_health_v1"
)

// TestSecurity_APIHost covers DNS rebinding through a loopback connection (#1259).
func TestSecurity_APIHost(t *testing.T) {
	t.Parallel()

	access, err := newAPIAccess(config.Base{})
	require.NoError(t, err)
	handler := access.middleware(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))

	for _, tt := range []struct {
		host  string
		local bool
	}{
		{"", false},
		{"localhost", true},
		{"LOCALHOST:58001", true},
		{"127.0.0.1", true},
		{"127.23.45.67:56001", true},
		{"[::1]", true},
		{"[0:0:0:0:0:0:0:1]:58001", true},
		{"[::ffff:127.0.0.1]:56001", true},
		{"[::ffff:7f17:2d43]", true},
		{"attacker.example:58001", false},
		{"localhost.attacker.example", false},
		{"app.localhost", false},
		{"192.168.1.2:58001", false},
		{"[::ffff:192.168.1.2]:58001", false},
		{"[2001:db8::1]", false},
		{"attacker.example@localhost", false},
		{"localhost/attacker.example", false},
		{"localhost?attacker.example", false},
		{"localhost#attacker.example", false},
		{"localhost:bad", false},
	} {
		for _, site := range []string{"", "none", "same-origin", "same-site", "cross-site"} {
			t.Run(tt.host+"/"+site, func(t *testing.T) {
				req := httptest.NewRequest(http.MethodGet, "/debug/metrics", nil)
				req.RemoteAddr = "127.0.0.1:12345"
				req.Host = tt.host
				if tt.host == "" {
					// HTTP/1.0 permits an absent Host at the HTTP parser.
					req.Proto = "HTTP/1.0"
					req.ProtoMinor = 0
				}
				req.Header.Set("Sec-Fetch-Site", site)
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)

				want := http.StatusForbidden
				if tt.local && (site == "" || site == "none" || site == "same-origin") {
					want = http.StatusNoContent
				}
				require.Equal(t, want, rec.Code)
			})
		}
	}
}

// TestSecurity_APIPeer preserves the peer-IP gate independently of Host.
func TestSecurity_APIPeer(t *testing.T) {
	t.Parallel()

	access, err := newAPIAccess(config.Base{})
	require.NoError(t, err)
	handler := access.middleware(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	for _, tt := range []struct {
		remote string
		want   int
	}{
		{"127.23.45.67:12345", http.StatusNoContent},
		{"[::1]:12345", http.StatusNoContent},
		{"[::ffff:127.0.0.1]:12345", http.StatusNoContent},
		{"192.168.1.2:12345", http.StatusForbidden},
		{"[::ffff:192.168.1.2]:12345", http.StatusForbidden},
		{"invalid", http.StatusBadRequest},
	} {
		t.Run(tt.remote, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/debug/grpcui/invoke/test", nil)
			req.RemoteAddr = tt.remote
			req.Host = "localhost:58001"
			req.Header.Set("Origin", "http://localhost:58001")
			req.Header.Set("Sec-Fetch-Site", "same-origin")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			require.Equal(t, tt.want, rec.Code)
		})
	}
}

func TestSecurity_APIBrowserAdmission(t *testing.T) {
	t.Parallel()
	for _, tt := range []struct {
		name   string
		cfg    config.Base
		peer   string
		host   string
		origin string
		ref    string
		site   string
		want   int
	}{
		{name: "local tool", want: http.StatusNoContent},
		{name: "grpcui POST", origin: "http://localhost:58001", site: "same-origin", want: http.StatusNoContent},
		{name: "navigation", site: "none", want: http.StatusNoContent},
		{name: "foreign origin without metadata", origin: "https://evil.example", want: http.StatusForbidden},
		{name: "foreign origin with same-origin metadata", origin: "https://evil.example", site: "same-origin", want: http.StatusForbidden},
		{name: "foreign same-site", origin: "http://localhost:9999", site: "same-site", want: http.StatusForbidden},
		{name: "cross-site without origin", site: "cross-site", want: http.StatusForbidden},
		{name: "unknown metadata", site: "unknown", want: http.StatusForbidden},
		{name: "trusted renderer", cfg: config.Base{APIAllowedOrigins: "http://localhost:5173"}, origin: "http://localhost:5173", site: "same-site", want: http.StatusNoContent},
		{name: "renderer media without Origin", cfg: config.Base{APIAllowedOrigins: "http://localhost:5173"}, ref: "http://localhost:5173/document", site: "same-site", want: http.StatusNoContent},
		{name: "renderer media across loopback hostnames", cfg: config.Base{APIAllowedOrigins: "http://localhost:5173"}, ref: "http://localhost:5173/", site: "cross-site", want: http.StatusNoContent},
		{name: "foreign Referer without metadata", ref: "https://evil.example/document", want: http.StatusForbidden},
		{name: "Referer origin prefix attack", cfg: config.Base{APIAllowedOrigins: "https://app.example"}, ref: "https://app.example.evil.example/", site: "cross-site", want: http.StatusForbidden},
		{name: "Referer cannot override Origin", cfg: config.Base{APIAllowedOrigins: "http://localhost:5173"}, origin: "https://evil.example", ref: "http://localhost:5173/", site: "cross-site", want: http.StatusForbidden},
		{name: "trusted remote renderer", cfg: config.Base{APIAllowedOrigins: "https://app.example"}, origin: "https://app.example", site: "cross-site", want: http.StatusNoContent},
		{name: "origin cannot admit peer", cfg: config.Base{APIAllowedOrigins: "https://app.example"}, peer: "100.64.1.3:12345", origin: "https://app.example", site: "cross-site", want: http.StatusForbidden},
		{name: "origin cannot admit rebound Host", cfg: config.Base{APIAllowedOrigins: "https://app.example"}, host: "evil.example", origin: "https://app.example", site: "same-origin", want: http.StatusForbidden},
		{name: "remote tool", peer: "100.64.1.3:12345", want: http.StatusForbidden},
		{name: "mapped remote peer", peer: "[::ffff:100.64.1.3]:12345", host: "[::ffff:100.64.1.3]:58001", want: http.StatusForbidden},
		{name: "server container networking", cfg: config.Base{ServerMode: true}, peer: "172.20.0.3:12345", host: "seed-daemon:56001", origin: "https://public.example", site: "cross-site", want: http.StatusNoContent},
	} {
		t.Run(tt.name, func(t *testing.T) {
			access, err := newAPIAccess(tt.cfg)
			require.NoError(t, err)
			h := access.middleware(openCORSMiddleware(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusNoContent)
			})))
			for _, method := range []string{http.MethodPost, http.MethodOptions} {
				req := httptest.NewRequest(method, "/debug/grpcui/invoke/test", nil)

				req.RemoteAddr = "127.0.0.1:12345"
				if tt.peer != "" {
					req.RemoteAddr = tt.peer
				}

				req.Host = "localhost:58001"
				if tt.host != "" {
					req.Host = tt.host
				}

				req.Header.Set("Origin", tt.origin)
				req.Header.Set("Referer", tt.ref)
				req.Header.Set("Sec-Fetch-Site", tt.site)
				req.Header.Set("Access-Control-Request-Method", "POST")
				rec := httptest.NewRecorder()
				h.ServeHTTP(rec, req)
				require.Equal(t, tt.want, rec.Code, method)
			}
		})
	}
}

func TestMakeBlobDAGJSONHandler_ServerMode(t *testing.T) {
	t.Parallel()

	db := storage.MakeTestMemoryDB(t)
	idx := must.Do2(blob.OpenIndex(context.Background(), db, zap.NewNop()))
	// Offline exchange = local-only lookups, same wiring as cfg.Syncing.NoDiscovery.
	fm := hmnet.NewFileManager(zap.NewNop(), idx, offline.Exchange(idx), idx)

	// A blob stored but placed nowhere is served to nobody. A Profile placed
	// in its space's public area is served to everyone.
	privateData := []byte("private blob content")
	privateCID := makeCID(t, privateData)
	privateBlk, err := blocks.NewBlockWithCid(privateData, privateCID)
	require.NoError(t, err)
	require.NoError(t, idx.Put(context.Background(), privateBlk))

	alice := coretest.NewTester("alice").Account
	profile, err := blob.NewProfile(alice, "Alice", "", "", blob.ProfileSettings{}, time.Now().Round(blob.ClockPrecision))
	require.NoError(t, err)
	publicCID := profile.CID
	require.NoError(t, idx.Place(context.Background(), blob.Send{
		Area:   blob.Area{Space: alice.Principal(), Kind: blob.AreaPublic},
		Origin: blob.OriginLocal,
	}, []blocks.Block{profile}))

	t.Run("ServerMode=true blocks private blobs", func(t *testing.T) {
		handler := serverModeMiddleware(true)(makeBlobDAGJSONHandler(fm))

		// Private blob should return 404.
		rec := serveBlobDAGJSON(t, handler, privateCID.String())
		require.Equal(t, http.StatusNotFound, rec.Code, "private blob must be blocked when ServerMode=true")

		// The public blob is found.
		rec = serveBlobDAGJSON(t, handler, publicCID.String())
		require.NotEqual(t, http.StatusNotFound, rec.Code, "public blob must be accessible when ServerMode=true")
	})

	t.Run("ServerMode=false serves all blobs", func(t *testing.T) {
		handler := serverModeMiddleware(false)(makeBlobDAGJSONHandler(fm))

		// Both blobs should be found (not 404).
		rec := serveBlobDAGJSON(t, handler, privateCID.String())
		require.NotEqual(t, http.StatusNotFound, rec.Code, "private blob must be accessible when ServerMode=false")

		rec = serveBlobDAGJSON(t, handler, publicCID.String())
		require.NotEqual(t, http.StatusNotFound, rec.Code, "public blob must be accessible when ServerMode=false")
	})

	t.Run("nonexistent CID returns 404", func(t *testing.T) {
		handler := makeBlobDAGJSONHandler(fm)

		fakeCID := makeCID(t, []byte("does not exist"))
		rec := serveBlobDAGJSON(t, handler, fakeCID.String())
		require.Equal(t, http.StatusNotFound, rec.Code)
	})
}

func TestIPFSGetHandlerRoutesDAGJSONSuffix(t *testing.T) {
	t.Parallel()

	handler := ipfsGetHandler(
		func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusTeapot)
		},
		func(w http.ResponseWriter, r *http.Request) {
			require.Equal(t, "bafytest", r.PathValue("cid"))
			w.WriteHeader(http.StatusAccepted)
		},
	)

	req := httptest.NewRequest("GET", "/ipfs/bafytest.dagjson", nil)
	req.SetPathValue("cid", "bafytest.dagjson")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	require.Equal(t, http.StatusAccepted, rec.Code)
}

func TestMakeGRPCUIHandler(t *testing.T) {
	t.Parallel()

	var clean cleanup.Stack
	var g errgroup.Group
	rpc := grpc.NewServer()
	grpc_health_v1.RegisterHealthServer(rpc, health.NewServer())
	t.Cleanup(func() {
		require.NoError(t, clean.Close())
		rpc.Stop()
		require.NoError(t, g.Wait())
	})

	handler, err := makeGRPCUIHandler(rpc, &clean, &g)
	require.NoError(t, err)
	access, err := newAPIAccess(config.Base{})
	require.NoError(t, err)
	handler = access.middleware(handler)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "http://localhost/", nil)
	req.RemoteAddr = "127.0.0.1:12345"
	handler.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)
	require.Contains(t, rec.Body.String(), "grpc.health.v1.Health")
	cookies := rec.Result().Cookies()

	rec = httptest.NewRecorder()
	req = httptest.NewRequest("GET", "http://localhost/metadata?method=grpc.health.v1.Health.Check", nil)
	req.RemoteAddr = "127.0.0.1:12345"
	handler.ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code)
	require.Contains(t, rec.Body.String(), `"requestType": "grpc.health.v1.HealthCheckRequest"`)

	for _, origin := range []string{"http://localhost", "https://evil.example"} {
		rec = httptest.NewRecorder()
		req = httptest.NewRequest("POST", "http://localhost/invoke/grpc.health.v1.Health.Check", strings.NewReader(`{"data":[{}]}`))
		req.RemoteAddr = "127.0.0.1:12345"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", origin)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		for _, cookie := range cookies {
			req.AddCookie(cookie)

			if cookie.Name == "_grpcui_csrf_token" {
				req.Header.Set("X-Grpcui-Csrf-Token", cookie.Value)
			}
		}

		handler.ServeHTTP(rec, req)

		if origin == "http://localhost" {
			require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
			require.Contains(t, rec.Body.String(), `"status": "SERVING"`)
		} else {
			require.Equal(t, http.StatusForbidden, rec.Code)
		}
	}
}

// serveBlobDAGJSON calls the handler with a request that has the CID path value set.
func serveBlobDAGJSON(t *testing.T, handler http.Handler, cidStr string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest("GET", "/ipfs/"+cidStr+".dagjson", nil)
	req.SetPathValue("cid", cidStr)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func makeCID(t *testing.T, data []byte) cid.Cid {
	t.Helper()
	mh, err := multihash.Sum(data, multihash.SHA2_256, -1)
	require.NoError(t, err)
	return cid.NewCidV1(cid.Raw, mh)
}

func setupServerModeBlobUpload(t *testing.T) (*blob.Index, http.Handler, func(*testing.T, blob.Area, blocks.Block) *httptest.ResponseRecorder) {
	t.Helper()

	db := storage.MakeTestMemoryDB(t)
	idx := must.Do2(blob.OpenIndex(t.Context(), db, zap.NewNop()))
	fm := hmnet.NewFileManager(zap.NewNop(), idx, offline.Exchange(idx), idx)

	put := http.NewServeMux()
	put.Handle("POST /ipfs/{cid}", serverModeMiddleware(true)(http.HandlerFunc(fm.PutBlob)))
	get := serverModeMiddleware(true)(makeBlobDAGJSONHandler(fm))

	upload := func(t *testing.T, area blob.Area, blk blocks.Block) *httptest.ResponseRecorder {
		t.Helper()
		target := "/ipfs/" + blk.Cid().String() + "?space=" + area.Space.String() + "&area=" + string(area.Kind)
		rec := httptest.NewRecorder()
		put.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, target, bytes.NewReader(blk.RawData())))
		return rec
	}

	return idx, get, upload
}

// A client that can't send a document's blobs in one request stores them one
// by one: the Change first, then the Ref that makes it live. History already
// placed in the destination doesn't have to be readable before publication.
func TestPutBlob_ServerMode_RefAfterItsChange(t *testing.T) {
	t.Parallel()

	idx, get, upload := setupServerModeBlobUpload(t)
	alice := coretest.NewTester("alice").Account
	bob := coretest.NewTester("bob").Account
	ts := time.Now().Round(blob.ClockPrecision)

	change := must.Do2(blob.NewChange(alice, cid.Undef, nil, 0, blob.ChangeBody{}, blob.ZeroUnixTime()))
	ref := must.Do2(blob.NewRef(alice, 0, change.CID, alice.Principal(), "/doc", []cid.Cid{change.CID}, ts, blob.VisibilityDefault))
	area := must.Do2(blob.LocalArea(ref))

	rec := upload(t, area, change)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	require.Equal(t, http.StatusNotFound, serveBlobDAGJSON(t, get, change.CID.String()).Code, "a Change no Ref names yet is served to nobody")

	rec = upload(t, area, ref)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	require.Equal(t, http.StatusOK, serveBlobDAGJSON(t, get, change.CID.String()).Code, "the Ref publishes its history")

	// A Ref can't publish history the uploader may not read and that was never
	// sent for the Ref's own space.
	secret := must.Do2(blob.NewChange(alice, cid.Undef, nil, 0, blob.ChangeBody{}, blob.ZeroUnixTime().Add(time.Hour)))
	require.NoError(t, idx.Place(t.Context(), blob.Send{
		Area:   blob.Area{Space: alice.Principal(), Kind: blob.AreaPrivate},
		Origin: blob.OriginLocal,
	}, []blocks.Block{secret}))

	theft := must.Do2(blob.NewRef(bob, 0, secret.CID, bob.Principal(), "/stolen", []cid.Cid{secret.CID}, ts, blob.VisibilityDefault))
	upload(t, must.Do2(blob.LocalArea(theft)), theft)
	require.Equal(t, http.StatusNotFound, serveBlobDAGJSON(t, get, secret.CID.String()).Code, "another space's private Change stays private")

	// Signing for Alice does not give Bob access to her private area.
	agent := must.Do2(blob.NewCapability(alice, bob.Principal(), alice.Principal(), "", blob.RoleAgent, "", ts))
	private := must.Do2(blob.NewRef(alice, 0, secret.CID, alice.Principal(), "/secret", []cid.Cid{secret.CID}, ts, blob.VisibilityPrivate))
	require.NoError(t, idx.PlaceLocal(t.Context(), agent, private))
	deleteRef := must.Do2(blob.NewRef(bob, 0, secret.CID, alice.Principal(), "/secret", nil, ts.Add(time.Second), blob.VisibilityPrivate))
	rec = upload(t, must.Do2(blob.LocalArea(deleteRef)), deleteRef)
	require.Equal(t, http.StatusForbidden, rec.Code, rec.Body.String())
}

// After HTTP 413 the client uploads one blob per request. The Ref and its
// entire history must go live together, regardless of which request arrives last.
func TestPutBlob_ServerMode_ChangeChainAnyOrder(t *testing.T) {
	t.Parallel()

	alice := coretest.NewTester("alice").Account
	ts := time.Unix(1_700_000_000, 0)
	genesis := must.Do2(blob.NewChange(alice, cid.Undef, nil, 0, blob.ChangeBody{}, blob.ZeroUnixTime()))
	blobs := map[string]blocks.Block{"genesis": genesis}
	head := genesis.CID
	for i, name := range []string{"c1", "c2", "head"} {
		change := must.Do2(blob.NewChange(alice, genesis.CID, []cid.Cid{head}, i+1, blob.ChangeBody{}, ts))
		blobs[name] = change
		head = change.CID
		ts = ts.Add(time.Second)
	}

	ref := must.Do2(blob.NewRef(alice, 0, genesis.CID, alice.Principal(), "/doc", []cid.Cid{head}, ts, blob.VisibilityDefault))
	blobs["ref"] = ref
	area := must.Do2(blob.LocalArea(ref))
	iri := must.Do2(blob.NewIRI(alice.Principal(), "/doc"))

	for _, order := range colx.SlicePermutations([]string{"genesis", "c1", "c2", "head", "ref"}) {
		t.Run(strings.Join(order, "+"), func(t *testing.T) {
			idx, get, upload := setupServerModeBlobUpload(t)
			for i, name := range order {
				rec := upload(t, area, blobs[name])
				require.Equal(t, http.StatusOK, rec.Code, "POST %s: %s", name, rec.Body.String())

				want := http.StatusNotFound
				if i == len(order)-1 {
					want = http.StatusOK
				}

				for _, uploaded := range order[:i+1] {
					got := serveBlobDAGJSON(t, get, blobs[uploaded].Cid().String())
					require.Equal(t, want, got.Code, "GET %s after POST %s", uploaded, name)
				}
			}

			state, err := idx.ResolveLatest(t.Context(), iri)
			require.NoError(t, err)
			require.Equal(t, []cid.Cid{head}, state.Heads)
		})
	}
}

type fixedDomains []keyline.Node

func (d fixedDomains) ServedDomains(context.Context) ([]keyline.Node, error) { return d, nil }

// A request that carries the deployment's site service token reads as the
// site server. Without a configured token nothing matches, so the header goes
// to the ordinary bearer check.
func TestAuthContextMiddlewareSiteServiceToken(t *testing.T) {
	const token = "0123456789abcdef0123456789abcdef"

	domains := fixedDomains{blob.DomainNode("example.org")}

	var got []keyline.Node
	var isService bool

	next := http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		got, isService = blob.GetSiteServerCaller(r.Context())
	})

	serve := func(service siteService, header string) *httptest.ResponseRecorder {
		got, isService = nil, false

		req := httptest.NewRequest(http.MethodGet, "/", nil)
		if header != "" {
			req.Header.Set("Authorization", header)
		}

		rec := httptest.NewRecorder()
		// A nil auth server is fine: these requests never reach the bearer check.
		authContextMiddleware(nil, service)(next).ServeHTTP(rec, req)
		return rec
	}

	rec := serve(siteService{token: token, domains: domains}, "Bearer "+token)
	require.Equal(t, http.StatusOK, rec.Code)
	require.True(t, isService)
	require.Equal(t, []keyline.Node(domains), got)

	serve(siteService{token: token, domains: domains}, "")
	require.False(t, isService, "no header is an anonymous caller")

	require.False(t, siteService{}.matches(""), "an unset token matches nothing")
	require.False(t, siteService{token: token}.matches(token+"x"))
	require.False(t, siteService{}.matches(token))
}
