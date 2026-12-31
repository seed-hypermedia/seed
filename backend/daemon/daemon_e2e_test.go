package daemon

import (
	"bytes"
	"context"
	"crypto/ed25519"
	crand "crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"math/rand"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"seed/backend/api/apitest"
	documentsimpl "seed/backend/api/documents/v3alpha"
	"seed/backend/api/documents/v3alpha/docmodel"
	"seed/backend/blob"
	"seed/backend/core"
	"seed/backend/core/coretest"
	activity "seed/backend/genproto/activity/v1alpha"
	daemon "seed/backend/genproto/daemon/v1alpha"
	documents "seed/backend/genproto/documents/v3alpha"
	entities "seed/backend/genproto/entities/v1alpha"
	networking "seed/backend/genproto/networking/v1alpha"
	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/hmnet"
	"seed/backend/hmnet/syncing"
	"seed/backend/ipfs"
	"seed/backend/testutil"
	"seed/backend/util/cclock"
	"seed/backend/util/must"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/ipfs/boxo/files"
	"github.com/ipfs/boxo/ipld/merkledag"
	unixfile "github.com/ipfs/boxo/ipld/unixfs/file"
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
	"github.com/multiformats/go-multicodec"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/health"
	"google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/structpb"
)

func createTestDocumentChange(ctx context.Context, t *testing.T, app *App, in *apitest.DocumentChangeRequest) (*documents.Document, error) {
	t.Helper()

	if in.SigningKeyName == "" {
		return nil, status.Errorf(codes.InvalidArgument, "missing required argument: signing_key_name")
	}

	kp, err := app.Storage.KeyStore().GetKey(ctx, in.SigningKeyName)
	if err != nil {
		return nil, err
	}
	docCtx := blob.WithAuthenticatedCaller(ctx, kp.Principal())

	account, err := core.DecodePrincipal(in.Account)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to decode account %s: %v", in.Account, err)
	}

	if in.Path == "" && account.Equal(kp.Principal()) {
		if err := storeTestProfileGenesis(ctx, app, kp); err != nil {
			return nil, err
		}
	}

	var (
		generation int64
		visibility = blob.VisibilityDefault
	)
	existing, err := app.RPC.DocumentsV3.GetDocument(docCtx, &documents.GetDocumentRequest{
		Account: in.Account,
		Path:    in.Path,
		Version: in.BaseVersion,
	})
	if err == nil {
		if existing.GenerationInfo != nil {
			generation = existing.GenerationInfo.Generation
		}
		visibility = documentVisibility(existing.Visibility)
	} else if code := status.Code(err); code != codes.NotFound && code != codes.FailedPrecondition {
		return nil, err
	}

	prepareVisibility := in.Visibility
	if existing == nil && in.Visibility == documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE {
		// Private creation is intentionally disabled in the public RPC. Prepare the
		// content as public, then store the test fixture with a private Ref below.
		prepareVisibility = documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT
	}

	prepared, err := app.RPC.DocumentsV3.PrepareChange(docCtx, &documents.PrepareChangeRequest{
		Account:     in.Account,
		Path:        in.Path,
		BaseVersion: in.BaseVersion,
		Changes:     in.Changes,
		Capability:  in.Capability,
		Visibility:  prepareVisibility,
	})
	if err != nil {
		return nil, err
	}

	signedChange, err := signPreparedTestChange(prepared.UnsignedChange, kp)
	if err != nil {
		return nil, err
	}

	if generation == 0 && existing == nil {
		generation = signedChange.Decoded.Ts.UnixMilli()
	}

	// The zero value keeps the document in its area, as a client editing it would.
	switch in.Visibility {
	case documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE:
		visibility = blob.VisibilityPrivate
	case documents.ResourceVisibility_RESOURCE_VISIBILITY_PUBLIC:
		visibility = blob.VisibilityPublic
	case documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT:
	default:
		return nil, status.Errorf(codes.InvalidArgument, "unknown visibility value: %v", in.Visibility)
	}

	genesis := signedChange.Decoded.Genesis
	if !genesis.Defined() {
		genesis = signedChange.CID
	}

	ref, err := blob.NewRef(kp, generation, genesis, account, in.Path, []cid.Cid{signedChange.CID}, signedChange.Decoded.Ts, visibility)
	if err != nil {
		return nil, err
	}

	area := blob.AreaDefault
	if visibility == blob.VisibilityPrivate {
		area = blob.AreaPrivate
	}

	if _, err := app.RPC.Daemon.StoreBlobs(ctx, &daemon.StoreBlobsRequest{
		Blobs: []*daemon.Blob{
			{Cid: signedChange.CID.String(), Data: signedChange.Data},
			{Cid: ref.CID.String(), Data: ref.Data},
		},
		Space: account.String(),
		Area:  string(area),
	}); err != nil {
		return nil, err
	}

	return app.RPC.DocumentsV3.GetDocument(docCtx, &documents.GetDocumentRequest{
		Account: in.Account,
		Path:    in.Path,
		Version: signedChange.CID.String(),
	})
}

func storeTestProfileGenesis(ctx context.Context, app *App, kp *core.KeyPair) error {
	change, err := blob.NewChange(kp, cid.Undef, nil, 0, blob.ChangeBody{}, blob.ZeroUnixTime())
	if err != nil {
		return err
	}

	ref, err := blob.NewRef(kp, 0, change.CID, kp.Principal(), "", []cid.Cid{change.CID}, blob.ZeroUnixTime(), blob.VisibilityDefault)
	if err != nil {
		return err
	}

	_, err = app.RPC.Daemon.StoreBlobs(ctx, &daemon.StoreBlobsRequest{
		Blobs: []*daemon.Blob{
			{Cid: change.CID.String(), Data: change.Data},
			{Cid: ref.CID.String(), Data: ref.Data},
		},
		Space: kp.Principal().String(),
		Area:  string(blob.AreaDefault),
	})
	return err
}

func signPreparedTestChange(unsignedBytes []byte, kp *core.KeyPair) (blob.Encoded[*blob.Change], error) {
	var change blob.Change
	if err := cbornode.DecodeInto(unsignedBytes, &change); err != nil {
		return blob.Encoded[*blob.Change]{}, fmt.Errorf("decoding unsigned change: %w", err)
	}

	change.Signer = kp.Principal()

	if err := blob.Sign(kp, &change, &change.Sig); err != nil {
		return blob.Encoded[*blob.Change]{}, fmt.Errorf("signing change: %w", err)
	}

	data, err := cbornode.DumpObject(&change)
	if err != nil {
		return blob.Encoded[*blob.Change]{}, fmt.Errorf("encoding signed change: %w", err)
	}

	blk := ipfs.NewBlock(uint64(multicodec.DagCbor), data)
	return blob.Encoded[*blob.Change]{
		CID:     blk.Cid(),
		Data:    blk.RawData(),
		Decoded: &change,
	}, nil
}

func documentVisibility(v documents.ResourceVisibility) blob.Visibility {
	vis, err := docmodel.VisibilityFromProto(v)
	if err != nil {
		panic(err)
	}
	return vis
}

func TestDaemonRegisterKey(t *testing.T) {
	t.Parallel()
	dmn := makeTestApp(t, "alice", makeTestConfig(t), false)
	ctx := context.Background()

	conn, err := grpc.NewClient(dmn.GRPCListener.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	require.NoError(t, err)
	defer conn.Close()

	dc := daemon.NewDaemonClient(conn)

	seed, err := dc.GenMnemonic(ctx, &daemon.GenMnemonicRequest{})
	require.NoError(t, err)

	reg, err := dc.RegisterKey(ctx, &daemon.RegisterKeyRequest{
		Name:     "main",
		Mnemonic: seed.Mnemonic,
	})
	require.NoError(t, err)
	require.NotNil(t, reg)
	require.NotEqual(t, "", reg.PublicKey, "account ID must be generated after registration")

	_, err = core.DecodePrincipal(reg.PublicKey)
	require.NoError(t, err, "account must have principal encoding")

	me := must.Do2(dmn.Storage.KeyStore().GetKey(ctx, "main"))
	require.Equal(t, me.String(), reg.PublicKey)

	keys, err := dc.ListKeys(ctx, &daemon.ListKeysRequest{})
	require.NoError(t, err)
	require.Len(t, keys.Keys, 1, "there must only be one key")

	{
		seed, err := dc.GenMnemonic(ctx, &daemon.GenMnemonicRequest{})
		require.NoError(t, err)

		reg, err := dc.RegisterKey(ctx, &daemon.RegisterKeyRequest{
			Name:     "secondary",
			Mnemonic: seed.Mnemonic,
		})
		require.NoError(t, err)
		require.NotNil(t, reg)
		require.NotEqual(t, "", reg.PublicKey, "account ID must be generated after registration")

		keys, err := dc.ListKeys(ctx, &daemon.ListKeysRequest{})
		require.NoError(t, err)
		require.Len(t, keys.Keys, 2, "there must only be two keys after registering second key")
	}
}

func TestDaemonImportKey(t *testing.T) {
	t.Parallel()
	dmn := makeTestApp(t, "alice", makeTestConfig(t), false)
	ctx := context.Background()

	conn, err := grpc.NewClient(dmn.GRPCListener.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	require.NoError(t, err)
	defer conn.Close()

	dc := daemon.NewDaemonClient(conn)

	seed := make([]byte, ed25519.SeedSize)
	for i := range seed {
		seed[i] = byte(i + 11)
	}
	filePath := writeImportKeyFile(t, seed)

	reg, err := dc.ImportKey(ctx, &daemon.ImportKeyRequest{FilePath: filePath})
	require.NoError(t, err)
	require.NotEmpty(t, reg.PublicKey)
	require.Equal(t, reg.PublicKey, reg.AccountId)
	require.Equal(t, reg.PublicKey, reg.Name)

	keys, err := dc.ListKeys(ctx, &daemon.ListKeysRequest{})
	require.NoError(t, err)
	require.Len(t, keys.Keys, 1)
	require.Equal(t, reg.PublicKey, keys.Keys[0].PublicKey)
	require.Equal(t, reg.PublicKey, keys.Keys[0].AccountId)
}

func TestDaemonCORS(t *testing.T) {
	t.Parallel()

	const fileCID = "bafybeiecq2irw4fl5vunnxo6cegoutv4de63h7n27tekkjtak3jrvrzzhe"

	cfg := makeTestConfig(t)
	cfg.ServerMode = true
	dmn := makeTestApp(t, "alice", cfg, false)
	baseURL := "http://127.0.0.1:" + strconv.Itoa(dmn.HTTPListener.Addr().(*net.TCPAddr).Port)
	client := &http.Client{Timeout: 5 * time.Second}

	t.Run("upload preflight", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodOptions, baseURL+"/ipfs/file-upload", nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "https://example.com")
		req.Header.Set("Access-Control-Request-Method", "POST")
		req.Header.Set("Access-Control-Request-Headers", "Content-Type")

		resp, err := client.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, resp.Body)

		require.Equal(t, http.StatusNoContent, resp.StatusCode)
		requireCORSHeaders(t, resp.Header)
		require.Empty(t, resp.Header.Get("Access-Control-Allow-Private-Network"))
	})

	t.Run("private network preflight", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodOptions, baseURL+"/ipfs/file-upload", nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "https://example.com")
		req.Header.Set("Access-Control-Request-Method", "POST")
		req.Header.Set("Access-Control-Request-Headers", "Content-Type")
		req.Header.Set("Access-Control-Request-Private-Network", "true")

		resp, err := client.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, resp.Body)

		require.Equal(t, http.StatusNoContent, resp.StatusCode)
		requireCORSHeaders(t, resp.Header)
		require.Equal(t, "true", resp.Header.Get("Access-Control-Allow-Private-Network"))
	})

	t.Run("blob route preflight", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodOptions, baseURL+"/ipfs/"+fileCID, nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "https://example.com")
		req.Header.Set("Access-Control-Request-Method", "GET")
		req.Header.Set("Access-Control-Request-Headers", "Range")

		resp, err := client.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, resp.Body)

		require.Equal(t, http.StatusNoContent, resp.StatusCode)
		requireCORSHeaders(t, resp.Header)
	})

	t.Run("blob response", func(t *testing.T) {
		resp, err := client.Get(baseURL + "/ipfs/not-a-cid")
		require.NoError(t, err)
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, resp.Body)

		require.Equal(t, http.StatusBadRequest, resp.StatusCode)
		requireCORSHeaders(t, resp.Header)
		require.Equal(t, "bytes", resp.Header.Get("Accept-Ranges"))
	})

	t.Run("vault connect preflight", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodOptions, baseURL+"/vault-connect", nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "https://example.com")
		req.Header.Set("Access-Control-Request-Method", "POST")
		req.Header.Set("Access-Control-Request-Headers", "Content-Type")

		resp, err := client.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, resp.Body)

		require.Equal(t, http.StatusNoContent, resp.StatusCode)
		requireCORSHeaders(t, resp.Header)
	})

	t.Run("vault connect response", func(t *testing.T) {
		resp, err := client.Post(baseURL+"/vault-connect", "application/json", strings.NewReader(`{}`))
		require.NoError(t, err)
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, resp.Body)

		require.Equal(t, http.StatusBadRequest, resp.StatusCode)
		requireCORSHeaders(t, resp.Header)
	})

	t.Run("broad preflight before route matching", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodOptions, baseURL+"/ipfs/not-a-cid.dagjson", nil)
		require.NoError(t, err)
		req.Header.Set("Origin", "https://example.com")
		req.Header.Set("Access-Control-Request-Method", "GET")

		resp, err := client.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, resp.Body)

		require.Equal(t, http.StatusNoContent, resp.StatusCode)
		requireCORSHeaders(t, resp.Header)
	})
}

func requireCORSHeaders(t *testing.T, h http.Header) {
	t.Helper()

	require.Equal(t, "*", h.Get("Access-Control-Allow-Origin"))
	if methods := h.Get("Access-Control-Allow-Methods"); methods != "*" {
		require.Contains(t, methods, "OPTIONS")
		require.Contains(t, methods, "GET")
		require.Contains(t, methods, "POST")
	}
	if headers := h.Get("Access-Control-Allow-Headers"); headers != "*" {
		require.Contains(t, headers, "Content-Type")
		require.Contains(t, headers, "Range")
	}
}

func TestDaemonAPIAdmission(t *testing.T) {
	t.Parallel()
	addresses, err := net.InterfaceAddrs()
	require.NoError(t, err)
	var remoteIP string

	for _, address := range addresses {
		ip, _, err := net.ParseCIDR(address.String())
		if err == nil && ip.To4() != nil && !ip.IsLoopback() {
			remoteIP = ip.String()
			break
		}
	}

	for _, tt := range []struct {
		name    string
		remote  bool
		server  bool
		allowed bool
	}{
		{name: "local tools", allowed: true},
		{name: "untrusted LAN", remote: true},
		{name: "server container network", remote: true, server: true, allowed: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if tt.remote && remoteIP == "" {
				t.Skip("no nonloopback IPv4 interface")
			}

			cfg := makeTestConfig(t)
			cfg.ServerMode = tt.server

			cfg.P2P.Isolated = true

			dmn := makeTestApp(t, "alice", cfg, false, func(o *options) {
				o.grpc.extraServices = append(o.grpc.extraServices, func(s grpc.ServiceRegistrar) {
					grpc_health_v1.RegisterHealthServer(s, health.NewServer())
				})
			})

			host := "127.0.0.1"
			if tt.remote {
				host = remoteIP
			}

			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			conn, err := grpc.NewClient(net.JoinHostPort(host, strconv.Itoa(dmn.GRPCListener.Addr().(*net.TCPAddr).Port)), grpc.WithTransportCredentials(insecure.NewCredentials()))
			require.NoError(t, err)
			defer conn.Close()
			client := grpc_health_v1.NewHealthClient(conn)

			check, err := client.Check(ctx, &grpc_health_v1.HealthCheckRequest{})
			if tt.allowed {
				require.NoError(t, err)
				require.Equal(t, grpc_health_v1.HealthCheckResponse_SERVING, check.Status)
			} else {
				require.Error(t, err)
				require.Equal(t, codes.Unavailable, status.Code(err))
			}

			watch, err := client.Watch(ctx, &grpc_health_v1.HealthCheckRequest{})
			if err == nil {
				check, err = watch.Recv()
			}

			if tt.allowed {
				require.NoError(t, err)
				require.Equal(t, grpc_health_v1.HealthCheckResponse_SERVING, check.Status)
			} else {
				require.Error(t, err)
				require.Equal(t, codes.Unavailable, status.Code(err))
			}

			transport := &http.Transport{}
			defer transport.CloseIdleConnections()
			httpClient := &http.Client{Transport: transport, Timeout: 5 * time.Second}
			baseURL := "http://" + net.JoinHostPort(host, strconv.Itoa(dmn.HTTPListener.Addr().(*net.TCPAddr).Port))
			for _, path := range []string{"/debug/buildinfo", "/debug/grpcui/", "/hm/api/config", daemon.Daemon_GetInfo_FullMethodName} {
				req, err := http.NewRequest(http.MethodGet, baseURL+path, nil)
				require.NoError(t, err)

				if path == daemon.Daemon_GetInfo_FullMethodName {
					req, err = http.NewRequest(http.MethodPost, baseURL+path, strings.NewReader("\x00\x00\x00\x00\x00"))
					require.NoError(t, err)
					req.Header.Set("Content-Type", "application/grpc-web+proto")
					req.Header.Set("X-Grpc-Web", "1")
				}

				if tt.server {
					req.Host = "seed-daemon:56001"
					req.Header.Set("Origin", "https://site.example")
					req.Header.Set("Sec-Fetch-Site", "cross-site")
				}

				resp, err := httpClient.Do(req)
				require.NoError(t, err)
				body, err := io.ReadAll(resp.Body)
				require.NoError(t, resp.Body.Close())
				require.NoError(t, err)

				if tt.allowed {
					require.Equal(t, http.StatusOK, resp.StatusCode, "%s: %s", path, body)

					if path == daemon.Daemon_GetInfo_FullMethodName {
						require.Contains(t, string(body), "grpc-status: 0")
					}
				} else {
					require.Equal(t, http.StatusForbidden, resp.StatusCode, path)
				}
			}
		})
	}
}

func TestDaemonAPIFetchMetadata(t *testing.T) {
	t.Parallel()

	dmn := makeTestApp(t, "alice", makeTestConfig(t), false)
	baseURL := "http://127.0.0.1:" + strconv.Itoa(dmn.HTTPListener.Addr().(*net.TCPAddr).Port)
	client := &http.Client{Timeout: 5 * time.Second}

	t.Run("version endpoint shares the browser policy", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, baseURL+"/debug/version", nil)
		require.NoError(t, err)
		req.Header.Set("Sec-Fetch-Site", "cross-site")

		resp, err := client.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, resp.Body)

		require.Equal(t, http.StatusForbidden, resp.StatusCode)
	})

	t.Run("cross-site browser request is rejected", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, baseURL+"/debug/buildinfo", nil)
		require.NoError(t, err)
		req.Header.Set("Sec-Fetch-Site", "cross-site")

		resp, err := client.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, resp.Body)

		require.Equal(t, http.StatusForbidden, resp.StatusCode)
	})

	t.Run("same-site browser request is rejected", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, baseURL+"/debug/buildinfo", nil)
		require.NoError(t, err)
		req.Header.Set("Sec-Fetch-Site", "same-site")

		resp, err := client.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, resp.Body)

		require.Equal(t, http.StatusForbidden, resp.StatusCode)
	})

	t.Run("same-origin browser request is allowed", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, baseURL+"/debug/buildinfo", nil)
		require.NoError(t, err)
		req.Header.Set("Sec-Fetch-Site", "same-origin")

		resp, err := client.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, resp.Body)

		require.Equal(t, http.StatusOK, resp.StatusCode)
	})

	t.Run("direct navigation is allowed", func(t *testing.T) {
		req, err := http.NewRequest(http.MethodGet, baseURL+"/debug/buildinfo", nil)
		require.NoError(t, err)
		req.Header.Set("Sec-Fetch-Site", "none")

		resp, err := client.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, resp.Body)

		require.Equal(t, http.StatusOK, resp.StatusCode)
	})

	t.Run("non-browser request is allowed", func(t *testing.T) {
		resp, err := client.Get(baseURL + "/debug/buildinfo")
		require.NoError(t, err)
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, resp.Body)

		require.Equal(t, http.StatusOK, resp.StatusCode)
	})
}

func TestDaemonUpdateProfile(t *testing.T) {
	t.Parallel()

	dmn := makeTestApp(t, "alice", makeTestConfig(t), true)
	ctx := context.Background()
	alice := coretest.NewTester("alice").Account.Principal()

	doc, err := createTestDocumentChange(ctx, t, dmn, apitest.NewChangeBuilder(alice, "", "", "main").
		SetMetadata("title", "Alice from the Wonderland").
		MoveBlock("b1", "", "").
		ReplaceBlock("b1", "paragraph", "Hello").
		MoveBlock("b2", "b1", "").
		ReplaceBlock("b2", "paragraph", "World!").
		Build(),
	)
	require.NoError(t, err)

	want := &documents.Document{
		Account: alice.String(),
		Path:    "",
		Metadata: must.Do2(structpb.NewStruct(map[string]any{
			"title": "Alice from the Wonderland",
		})),
		Authors: []string{alice.String()},
		Content: []*documents.BlockNode{
			{
				Block: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Hello",
				},
				Children: []*documents.BlockNode{
					{
						Block: &documents.Block{
							Id:   "b2",
							Type: "paragraph",
							Text: "World!",
						},
					},
				},
			},
		},
		Visibility: documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT,
		// Derived for every document; empty because the profile links no Cards.
		NavigationCards: &documents.NavigationCards{},
	}

	testutil.StructsEqual(want, doc).
		IgnoreFields(documents.Block{}, "Revision").
		IgnoreFields(documents.Document{}, "CreateTime", "UpdateTime", "Version", "Genesis", "GenerationInfo").
		Compare(t, "profile document must match")

	// Do another update.

	{
		doc, err := createTestDocumentChange(ctx, t, dmn, apitest.NewChangeBuilder(alice, "", doc.Version, "main").
			SetMetadata("title", "Just Alice").
			Build(),
		)
		require.NoError(t, err)

		want := &documents.Document{
			Account: alice.String(),
			Path:    "",
			Metadata: must.Do2(structpb.NewStruct(map[string]any{
				"title": "Just Alice",
			})),
			Authors: []string{alice.String()},
			Content: []*documents.BlockNode{
				{
					Block: &documents.Block{
						Id:   "b1",
						Type: "paragraph",
						Text: "Hello",
					},
					Children: []*documents.BlockNode{
						{
							Block: &documents.Block{
								Id:   "b2",
								Type: "paragraph",
								Text: "World!",
							},
						},
					},
				},
			},
			Visibility:      documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT,
			NavigationCards: &documents.NavigationCards{},
		}

		testutil.StructsEqual(want, doc).
			IgnoreFields(documents.Block{}, "Revision").
			IgnoreFields(documents.Document{}, "CreateTime", "UpdateTime", "Version", "Genesis", "GenerationInfo").
			Compare(t, "profile document must match")
	}
}

func writeImportKeyFile(t *testing.T, seed []byte) string {
	t.Helper()

	privateKey := ed25519.NewKeyFromSeed(seed)
	payload := map[string]string{
		"createTime": time.Now().UTC().Format(time.RFC3339),
		"publicKey":  core.NewPublicKey(privateKey.Public().(ed25519.PublicKey)).String(),
		"keyB64":     base64.RawURLEncoding.EncodeToString(seed),
	}

	data, err := json.Marshal(payload)
	require.NoError(t, err)

	filePath := filepath.Join(t.TempDir(), "import-key.hmkey.json")
	require.NoError(t, os.WriteFile(filePath, data, 0600))
	return filePath
}

func TestConnectivity(t *testing.T) {
	t.Parallel()
	aliceCfg := makeTestConfig(t)
	aliceCfg.Syncing.Interval = time.Millisecond * 100
	aliceCfg.Syncing.WarmupDuration = time.Millisecond * 200
	aliceCfg.Syncing.NoPull = true
	alice := makeTestApp(t, "alice", aliceCfg, true)
	ctx := context.Background()

	bobCfg := makeTestConfig(t)
	bobCfg.Syncing.Interval = time.Millisecond * 100
	bobCfg.Syncing.WarmupDuration = time.Millisecond * 200
	bobCfg.Syncing.NoPull = true
	bob := makeTestApp(t, "bob", bobCfg, true)

	_, err := bob.RPC.Networking.Connect(ctx, &networking.ConnectRequest{
		Addrs: hmnet.AddrInfoToStrings(alice.Net.AddrInfo()),
	})
	require.NoError(t, err)
	time.Sleep(time.Millisecond * 200)
	res, err := bob.RPC.Networking.ListPeers(ctx, &networking.ListPeersRequest{
		PageSize: 10,
	})
	require.NoError(t, err)
	require.Len(t, res.Peers, 1)
	res, err = alice.RPC.Networking.ListPeers(ctx, &networking.ListPeersRequest{
		PageSize: 10,
	})
	require.NoError(t, err)
	require.Len(t, res.Peers, 1, "Alice should also have Bob as a peer")
}
func TestSyncingProfiles(t *testing.T) {
	t.Skip("Dumb Syncing not supported")
	t.Parallel()
	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	ctx := context.Background()
	aliceIdentity := coretest.NewTester("alice")
	bob := makeTestApp(t, "bob", makeTestConfig(t), true)
	bobIdentity := coretest.NewTester("bob")
	doc, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice from the Wonderland"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Hello",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "b1", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b2",
					Type: "paragraph",
					Text: "World!",
				},
			}},
		},
	})
	require.NoError(t, err)
	_, err = bob.RPC.Networking.Connect(ctx, &networking.ConnectRequest{
		Addrs: hmnet.AddrInfoToStrings(alice.Net.AddrInfo()),
	})
	require.NoError(t, err)

	// _, err = bob.RPC.DocumentsV3.GetProfileDocument(ctx, &documents.GetProfileDocumentRequest{
	//	AccountId: aliceIdentity.Account.Principal().String(),
	// })
	// require.Error(t, err)
	// Since bob implements a syncback policy triggered when Alice connected to him, we don't need
	// to force any syncing just wait for bob to instantly syncs content right after connection.
	//_, err = bob.RPC.Daemon.ForceSync(ctx, &daemon.ForceSyncRequest{})
	//require.NoError(t, err)
	time.Sleep(time.Millisecond * 500)
	doc2, err := bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: aliceIdentity.Account.PublicKey.String(),
		Path:    "",
	})
	require.NoError(t, err)
	require.Equal(t, doc.Content, doc2.Content)

	bobsProfile, err := createTestDocumentChange(ctx, t, bob, &apitest.DocumentChangeRequest{
		Account:        bobIdentity.Account.PublicKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Bob's land"},
			}},
		},
	})
	require.NoError(t, err)
	docs, err := bob.RPC.DocumentsV3.ListRootDocuments(ctx, &documents.ListRootDocumentsRequest{})
	require.NoError(t, err)
	require.Len(t, docs.Documents, 2)
	docs, err = bob.RPC.DocumentsV3.ListRootDocuments(ctx, &documents.ListRootDocumentsRequest{
		PageSize:  1,
		PageToken: "",
	})
	require.NoError(t, err)
	require.Len(t, docs.Documents, 1)
	testutil.StructsEqual(documentsimpl.DocumentToListItem(bobsProfile), docs.Documents[0]).Compare(t, "list item must match")
	docs, err = bob.RPC.DocumentsV3.ListRootDocuments(ctx, &documents.ListRootDocumentsRequest{
		PageSize:  1,
		PageToken: docs.NextPageToken,
	})
	require.NoError(t, err)
	require.Len(t, docs.Documents, 1)
	require.Equal(t, documentsimpl.DocumentToListItem(doc), docs.Documents[0])
}

func TestDiscoverHomeDocument(t *testing.T) {
	t.Parallel()

	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	bob := makeTestApp(t, "bob", makeTestConfig(t), true)
	ctx := context.Background()

	aliceHome, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        must.Do2(alice.Storage.KeyStore().GetKey(ctx, "main")).String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Welcome to Alice's account",
				},
			}},
		},
	})
	require.NoError(t, err)

	require.NoError(t, bob.Net.ForceConnect(ctx, alice.Net.AddrInfo()))

	var count int
	for {
		count++
		res, err := bob.RPC.Entities.DiscoverEntity(ctx, &entities.DiscoverEntityRequest{
			Account: aliceHome.Account,
		})
		require.NoError(t, err)
		if res.Version == aliceHome.Version {
			break
		}
		time.Sleep(100 * time.Millisecond)
		if count > 100 {
			t.Fatalf("Failed to discover the document!")
		}
	}

	bobGot, err := bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: aliceHome.Account,
		Path:    "",
	})
	require.NoError(t, err)

	testutil.StructsEqual(aliceHome, bobGot).Compare(t, "bob must get alice's home document intact")
}

func TestSubscriptions(t *testing.T) {
	t.Parallel()
	const syncTimeout = 5 * time.Second
	const syncPollInterval = 100 * time.Millisecond

	// Test subscription system: verify that nodes only sync documents they explicitly subscribe to,
	// and that subscriptions propagate updates and enable collaborative features (comments).
	// Participants: Alice (document author), Bob (subscriber), Carol (discoverer).

	// Setup Alice daemon with fast syncing.
	aliceCfg := makeTestConfig(t)
	aliceCfg.Syncing.RefreshInterval = time.Millisecond * 100
	aliceCfg.Syncing.Interval = time.Millisecond * 200
	aliceCfg.Syncing.WarmupDuration = time.Millisecond
	alice := makeTestApp(t, "alice", aliceCfg, true)
	aliceIdentity := coretest.NewTester("alice")

	// Setup Bob daemon.
	bobCfg := makeTestConfig(t)
	bobCfg.Syncing.RefreshInterval = time.Millisecond * 100
	bobCfg.Syncing.Interval = time.Millisecond * 200
	bobCfg.Syncing.WarmupDuration = time.Millisecond
	bob := makeTestApp(t, "bob", bobCfg, true)
	bobIdentity := coretest.NewTester("bob")

	// Setup Carol daemon.
	carolCfg := makeTestConfig(t)
	carolCfg.Syncing.RefreshInterval = time.Millisecond * 100
	carolCfg.Syncing.Interval = time.Millisecond * 200
	carolCfg.Syncing.WarmupDuration = time.Millisecond
	carol := makeTestApp(t, "carol", carolCfg, true)
	carolIdentity := coretest.NewTester("carol")

	ctx := context.Background()

	// Phase 1: Create initial documents for all participants.
	carolHome, err := createTestDocumentChange(ctx, t, carol, &apitest.DocumentChangeRequest{
		Account:        carolIdentity.Account.PublicKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "This is me"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Carol",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "b1", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b2",
					Type: "paragraph",
					Text: "World!",
				},
			}},
		},
	})
	require.NoError(t, err)

	aliceHome, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice from the Wonderland"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Hello",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "b1", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b2",
					Type: "paragraph",
					Text: "World!",
				},
			}},
		},
	})
	require.NoError(t, err)

	aliceToyota, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		Path:           "/cars/toyota",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Why Toyota rocks"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Because it sounds great",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "b1", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b2",
					Type: "paragraph",
					Text: "Quote anyways",
				},
			}},
		},
	})
	require.NoError(t, err)

	aliceHonda, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		Path:           "/cars/honda",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Why Honda rocks"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Because it sounds great",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "b1", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b2",
					Type: "paragraph",
					Text: "Quote anyways 2",
				},
			}},
		},
	})
	require.NoError(t, err)

	david := coretest.NewTester("david")
	require.NoError(t, alice.Storage.KeyStore().StoreKey(ctx, "david", david.Account))

	davidInAliceHome, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        david.Account.String(),
		Path:           "",
		SigningKeyName: "david",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Hidden Account"},
			}},
		},
	})
	require.NoError(t, err)

	bobHome, err := createTestDocumentChange(ctx, t, bob, &apitest.DocumentChangeRequest{
		Account:        bobIdentity.Account.PublicKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Bob not from the Wonderland"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Hello",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "b1", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b2",
					Type: "paragraph",
					Text: "World!",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Phase 2: Bob connects to Alice; no subscriptions yet.
	_, err = bob.RPC.Networking.Connect(ctx, &networking.ConnectRequest{
		Addrs: hmnet.AddrInfoToStrings(alice.Net.AddrInfo()),
	})
	require.NoError(t, err)

	time.Sleep(time.Millisecond * 300)
	// Bob should not have aliceToyota yet since he hasn't subscribed.
	_, err = bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: aliceToyota.Account,
		Path:    aliceToyota.Path,
	})
	require.Error(t, err)

	time.Sleep(time.Millisecond * 100)
	_, err = bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: aliceToyota.Account,
		Path:    aliceToyota.Path,
	})
	require.Error(t, err)

	// Phase 3: Bob subscribes to aliceToyota (non-recursively).
	_, err = bob.RPC.Activity.Subscribe(ctx, &activity.SubscribeRequest{
		Account:   aliceToyota.Account,
		Path:      aliceToyota.Path,
		Recursive: false,
	})
	require.NoError(t, err)

	// Verify subscription is registered.
	res, err := bob.RPC.Activity.ListSubscriptions(ctx, &activity.ListSubscriptionsRequest{})
	require.NoError(t, err)
	require.Len(t, res.Subscriptions, 1)
	require.Equal(t, aliceToyota.Account, res.Subscriptions[0].Account)
	require.Equal(t, aliceToyota.Path, res.Subscriptions[0].Path)
	time.Sleep(time.Millisecond * 100)

	// Alice should not have Bob's home yet (they are not bidirectionally connected for syncing).
	_, err = alice.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: bobHome.Account,
		Path:    bobHome.Path,
	})
	require.Error(t, err)

	// After subscription, Bob should now have aliceToyota via syncing.
	var bobGotAliceToyota *documents.Document

	require.Eventually(t, func() bool {
		var err error

		bobGotAliceToyota, err = bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: aliceToyota.Account,
			Path:    aliceToyota.Path,
		})

		return err == nil
	}, syncTimeout, syncPollInterval, "Bob should receive aliceToyota via subscription")
	require.Equal(t, aliceToyota.Content, bobGotAliceToyota.Content)

	// Phase 4: Verify non-recursive subscription behavior.
	// We should not sync aliceHonda since the subscription is not recursive.
	_, err = bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: aliceHonda.Account,
		Path:    aliceHonda.Path,
	})
	require.Error(t, err)

	// Phase 5: Test unsubscribe.
	_, err = bob.RPC.Activity.Unsubscribe(ctx, &activity.UnsubscribeRequest{
		Account: aliceToyota.Account,
		Path:    aliceToyota.Path,
	})
	require.NoError(t, err)

	// Verify subscription is removed.
	res, err = bob.RPC.Activity.ListSubscriptions(ctx, &activity.ListSubscriptionsRequest{})
	require.NoError(t, err)
	require.Len(t, res.Subscriptions, 0)

	// Phase 6: Test multiple overlapping subscriptions (non-recursive + recursive to parent).
	// Subscribe to a sibling path to ensure we handle multiple subscriptions correctly.
	_, err = bob.RPC.Activity.Subscribe(ctx, &activity.SubscribeRequest{
		Account:   aliceHonda.Account,
		Path:      "/cars/tesla",
		Recursive: false,
	})
	require.NoError(t, err)

	// Verify first subscription is registered.
	res, err = bob.RPC.Activity.ListSubscriptions(ctx, &activity.ListSubscriptionsRequest{})
	require.NoError(t, err)
	require.Len(t, res.Subscriptions, 1)
	require.Equal(t, aliceHonda.Account, res.Subscriptions[0].Account)
	require.Equal(t, "/cars/tesla", res.Subscriptions[0].Path)
	require.False(t, res.Subscriptions[0].Recursive)

	time.Sleep(time.Millisecond * 100)
	// Subscribe recursively to parent path (/cars) to get aliceHonda (/cars/honda).
	_, err = bob.RPC.Activity.Subscribe(ctx, &activity.SubscribeRequest{
		Account:   aliceHonda.Account,
		Path:      "/cars",
		Recursive: true,
	})
	require.NoError(t, err)

	// Verify second subscription is registered.
	res, err = bob.RPC.Activity.ListSubscriptions(ctx, &activity.ListSubscriptionsRequest{})
	require.NoError(t, err)
	require.Len(t, res.Subscriptions, 2)
	subscriptionPaths := []string{res.Subscriptions[0].Path, res.Subscriptions[1].Path}
	require.Contains(t, subscriptionPaths, "/cars/tesla")
	require.Contains(t, subscriptionPaths, "/cars")

	// Recursive subscription to /cars should allow Bob to receive aliceHonda (/cars/honda).
	var bobGotAliceHonda *documents.Document

	require.Eventually(t, func() bool {
		var err error

		bobGotAliceHonda, err = bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: aliceHonda.Account,
			Path:    aliceHonda.Path,
		})

		return err == nil
	}, syncTimeout, syncPollInterval, "Bob should receive aliceHonda via subscription")
	require.Equal(t, aliceHonda.Content, bobGotAliceHonda.Content)

	// Verify Bob is connected to Alice before testing update propagation.
	peers, err := bob.RPC.Networking.ListPeers(ctx, &networking.ListPeersRequest{PageSize: 100})
	require.NoError(t, err)
	require.Len(t, peers.Peers, 1, "Bob should be connected to Alice")

	// Phase 7: Verify Alice's home document is still inaccessible (Bob not subscribed).
	_, err = bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: aliceHome.Account,
		Path:    aliceHome.Path,
	})
	require.Error(t, err, "bob is not explicitly subscribed to alice's home, so should not have it")

	// Phase 8: Test update propagation through subscriptions.
	t.Logf("Phase 8 starting at %v", time.Now())
	aliceHondaUpdated, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		BaseVersion:    aliceHonda.Version,
		Path:           "/cars/honda",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Modified Content",
				},
			}},
		},
	})
	require.NoError(t, err)
	require.NotEqual(t, aliceHonda.Version, aliceHondaUpdated.Version,
		fmt.Sprintf("Update failed: old version %s, new version %s", aliceHonda.Version, aliceHondaUpdated.Version))
	t.Logf("Alice updated /cars/honda from v%s to v%s", aliceHonda.Version, aliceHondaUpdated.Version)
	require.Eventually(t, func() bool {
		bobGotAliceHonda, err = bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: aliceHondaUpdated.Account,
			Path:    aliceHondaUpdated.Path,
		})
		require.NoError(t, err)
		t.Logf("Bob has version: %s, waiting for %s", bobGotAliceHonda.Version, aliceHondaUpdated.Version)
		return bobGotAliceHonda.Version == aliceHondaUpdated.Version
	}, time.Second*5, time.Millisecond*200, "We should get the modified version, not the previous one")

	require.Equal(t, aliceHondaUpdated.Content, bobGotAliceHonda.Content)

	// Phase 9: Test commenting on subscribed documents.
	bobComment, err := bob.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		TargetAccount: aliceHondaUpdated.Account,
		TargetPath:    aliceHondaUpdated.Path,
		TargetVersion: aliceHondaUpdated.Version,
		Content: []*documents.BlockNode{
			{
				Block: &documents.Block{Id: "b1", Type: "paragraph", Text: "Hello, Alice!"},
				Children: []*documents.BlockNode{
					{Block: &documents.Block{Id: "b2", Type: "paragraph", Text: "How are you?"}},
				},
			},
		},
		SigningKeyName: "main",
	})
	require.NoError(t, err)

	// Bob's comment should not appear in Alice's list yet (she hasn't subscribed to alice's own space).
	comments, err := alice.RPC.DocumentsV3.ListComments(ctx, &documents.ListCommentsRequest{
		TargetAccount: aliceHondaUpdated.Account,
		TargetPath:    aliceHondaUpdated.Path,
	})
	require.NoError(t, err)
	require.Len(t, comments.Comments, 0)

	// Alice subscribes to her own space to sync comments from others.
	_, err = alice.RPC.Activity.Subscribe(ctx, &activity.SubscribeRequest{
		Account:   aliceHondaUpdated.Account,
		Path:      "",
		Recursive: true,
	})
	require.NoError(t, err)

	// Verify subscription is registered.
	res, err = alice.RPC.Activity.ListSubscriptions(ctx, &activity.ListSubscriptionsRequest{})
	require.NoError(t, err)
	require.Len(t, res.Subscriptions, 1)
	require.Equal(t, aliceHondaUpdated.Account, res.Subscriptions[0].Account)
	require.Equal(t, "", res.Subscriptions[0].Path)
	require.True(t, res.Subscriptions[0].Recursive)

	// Now Alice should see Bob's comment.
	require.Eventually(t, func() bool {
		var err error

		comments, err = alice.RPC.DocumentsV3.ListComments(ctx, &documents.ListCommentsRequest{
			TargetAccount: aliceHondaUpdated.Account,
			TargetPath:    aliceHondaUpdated.Path,
		})
		return err == nil && len(comments.Comments) == 1 && comments.Comments[0].Id == bobComment.Id
	}, syncTimeout, syncPollInterval, "Alice should receive Bob's comment after subscribing to her own space")
	require.Equal(t, bobComment.Content, comments.Comments[0].Content)

	// Phase 10: Test comment replies.
	reply, err := alice.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		TargetAccount:  aliceHondaUpdated.Account,
		TargetPath:     aliceHondaUpdated.Path,
		TargetVersion:  aliceHondaUpdated.Version,
		ReplyParent:    bobComment.Id,
		Content:        []*documents.BlockNode{{Block: &documents.Block{Id: "b1", Type: "paragraph", Text: "Hello back, Bob!"}, Children: []*documents.BlockNode{{Block: &documents.Block{Id: "b2", Type: "paragraph", Text: "Love your comment"}}}}},
		SigningKeyName: "main",
		Capability:     "",
	})
	require.NoError(t, err)

	// Phase 11: Test capability delegation.
	cpb, err := alice.RPC.DocumentsV3.CreateCapability(ctx, &documents.CreateCapabilityRequest{
		SigningKeyName: "main",
		Delegate:       bobIdentity.Account.String(),
		Account:        aliceIdentity.Account.PublicKey.String(),
		Path:           aliceHonda.Path,
		Role:           documents.Role_WRITER,
	})
	require.NoError(t, err)
	require.NotNil(t, cpb)
	// Verify Alice can list her own capability.
	list, err := alice.RPC.DocumentsV3.ListCapabilities(ctx, &documents.ListCapabilitiesRequest{
		Account: aliceIdentity.Account.PublicKey.String(),
		Path:    aliceHonda.Path,
	})
	require.NoError(t, err)
	require.Len(t, list.Capabilities, 1, "must return the capability")

	// Bob should eventually see Alice's reply comment.
	require.Eventually(t, func() bool {
		comments, err = bob.RPC.DocumentsV3.ListComments(ctx, &documents.ListCommentsRequest{
			TargetAccount: aliceHondaUpdated.Account,
			TargetPath:    aliceHondaUpdated.Path,
		})
		if err != nil {
			return false
		}
		return len(comments.Comments) == 2
	}, time.Second*5, time.Millisecond*200, "We should have two comments, the initial comment and the reply")
	require.Equal(t, reply.Content, comments.Comments[1].Content)

	// Bob should eventually see the capability Alice created for him.
	var bobsCap *documents.ListCapabilitiesResponse
	require.Eventually(t, func() bool {
		var err error
		bobsCap, err = bob.RPC.DocumentsV3.ListCapabilities(ctx, &documents.ListCapabilitiesRequest{
			Account: aliceIdentity.Account.PublicKey.String(),
			Path:    aliceHonda.Path,
		})
		if err != nil {
			return false
		}
		return len(bobsCap.Capabilities) == 1
	}, time.Second*5, time.Millisecond*200, "must return the capability")

	require.Len(t, bobsCap.Capabilities, 1, "must return the capability")

	// Phase 12: Test Carol discovering and commenting on Alice's document (without subscription).
	_, err = carol.RPC.Networking.Connect(ctx, &networking.ConnectRequest{
		Addrs: hmnet.AddrInfoToStrings(alice.Net.AddrInfo()),
	})
	require.NoError(t, err)

	// Carol uses DiscoverEntity to pull aliceHonda on-demand (without subscription).
	var entity *entities.DiscoverEntityResponse

	var count int
	for {
		count++
		resp, err := carol.RPC.Entities.DiscoverEntity(ctx, &entities.DiscoverEntityRequest{
			Account: aliceHondaUpdated.Account,
			Path:    aliceHondaUpdated.Path,
		})
		require.NoError(t, err)
		if resp.Version == aliceHondaUpdated.Version {
			entity = resp
			break
		}

		time.Sleep(100 * time.Millisecond)
		if count > 100 {
			t.Fatal("Couldn't discover the document")
		}
	}

	// Verify Carol only has her own home document (she hasn't subscribed to others).
	carolRoots, err := carol.RPC.DocumentsV3.ListRootDocuments(ctx, &documents.ListRootDocumentsRequest{})
	require.NoError(t, err)
	require.Len(t, carolRoots.Documents, 1, "Carol must only have her own root document")
	require.Equal(t, carolHome.Version, carolRoots.Documents[0].Version, "Carol must only have her own root document, because she is not explicitly subscribed to other roots")

	// Carol comments on aliceHonda (discovered but not subscribed).
	carolComment, err := carol.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		TargetAccount: aliceHondaUpdated.Account,
		TargetPath:    aliceHondaUpdated.Path,
		TargetVersion: entity.Version,
		Content: []*documents.BlockNode{
			{
				Block: &documents.Block{Id: "b1", Type: "paragraph", Text: "I'm carol!"},
				Children: []*documents.BlockNode{
					{Block: &documents.Block{Id: "b2", Type: "paragraph", Text: "Hope you're well"}},
				},
			},
		},
		SigningKeyName: "main",
	})
	require.NoError(t, err)

	// Alice should receive Carol's comment via syncing.
	require.Eventually(t, func() bool {
		_, err = alice.RPC.DocumentsV3.GetComment(ctx, &documents.GetCommentRequest{
			Id: carolComment.Id,
		})
		return err == nil
	}, syncTimeout, syncPollInterval, "Alice should get Carol's comment")

	// Bob should eventually see all three comments (Bob's, Alice's reply, and Carol's).
	require.Eventually(t, func() bool {
		comments, err = bob.RPC.DocumentsV3.ListComments(ctx, &documents.ListCommentsRequest{
			TargetAccount: aliceHondaUpdated.Account,
			TargetPath:    aliceHondaUpdated.Path,
		})
		if err != nil {
			return false
		}
		return len(comments.Comments) == 3
	}, time.Second*2, time.Millisecond*100, "We should have three comments, including carol's")

	// Phase 13: Verify account isolation (commenters' profiles aren't auto-synced).
	_, err = alice.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: carolHome.Account,
	})
	require.Error(t, err, "Commenter's profiles might be missing and need to be fetched separately")

	// Bob hasn't subscribed to Carol's account.
	_, err = bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: carolIdentity.Account.PublicKey.String(),
	})
	require.Error(t, err, "bob is not subscribed to carol's home")
	time.Sleep(time.Millisecond * 100)

	// Phase 14: Test recursive subscriptions at root level.
	_, err = bob.RPC.Activity.Subscribe(ctx, &activity.SubscribeRequest{
		Account:   aliceHome.Account,
		Path:      "",
		Recursive: true,
	})
	require.NoError(t, err)

	// Verify subscription is registered.
	res, err = bob.RPC.Activity.ListSubscriptions(ctx, &activity.ListSubscriptionsRequest{})
	require.NoError(t, err)
	require.Len(t, res.Subscriptions, 3, "Bob should have 3 subscriptions: /cars/tesla, /cars, and root")
	subscriptionPaths = []string{res.Subscriptions[0].Path, res.Subscriptions[1].Path, res.Subscriptions[2].Path}
	require.Contains(t, subscriptionPaths, "/cars/tesla")
	require.Contains(t, subscriptionPaths, "/cars")
	require.Contains(t, subscriptionPaths, "")

	time.Sleep(time.Millisecond * 100)

	// Bob should now receive Alice's home document since he subscribed recursively.
	require.Eventually(t, func() bool {
		docGotten, err := bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: aliceHome.Account,
			Path:    aliceHome.Path,
		})
		if err != nil {
			return false
		}
		return len(aliceHome.Content) == len(docGotten.Content)
	}, time.Second*2, time.Millisecond*100, "Bob should get Alice's home document")

	// Phase 15: Verify access control for non-owned accounts.
	// Bob should not have access to documents in accounts he doesn't own or subscribe to.
	_, err = bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: davidInAliceHome.Account,
		Path:    davidInAliceHome.Path,
	})
	require.Error(t, err)
}

// TestHotDiscoveryDeliversCommentsFast verifies the interactive delivery path:
// a subscriber whose background pull interval is effectively disabled (1h)
// still receives a brand-new comment within seconds while it hot-touches the
// subscribed space via DiscoverEntity — the way the desktop app polls
// discovery for the resource on screen. This locks in two scheduler
// behaviors: a hot touch pulls a subscription's far-out next run within the
// hot cooldown, and a subscription with a live heartbeat reschedules on the
// cooldown instead of the interval.
func TestHotDiscoveryDeliversCommentsFast(t *testing.T) {
	t.Parallel()

	// Alice is the author (site-like); her sync cadence is irrelevant here.
	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	aliceIdentity := coretest.NewTester("alice")

	// Bob's background pull is effectively disabled: anything arriving after
	// the initial subscription round must come through hot discovery.
	bobCfg := makeTestConfig(t)
	bobCfg.Syncing.Interval = time.Hour
	bobCfg.Syncing.WarmupDuration = time.Millisecond
	bob := makeTestApp(t, "bob", bobCfg, true)

	ctx := context.Background()

	// Alice needs a home document: it makes Bob's space discovery complete
	// with a non-empty result, so his hot touches exercise the cooldown
	// rescheduling rather than the empty-result retry path.
	_, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b1", Type: "paragraph", Text: "Home"},
			}},
		},
	})
	require.NoError(t, err)

	aliceDoc, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		Path:           "/watched",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Watched doc"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b1", Type: "paragraph", Text: "Hello"},
			}},
		},
	})
	require.NoError(t, err)

	_, err = bob.RPC.Networking.Connect(ctx, &networking.ConnectRequest{
		Addrs: hmnet.AddrInfoToStrings(alice.Net.AddrInfo()),
	})
	require.NoError(t, err)

	// Bob subscribes to Alice's whole space; the fresh subscription runs one
	// immediate round that brings the current state over.
	_, err = bob.RPC.Activity.Subscribe(ctx, &activity.SubscribeRequest{
		Account:   aliceDoc.Account,
		Path:      "",
		Recursive: true,
	})
	require.NoError(t, err)

	require.Eventually(t, func() bool {
		doc, err := bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: aliceDoc.Account,
			Path:    aliceDoc.Path,
		})
		return err == nil && doc.Version == aliceDoc.Version
	}, time.Second*10, time.Millisecond*100, "initial subscription round must bring the document over")

	// Let the initial round fully settle so the subscription is parked on its
	// 1h interval before the comment even exists.
	time.Sleep(time.Second * 2)

	aliceComment, err := alice.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		TargetAccount:  aliceDoc.Account,
		TargetPath:     aliceDoc.Path,
		TargetVersion:  aliceDoc.Version,
		Content:        []*documents.BlockNode{{Block: &documents.Block{Id: "b1", Type: "paragraph", Text: "Do you see my comment?"}}},
		SigningKeyName: "main",
	})
	require.NoError(t, err)

	// Control: with the pull parked and nothing viewed, the comment must not
	// arrive on its own.
	time.Sleep(time.Second * 2)
	comments, err := bob.RPC.DocumentsV3.ListComments(ctx, &documents.ListCommentsRequest{
		TargetAccount: aliceDoc.Account,
		TargetPath:    aliceDoc.Path,
	})
	require.NoError(t, err)
	require.Empty(t, comments.Comments, "comment must not arrive while the pull is parked and nothing is viewed")

	// Bob starts "viewing" the space: hot-touch discovery on the subscribed
	// key, like the desktop app polls for the resource on screen. The comment
	// must arrive within seconds (touch pulls the run within the ~10s hot
	// cooldown) despite the 1h pull interval.
	viewingSince := time.Now()
	require.Eventually(t, func() bool {
		_, err := bob.RPC.Entities.DiscoverEntity(ctx, &entities.DiscoverEntityRequest{
			Account:   aliceDoc.Account,
			Recursive: true,
		})
		require.NoError(t, err)

		comments, err := bob.RPC.DocumentsV3.ListComments(ctx, &documents.ListCommentsRequest{
			TargetAccount: aliceDoc.Account,
			TargetPath:    aliceDoc.Path,
		})
		require.NoError(t, err)
		return len(comments.Comments) == 1
	}, time.Second*20, time.Millisecond*250, "hot discovery must deliver the comment within seconds despite the parked pull")
	t.Logf("comment arrived %v after viewing started", time.Since(viewingSince))

	got, err := bob.RPC.DocumentsV3.GetComment(ctx, &documents.GetCommentRequest{Id: aliceComment.Id})
	require.NoError(t, err)
	require.Equal(t, aliceComment.Content, got.Content)
}

func TestRelatedMaterials(t *testing.T) {
	t.Parallel()
	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	ctx := context.Background()
	aliceIdentity := coretest.NewTester("alice")
	bobIdentity := coretest.NewTester("bob")
	carolIdentity := coretest.NewTester("carol")

	// Register bob and carol keys in alice's daemon
	require.NoError(t, alice.Storage.KeyStore().StoreKey(ctx, "bob", bobIdentity.Account))
	require.NoError(t, alice.Storage.KeyStore().StoreKey(ctx, "carol", carolIdentity.Account))

	// Create home documents for all 3 keys
	aliceHome, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice Home"},
			}},
		},
	})
	require.NoError(t, err)

	bobHome, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        bobIdentity.Account.PublicKey.String(),
		Path:           "",
		SigningKeyName: "bob",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Bob Home"},
			}},
		},
	})
	require.NoError(t, err)

	carolHome, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        carolIdentity.Account.PublicKey.String(),
		Path:           "",
		SigningKeyName: "carol",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Carol Home"},
			}},
		},
	})
	require.NoError(t, err)

	// Update Alice's profile
	_, err = alice.RPC.DocumentsV3.UpdateProfile(ctx, &documents.UpdateProfileRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		Profile:        &documents.Profile{Name: "Alice"},
		SigningKeyName: "main",
	})
	require.NoError(t, err)

	// Create /cars/jp document
	carsJp, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		Path:           "/cars/jp",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Japanese Cars"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Japanese cars overview",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Create /cars/jp/honda document
	carsJpHonda, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		Path:           "/cars/jp/honda",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Honda"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Honda is great",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Create /cars/jp/toyota document
	carsJpToyota, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		Path:           "/cars/jp/toyota",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Toyota"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Toyota is reliable",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Update /cars/jp to have links to honda and toyota
	updatedCarsJP, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		Path:           "/cars/jp",
		BaseVersion:    carsJp.Version,
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "", LeftSibling: "b1"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b2",
					Type: "paragraph",
					Text: "Link to Honda",
					Link: "hm://" + carsJpHonda.Account + carsJpHonda.Path,
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b3", Parent: "", LeftSibling: "b2"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b3",
					Type: "paragraph",
					Text: "Link to Toyota",
					Link: "hm://" + carsJpToyota.Account + carsJpToyota.Path,
				},
			}},
		},
	})
	require.NoError(t, err)

	// Bob creates /alices-cars document in his account with link to alice's /cars/jp
	bobAlicesCars, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        bobIdentity.Account.PublicKey.String(),
		Path:           "/alices-cars",
		SigningKeyName: "bob",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice's Cars"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Referencing Alice's Japanese cars collection",
					Link: "hm://" + carsJp.Account + carsJp.Path,
				},
			}},
		},
	})
	require.NoError(t, err)
	_ = bobAlicesCars

	// Create a file for Carol's comment
	const fileSize = 4 * 1024 * 1024
	var fileCID cid.Cid
	{
		r := io.LimitReader(rand.New(rand.NewSource(1)), fileSize)
		dag := alice.Index.DAGService()
		f, err := ipfs.WriteUnixFSFile(dag, r)
		require.NoError(t, err)
		fileCID = f.Cid()

		// Upload it into the area of Alice's home, which the comment is on.
		blks, err := alice.Index.HeldFiles(ctx, []cid.Cid{fileCID})
		require.NoError(t, err)
		require.NoError(t, alice.Index.Place(ctx, blob.Send{
			Area:   blob.Area{Space: aliceIdentity.Account.Principal(), Kind: blob.AreaDefault},
			Origin: blob.OriginLocal,
		}, blks))
	}

	// Carol creates a comment on Alice's home.
	_, err = alice.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		TargetAccount: aliceHome.Account,
		TargetPath:    aliceHome.Path,
		TargetVersion: aliceHome.Version,
		Content: []*documents.BlockNode{
			{
				Block: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Nice collection!",
					Link: "ipfs://" + fileCID.String(),
				},
				Children: []*documents.BlockNode{
					{Block: &documents.Block{Id: "b2", Type: "paragraph", Text: "Attached a file"}},
				},
			},
		},
		SigningKeyName: "carol",
	})
	require.NoError(t, err)

	_ = bobHome
	_ = aliceHome
	_ = carolHome
	_ = updatedCarsJP

	conn, release, err := alice.Storage.DB().ReadConn(t.Context())
	require.NoError(t, err)

	blobCount, err := sqlitex.QueryOne[int64](conn, "SELECT count() FROM blobs")
	require.NoError(t, err)
	release()

	// Everything a node holds is something a peer can sync from it: a write
	// filed in a sync index, or a file block live in an area, which peers
	// fetch by root.
	seen := make(map[cid.Cid]struct{})
	conn, release, err = alice.Storage.DB().ReadConn(t.Context())
	require.NoError(t, err)

	require.NoError(t, sqlitex.Exec(conn, `
		SELECT b.codec, b.multihash FROM sync_items si JOIN blobs b ON b.id = si.blob
		UNION
		SELECT b.codec, b.multihash FROM blob_placements p JOIN blobs b ON b.id = p.blob
		WHERE p.live AND b.codec IN (85, 112)
	`, func(stmt *sqlite.Stmt) error {
		seen[cid.NewCidV1(uint64(stmt.ColumnInt64(0)), bytes.Clone(stmt.ColumnBytes(1)))] = struct{}{} //nolint:gosec
		return nil
	}))

	release()

	allBlobs := slices.Collect(maps.Keys(seen))

	if blobCount != int64(len(allBlobs)) {
		conn, release, err := alice.Storage.DB().ReadConn(t.Context())
		require.NoError(t, err)
		defer release()
		require.NoError(t, sqlitex.Exec(conn, `
			SELECT b.codec, b.multihash, COALESCE(sb.type, ''), (SELECT group_concat(a.node || ':' || p.live) FROM blob_placements p JOIN areas a ON a.id = p.area WHERE p.blob = b.id)
			FROM blobs b
			LEFT JOIN structural_blobs sb ON sb.id = b.id
			ORDER BY b.id
		`, func(stmt *sqlite.Stmt) error {
			c := cid.NewCidV1(uint64(stmt.ColumnInt64(0)), stmt.ColumnBytes(1)) //nolint:gosec
			if _, ok := seen[c]; !ok {
				t.Logf("in no sync index: %s %s placed=%s", c, stmt.ColumnText(2), stmt.ColumnText(3))
			}

			return nil
		}))

		t.Fatalf("Sync indexes and live files didn't find all the blobs. Want = %d, got = %d. See DB dump above.", blobCount, len(allBlobs))
	}
}

func TestPushing_Deletes(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	// Create two peers.
	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	aliceIdentity := coretest.NewTester("alice").Account
	bob := makeTestApp(t, "bob", makeTestConfig(t), true)

	_, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.PublicKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice from the Wonderland"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Hello",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "b1", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b2",
					Type: "paragraph",
					Text: "World!",
				},
			}},
		},
	})
	require.NoError(t, err)

	aliceHonda, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.PublicKey.String(),
		Path:           "/cars/honda",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Why Honda rocks"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Because it sounds great",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "b1", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b2",
					Type: "paragraph",
					Text: "Quote anyways 2",
				},
			}},
		},
	})
	require.NoError(t, err)

	ref, err := alice.RPC.DocumentsV3.CreateRef(ctx, &documents.CreateRefRequest{
		Account:        aliceHonda.Account,
		Path:           aliceHonda.Path,
		SigningKeyName: "main",
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Tombstone_{
				Tombstone: &documents.RefTarget_Tombstone{},
			},
		},
	})
	require.NoError(t, err)
	_ = ref

	{
		_, err := alice.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: aliceHonda.Account,
			Path:    aliceHonda.Path,
		})
		require.Error(t, err, "alice's honda document must be deleted on alice's node")
	}

	pushDocuments(t, alice, bob, "hm://"+aliceHonda.Account+aliceHonda.Path)
	{
		_, err := bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: aliceHonda.Account,
			Path:    aliceHonda.Path,
		})
		require.Error(t, err, "alice's delete must propagate over to bob")
	}
}

func TestPushing(t *testing.T) {
	t.Parallel()
	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	aliceIdentity := coretest.NewTester("alice")

	bob := makeTestApp(t, "bob", makeTestConfig(t), true)
	bobIdentity := coretest.NewTester("bob")
	ctx := context.Background()

	bobHome, err := createTestDocumentChange(ctx, t, bob, &apitest.DocumentChangeRequest{
		Account:        bobIdentity.Account.PublicKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Bob not from the Wonderland"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Hello",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "b1", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b2",
					Type: "paragraph",
					Text: "World!",
				},
			}},
		},
	})
	require.NoError(t, err)

	aliceHome, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice from the Wonderland"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Hello",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "b1", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b2",
					Type: "paragraph",
					Text: "World!",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Now Alice creates an agent capability for bob's key.
	_, err = bob.RPC.DocumentsV3.CreateCapability(ctx, &documents.CreateCapabilityRequest{
		SigningKeyName: "main",
		Account:        bobIdentity.Account.PublicKey.String(),
		Delegate:       aliceIdentity.Account.PublicKey.String(),
		Role:           documents.Role_AGENT,
		Label:          "Impersonation capability for Bob",
	})
	require.NoError(t, err)

	aliceToyota, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		Path:           "/cars/toyota",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Why Toyota rocks"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Because it sounds great",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "b1", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b2",
					Type: "paragraph",
					Text: "Quote anyways",
				},
			}},
		},
	})
	require.NoError(t, err)

	aliceHonda, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		Path:           "/cars/honda",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Why Honda rocks"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Because it sounds great",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "b1", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b2",
					Type: "paragraph",
					Text: "Quote anyways 2",
				},
			}},
		},
	})
	require.NoError(t, err)

	bobSubaru, err := createTestDocumentChange(ctx, t, bob, &apitest.DocumentChangeRequest{
		Account:        bobIdentity.Account.PublicKey.String(),
		Path:           "/cars/subaru",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Why Subaru rallies"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Best car in the world",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "b1", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b2",
					Type: "paragraph",
					Text: "Quote anyways 3",
				},
			}},
		},
	})
	require.NoError(t, err)

	_, err = bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: aliceToyota.Account,
		Path:    aliceToyota.Path,
	})
	require.Error(t, err)

	var toyotaIRI = "hm://" + aliceToyota.Account + aliceToyota.Path

	pushDocuments(t, alice, bob, toyotaIRI)

	bobGotAliceToyota, err := bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: aliceToyota.Account,
		Path:    aliceToyota.Path,
	})
	require.NoError(t, err)
	require.Equal(t, aliceToyota.Content, bobGotAliceToyota.Content)

	bobGotAliceHome, err := bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: aliceHome.Account,
		Path:    aliceHome.Path,
	})
	require.NoError(t, err)
	require.Equal(t, aliceHome.Content, bobGotAliceHome.Content)

	_, err = bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: aliceHonda.Account,
		Path:    aliceHonda.Path,
	})
	require.Error(t, err, "Honda is not yet related to Toyota so should not have been pushed")
	aliceHondaUpdated, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		BaseVersion:    aliceHonda.Version,
		Path:           aliceHonda.Path,
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Here is a link to Toyota",
					Link: "hm://" + aliceToyota.Account + aliceToyota.Path,
				},
			}},
		},
	})
	require.NoError(t, err)
	require.NotEqual(t, aliceHonda.Version, aliceHondaUpdated.Version)

	pushDocuments(t, alice, bob, toyotaIRI)

	_, err = bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: aliceHonda.Account,
		Path:    aliceHonda.Path,
	})
	require.NoError(t, err, "A Backlink from Honda to toyota should cause Honda to be pushed")

	var link = "hm://" + aliceHonda.Account + aliceHonda.Path
	aliceToyotaUpdated, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		BaseVersion:    aliceToyota.Version,
		Path:           "/cars/toyota",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Modified Content",
					Link: link,
				},
			}},
		},
	})
	require.NoError(t, err)
	require.NotEqual(t, aliceHonda.Version, aliceHondaUpdated.Version)

	pushDocuments(t, alice, bob, toyotaIRI)

	bobGotAliceHonda, err := bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: aliceHonda.Account,
		Path:    aliceHonda.Path,
	})
	require.NoError(t, err, "A direct link to Honda from Toyota should cause Honda to be pushed")
	require.Equal(t, aliceHondaUpdated.Content, bobGotAliceHonda.Content)

	bobGotAliceToyotaUpdated, err := bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: aliceToyotaUpdated.Account,
		Path:    aliceToyotaUpdated.Path,
	})
	require.NoError(t, err, "Toyota document should be available")
	require.Equal(t, aliceToyotaUpdated.Content, bobGotAliceToyotaUpdated.Content)

	// Add a random UnixFS file on Bob.
	// Make sure the file is bigger than min chunk size to make sure it's split into multiple blocks.
	const randomFileSize = 4 * 1024 * 1024

	var fileCID cid.Cid
	{
		r := io.LimitReader(rand.New(rand.NewSource(1)), randomFileSize)
		dag := bob.Index.DAGService()
		f, err := ipfs.WriteUnixFSFile(dag, r)
		require.NoError(t, err)
		fileCID = f.Cid()

		// Upload it into the area of the document Bob comments on, as the
		// app does, so it goes wherever that document goes.
		blks, err := bob.Index.HeldFiles(ctx, []cid.Cid{fileCID})
		require.NoError(t, err)
		require.NoError(t, bob.Index.Place(ctx, blob.Send{
			Area:   blob.Area{Space: aliceIdentity.Account.Principal(), Kind: blob.AreaDefault},
			Origin: blob.OriginLocal,
		}, blks))
	}

	bobCommentWithlinks, err := bob.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		TargetAccount: bobGotAliceToyotaUpdated.Account,
		TargetPath:    bobGotAliceToyotaUpdated.Path,
		TargetVersion: bobGotAliceToyotaUpdated.Version,
		Content: []*documents.BlockNode{
			{
				Block: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Link to subaru",
					Link: "hm://" + bobSubaru.Account + bobSubaru.Path,
				},
				Children: []*documents.BlockNode{
					{Block: &documents.Block{Id: "b2", Type: "paragraph", Text: "Child of link to subaru"}},
				},
			},
		},
		SigningKeyName: "main",
	})
	require.NoError(t, err)

	_, err = alice.RPC.DocumentsV3.GetComment(ctx, &documents.GetCommentRequest{
		Id: bobCommentWithlinks.Id,
	})
	require.Error(t, err, "Alice must not have Bob's comment with links")

	_, err = alice.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: bobHome.Account,
		Path:    bobHome.Path,
	})
	require.Error(t, err, "Alice must not have Bob's home document")

	_, err = alice.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: bobSubaru.Account,
		Path:    bobSubaru.Path,
	})
	require.Error(t, err, "Alice must not have Bob's Subaru document")

	pushDocuments(t, bob, alice, "hm://"+aliceToyotaUpdated.Account+aliceToyotaUpdated.Path)

	aliceGotBobsCommentWithLinks, err := alice.RPC.DocumentsV3.GetComment(ctx, &documents.GetCommentRequest{
		Id: bobCommentWithlinks.Id,
	})
	require.NoError(t, err, "Alice should have gotten Bob's comment with links after the push")
	require.Equal(t, bobCommentWithlinks.Content, aliceGotBobsCommentWithLinks.Content)

	aliceGotBobsHome, err := alice.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: bobHome.Account,
		Path:    bobHome.Path,
	})
	require.NoError(t, err, "Bob's Home should be there as well now")
	require.Equal(t, bobHome.Content, aliceGotBobsHome.Content)

	aliceGotSubaru, err := alice.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: bobSubaru.Account,
		Path:    bobSubaru.Path,
	})
	require.NoError(t, err, "Alice should have gotten Subaru document after the push")
	require.Equal(t, bobSubaru.Content, aliceGotSubaru.Content)

	bobComment, err := bob.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		TargetAccount: aliceHondaUpdated.Account,
		TargetPath:    aliceHondaUpdated.Path,
		TargetVersion: aliceHondaUpdated.Version,
		Content: []*documents.BlockNode{
			{
				Block: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "I'm carbobol!",
					Link: "ipfs://" + fileCID.String(),
				},
				Children: []*documents.BlockNode{
					{Block: &documents.Block{Id: "b2", Type: "paragraph", Text: "Child of media file"}},
				},
			},
		},
		SigningKeyName: "main",
	})
	require.NoError(t, err)

	_, err = alice.RPC.DocumentsV3.GetComment(ctx, &documents.GetCommentRequest{
		Id: bobComment.Id,
	})
	require.Error(t, err, "Alice must not have Bob's comment on honda")

	// Alice claims Bob as alias.
	_, err = alice.RPC.DocumentsV3.CreateAlias(ctx, &documents.CreateAliasRequest{
		SigningKeyName: "main",
		AliasAccount:   bobIdentity.Account.PublicKey.String(),
	})
	require.NoError(t, err)

	pushDocuments(t, bob, alice, "hm://"+aliceHondaUpdated.Account+aliceHondaUpdated.Path)

	aliceGotBobsComment, err := alice.RPC.DocumentsV3.GetComment(ctx, &documents.GetCommentRequest{
		Id: bobComment.Id,
	})
	require.NoError(t, err, "Alice should have gotten Bob's comment after the push")
	require.Equal(t, bobComment.Content, aliceGotBobsComment.Content)

	// Check that Alice got file linked in Bob's comment.
	{
		dag := alice.Index.DAGService()
		root, err := dag.Get(t.Context(), fileCID)
		require.NoError(t, err)
		fileNode, err := unixfile.NewUnixfsFile(t.Context(), dag, root)
		require.NoError(t, err)

		file := fileNode.(files.File)
		n, err := io.Copy(io.Discard, file)
		require.NoError(t, err)

		require.Equal(t, int64(randomFileSize), n, "file received by Alice must be the same size as Bob created it")
	}

	aliceHomeUpdated, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		BaseVersion:    aliceHome.Version,
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Bye world",
					Link: link,
				},
			}},
		},
	})
	require.NoError(t, err)
	require.NotEqual(t, aliceHome.Version, aliceHomeUpdated.Version)

	aliceComment, err := alice.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		TargetAccount: aliceHondaUpdated.Account,
		TargetPath:    aliceHondaUpdated.Path,
		TargetVersion: aliceHondaUpdated.Version,

		Content: []*documents.BlockNode{
			{
				Block: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "I'm Alice commenting on my own Honda doc",
				},
			},
		},
		SigningKeyName: "main",
	})
	require.NoError(t, err)

	_, err = bob.RPC.DocumentsV3.GetComment(ctx, &documents.GetCommentRequest{
		Id: aliceComment.Id,
	})
	require.Error(t, err, "Bob must not have Alice's comment on honda")

	oldAliceHome, err := bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: aliceHome.Account,
		Path:    aliceHome.Path,
	})
	require.NoError(t, err, "Bob must have Alice's old home document")
	require.NotEqual(t, aliceHomeUpdated.Version, oldAliceHome.Version, "Bob must have old version of Alice's home document")
	pushDocuments(t, alice, bob, "hm://"+aliceHomeUpdated.Account+aliceHomeUpdated.Path)

	bobGotComment, err := bob.RPC.DocumentsV3.GetComment(ctx, &documents.GetCommentRequest{
		Id: aliceComment.Id,
	})
	require.NoError(t, err, "Bob should have gotten Alice's comment after the push")
	require.Equal(t, aliceComment.Content, bobGotComment.Content)

	bobGotAliceHomeUpdated, err := bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: aliceHomeUpdated.Account,
		Path:    aliceHomeUpdated.Path,
	})
	require.NoError(t, err, "Bob must have Alice's updated home document")
	require.Equal(t, aliceHomeUpdated.Content, bobGotAliceHomeUpdated.Content)
}

func TestPushing_ProfileRedirect(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	bob := makeTestApp(t, "bob", makeTestConfig(t), true)

	aliceIdentity := coretest.NewTester("alice")
	bobIdentity := coretest.NewTester("bob")

	aliceHome, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceIdentity.Account.PublicKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice Home"},
			}},
		},
	})
	require.NoError(t, err)

	_, err = createTestDocumentChange(ctx, t, bob, &apitest.DocumentChangeRequest{
		Account:        bobIdentity.Account.PublicKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Bob Home"},
			}},
		},
	})
	require.NoError(t, err)

	_, err = alice.RPC.DocumentsV3.CreateCapability(ctx, &documents.CreateCapabilityRequest{
		SigningKeyName: "main",
		Delegate:       bobIdentity.Account.PublicKey.String(),
		Account:        aliceIdentity.Account.PublicKey.String(),
		Role:           documents.Role_AGENT,
		Label:          "Bob aliasing Alice",
	})
	require.NoError(t, err)

	pushDocuments(t, alice, bob, "hm://"+aliceHome.Account+aliceHome.Path)

	_, err = bob.RPC.DocumentsV3.CreateAlias(ctx, &documents.CreateAliasRequest{
		SigningKeyName: "main",
		AliasAccount:   aliceIdentity.Account.PublicKey.String(),
	})
	require.NoError(t, err)

	_, err = bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: aliceHome.Account,
		Path:    aliceHome.Path,
	})
	require.NoError(t, err)

	bobComment, err := bob.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		TargetAccount: aliceHome.Account,
		TargetPath:    aliceHome.Path,
		TargetVersion: aliceHome.Version,
		Content: []*documents.BlockNode{
			{Block: &documents.Block{Id: "b1", Type: "paragraph", Text: "Bob comment"}},
		},
		SigningKeyName: "main",
	})
	require.NoError(t, err)

	pushDocuments(t, bob, alice, "hm://"+aliceHome.Account+aliceHome.Path)

	_, err = alice.RPC.DocumentsV3.GetComment(ctx, &documents.GetCommentRequest{Id: bobComment.Id})
	require.NoError(t, err)

	aliasedBob, err := alice.RPC.DocumentsV3.GetAccount(ctx, &documents.GetAccountRequest{
		Id: bobIdentity.Account.PublicKey.String(),
	})
	require.NoError(t, err)
	require.Equal(t, aliceIdentity.Account.PublicKey.String(), aliasedBob.AliasAccount, "bob profile must redirect to alice")
}

func TestBug_BrokenFormattingAnnotations(t *testing.T) {
	t.Parallel()

	dmn := makeTestApp(t, "alice", makeTestConfig(t), true)
	ctx := context.Background()
	alice := coretest.NewTester("alice").Account.Principal()

	doc, err := createTestDocumentChange(ctx, t, dmn, apitest.NewChangeBuilder(alice, "", "", "main").
		SetMetadata("title", "Alice from the Wonderland").
		MoveBlock("b1", "", "").
		ReplaceBlock("b1", "paragraph", "Hello world", &documents.Annotation{Type: "bold", Starts: []int32{0}, Ends: []int32{5}}).
		MoveBlock("b2", "b1", "").
		ReplaceBlock("b2", "paragraph", "World!").
		Build(),
	)
	require.NoError(t, err)
	require.NotNil(t, doc)
}

func TestBug_LeftOverDocumentsAfterDelete(t *testing.T) {
	t.Parallel()

	dmn := makeTestApp(t, "alice", makeTestConfig(t), true)
	ctx := context.Background()
	alice := coretest.NewTester("alice").Account.Principal()

	// Create initial document.
	doc, err := createTestDocumentChange(ctx, t, dmn, &apitest.DocumentChangeRequest{
		Account:        alice.String(),
		Path:           "/test/doc",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Original Document"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Initial content",
				},
			}},
		},
	})
	require.NoError(t, err)
	require.NotNil(t, doc)

	// Create new ref to supercede the previous one.
	newRef, err := dmn.RPC.DocumentsV3.CreateRef(ctx, &documents.CreateRefRequest{
		Account:        alice.String(),
		Path:           "/test/doc",
		SigningKeyName: "main",
		Generation:     doc.GenerationInfo.Generation + 10,
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Version_{
				Version: &documents.RefTarget_Version{
					Genesis: doc.Genesis,
					Version: doc.Version,
				},
			},
		},
	})
	require.NoError(t, err)
	require.NotNil(t, newRef)

	// Delete the document.
	_, err = dmn.RPC.DocumentsV3.CreateRef(ctx, &documents.CreateRefRequest{
		Account:        alice.String(),
		Path:           "/test/doc",
		SigningKeyName: "main",
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Tombstone_{},
		},
		Generation: newRef.GenerationInfo.Generation,
	})
	require.NoError(t, err)

	// List documents to verify the deleted ref doesn't appear
	docs, err := dmn.RPC.DocumentsV3.ListDocuments(ctx, &documents.ListDocumentsRequest{
		Account: alice.String(),
	})
	require.NoError(t, err)

	require.Len(t, docs.Documents, 0, "deleted document must not reveal previous generations in the list")

	_, err = dmn.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: doc.Account,
		Path:    doc.Path,
	})
	require.Error(t, err)
}

func TestKeyDelegation(t *testing.T) {
	t.Parallel()

	dmn := makeTestApp(t, "alice", makeTestConfig(t), true)
	ctx := t.Context()
	alice := coretest.NewTester("alice").Account.Principal()
	bob := coretest.NewTester("bob").Account.Principal()

	// Alice creates her home document.
	aliceHome, err := createTestDocumentChange(ctx, t, dmn, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.String(),
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetAttribute_{
				SetAttribute: &documents.DocumentChange_SetAttribute{
					Key: []string{"name"},
					Value: &documents.DocumentChange_SetAttribute_StringValue{
						StringValue: "Alice from the Wonderland",
					},
				},
			}},
		},
	})
	require.NoError(t, err)

	// Bob, whom in this case we treat as if it was Alice's phone or other device,
	// also creates his home document.
	require.NoError(t, dmn.RPC.Daemon.RegisterAccount(ctx, "bob", coretest.NewTester("bob").Account))
	_, err = createTestDocumentChange(ctx, t, dmn, &apitest.DocumentChangeRequest{
		SigningKeyName: "bob",
		Account:        bob.String(),
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetAttribute_{
				SetAttribute: &documents.DocumentChange_SetAttribute{
					Key: []string{"name"},
					Value: &documents.DocumentChange_SetAttribute_StringValue{
						StringValue: "Bobby Web Account",
					},
				},
			}},
		},
	})
	require.NoError(t, err)

	time.Sleep(30 * time.Millisecond)

	// Now Alice creates an agent capability for bob's key.
	cpb, err := dmn.RPC.DocumentsV3.CreateCapability(ctx, &documents.CreateCapabilityRequest{
		SigningKeyName: "main",
		Delegate:       bob.String(),
		Account:        alice.String(),
		Role:           documents.Role_AGENT,
		Label:          "Phone web key",
	})
	require.NoError(t, err)
	_ = cpb

	time.Sleep(30 * time.Millisecond)

	// Bob claims Alice as alias.
	_, err = dmn.RPC.DocumentsV3.CreateAlias(ctx, &documents.CreateAliasRequest{
		SigningKeyName: "bob",
		AliasAccount:   alice.String(),
	})
	require.NoError(t, err)

	bobAcc, err := dmn.RPC.DocumentsV3.GetAccount(ctx, &documents.GetAccountRequest{
		Id: bob.String(),
	})
	require.NoError(t, err)

	require.Equal(t, alice.String(), bobAcc.AliasAccount, "bob must have alice as alias")

	// Now Bob edits alice's home document.
	_, err = createTestDocumentChange(ctx, t, dmn, &apitest.DocumentChangeRequest{
		SigningKeyName: "bob",
		Account:        alice.String(),
		BaseVersion:    aliceHome.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetAttribute_{
				SetAttribute: &documents.DocumentChange_SetAttribute{
					Key: []string{"name"},
					Value: &documents.DocumentChange_SetAttribute_StringValue{
						StringValue: "Alice from the Wonderland (updated by an agent key)",
					},
				},
			}},
		},
	})
	require.NoError(t, err)

	list, err := dmn.RPC.DocumentsV3.ListAccounts(ctx, &documents.ListAccountsRequest{})
	require.NoError(t, err)
	require.Len(t, list.Accounts, 2, "must have bob and alice accounts")

	var ids []string
	for _, x := range list.Accounts {
		item, err := dmn.RPC.DocumentsV3.GetAccount(ctx, &documents.GetAccountRequest{
			Id: x.Id,
		})
		require.NoError(t, err)
		testutil.StructsEqual(x, item).Compare(t, "account must match")
		ids = append(ids, item.Id)
	}

	batch, err := dmn.RPC.DocumentsV3.BatchGetAccounts(ctx, &documents.BatchGetAccountsRequest{
		Ids: ids,
	})
	require.NoError(t, err)
	require.Len(t, batch.Accounts, 2, "must have bob and alice accounts")
	require.Nil(t, batch.Errors, "must not have errors")

	for _, x := range list.Accounts {
		testutil.StructsEqual(x, batch.Accounts[x.Id]).Compare(t, "account must match")
	}
}

func TestDelegatedWriterSessionKeyCanWriteSubdocument(t *testing.T) {
	t.Parallel()

	dmn := makeTestApp(t, "alice", makeTestConfig(t), true)
	ctx := t.Context()

	alice := coretest.NewTester("alice").Account.Principal()
	bobTester := coretest.NewTester("bob")
	bob := bobTester.Account.Principal()
	bobSessionKey, err := core.GenerateKeyPair(core.Ed25519, crand.Reader)
	require.NoError(t, err)
	bobSession := bobSessionKey.Principal()

	require.NoError(t, dmn.RPC.Daemon.RegisterAccount(ctx, "bob", bobTester.Account))
	require.NoError(t, dmn.RPC.Daemon.RegisterAccount(ctx, "bob-session", bobSessionKey))

	podcasts, err := createTestDocumentChange(ctx, t, dmn, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.String(),
		Path:           "/podcasts",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Podcasts"},
			}},
		},
	})
	require.NoError(t, err)

	_, err = dmn.RPC.DocumentsV3.CreateCapability(ctx, &documents.CreateCapabilityRequest{
		SigningKeyName: "main",
		Delegate:       bob.String(),
		Account:        alice.String(),
		Path:           podcasts.Path,
		Role:           documents.Role_WRITER,
		Label:          "Bob can write podcasts",
	})
	require.NoError(t, err)

	_, err = dmn.RPC.DocumentsV3.CreateCapability(ctx, &documents.CreateCapabilityRequest{
		SigningKeyName: "bob",
		Delegate:       bobSession.String(),
		Account:        bob.String(),
		Role:           documents.Role_AGENT,
		Label:          "Bob's session key",
	})
	require.NoError(t, err)

	episode, err := createTestDocumentChange(ctx, t, dmn, &apitest.DocumentChangeRequest{
		SigningKeyName: "bob-session",
		Account:        alice.String(),
		Path:           "/podcasts/episode-1",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Episode 1"},
			}},
		},
	})
	require.NoError(t, err)
	require.Equal(t, alice.String(), episode.Account)
	require.Equal(t, "/podcasts/episode-1", episode.Path)
	require.Equal(t, "Episode 1", episode.Metadata.Fields["title"].GetStringValue())

	_, err = dmn.RPC.DocumentsV3.CreateRef(ctx, &documents.CreateRefRequest{
		SigningKeyName: "bob-session",
		Account:        alice.String(),
		Path:           episode.Path,
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Tombstone_{
				Tombstone: &documents.RefTarget_Tombstone{},
			},
		},
	})
	require.NoError(t, err)
}

func TestDelegatedProfileUpdate(t *testing.T) {
	t.Parallel()

	dmn := makeTestApp(t, "alice", makeTestConfig(t), true)
	ctx := t.Context()

	// Create first key (Alice).
	alice := coretest.NewTester("alice").Account.Principal()

	// Create initial profile for Alice.
	initialProfile := &documents.Profile{
		Name:        "Alice",
		Description: "Primary account holder",
	}

	_, err := dmn.RPC.DocumentsV3.UpdateProfile(ctx, &documents.UpdateProfileRequest{
		Account:        alice.String(),
		Profile:        initialProfile,
		SigningKeyName: "main",
	})
	require.NoError(t, err)

	// Verify Alice's profile was set correctly.
	aliceAccount, err := dmn.RPC.DocumentsV3.GetAccount(ctx, &documents.GetAccountRequest{
		Id: alice.String(),
	})
	require.NoError(t, err)
	require.Equal(t, initialProfile.Name, aliceAccount.Profile.Name)
	require.Equal(t, initialProfile.Icon, aliceAccount.Profile.Icon)
	require.Equal(t, initialProfile.Description, aliceAccount.Profile.Description)

	// Create second key (Bob).
	bob := coretest.NewTester("bob").Account.Principal()
	require.NoError(t, dmn.RPC.Daemon.RegisterAccount(ctx, "bob", coretest.NewTester("bob").Account))

	// Create Bob's profile.
	bobProfile := &documents.Profile{
		Name:        "Bob",
		Description: "Secondary device",
	}

	_, err = dmn.RPC.DocumentsV3.UpdateProfile(ctx, &documents.UpdateProfileRequest{
		Account:        bob.String(),
		Profile:        bobProfile,
		SigningKeyName: "bob",
	})
	require.NoError(t, err)

	// Perform device delegation - Alice delegates to Bob.
	_, err = dmn.RPC.DocumentsV3.CreateCapability(ctx, &documents.CreateCapabilityRequest{
		SigningKeyName: "main",
		Delegate:       bob.String(),
		Account:        alice.String(),
		Role:           documents.Role_AGENT,
		Label:          "Bob's device key",
	})
	require.NoError(t, err)

	time.Sleep(30 * time.Millisecond)

	// Bob claims Alice as alias.
	_, err = dmn.RPC.DocumentsV3.CreateAlias(ctx, &documents.CreateAliasRequest{
		SigningKeyName: "bob",
		AliasAccount:   alice.String(),
	})
	require.NoError(t, err)

	// Verify Bob has Alice as alias.
	bobAccount, err := dmn.RPC.DocumentsV3.GetAccount(ctx, &documents.GetAccountRequest{
		Id: bob.String(),
	})
	require.NoError(t, err)
	require.Equal(t, alice.String(), bobAccount.AliasAccount, "bob must have alice as alias")

	time.Sleep(30 * time.Millisecond)

	// Bob's delegated key can't update Alice's profile: only Alice's own key can.
	_, err = dmn.RPC.DocumentsV3.UpdateProfile(ctx, &documents.UpdateProfileRequest{
		Account:        alice.String(),
		Profile:        &documents.Profile{Name: "Alice (updated)"},
		SigningKeyName: "bob",
	})
	require.Equal(t, codes.PermissionDenied, status.Code(err))

	// Alice's own key replaces her whole profile, without merging in the old description.
	updatedProfile := &documents.Profile{
		Name: "Alice (updated)",
	}

	_, err = dmn.RPC.DocumentsV3.UpdateProfile(ctx, &documents.UpdateProfileRequest{
		Account:        alice.String(),
		Profile:        updatedProfile,
		SigningKeyName: "main",
	})
	require.NoError(t, err)

	aliceAccountUpdated, err := dmn.RPC.DocumentsV3.GetAccount(ctx, &documents.GetAccountRequest{
		Id: alice.String(),
	})
	require.NoError(t, err)
	require.Equal(t, updatedProfile.Name, aliceAccountUpdated.Profile.Name)
	require.Empty(t, aliceAccountUpdated.Profile.Icon)
	require.Empty(t, aliceAccountUpdated.Profile.Description)

	// Verify Bob's profile returns the alias.
	bobAccountUpdated, err := dmn.RPC.DocumentsV3.GetAccount(ctx, &documents.GetAccountRequest{
		Id: bob.String(),
	})
	require.NoError(t, err)
	require.Nil(t, bobAccountUpdated.Profile)
	require.Equal(t, alice.String(), bobAccountUpdated.AliasAccount)
}

func TestBug_MissingProfileAlias(t *testing.T) {
	t.Parallel()

	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	aliceKey := coretest.NewTester("alice").Account
	bobKey := coretest.NewTester("bob").Account
	ctx := t.Context()
	require.NoError(t, alice.RPC.Daemon.RegisterAccount(ctx, "bob", bobKey))

	_, err := alice.RPC.DocumentsV3.UpdateProfile(ctx, &documents.UpdateProfileRequest{
		SigningKeyName: "main",
		Account:        aliceKey.String(),
		Profile: &documents.Profile{
			Name: "Alice from the Wonderland",
		},
	})
	require.NoError(t, err)

	// Sleeps here are just to make sure timestamps of the blobs have some difference between them.

	time.Sleep(5 * time.Millisecond)

	_, err = alice.RPC.DocumentsV3.UpdateProfile(ctx, &documents.UpdateProfileRequest{
		SigningKeyName: "bob",
		Account:        bobKey.String(),
		Profile: &documents.Profile{
			Name: "Bobby",
		},
	})
	require.NoError(t, err)

	time.Sleep(5 * time.Millisecond)

	// Alice delegates to Bob.
	_, err = alice.RPC.DocumentsV3.CreateCapability(ctx, &documents.CreateCapabilityRequest{
		SigningKeyName: "main",
		Delegate:       bobKey.String(),
		Account:        must.Do2(alice.Storage.KeyStore().GetKey(ctx, "main")).String(),
		Role:           documents.Role_AGENT,
		Label:          "Bob's key",
	})
	require.NoError(t, err)

	time.Sleep(5 * time.Millisecond)

	// Bob claims Alice as an alias.
	_, err = alice.RPC.DocumentsV3.CreateAlias(ctx, &documents.CreateAliasRequest{
		SigningKeyName: "bob",
		AliasAccount:   aliceKey.String(),
	})
	require.NoError(t, err)

	carol := makeTestApp(t, "carol", makeTestConfig(t), true)

	// Carol connects to Alice.
	_, err = carol.RPC.Networking.Connect(ctx, &networking.ConnectRequest{
		Addrs: hmnet.AddrInfoToStrings(alice.Net.AddrInfo()),
	})
	require.NoError(t, err)

	// Carol discovers bob's account.
	for {
		resp, err := carol.RPC.Entities.DiscoverEntity(ctx, &entities.DiscoverEntityRequest{
			Account:   bobKey.String(),
			Path:      "",
			Recursive: true,
		})
		require.NoError(t, err)

		if resp.State == entities.DiscoveryTaskState_DISCOVERY_TASK_COMPLETED {
			break
		}

		time.Sleep(10 * time.Millisecond)
	}

	{
		resp, err := carol.RPC.DocumentsV3.GetAccount(ctx, &documents.GetAccountRequest{
			Id: bobKey.String(),
		})
		require.NoError(t, err)
		require.Equal(t, aliceKey.String(), resp.AliasAccount, "carol must discover that bob has alice as an alias")
	}
}

func TestRecursiveHomeDocumentDiscovery(t *testing.T) {
	t.Parallel()

	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	bob := makeTestApp(t, "bob", makeTestConfig(t), true)
	ctx := context.Background()

	// Get Bob's account key
	bobKey := must.Do2(bob.Storage.KeyStore().GetKey(ctx, "main"))

	// Create Bob's home document
	_, err := createTestDocumentChange(ctx, t, bob, &apitest.DocumentChangeRequest{
		Account:        bobKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Bob's Home"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Welcome to Bob's home page",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Create subdocument 1
	_, err = createTestDocumentChange(ctx, t, bob, &apitest.DocumentChangeRequest{
		Account:        bobKey.String(),
		Path:           "/projects",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Bob's Projects"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "p1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "p1",
					Type: "paragraph",
					Text: "My cool projects",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Create subdocument 2
	_, err = createTestDocumentChange(ctx, t, bob, &apitest.DocumentChangeRequest{
		Account:        bobKey.String(),
		Path:           "/notes/daily",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Daily Notes"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "n1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "n1",
					Type: "paragraph",
					Text: "Today I worked on the hypermedia project",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Create subdocument 3
	_, err = createTestDocumentChange(ctx, t, bob, &apitest.DocumentChangeRequest{
		Account:        bobKey.String(),
		Path:           "/about/me",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "About Me"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "a1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "a1",
					Type: "paragraph",
					Text: "I'm Bob, a software engineer passionate about decentralized systems",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Connect Alice and Bob
	require.NoError(t, bob.Net.ForceConnect(ctx, alice.Net.AddrInfo()))

	// Wait for connection to establish
	time.Sleep(100 * time.Millisecond)

	want, err := bob.RPC.DocumentsV3.ListDocuments(ctx, &documents.ListDocumentsRequest{
		Account:  bobKey.String(),
		PageSize: 1000,
	})
	require.NoError(t, err)
	slices.SortFunc(want.Documents, func(a, b *documents.DocumentInfo) int { return strings.Compare(a.Path, b.Path) })
	require.Len(t, want.Documents, 4, "Bob should have 4 documents in total")

	// Alice discovers Bob's home document recursively
	for {
		res, err := alice.RPC.Entities.DiscoverEntity(ctx, &entities.DiscoverEntityRequest{
			Account:   bobKey.String(),
			Path:      "",
			Recursive: true,
		})
		require.NoError(t, err)

		if res.State == entities.DiscoveryTaskState_DISCOVERY_TASK_COMPLETED {
			break
		}

		time.Sleep(10 * time.Millisecond)
	}

	// List all documents on Alice and print them
	docs, err := alice.RPC.DocumentsV3.ListDocuments(ctx, &documents.ListDocumentsRequest{
		Account: bobKey.String(),
	})
	require.NoError(t, err)
	slices.SortFunc(docs.Documents, func(a, b *documents.DocumentInfo) int { return strings.Compare(a.Path, b.Path) })

	require.Equal(t, len(want.Documents), len(docs.Documents), "Alice should have discovered all of Bob's documents")
	for i := range want.Documents {
		testutil.StructsEqual(want.Documents[i], docs.Documents[i]).
			IgnoreFields(documents.ActivitySummary{}, "IsUnread").
			Compare(t, "Document %d must match", i)
	}
}

func TestCommentDiscovery(t *testing.T) {
	t.Parallel()

	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	bob := makeTestApp(t, "bob", makeTestConfig(t), true)
	ctx := context.Background()

	// Alice creates a document.
	aliceDoc, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        must.Do2(alice.Storage.KeyStore().GetKey(ctx, "main")).String(),
		Path:           "/test-doc",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Test Document"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "This is a test document for commenting.",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Alice creates a comment on the document.
	comment, err := alice.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		TargetAccount:  aliceDoc.Account,
		TargetPath:     aliceDoc.Path,
		TargetVersion:  aliceDoc.Version,
		SigningKeyName: "main",
		Content: []*documents.BlockNode{
			{Block: &documents.Block{Id: "c1", Type: "paragraph", Text: "This is Alice's comment."}},
		},
	})
	require.NoError(t, err)

	// Connect bob to alice.
	require.NoError(t, bob.Net.ForceConnect(ctx, alice.Net.AddrInfo()))

	// Wait a little bit for the connection to warm up.
	time.Sleep(200 * time.Millisecond)

	// Bob discovers the comment.
	require.Eventually(t, func() bool {
		ok := false
		res, err := bob.RPC.Entities.DiscoverEntity(ctx, &entities.DiscoverEntityRequest{
			Account: aliceDoc.Account,
			Path:    strings.TrimPrefix(comment.Id, aliceDoc.Account), // Comment ID is a resource ID of form `{account}/{tsid}`, but we only want the path with the leading slash.
		})
		require.NoError(t, err)
		require.Equal(t, "", res.LastError, "comment discovery must not produce any errors")
		if res.Version == comment.Version {
			ok = true
		}
		return ok
	}, 3*time.Second, 100*time.Millisecond)

	// Bob should be able to get the comment now.
	bobGotComment, err := bob.RPC.DocumentsV3.GetComment(ctx, &documents.GetCommentRequest{
		Id: comment.Id,
	})
	require.NoError(t, err)

	testutil.StructsEqual(comment, bobGotComment).Compare(t, "bob must get alice's comment intact")
}

// TestCommentImageSync tests that images referenced in comments via ipfs:// links
// are synced to peers during discovery-based sync (not push-based).
// This reproduces https://github.com/seed-hypermedia/seed/issues/380.
func TestCommentImageSync(t *testing.T) {
	t.Parallel()

	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	bob := makeTestApp(t, "bob", makeTestConfig(t), true)
	ctx := context.Background()

	// Alice creates a document.
	aliceDoc, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        must.Do2(alice.Storage.KeyStore().GetKey(ctx, "main")).String(),
		Path:           "/test-doc",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Test Document"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "This is a test document for image comment syncing.",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Alice creates a multi-block image file in her IPFS blockstore.
	// 4MB ensures the file is split into multiple UnixFS chunks.
	const imageSize = 4 * 1024 * 1024
	var fileCID cid.Cid
	{
		r := io.LimitReader(rand.New(rand.NewSource(42)), imageSize)
		dag := alice.Index.DAGService()
		f, err := ipfs.WriteUnixFSFile(dag, r)
		require.NoError(t, err)
		fileCID = f.Cid()

		// Upload it into the area of the document the comment is on.
		blks, err := alice.Index.HeldFiles(ctx, []cid.Cid{fileCID})
		require.NoError(t, err)
		require.NoError(t, alice.Index.Place(ctx, blob.Send{
			Area:   blob.Area{Space: must.Do2(alice.Storage.KeyStore().GetKey(ctx, "main")).Principal(), Kind: blob.AreaDefault},
			Origin: blob.OriginLocal,
		}, blks))
	}

	// Alice creates a comment with an image link.
	comment, err := alice.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		TargetAccount:  aliceDoc.Account,
		TargetPath:     aliceDoc.Path,
		TargetVersion:  aliceDoc.Version,
		SigningKeyName: "main",
		Content: []*documents.BlockNode{
			{Block: &documents.Block{
				Id:   "c1",
				Type: "paragraph",
				Text: "Here is an image",
				Link: "ipfs://" + fileCID.String(),
			}},
		},
	})
	require.NoError(t, err)

	// Connect bob to alice.
	require.NoError(t, bob.Net.ForceConnect(ctx, alice.Net.AddrInfo()))

	// Wait a little bit for the connection to warm up.
	time.Sleep(200 * time.Millisecond)

	// Bob discovers the comment via discovery (not push).
	require.Eventually(t, func() bool {
		res, err := bob.RPC.Entities.DiscoverEntity(ctx, &entities.DiscoverEntityRequest{
			Account: aliceDoc.Account,
			Path:    strings.TrimPrefix(comment.Id, aliceDoc.Account),
		})
		require.NoError(t, err)
		require.Equal(t, "", res.LastError, "comment discovery must not produce any errors")
		return res.Version == comment.Version
	}, 10*time.Second, 100*time.Millisecond)

	// Bob should be able to get the comment with the image link.
	bobGotComment, err := bob.RPC.DocumentsV3.GetComment(ctx, &documents.GetCommentRequest{
		Id: comment.Id,
	})
	require.NoError(t, err)
	testutil.StructsEqual(comment, bobGotComment).Compare(t, "bob must get alice's comment with image link intact")

	// Bob should be able to retrieve the image file from his local IPFS blockstore.
	// This is expected to fail when the bug is present: the comment structural blob syncs,
	// but the IPFS data blocks referenced via ipfs:// link are not fetched proactively.
	{
		dag := bob.Index.DAGService()
		root, err := dag.Get(ctx, fileCID)
		require.NoError(t, err, "Bob must be able to retrieve the image root block from Alice's comment")
		fileNode, err := unixfile.NewUnixfsFile(ctx, dag, root)
		require.NoError(t, err, "Bob must be able to assemble the UnixFS file")

		file := fileNode.(files.File)
		n, err := io.Copy(io.Discard, file)
		require.NoError(t, err, "Bob must be able to read the entire image file")

		require.Equal(t, int64(imageSize), n, "image file received by Bob must match the size Alice uploaded")
	}
}

// TestCommentEmbedSync tests that documents embedded in comments via hm:// links
// are synced to peers during discovery-based sync.
// Embeds render inline content, so the embedded document must be available locally.
// TODO: Currently fails because resource_links (hm:// embeds) are not traversed during discovery.
func TestCommentEmbedSync(t *testing.T) {
	t.Skip("Embedded documents are not yet synced during discovery — resource_links not traversed")
	t.Parallel()

	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	bob := makeTestApp(t, "bob", makeTestConfig(t), true)
	ctx := context.Background()

	aliceAccount := must.Do2(alice.Storage.KeyStore().GetKey(ctx, "main")).String()

	// Alice creates a document that will be embedded.
	embeddedDoc, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceAccount,
		Path:           "/embedded-doc",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Embedded Document"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "This is the embedded content that should be synced.",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Alice creates another document where the comment will be posted.
	targetDoc, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceAccount,
		Path:           "/target-doc",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Target Document"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "This document has a comment with an embed.",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Alice creates a comment with an embed block referencing the other document.
	embedLink := "hm://" + embeddedDoc.Account + embeddedDoc.Path + "?v=" + embeddedDoc.Version
	comment, err := alice.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		TargetAccount:  targetDoc.Account,
		TargetPath:     targetDoc.Path,
		TargetVersion:  targetDoc.Version,
		SigningKeyName: "main",
		Content: []*documents.BlockNode{
			{Block: &documents.Block{
				Id:   "c1",
				Type: "Embed",
				Text: "",
				Link: embedLink,
			}},
		},
	})
	require.NoError(t, err)

	// Connect bob to alice.
	require.NoError(t, bob.Net.ForceConnect(ctx, alice.Net.AddrInfo()))
	time.Sleep(200 * time.Millisecond)

	// Bob discovers the comment via discovery.
	require.Eventually(t, func() bool {
		res, err := bob.RPC.Entities.DiscoverEntity(ctx, &entities.DiscoverEntityRequest{
			Account: targetDoc.Account,
			Path:    strings.TrimPrefix(comment.Id, targetDoc.Account),
		})
		require.NoError(t, err)
		require.Equal(t, "", res.LastError, "comment discovery must not produce any errors")
		return res.Version == comment.Version
	}, 10*time.Second, 100*time.Millisecond)

	// Bob should have the comment with the embed link.
	bobGotComment, err := bob.RPC.DocumentsV3.GetComment(ctx, &documents.GetCommentRequest{
		Id: comment.Id,
	})
	require.NoError(t, err)
	testutil.StructsEqual(comment, bobGotComment).Compare(t, "bob must get alice's comment with embed link intact")

	// Bob should also have the embedded document so the embed can render.
	bobGotEmbed, err := bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: embeddedDoc.Account,
		Path:    embeddedDoc.Path,
	})
	require.NoError(t, err, "Bob must have the embedded document to render the comment's embed")
	require.Equal(t, embeddedDoc.Content, bobGotEmbed.Content, "embedded document content must match")
}

func TestActivityFeed(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	aliceKey := must.Do2(alice.Storage.KeyStore().GetKey(ctx, "main"))

	bob := makeTestApp(t, "bob", makeTestConfig(t), true)
	bobKey := must.Do2(bob.Storage.KeyStore().GetKey(ctx, "main"))
	// Allow Alice to sign with Bob’s key for cross-author events.
	require.NoError(t, alice.Storage.KeyStore().StoreKey(ctx, "bob", bobKey))

	// 1) Create Alice's root (Profile/Ref) and a named doc (Ref).
	aliceRoot, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice Profile"}}},
		},
	})
	require.NoError(t, err)

	_, err = createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceKey.String(),
		Path:           "/named/a",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Named A"}}},
		},
	})
	require.NoError(t, err)

	// 2) Create a comment signed by Bob (Comment).
	_, err = alice.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		SigningKeyName: "bob", // Bob author
		TargetAccount:  aliceRoot.Account,
		TargetPath:     aliceRoot.Path,
		TargetVersion:  aliceRoot.Version,
		Content: []*documents.BlockNode{
			{Block: &documents.Block{Id: "c1", Type: "paragraph", Text: "Hello from Bob"}},
		},
	})
	require.NoError(t, err)

	// 3) Create a contact (Contact).
	_, err = alice.RPC.DocumentsV3.CreateContact(ctx, &documents.CreateContactRequest{
		Account:        aliceKey.String(),
		SigningKeyName: "main",
		Subject:        aliceKey.String(),
		Name:           "Alice",
	})
	require.NoError(t, err)

	// Wait briefly in case of async indexing.
	time.Sleep(100 * time.Millisecond)

	// A) Basic list: ensure we see Ref/Profile, Comment, Contact.
	base, err := alice.RPC.Activity.ListEvents(ctx, &activity.ListEventsRequest{
		PageSize: 50,
	})
	require.NoError(t, err)
	require.NotNil(t, base)
	require.Equal(t, 6, len(base.Events))

	hasType := func(evts []*activity.Event, typ string) bool {
		return slices.ContainsFunc(evts, func(e *activity.Event) bool {
			nb, ok := e.Data.(*activity.Event_NewBlob)
			if !ok {
				nm, ok := e.Data.(*activity.Event_NewMention)
				return ok && nm.NewMention.GetSourceType() == typ
			} else {
				return ok && nb.NewBlob.GetBlobType() == typ
			}
		})
	}
	require.True(t, hasType(base.Events, "Ref"))
	require.True(t, hasType(base.Events, "comment/target"))
	require.True(t, hasType(base.Events, "Comment"))
	require.True(t, hasType(base.Events, "Contact"))

	// B) Filter by type: only comments.
	commentsOnly, err := alice.RPC.Activity.ListEvents(ctx, &activity.ListEventsRequest{
		PageSize:        50,
		FilterEventType: []string{"Comment"},
	})
	require.NoError(t, err)
	require.NotNil(t, commentsOnly)
	require.GreaterOrEqual(t, len(commentsOnly.Events), 1)
	require.True(t, slices.IndexFunc(commentsOnly.Events, func(e *activity.Event) bool {
		nb, ok := e.Data.(*activity.Event_NewBlob)
		return ok && nb.NewBlob.GetBlobType() != "Comment"
	}) == -1, "commentsOnly must contain only Comment events")

	// C) Filter by author: only Bob's events.
	bobOnly, err := alice.RPC.Activity.ListEvents(ctx, &activity.ListEventsRequest{
		PageSize:      50,
		FilterAuthors: []string{bobKey.String()},
	})
	require.NoError(t, err)
	require.NotNil(t, bobOnly)
	require.GreaterOrEqual(t, len(bobOnly.Events), 1)
	require.True(t, slices.IndexFunc(bobOnly.Events, func(e *activity.Event) bool {
		nb, ok := e.Data.(*activity.Event_NewBlob)
		return ok && nb.NewBlob.GetAuthor() != bobKey.String()
	}) == -1, "bobOnly must contain only Bob-authored events")

	// D) Pagination: page through small chunks and ensure deterministic sequence.
	page1, err := alice.RPC.Activity.ListEvents(ctx, &activity.ListEventsRequest{
		PageSize: 2,
	})
	require.NoError(t, err)
	require.True(t, len(page1.Events) <= 2)

	if page1.NextPageToken != "" {
		page2, err := alice.RPC.Activity.ListEvents(ctx, &activity.ListEventsRequest{
			PageSize:  2,
			PageToken: page1.NextPageToken,
		})
		require.NoError(t, err)
		// No overlap between page1 and page2 blob IDs
		getID := func(e *activity.Event) int64 {
			nb := e.GetNewBlob()
			return nb.GetBlobId()
		}
		for _, e1 := range page1.Events {
			for _, e2 := range page2.Events {
				require.NotEqual(t, getID(e1), getID(e2), "pages must not overlap")
			}
		}
	}
}

func TestActivityFeedFilterAuthorsIncludesAliasAccounts(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	aliceKey := must.Do2(alice.Storage.KeyStore().GetKey(ctx, "main"))

	bob := makeTestApp(t, "bob", makeTestConfig(t), true)
	bobKey := must.Do2(bob.Storage.KeyStore().GetKey(ctx, "main"))
	require.NoError(t, alice.Storage.KeyStore().StoreKey(ctx, "bob", bobKey))

	aliceRoot, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice Profile"}}},
		},
	})
	require.NoError(t, err)

	_, err = alice.RPC.DocumentsV3.CreateCapability(ctx, &documents.CreateCapabilityRequest{
		SigningKeyName: "main",
		Delegate:       bobKey.String(),
		Account:        aliceKey.String(),
		Role:           documents.Role_AGENT,
		Label:          "Bob aliasing Alice",
	})
	require.NoError(t, err)

	_, err = alice.RPC.DocumentsV3.CreateAlias(ctx, &documents.CreateAliasRequest{
		SigningKeyName: "bob",
		AliasAccount:   aliceKey.String(),
	})
	require.NoError(t, err)

	_, err = alice.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		SigningKeyName: "bob",
		TargetAccount:  aliceRoot.Account,
		TargetPath:     aliceRoot.Path,
		TargetVersion:  aliceRoot.Version,
		Content: []*documents.BlockNode{
			{Block: &documents.Block{Id: "c1", Type: "paragraph", Text: "Hello from Bob alias"}},
		},
	})
	require.NoError(t, err)

	time.Sleep(100 * time.Millisecond)

	aliceOnly, err := alice.RPC.Activity.ListEvents(ctx, &activity.ListEventsRequest{
		PageSize:        50,
		FilterAuthors:   []string{aliceKey.String()},
		FilterEventType: []string{"Comment"},
	})
	require.NoError(t, err)
	require.True(t, slices.ContainsFunc(aliceOnly.Events, func(e *activity.Event) bool {
		nb := e.GetNewBlob()
		return nb != nil && nb.GetBlobType() == "Comment" && nb.GetAuthor() == bobKey.String()
	}), "alice profile activity must include comments authored by alias accounts")
}

func TestActivityFeedFilterAuthorsUsesLatestAliasState(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	aliceKey := must.Do2(alice.Storage.KeyStore().GetKey(ctx, "main"))

	bob := makeTestApp(t, "bob", makeTestConfig(t), true)
	bobKey := must.Do2(bob.Storage.KeyStore().GetKey(ctx, "main"))
	require.NoError(t, alice.Storage.KeyStore().StoreKey(ctx, "bob", bobKey))

	aliceRoot, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice Profile"}}},
		},
	})
	require.NoError(t, err)

	_, err = alice.RPC.DocumentsV3.CreateCapability(ctx, &documents.CreateCapabilityRequest{
		SigningKeyName: "main",
		Delegate:       bobKey.String(),
		Account:        aliceKey.String(),
		Role:           documents.Role_AGENT,
		Label:          "Bob aliasing Alice",
	})
	require.NoError(t, err)

	_, err = alice.RPC.DocumentsV3.CreateAlias(ctx, &documents.CreateAliasRequest{
		SigningKeyName: "bob",
		AliasAccount:   aliceKey.String(),
	})
	require.NoError(t, err)

	_, err = alice.RPC.DocumentsV3.UpdateProfile(ctx, &documents.UpdateProfileRequest{
		Account:        bobKey.String(),
		SigningKeyName: "bob",
		Profile: &documents.Profile{
			Name: "Bob",
		},
	})
	require.NoError(t, err)

	_, err = alice.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		SigningKeyName: "bob",
		TargetAccount:  aliceRoot.Account,
		TargetPath:     aliceRoot.Path,
		TargetVersion:  aliceRoot.Version,
		Content: []*documents.BlockNode{
			{Block: &documents.Block{Id: "c1", Type: "paragraph", Text: "Hello from Bob after alias removal"}},
		},
	})
	require.NoError(t, err)

	time.Sleep(100 * time.Millisecond)

	aliceOnly, err := alice.RPC.Activity.ListEvents(ctx, &activity.ListEventsRequest{
		PageSize:        50,
		FilterAuthors:   []string{aliceKey.String()},
		FilterEventType: []string{"Comment"},
	})
	require.NoError(t, err)
	require.False(t, slices.ContainsFunc(aliceOnly.Events, func(e *activity.Event) bool {
		nb := e.GetNewBlob()
		return nb != nil && nb.GetBlobType() == "Comment" && nb.GetAuthor() == bobKey.String()
	}), "alice profile activity must ignore comments from accounts whose latest profile no longer aliases alice")
}

func TestPrivateDocumentAccessControl(t *testing.T) {
	// Private document creation is disabled for users (0f897c776); this test exercises
	// what happens to private documents that exist, so it opts back in.
	documentsimpl.EnablePrivateDocumentCreationForTests()
	t.Parallel()
	ctx := t.Context()

	// Create two peers.
	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	bob := makeTestApp(t, "bob", makeTestConfig(t), true)

	// Get Alice's account key.
	aliceKey := must.Do2(alice.Storage.KeyStore().GetKey(ctx, "main"))

	// Alice creates a private document.
	privateDoc, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceKey.String(),
		Path:           "/private-doc",
		SigningKeyName: "main",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Secret Document"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "This is a private document that Bob should not be able to access",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Verify the private document has the correct visibility.
	require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE, privateDoc.Visibility, "private document must have private visibility")

	// Alice creates a public document.
	publicDoc, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceKey.String(),
		Path:           "/public-doc",
		SigningKeyName: "main",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Public Document"},
			}},
		},
	})
	require.NoError(t, err)

	// Verify the public document has the correct visibility.
	require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT, publicDoc.Visibility, "public document must have public visibility")

	// Connect the peers.
	require.NoError(t, bob.Net.ForceConnect(ctx, alice.Net.AddrInfo()))

	{
		const retries = 100
		for n := range retries {
			resp, err := bob.RPC.Entities.DiscoverEntity(ctx, &entities.DiscoverEntityRequest{
				Account:   aliceKey.String(),
				Recursive: true,
			})
			require.NoError(t, err)

			if resp.State == entities.DiscoveryTaskState_DISCOVERY_TASK_COMPLETED {
				break
			}

			if n == retries-1 {
				t.Fatal("Retries exhausted")
			}

			time.Sleep(100 * time.Millisecond)
		}
	}

	// Bob should not be able to get the private document.
	_, err = bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: aliceKey.String(),
		Path:    "/private-doc",
	})
	require.Error(t, err, "Bob must not be able to access Alice's private document")

	// Bob must not see private data in Alice's blob list.
	{
		c, err := bob.Net.Client(ctx, alice.Net.AddrInfo().ID)
		require.NoError(t, err)

		stream, err := c.ListBlobs(ctx, &p2p.ListBlobsRequest{})
		require.NoError(t, err)
		for {
			blob, err := stream.Recv()
			if errors.Is(err, io.EOF) {
				break
			}
			require.NoError(t, err)
			c := must.Do2(cid.Cast(blob.Cid))
			if c.String() == privateDoc.Version {
				t.Fatal("Bob must not see private data in Alice's blob list")
			}
		}
	}

	// Test direct blob access via Bitswap.
	// Parse the CID from the document version.
	docCID, err := cid.Decode(privateDoc.Version)
	require.NoError(t, err)

	{
		ctx, cancel := context.WithTimeout(ctx, 150*time.Millisecond)
		defer cancel()
		_, err = bob.Net.Bitswap().GetBlock(ctx, docCID)
		require.Error(t, err, "Bob must not be able to get private document blobs via Bitswap")
	}

	// Alice should see both private and public documents when listing her own documents.
	aliceListResp, err := alice.RPC.DocumentsV3.ListDocuments(ctx, &documents.ListDocumentsRequest{
		Account:  aliceKey.String(),
		PageSize: 100,
	})
	require.NoError(t, err)

	var foundPrivate, foundPublic bool
	for _, doc := range aliceListResp.Documents {
		if doc.Path == "/private-doc" {
			foundPrivate = true
			require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE, doc.Visibility, "private document in list must have private visibility")
		}
		if doc.Path == "/public-doc" {
			foundPublic = true
			require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT, doc.Visibility, "public document in list must have public visibility")
		}
	}
	require.True(t, foundPrivate, "Alice must see the private document in her document list")
	require.True(t, foundPublic, "Alice must see the public document in her document list")

	// Alice creates a private comment on her private document.
	aliceComment, err := alice.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  privateDoc.Account,
		TargetPath:     privateDoc.Path,
		TargetVersion:  privateDoc.Version,
		Content: []*documents.BlockNode{
			{Block: &documents.Block{Id: "c1", Type: "paragraph", Text: "Alice private comment"}},
		},
	})
	require.NoError(t, err)

	// Don't blindly trust what API returns.
	require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE, aliceComment.Visibility)

	// Inspect the actual blob data of the comment to ensure it has explicit visibility field.
	blobCID, err := cid.Decode(aliceComment.Version)
	require.NoError(t, err)

	blk, err := alice.Index.Get(ctx, blobCID)
	require.NoError(t, err)

	var raw blob.Comment
	require.NoError(t, cbornode.DecodeInto(blk.RawData(), &raw))
	require.Equal(t, blob.VisibilityPrivate, raw.Visibility, "the actual blob data must have explicit visibility field")

	// Alice replies to her private comment.
	aliceReply, err := alice.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  privateDoc.Account,
		TargetPath:     privateDoc.Path,
		TargetVersion:  privateDoc.Version,
		ReplyParent:    aliceComment.Id,
		Content: []*documents.BlockNode{
			{Block: &documents.Block{Id: "c2", Type: "paragraph", Text: "Alice reply"}},
		},
	})
	require.NoError(t, err)

	require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE, aliceReply.Visibility)

	replyBlobCID, err := cid.Decode(aliceReply.Version)
	require.NoError(t, err)

	replyBlk, err := alice.Index.Get(ctx, replyBlobCID)
	require.NoError(t, err)

	var replyRaw blob.Comment
	require.NoError(t, cbornode.DecodeInto(replyBlk.RawData(), &replyRaw))
	require.Equal(t, blob.VisibilityPrivate, replyRaw.Visibility, "the actual reply blob data must have explicit visibility field")
}

func TestPrivateDocumentUpdatePreservesVisibility(t *testing.T) {
	// Private document creation is disabled for users (0f897c776); this test exercises
	// what happens to private documents that exist, so it opts back in.
	documentsimpl.EnablePrivateDocumentCreationForTests()
	t.Parallel()

	ctx := t.Context()
	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	bob := makeTestApp(t, "bob", makeTestConfig(t), true)
	aliceKey := must.Do2(alice.Storage.KeyStore().GetKey(ctx, "main"))

	createdDoc, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceKey.String(),
		Path:           "/private-doc-update",
		SigningKeyName: "main",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Private Document"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Original private content",
				},
			}},
		},
	})
	require.NoError(t, err)
	require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE, createdDoc.Visibility, "created document must be private")

	updatedDoc, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceKey.String(),
		Path:           createdDoc.Path,
		BaseVersion:    createdDoc.Version,
		SigningKeyName: "main",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Updated Private Document"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Updated private content",
				},
			}},
		},
	})
	require.NoError(t, err)
	require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE, updatedDoc.Visibility, "updated document must remain private")

	gotDocument, err := alice.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: updatedDoc.Account,
		Path:    updatedDoc.Path,
	})
	require.NoError(t, err)
	require.Equal(t, updatedDoc.Version, gotDocument.Version, "GetDocument must return the updated version")
	require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE, gotDocument.Visibility, "GetDocument must return private visibility after update")

	gotResource, err := alice.RPC.DocumentsV3.GetResource(ctx, &documents.GetResourceRequest{
		Iri: "hm://" + updatedDoc.Account + updatedDoc.Path,
	})
	require.NoError(t, err)
	require.NotNil(t, gotResource.GetDocument(), "GetResource must return a document")
	require.Equal(t, updatedDoc.Version, gotResource.Version, "GetResource must return the updated version")
	require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE, gotResource.GetDocument().Visibility, "GetResource document visibility must remain private after update")

	require.NoError(t, bob.Net.ForceConnect(ctx, alice.Net.AddrInfo()))

	for n := range 100 {
		resp, err := bob.RPC.Entities.DiscoverEntity(ctx, &entities.DiscoverEntityRequest{
			Account:   aliceKey.String(),
			Path:      updatedDoc.Path,
			Recursive: false,
		})
		require.NoError(t, err)

		if resp.State == entities.DiscoveryTaskState_DISCOVERY_TASK_COMPLETED {
			break
		}

		if n == 99 {
			t.Fatal("discovery retries exhausted")
		}

		time.Sleep(50 * time.Millisecond)
	}

	_, err = bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: updatedDoc.Account,
		Path:    updatedDoc.Path,
	})
	require.Error(t, err, "Bob must not be able to retrieve Alice's private document after discovery")
}

// A private document stays private: an edit signed without Private is refused by the local store
// call, because it would make the document public and expose its history.
func TestPrivateDocumentExplicitPublicUpdateIsRefused(t *testing.T) {
	// Private document creation is disabled for users (0f897c776); this test exercises
	// what happens to private documents that exist, so it opts back in.
	documentsimpl.EnablePrivateDocumentCreationForTests()
	t.Parallel()

	ctx := t.Context()
	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	aliceKey := must.Do2(alice.Storage.KeyStore().GetKey(ctx, "main"))

	createdDoc, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceKey.String(),
		Path:           "/private-doc-explicit-public",
		SigningKeyName: "main",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Private Document"},
			}},
		},
	})
	require.NoError(t, err)
	require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE, createdDoc.Visibility)

	_, err = createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceKey.String(),
		Path:           createdDoc.Path,
		BaseVersion:    createdDoc.Version,
		SigningKeyName: "main",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PUBLIC,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Now Public"},
			}},
		},
	})
	require.Equal(t, codes.FailedPrecondition, status.Code(err), "%v", err)

	gotDocument, err := alice.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: createdDoc.Account,
		Path:    createdDoc.Path,
	})
	require.NoError(t, err)
	require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE, gotDocument.Visibility)
	require.Equal(t, createdDoc.Version, gotDocument.Version, "the refused edit must not apply")
}

func TestPrivateSpaceInvitation(t *testing.T) {
	ctx := t.Context()
	cfg := makeTestConfig(t)
	cfg.Base.ServerMode = true
	site := makeTestApp(t, "carol", cfg, false)
	owner := coretest.NewTester("alice").Account
	member := coretest.NewTester("bob").Account.Principal()
	space := owner.Principal()
	url := fmt.Sprintf("http://127.0.0.1:%d", site.HTTPListener.Addr().(*net.TCPAddr).Port)
	var doc *documents.Document

	// The owner's daemon shuts down with the subtest. Only the site can answer the member.
	t.Run("connect existing private space", func(t *testing.T) {
		ctx := t.Context()
		alice := makeTestApp(t, "alice", makeTestConfig(t), true)
		clock := cclock.New()
		profile := must.Do2(blob.NewProfile(owner, "Alice", "", "", blob.ProfileSettings{Private: true}, clock.MustNow()))
		require.NoError(t, alice.Index.PlaceLocal(ctx, profile))
		var err error

		doc, err = createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
			SigningKeyName: "main", Account: space.String(), Path: "/notes",
			Changes: []*documents.DocumentChange{{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Members only"},
			}}},
		})
		require.NoError(t, err)
		grant := must.Do2(blob.NewCapability(owner, member, space, "", blob.RoleWriter, "", clock.MustNow()))
		require.NoError(t, alice.Index.PlaceLocal(ctx, grant))
		require.Empty(t, must.Do2(alice.Index.GetSiteURL(ctx, space)))

		// Registration connects the site to the owner, who announces it before pushing the space.
		require.NoError(t, site.Net.ForceConnect(ctx, alice.Net.AddrInfo()))
		update := must.Do2(blob.NewProfile(owner, "Alice", "", "", blob.ProfileSettings{SiteURL: url}, clock.MustNow()))
		require.NoError(t, alice.Index.PlaceLocal(ctx, update))
		pushResources(t, alice, &documents.PushResourcesToPeerRequest{
			Addrs:     hmnet.AddrInfoToStrings(site.Net.AddrInfo()),
			Resources: []string{"hm://" + space.String()},
			Recursive: true,
		})
	})

	if t.Failed() || doc == nil {
		return
	}

	// The site has the document and grant, but its anonymous API cannot serve the content.
	require.True(t, must.Do2(site.Index.IsPrivateMember(ctx, space, member)))
	_, err := site.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{Account: doc.Account, Path: doc.Path})
	require.Equal(t, codes.PermissionDenied, status.Code(err))

	// Ordinary discovery gets both public Profile updates, but no document or grant.
	desktop := makeTestApp(t, "bob", makeTestConfig(t), true)
	require.NoError(t, desktop.Net.ForceConnect(ctx, site.Net.AddrInfo()))
	pullDocument(t, desktop, doc.Account, doc.Path, "")
	require.False(t, must.Do2(desktop.Index.IsPrivateMember(ctx, space, member)))
	_, err = desktop.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{Account: doc.Account, Path: doc.Path})
	require.Equal(t, codes.NotFound, status.Code(err))
	account, err := desktop.RPC.DocumentsV3.GetAccount(ctx, &documents.GetAccountRequest{Id: doc.Account})
	require.NoError(t, err)
	require.True(t, account.IsPrivate)
	require.Nil(t, account.HomeDocumentInfo)
	siteURL := account.GetMetadata().GetFields()["siteUrl"].GetStringValue()
	require.Equal(t, url, siteURL)
	in := &daemon.AuthenticateToSiteRequest{
		Account: member.String(), SiteUrl: siteURL,
	}
	_, err = site.RPC.Daemon.AuthenticateToSite(ctx, in)
	require.Equal(t, codes.PermissionDenied, status.Code(err))
	_, err = desktop.RPC.Daemon.AuthenticateToSite(ctx, in)
	require.NoError(t, err)
	// Match the desktop's first refresh and subsequent polls of a versioned link.
	req := &entities.DiscoverEntityRequest{Id: "hm://" + doc.Account + doc.Path + "/**", Version: doc.Version, Refresh: true}
	require.Eventually(t, func() bool {
		resp, err := desktop.RPC.Entities.DiscoverEntity(ctx, req)
		req.Refresh = false
		return err == nil && resp.Version == doc.Version
	}, 8*time.Second, 100*time.Millisecond)
	require.True(t, must.Do2(desktop.Index.IsPrivateMember(ctx, space, member)))
	got, err := desktop.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{Account: doc.Account, Path: doc.Path})
	require.NoError(t, err)
	require.Equal(t, doc.Version, got.Version)
}

func TestPrivateDocumentsSync(t *testing.T) {
	// Private document creation is disabled for users (0f897c776); this test exercises
	// what happens to private documents that exist, so it opts back in.
	documentsimpl.EnablePrivateDocumentCreationForTests()
	t.Parallel()

	ctx := t.Context()

	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	aliceKey := coretest.NewTester("alice").Account
	bob := makeTestApp(t, "bob", makeTestConfig(t), true)
	bobKey := coretest.NewTester("bob").Account
	gateway := makeTestApp(t, "carol", makeTestConfig(t), true)
	gatewayKey := coretest.NewTester("carol").Account

	var gatewayURL string
	{
		port := gateway.HTTPListener.Addr().(*net.TCPAddr).Port
		gatewayURL = "http://127.0.0.1:" + strconv.Itoa(port)
	}

	// Create Alice's home document with siteUrl pointing to the gateway.
	_, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice Home"},
			}},
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "siteUrl", Value: gatewayURL},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "This is a home document.",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Create a private document for Alice.
	aliceSecret, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceKey.String(),
		Path:           "/secret",
		SigningKeyName: "main",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Secret Document"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "This is a private document that Bob should not be able to access.",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Push Alice's private document to the gateway.
	pushDocuments(t, alice, gateway, "hm://"+aliceSecret.Account+aliceSecret.Path)

	// Verify gateway can see the private document.
	{
		resp, err := gateway.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: aliceSecret.Account,
			Path:    aliceSecret.Path,
		})
		require.NoError(t, err)
		require.Equal(t, aliceSecret.Version, resp.Version, "gateway must receive the same version")
	}

	// 1. Alice creates a WRITER capability for Bob's account for her entire space.
	// The capability must be for the root path (empty string) to grant access to all private documents.
	capability, err := alice.RPC.DocumentsV3.CreateCapability(ctx, &documents.CreateCapabilityRequest{
		SigningKeyName: "main",
		Delegate:       bobKey.String(),
		Account:        aliceKey.String(),
		Path:           "", // Root path grants access to entire space
		Role:           documents.Role_WRITER,
	})
	require.NoError(t, err)
	require.NotNil(t, capability)

	// Push the home document to sync the capability to the gateway.
	// The root-path capability is stored at the home document's IRI.
	pushDocuments(t, alice, gateway, "hm://"+aliceKey.String())

	// 2. Bob connects to the gateway and syncs. Bob should NOT see the private document yet.
	require.NoError(t, bob.Net.ForceConnect(ctx, gateway.Net.AddrInfo()))

	// Wait a bit for connection to establish.
	time.Sleep(100 * time.Millisecond)

	// Try to discover the private document without authentication - should not succeed.
	// We don't actually start a discovery here because it would create a task that
	// runs in the background and might interfere with the authenticated discovery later.
	{
		doc, err := bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: aliceSecret.Account,
			Path:    aliceSecret.Path,
		})
		require.Error(t, err, "Bob must not be able to get the private document without authentication")
		_ = doc
	}

	// 3. Bob first pulls Alice's home document (public). This gives Bob:
	//    - The siteURL metadata (so Bob knows the gateway is Alice's siteURL server).
	//    - The capability blob (so Bob knows he has access to Alice's space).
	pullDocument(t, bob, aliceKey.String(), "", "")

	// 4. Bob uses DiscoverEntity to pull the private document from the gateway.
	pullDocument(t, bob, aliceSecret.Account, aliceSecret.Path, aliceSecret.Version)

	// Verify Bob now has Alice's private document.
	{
		bobGotDoc, err := bob.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: aliceSecret.Account,
			Path:    aliceSecret.Path,
		})
		require.NoError(t, err)
		require.Equal(t, aliceSecret.Version, bobGotDoc.Version, "Bob must have Alice's private document")
	}

	// 4. Bob creates a private document and the gateway should pull it from Bob.
	// First, create Bob's home document with siteUrl pointing to the gateway.
	bobHome, err := createTestDocumentChange(ctx, t, bob, &apitest.DocumentChangeRequest{
		Account:        bobKey.String(),
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Bob's Home"},
			}},
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "siteUrl", Value: gatewayURL},
			}},
		},
	})
	require.NoError(t, err)

	// Bob creates a private document.
	bobSecret, err := createTestDocumentChange(ctx, t, bob, &apitest.DocumentChangeRequest{
		Account:        bobKey.String(),
		Path:           "/bob-secret",
		SigningKeyName: "main",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Bob's Secret Document"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "This is Bob's private document.",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Push Bob's home document to the gateway first so it can resolve siteUrl.
	pushDocuments(t, bob, gateway, "hm://"+bobHome.Account)

	// The gateway should be able to pull the private document from Bob by space ID since Bob is authenticated.
	// Gateway authenticates with Bob's peer.
	{
		bobPeerID := bob.Storage.Device().PeerID()
		gatewayPeerID := gateway.Storage.Device().PeerID()

		// Create the authentication token for gateway to Bob.
		now := time.Now().Round(blob.ClockPrecision)
		cpb, err := blob.NewEphemeralCapability(gatewayPeerID, gatewayKey.Principal(), bobPeerID, now, nil)
		require.NoError(t, err)

		err = blob.Sign(gatewayKey, cpb, &cpb.Sig)
		require.NoError(t, err)

		// Gateway calls Authenticate RPC on Bob.
		client, err := gateway.Net.Client(ctx, bobPeerID)
		require.NoError(t, err)

		_, err = client.Authenticate(ctx, &p2p.AuthenticateRequest{
			Account:   []byte(gatewayKey.Principal()),
			Timestamp: now.UnixMilli(),
			Signature: cpb.Sig,
		})
		require.NoError(t, err)
	}

	// Gateway discovers Bob's private document.
	pullDocument(t, gateway, bobSecret.Account, bobSecret.Path, bobSecret.Version)

	// Verify gateway has Bob's private document.
	{
		gatewayGotDoc, err := gateway.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: bobSecret.Account,
			Path:    bobSecret.Path,
		})
		require.NoError(t, err)
		require.Equal(t, bobSecret.Version, gatewayGotDoc.Version, "Gateway must have Bob's private document")
	}
}

func pushDocuments(t *testing.T, src, dst *App, resources ...string) {
	t.Helper()
	pushResources(t, src, &documents.PushResourcesToPeerRequest{
		Addrs:     hmnet.AddrInfoToStrings(dst.Net.AddrInfo()),
		Resources: resources,
	})
}

func pushResources(t *testing.T, src *App, req *documents.PushResourcesToPeerRequest) {
	t.Helper()

	if len(req.Resources) == 0 {
		t.Fatal("no resources to push")
	}
	stream := testutil.NewMockedGRPCServerStream[*documents.PushResourcesProgress](t.Context())
	errc := make(chan error, 1)
	go func() {
		errc <- src.RPC.DocumentsV3.PushResourcesToPeer(req, stream)
	}()
	for {
		select {
		case <-t.Context().Done():
			return
		case err := <-errc:
			if errors.Is(err, io.EOF) {
				err = nil
			}
			require.NoError(t, err)
			return
		case prog := <-stream.C:
			t.Log(prog)
		}
	}
}

func pullDocument(t *testing.T, app *App, recordAccount, path, wantVersion string) {
	t.Helper()
	ctx := t.Context()

	var recordState entities.DiscoveryTaskState
	for recordState != entities.DiscoveryTaskState_DISCOVERY_TASK_COMPLETED {
		resp, err := app.RPC.Entities.DiscoverEntity(ctx, &entities.DiscoverEntityRequest{
			Account: recordAccount,
			Path:    path,
		})
		require.NoError(t, err)
		recordState = resp.State
		time.Sleep(100 * time.Millisecond)
	}
}

func TestSearchEntitiesFilters(t *testing.T) {
	t.Parallel()
	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	ctx := context.Background()
	aliceIdentity := coretest.NewTester("alice")
	aliceAccount := aliceIdentity.Account.PublicKey.String()

	// Create documents with distinct, searchable content at different paths.
	_, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceAccount,
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice Home rocks"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b1", Type: "paragraph", Text: "Welcome to my page"},
			}},
		},
	})
	require.NoError(t, err)

	_, err = createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceAccount,
		Path:           "/cars/honda",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Why Honda rocks"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b1", Type: "paragraph", Text: "Honda reliability is legendary"},
			}},
		},
	})
	require.NoError(t, err)

	_, err = createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceAccount,
		Path:           "/cars/toyota",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Why Toyota rocks"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b1", Type: "paragraph", Text: "Toyota durability is unmatched"},
			}},
		},
	})
	require.NoError(t, err)

	_, err = createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceAccount,
		Path:           "/bikes/yamaha",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Why Yamaha rocks"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b1", Type: "paragraph", Text: "Yamaha speed is unreal"},
			}},
		},
	})
	require.NoError(t, err)

	t.Run("IriFilterSubtree", func(t *testing.T) {
		// Search with iri_filter scoped to /cars/* — must only return honda and toyota.
		res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:       "rocks",
			IncludeBody: true,
			IriFilter:   "hm://" + aliceAccount + "/cars/*",
		})
		require.NoError(t, err)
		require.Greater(t, len(res.Entities), 0, "must return results under /cars/*")
		for _, e := range res.Entities {
			require.Contains(t, e.Id, "/cars/", "all results must be under /cars/ subtree")
		}
	})

	t.Run("IriFilterInvalid", func(t *testing.T) {
		// Invalid pattern must return error.
		_, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:     "rocks",
			IriFilter: "not-hm://injection; DROP TABLE fts",
		})
		require.Error(t, err, "invalid iri_filter must be rejected")
	})

	t.Run("DeprecatedAccountUidFallback", func(t *testing.T) {
		// Empty iri_filter + account_uid set must still work (legacy).
		res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:      "rocks",
			AccountUid: aliceAccount,
		})
		require.NoError(t, err)
		require.Greater(t, len(res.Entities), 0, "must return results for the account")
	})

	t.Run("ContentTypeFilterExplicit", func(t *testing.T) {
		// content_type_filters = [TITLE] must only return title matches.
		res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:             "rocks",
			IncludeBody:       true,
			ContentTypeFilter: []entities.ContentTypeFilter{entities.ContentTypeFilter_CONTENT_TYPE_TITLE},
		})
		require.NoError(t, err)
		require.Greater(t, len(res.Entities), 0, "must return title results")
		for _, e := range res.Entities {
			require.Equal(t, "title", e.Type, "must only return title results when filter is explicit")
		}
	})

	t.Run("EntityKindSpaceReturnsOnlyRootDocuments", func(t *testing.T) {
		res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:             "rocks",
			ContentTypeFilter: []entities.ContentTypeFilter{entities.ContentTypeFilter_CONTENT_TYPE_TITLE},
			EntityKindFilter:  []entities.EntityKindFilter{entities.EntityKindFilter_ENTITY_KIND_SPACE},
			PageSize:          10,
		})
		require.NoError(t, err)
		require.Len(t, res.Entities, 1)
		require.Equal(t, "hm://"+aliceAccount, strings.Split(res.Entities[0].Id, "?")[0])
	})

	t.Run("ContentTypeLegacyWithBody", func(t *testing.T) {
		// Empty content_type_filters + include_body=true must search body content.
		res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:       "reliability",
			IncludeBody: true,
		})
		require.NoError(t, err)
		require.Greater(t, len(res.Entities), 0, "must find body content with include_body")
	})

	t.Run("SmallPageSizeScopedBodySearch", func(t *testing.T) {
		res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:       "reliability",
			IncludeBody: true,
			IriFilter:   "hm://" + aliceAccount + "/cars/*",
			PageSize:    1,
			SearchType:  entities.SearchType_SEARCH_KEYWORD,
		})
		require.NoError(t, err)
		require.Len(t, res.Entities, 1, "small page size must still find scoped body result")
		require.Contains(t, res.Entities[0].Id, "/cars/honda")
	})

	t.Run("SmallPageSizeTitleSearchPaginates", func(t *testing.T) {
		res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:      "rocks",
			PageSize:   2,
			SearchType: entities.SearchType_SEARCH_KEYWORD,
		})
		require.NoError(t, err)
		require.Len(t, res.Entities, 2, "page size must be applied after candidate limiting")
		require.NotEmpty(t, res.NextPageToken, "more title results should remain on the next page")
	})

	t.Run("ContentTypeTitleOnlyDefault", func(t *testing.T) {
		// Empty content_type_filters + include_body=false must only search titles.
		// "reliability" is only in the body → no results.
		res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query: "reliability",
		})
		require.NoError(t, err)
		require.Len(t, res.Entities, 0, "must not find body content without include_body")
	})

	t.Run("AuthorityWeightInvalid", func(t *testing.T) {
		// authority_weight > 1 must be rejected.
		_, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:           "rocks",
			AuthorityWeight: 1.5,
		})
		require.Error(t, err, "authority_weight > 1 must be rejected")
	})

	t.Run("AuthorityWeightZero", func(t *testing.T) {
		// authority_weight = 0 (default) must work normally.
		res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query: "rocks",
		})
		require.NoError(t, err)
		require.Greater(t, len(res.Entities), 0, "must return results with default authority_weight")
	})

	t.Run("AuthorityWeightValid", func(t *testing.T) {
		// authority_weight within range must not error.
		res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:           "rocks",
			AuthorityWeight: 0.3,
		})
		require.NoError(t, err)
		require.Greater(t, len(res.Entities), 0, "must return results with valid authority_weight")
	})

	t.Run("HybridFallsBackToKeywordWhenEmbeddingDisabled", func(t *testing.T) {
		// Hybrid search must degrade gracefully to keyword-only when the
		// embedding service is not available, instead of returning an error.
		res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:       "rocks",
			IncludeBody: true,
			SearchType:  entities.SearchType_SEARCH_HYBRID,
		})
		require.NoError(t, err)
		require.Greater(t, len(res.Entities), 0, "hybrid search must return keyword results when embedding is disabled")
	})

	t.Run("SemanticFailsWhenEmbeddingDisabled", func(t *testing.T) {
		// Semantic-only search must return an error when embedding is disabled.
		_, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:      "rocks",
			SearchType: entities.SearchType_SEARCH_SEMANTIC,
		})
		require.Error(t, err, "semantic-only search must fail when embedding is disabled")
	})
}

func TestMovedDocumentSearchEntitiesUsesCurrentPath(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	app := makeTestApp(t, "alice", makeTestConfig(t), true)
	account := coretest.NewTester("alice").Account.PublicKey.String()

	const (
		oldPath    = "/moved-doc-search-src"
		newPath    = "/moved-doc-search-dst"
		titleText  = "MovedDocSearchTitleUnique"
		bodyText   = "MovedDocSearchBodyUnique"
		blockID    = "body"
		targetType = "document"
	)

	doc, err := createTestDocumentChange(ctx, t, app, &apitest.DocumentChangeRequest{
		Account:        account,
		Path:           oldPath,
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: titleText},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: blockID, Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: blockID, Type: "paragraph", Text: bodyText},
			}},
		},
	})
	require.NoError(t, err)

	_, err = app.RPC.DocumentsV3.CreateRef(ctx, &documents.CreateRefRequest{
		Account:        account,
		Path:           newPath,
		SigningKeyName: "main",
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Version_{
				Version: &documents.RefTarget_Version{
					Genesis: doc.Genesis,
					Version: doc.Version,
				},
			},
		},
	})
	require.NoError(t, err)

	_, err = app.RPC.DocumentsV3.CreateRef(ctx, &documents.CreateRefRequest{
		Account:        account,
		Path:           oldPath,
		SigningKeyName: "main",
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Redirect_{
				Redirect: &documents.RefTarget_Redirect{
					Account: account,
					Path:    newPath,
				},
			},
		},
	})
	require.NoError(t, err)

	t.Run("body", func(t *testing.T) {
		search, err := app.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:       bodyText,
			IncludeBody: true,
			PageSize:    10,
			SearchType:  entities.SearchType_SEARCH_KEYWORD,
		})
		require.NoError(t, err)
		require.NotEmpty(t, search.Entities, "moved document body search must still return the document")

		found := false
		for _, entity := range search.Entities {
			if entity.Type == targetType && strings.Contains(entity.Content, bodyText) {
				found = true
				require.Equal(t, "hm://"+account+newPath, entity.DocId)
				require.Contains(t, entity.Id, newPath)
			}
		}
		require.True(t, found, "moved document body search must return the current document path")
	})

	t.Run("title", func(t *testing.T) {
		search, err := app.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:      titleText,
			PageSize:   10,
			SearchType: entities.SearchType_SEARCH_KEYWORD,
		})
		require.NoError(t, err)
		require.NotEmpty(t, search.Entities, "moved document title search must still return the document")

		found := false
		for _, entity := range search.Entities {
			if entity.Type == "title" && strings.Contains(entity.Content, titleText) {
				found = true
				require.Equal(t, "hm://"+account+newPath, entity.DocId)
				require.Contains(t, entity.Id, newPath)
			}
		}
		require.True(t, found, "moved document title search must return the current document path")
	})

	t.Run("new path filter", func(t *testing.T) {
		search, err := app.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:       bodyText,
			IncludeBody: true,
			IriFilter:   "hm://" + account + newPath,
			PageSize:    10,
			SearchType:  entities.SearchType_SEARCH_KEYWORD,
		})
		require.NoError(t, err)
		require.NotEmpty(t, search.Entities, "current path filter must return moved document body search result")
	})

	t.Run("old path filter returns current path", func(t *testing.T) {
		search, err := app.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:       bodyText,
			IncludeBody: true,
			IriFilter:   "hm://" + account + oldPath,
			PageSize:    10,
			SearchType:  entities.SearchType_SEARCH_KEYWORD,
		})
		require.NoError(t, err)
		require.NotEmpty(t, search.Entities, "old moved-away path filter should still find moved document")
		for _, entity := range search.Entities {
			require.Equal(t, "hm://"+account+newPath, entity.DocId)
			require.Contains(t, entity.Id, newPath)
		}
	})
}

// TestSearchProfileOnlyAccount verifies that accounts with only a profile (no published documents)
// are discoverable via SearchEntities. This is the fix for https://github.com/seed-hypermedia/seed/issues/426.
func TestSearchProfileOnlyAccount(t *testing.T) {
	t.Parallel()
	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	ctx := context.Background()
	aliceIdentity := coretest.NewTester("alice")
	aliceAccount := aliceIdentity.Account.PublicKey.String()

	// Register a second account (Bob) on the same daemon, but do NOT publish any documents for it.
	bobIdentity := coretest.NewTester("bob")
	require.NoError(t, alice.RPC.Daemon.RegisterAccount(ctx, "bob", bobIdentity.Account))

	// Create only a profile for Bob — no home document or other documents.
	_, err := alice.RPC.DocumentsV3.UpdateProfile(ctx, &documents.UpdateProfileRequest{
		Account:        bobIdentity.Account.PublicKey.String(),
		Profile:        &documents.Profile{Name: "Bobsworth"},
		SigningKeyName: "bob",
	})
	require.NoError(t, err)

	// Also create a document for Alice so she has a "title" entry (to confirm no regression).
	_, err = createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceAccount,
		Path:           "",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice Site"},
			}},
		},
	})
	require.NoError(t, err)

	t.Run("ProfileOnlyAccountAppearsInSearch", func(t *testing.T) {
		// First verify the profile was created.
		bobAccount, err := alice.RPC.DocumentsV3.GetAccount(ctx, &documents.GetAccountRequest{
			Id: bobIdentity.Account.PublicKey.String(),
		})
		require.NoError(t, err)
		require.Equal(t, "Bobsworth", bobAccount.Profile.Name, "Bob's profile must exist")

		res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:            "Bobsworth",
			LoggedAccountUid: aliceAccount,
		})
		require.NoError(t, err)
		require.Greater(t, len(res.Entities), 0, "profile-only account must appear in search results")

		found := false
		for _, e := range res.Entities {
			if e.Content == "Bobsworth" && e.Type == "profile" {
				found = true
				require.Contains(t, e.Id, bobIdentity.Account.PublicKey.String(), "entity ID must reference Bob's account")
				break
			}
		}
		require.True(t, found, "must find Bob's profile in search results")
	})

	t.Run("AccountWithSiteStillWorks", func(t *testing.T) {
		res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query: "Alice",
		})
		require.NoError(t, err)
		require.Greater(t, len(res.Entities), 0, "account with site must still appear")

		found := false
		for _, e := range res.Entities {
			if e.Content == "Alice Site" && e.Type == "title" {
				found = true
				break
			}
		}
		require.True(t, found, "must find Alice's title in search results")
	})
}

// parseEntityVersion extracts version info from an entity ID.
// Entity IDs have the format: "hm://account/path?v=<version>#blockId[offset:end]"
// The version may end with "&l" if it represents the latest version.
// Returns the version string (without &l suffix) and whether it has the latest marker.
func parseEntityVersion(entityID string) (version string, isLatest bool) {
	// Find the version parameter.
	vIdx := strings.Index(entityID, "?v=")
	if vIdx == -1 {
		return "", false
	}

	// Extract everything after "?v=".
	versionPart := entityID[vIdx+3:]

	// Remove the fragment (block ID) if present.
	if hashIdx := strings.Index(versionPart, "#"); hashIdx != -1 {
		versionPart = versionPart[:hashIdx]
	}

	// Check for latest marker.
	if strings.HasSuffix(versionPart, "&l") {
		return strings.TrimSuffix(versionPart, "&l"), true
	}

	return versionPart, false
}

func TestSearchVersionConsistency(t *testing.T) {
	t.Parallel()

	// Setup with embeddings enabled for semantic/hybrid search.
	cfg := makeTestConfig(t)
	cfg.LLM.Embedding.Enabled = true
	alice := makeTestApp(t, "alice", cfg, true)
	ctx := context.Background()
	aliceIdentity := coretest.NewTester("alice")
	aliceAccount := aliceIdentity.Account.PublicKey.String()

	// ===== DOCUMENT 1 SETUP: /version-test-animals =====
	// This document has 3 blocks (b1, b2, b3) with 5 changes:
	// C1: b1="alpha dinosaur", b2="static forever", b3="beta elephant"
	// C2: b1="beta elephant" (b2, b3 untouched)
	// C3: b3="beta giraffe" (b1, b2 untouched)
	// C4: b1="gamma hippo" (b2, b3 untouched)
	// C5: b3="delta iguana" (b1, b2 untouched)

	// C1: Create document with 3 blocks.
	c1, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceAccount,
		Path:           "/version-test-animals",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Animal Versions Test"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "", LeftSibling: "b1"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b3", Parent: "", LeftSibling: "b2"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b1", Type: "paragraph", Text: "alpha dinosaur"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b2", Type: "paragraph", Text: "static forever"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b3", Type: "paragraph", Text: "beta elephant"},
			}},
		},
	})
	require.NoError(t, err)

	// C2: Modify b1 only.
	c2, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceAccount,
		Path:           "/version-test-animals",
		SigningKeyName: "main",
		BaseVersion:    c1.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b1", Type: "paragraph", Text: "beta elephant"},
			}},
		},
	})
	require.NoError(t, err)

	// C3: Modify b3 only.
	c3, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceAccount,
		Path:           "/version-test-animals",
		SigningKeyName: "main",
		BaseVersion:    c2.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b3", Type: "paragraph", Text: "beta giraffe"},
			}},
		},
	})
	require.NoError(t, err)

	// C4: Modify b1 only.
	c4, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceAccount,
		Path:           "/version-test-animals",
		SigningKeyName: "main",
		BaseVersion:    c3.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b1", Type: "paragraph", Text: "gamma hippo"},
			}},
		},
	})
	require.NoError(t, err)

	// C5: Modify b3 only (final version for doc1).
	c5, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceAccount,
		Path:           "/version-test-animals",
		SigningKeyName: "main",
		BaseVersion:    c4.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b3", Type: "paragraph", Text: "delta iguana"},
			}},
		},
	})
	require.NoError(t, err)
	_ = c5 // c5.Version is the latest for doc1.

	// ===== DOCUMENT 2 SETUP: /version-test-creatures =====
	// This document has 2 blocks (b1, b2) with 3 changes:
	// D1: b1="omega tiger", b2="beta koala"
	// D2: b1="beta koala" (b2 untouched)
	// D3: b1="epsilon panda" (b2 untouched)

	// D1: Create document with 2 blocks.
	d1, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceAccount,
		Path:           "/version-test-creatures",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Creature Versions Test"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "", LeftSibling: "b1"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b1", Type: "paragraph", Text: "omega tiger"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b2", Type: "paragraph", Text: "beta koala"},
			}},
		},
	})
	require.NoError(t, err)

	// D2: Modify b1 only.
	d2, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceAccount,
		Path:           "/version-test-creatures",
		SigningKeyName: "main",
		BaseVersion:    d1.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b1", Type: "paragraph", Text: "beta koala"},
			}},
		},
	})
	require.NoError(t, err)

	// D3: Modify b1 only (final version for doc2).
	d3, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceAccount,
		Path:           "/version-test-creatures",
		SigningKeyName: "main",
		BaseVersion:    d2.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b1", Type: "paragraph", Text: "epsilon panda"},
			}},
		},
	})
	require.NoError(t, err)
	_ = d3 // d3.Version is the latest for doc2.

	// ===== DOCUMENT 3 SETUP: /multi-block-commit-test =====
	// This document tests a bug where multiple blocks modified in the same commit
	// can cause version corruption in search results.
	//
	// M1: Create 3 blocks
	//   b1="zulu unique content", b2="yankee other stuff", b3="xray more things"
	// M2: Modify ALL 3 blocks in ONE commit (including deleting b1's content)
	//   b1="" (deletion), b2="yankee modified", b3="xray modified"
	//
	// The bug: When searching for "zulu" (deleted in M2), the version lookup
	// iterates through M2's changes. It updates latestUnrelated for b2 and b3
	// changes (same commit, different blocks) BEFORE detecting that b1 was also
	// modified. This causes the returned version to be M2's instead of M1's.

	// M1: Create document with 3 blocks.
	m1, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceAccount,
		Path:           "/multi-block-commit-test",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Multi Block Commit Test"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "", LeftSibling: "b1"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b3", Parent: "", LeftSibling: "b2"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b1", Type: "paragraph", Text: "zulu unique content"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b2", Type: "paragraph", Text: "yankee other stuff"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b3", Type: "paragraph", Text: "xray more things"},
			}},
		},
	})
	require.NoError(t, err)

	// M2: Modify ALL 3 blocks in ONE commit (b1 content deleted, b2 and b3 modified).
	m2, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        aliceAccount,
		Path:           "/multi-block-commit-test",
		SigningKeyName: "main",
		BaseVersion:    m1.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b1", Type: "paragraph", Text: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b2", Type: "paragraph", Text: "yankee modified"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b3", Type: "paragraph", Text: "xray modified"},
			}},
		},
	})
	require.NoError(t, err)
	_ = m2 // m2.Version is the latest for doc3.

	// expectedResult describes what we expect for a search result.
	type expectedResult struct {
		contentSubstr string // Substring that must appear in content.
		isLatest      bool   // Whether version should have &l marker.
		docPath       string // Which document path this should be from.
	}

	// verifySearchResults checks that the search results match expectations.
	// For each expectation, it verifies that at least one matching result exists with the expected &l status.
	verifySearchResults := func(t *testing.T, results []*entities.Entity, expectations []expectedResult) {
		t.Helper()

		// Verify each expectation is met.
		for _, exp := range expectations {
			foundMatching := false
			for _, e := range results {
				if strings.Contains(e.Content, exp.contentSubstr) && strings.Contains(e.DocId, exp.docPath) {
					_, isLatest := parseEntityVersion(e.Id)
					if exp.isLatest == isLatest {
						foundMatching = true
						break
					}
				}
			}
			if exp.isLatest {
				require.True(t, foundMatching,
					"expected to find content containing %q from %s WITH &l marker", exp.contentSubstr, exp.docPath)
			} else {
				require.True(t, foundMatching,
					"expected to find content containing %q from %s WITHOUT &l marker", exp.contentSubstr, exp.docPath)
			}
		}
	}

	// ===== KEYWORD SEARCH TESTS =====
	t.Run("Keyword", func(t *testing.T) {
		t.Run("SearchAlpha_OnlyInDoc1V1", func(t *testing.T) {
			// "alpha" only existed in C1, C2 changed b1.
			res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
				Query:       "alpha",
				IncludeBody: true,
			})
			require.NoError(t, err)
			require.Len(t, res.Entities, 1, "must return exactly 1 result for 'alpha'")

			e := res.Entities[0]
			require.Contains(t, e.Content, "alpha dinosaur")
			_, isLatest := parseEntityVersion(e.Id)
			require.False(t, isLatest, "old content 'alpha dinosaur' must NOT have &l marker")
		})

		t.Run("SearchStaticForever_NeverModified", func(t *testing.T) {
			// "static forever" in b2 was never modified after C1.
			res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
				Query:       "static",
				IncludeBody: true,
			})
			require.NoError(t, err)
			require.Len(t, res.Entities, 1, "must return exactly 1 result for 'static'")

			e := res.Entities[0]
			require.Contains(t, e.Content, "static forever")
			_, isLatest := parseEntityVersion(e.Id)
			require.True(t, isLatest, "never-modified content 'static forever' must have &l marker")
		})

		t.Run("SearchGamma_LatestInDoc1", func(t *testing.T) {
			// "gamma" exists in C4 for b1, and b1 wasn't touched after C4 (C5 only touched b3).
			res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
				Query:       "gamma",
				IncludeBody: true,
			})
			require.NoError(t, err)
			require.Len(t, res.Entities, 1, "must return exactly 1 result for 'gamma'")

			e := res.Entities[0]
			require.Contains(t, e.Content, "gamma hippo")
			_, isLatest := parseEntityVersion(e.Id)
			require.True(t, isLatest, "current content 'gamma hippo' must have &l marker")
		})

		t.Run("SearchDelta_LatestInDoc1", func(t *testing.T) {
			// "delta" exists in C5 for b3, which is the latest version.
			res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
				Query:       "delta",
				IncludeBody: true,
			})
			require.NoError(t, err)
			require.Len(t, res.Entities, 1, "must return exactly 1 result for 'delta'")

			e := res.Entities[0]
			require.Contains(t, e.Content, "delta iguana")
			_, isLatest := parseEntityVersion(e.Id)
			require.True(t, isLatest, "current content 'delta iguana' must have &l marker")
		})

		t.Run("SearchOmega_OnlyInDoc2V1", func(t *testing.T) {
			// "omega" only existed in D1, D2 changed b1.
			res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
				Query:       "omega",
				IncludeBody: true,
			})
			require.NoError(t, err)
			require.Len(t, res.Entities, 1, "must return exactly 1 result for 'omega'")

			e := res.Entities[0]
			require.Contains(t, e.Content, "omega tiger")
			_, isLatest := parseEntityVersion(e.Id)
			require.False(t, isLatest, "old content 'omega tiger' must NOT have &l marker")
		})

		t.Run("SearchEpsilon_LatestInDoc2", func(t *testing.T) {
			// "epsilon" exists in D3 for b1, which is the latest version.
			res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
				Query:       "epsilon",
				IncludeBody: true,
			})
			require.NoError(t, err)
			require.Len(t, res.Entities, 1, "must return exactly 1 result for 'epsilon'")

			e := res.Entities[0]
			require.Contains(t, e.Content, "epsilon panda")
			_, isLatest := parseEntityVersion(e.Id)
			require.True(t, isLatest, "current content 'epsilon panda' must have &l marker")
		})

		t.Run("SearchBeta_MultipleVersionsAcrossDocs", func(t *testing.T) {
			// "beta" appears in multiple places:
			// Doc1: b1@C2 ("beta elephant") -> version C3 (no &l, C4 touched b1)
			// Doc1: b3@C1 ("beta elephant") -> version C2 (no &l, C3 touched b3)
			// Doc1: b3@C3 ("beta giraffe") -> version C4 (no &l, C5 touched b3)
			// Doc2: b1@D2 ("beta koala") -> version D2 (no &l, D3 touched b1)
			// Doc2: b2@D1 ("beta koala") -> version D3 (has &l, b2 never touched after D1)
			res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
				Query:       "beta",
				IncludeBody: true,
			})
			require.NoError(t, err)
			require.Len(t, res.Entities, 5, "must return 5 results for 'beta' across both docs")

			// Count results by document and check &l markers.
			doc1Count := 0
			doc2Count := 0
			latestCount := 0
			for _, e := range res.Entities {
				_, isLatest := parseEntityVersion(e.Id)
				if isLatest {
					latestCount++
				}
				if strings.Contains(e.DocId, "/version-test-animals") {
					doc1Count++
				}
				if strings.Contains(e.DocId, "/version-test-creatures") {
					doc2Count++
				}
			}
			require.Equal(t, 3, doc1Count, "must have 3 'beta' results from doc1")
			require.Equal(t, 2, doc2Count, "must have 2 'beta' results from doc2")
			require.Equal(t, 1, latestCount, "only 1 'beta' result should have &l marker (doc2/b2)")

			// Verify the specific expectations.
			// Note: "beta koala" appears twice in doc2 - b1 (no &l) and b2 (has &l).
			verifySearchResults(t, res.Entities, []expectedResult{
				{contentSubstr: "beta elephant", isLatest: false, docPath: "/version-test-animals"},
				{contentSubstr: "beta giraffe", isLatest: false, docPath: "/version-test-animals"},
				{contentSubstr: "beta koala", isLatest: false, docPath: "/version-test-creatures"}, // b1 version
				{contentSubstr: "beta koala", isLatest: true, docPath: "/version-test-creatures"},  // b2 version
			})
		})

		t.Run("SearchElephant_TwoBlocksInDoc1", func(t *testing.T) {
			// "elephant" appears in:
			// Doc1: b1@C2 ("beta elephant") -> version C3 (no &l)
			// Doc1: b3@C1 ("beta elephant") -> version C2 (no &l)
			res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
				Query:       "elephant",
				IncludeBody: true,
			})
			require.NoError(t, err)
			require.Len(t, res.Entities, 2, "must return 2 results for 'elephant'")

			for _, e := range res.Entities {
				require.Contains(t, e.Content, "elephant")
				_, isLatest := parseEntityVersion(e.Id)
				require.False(t, isLatest, "superseded content with 'elephant' must NOT have &l marker")
			}
		})

		t.Run("SearchKoala_TwoBlocksInDoc2", func(t *testing.T) {
			// "koala" appears in:
			// Doc2: b1@D2 ("beta koala") -> version D2 (no &l, D3 touched b1)
			// Doc2: b2@D1 ("beta koala") -> version D3 (has &l, b2 never touched)
			res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
				Query:       "koala",
				IncludeBody: true,
			})
			require.NoError(t, err)
			require.Len(t, res.Entities, 2, "must return 2 results for 'koala'")

			latestCount := 0
			for _, e := range res.Entities {
				require.Contains(t, e.Content, "koala")
				_, isLatest := parseEntityVersion(e.Id)
				if isLatest {
					latestCount++
				}
			}
			require.Equal(t, 1, latestCount, "exactly 1 'koala' result should have &l marker (b2)")
		})

		t.Run("SearchGiraffe_SupersededInDoc1", func(t *testing.T) {
			// "giraffe" only in Doc1: b3@C3 ("beta giraffe") -> version C4 (no &l, C5 touched b3).
			res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
				Query:       "giraffe",
				IncludeBody: true,
			})
			require.NoError(t, err)
			require.Len(t, res.Entities, 1, "must return 1 result for 'giraffe'")

			e := res.Entities[0]
			require.Contains(t, e.Content, "beta giraffe")
			_, isLatest := parseEntityVersion(e.Id)
			require.False(t, isLatest, "superseded content 'beta giraffe' must NOT have &l marker")
		})

		t.Run("SearchMultiBlockCommit_VersionBlobIdConsistency", func(t *testing.T) {
			// This test reproduces a bug where multiple blocks modified in the same commit
			// causes the version in the URL to differ from the blobId.
			//
			// When searching for "zulu" (content deleted in M2):
			// - blobId should be M1's blob (where content existed)
			// - version in URL should ALSO be M1's version
			// - Bug: version in URL was incorrectly showing M2's version
			res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
				Query:       "zulu",
				IncludeBody: true,
			})
			require.NoError(t, err)
			require.Len(t, res.Entities, 1, "must return exactly 1 result for 'zulu'")

			e := res.Entities[0]
			require.Contains(t, e.Content, "zulu unique content")

			version, isLatest := parseEntityVersion(e.Id)
			require.False(t, isLatest, "deleted content must NOT have &l marker")

			// CRITICAL: blobId must match the version in the URL.
			// This is the bug we're testing - when multiple blocks are modified in the
			// same commit, the version lookup incorrectly picks up the version from
			// a sibling block's change instead of keeping the original version.
			require.Equal(t, e.BlobId, version,
				"blobId (%s) must match version in URL (%s) - version mismatch indicates bug in multi-block commit handling",
				e.BlobId, version)
		})

		t.Run("SearchMultiBlockCommit_DeletionDoesNotCorruptVersion", func(t *testing.T) {
			// When content is deleted in a commit that also modifies other blocks,
			// the search result for the deleted content must show the pre-deletion version,
			// not the deletion commit's version.
			//
			// Timeline:
			// M1: b1="zulu unique content" (version X)
			// M2: b1="" (deleted), b2 and b3 also modified (version Y)
			//
			// Search "zulu" should return version X, not version Y.
			res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
				Query:       "zulu",
				IncludeBody: true,
			})
			require.NoError(t, err)
			require.Len(t, res.Entities, 1, "must return exactly 1 result for 'zulu'")

			e := res.Entities[0]

			// The version should be M1's version (where content existed),
			// NOT M2's version (where content was deleted).
			version, _ := parseEntityVersion(e.Id)

			// blobId points to the blob where content was indexed (M1).
			// If version != blobId, it means we incorrectly picked up M2's version.
			require.Equal(t, e.BlobId, version,
				"deleted content must show pre-deletion version, not deletion commit version")
		})

		t.Run("SearchMultiBlockCommit_BlockOrderingDoesNotAffectResult", func(t *testing.T) {
			// Test that the order in which blocks are processed doesn't affect the result.
			// Search for content in different blocks that were all modified in M2.
			//
			// "yankee" exists in both M1 and M2:
			// - M1: b2="yankee other stuff" -> should show M1 version (no &l, modified in M2)
			// - M2: b2="yankee modified" -> should show M2 version (has &l)
			//
			// Both results must have consistent blobId/version.
			res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
				Query:       "yankee",
				IncludeBody: true,
			})
			require.NoError(t, err)
			require.Len(t, res.Entities, 2, "must return 2 results for 'yankee' (M1 and M2 versions)")

			for _, e := range res.Entities {
				version, _ := parseEntityVersion(e.Id)
				require.Equal(t, e.BlobId, version,
					"blobId (%s) must match version in URL (%s) for content: %s",
					e.BlobId, version, e.Content)
			}

			// Verify we have one with &l and one without.
			latestCount := 0
			for _, e := range res.Entities {
				_, isLatest := parseEntityVersion(e.Id)
				if isLatest {
					latestCount++
					require.Contains(t, e.Content, "yankee modified", "latest version must be M2's content")
				} else {
					require.Contains(t, e.Content, "yankee other stuff", "non-latest must be M1's content")
				}
			}
			require.Equal(t, 1, latestCount, "exactly one result should have &l marker")
		})
	})

	// ===== SEMANTIC SEARCH TESTS =====
	t.Run("Semantic", func(t *testing.T) {
		// Wait for embeddings to be generated. Skip if not available within timeout.
		embeddingsReady := false
		for i := 0; i < 20; i++ { // Try for ~10 seconds.
			res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
				Query:       "animal",
				SearchType:  entities.SearchType_SEARCH_SEMANTIC,
				IncludeBody: true,
			})
			if err == nil && len(res.Entities) > 0 {
				embeddingsReady = true
				break
			}
			time.Sleep(500 * time.Millisecond)
		}
		if !embeddingsReady {
			t.Skip("Skipping semantic search tests: embeddings not ready within timeout")
		}

		t.Run("SearchAnimal_VersionConsistency", func(t *testing.T) {
			// Semantic search for "animal" should return animal-related content.
			// Each result should have consistent version markers.
			res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
				Query:       "animal",
				SearchType:  entities.SearchType_SEARCH_SEMANTIC,
				IncludeBody: true,
			})
			require.NoError(t, err)
			require.Greater(t, len(res.Entities), 0, "semantic search for 'animal' must return results")

			// Verify version consistency for results we know about.
			for _, e := range res.Entities {
				_, isLatest := parseEntityVersion(e.Id)

				// Check specific content we know the expected state for.
				switch {
				case strings.Contains(e.Content, "alpha dinosaur"):
					require.False(t, isLatest, "'alpha dinosaur' must NOT have &l")
				case strings.Contains(e.Content, "gamma hippo"):
					require.True(t, isLatest, "'gamma hippo' must have &l")
				case strings.Contains(e.Content, "delta iguana"):
					require.True(t, isLatest, "'delta iguana' must have &l")
				case strings.Contains(e.Content, "omega tiger"):
					require.False(t, isLatest, "'omega tiger' must NOT have &l")
				case strings.Contains(e.Content, "epsilon panda"):
					require.True(t, isLatest, "'epsilon panda' must have &l")
				case strings.Contains(e.Content, "beta elephant"):
					require.False(t, isLatest, "'beta elephant' must NOT have &l")
				case strings.Contains(e.Content, "beta giraffe"):
					require.False(t, isLatest, "'beta giraffe' must NOT have &l")
				}
			}
		})
	})

	// ===== HYBRID SEARCH TESTS =====
	t.Run("Hybrid", func(t *testing.T) {
		t.Run("SearchBeta_BlendedResults", func(t *testing.T) {
			// Hybrid search for "beta" should blend keyword and semantic results.
			// Filter to document content only to avoid title matches from semantic search.
			res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
				Query:             "beta",
				SearchType:        entities.SearchType_SEARCH_HYBRID,
				IncludeBody:       true,
				ContentTypeFilter: []entities.ContentTypeFilter{entities.ContentTypeFilter_CONTENT_TYPE_DOCUMENT},
			})
			require.NoError(t, err)
			require.Len(t, res.Entities, 5, "hybrid search for 'beta' must return 5 results")

			// Same assertions as keyword search.
			latestCount := 0
			for _, e := range res.Entities {
				_, isLatest := parseEntityVersion(e.Id)
				if isLatest {
					latestCount++
				}
			}
			require.Equal(t, 1, latestCount, "only 1 'beta' result should have &l marker in hybrid search")
		})

		t.Run("SearchElephant_BlendedResults", func(t *testing.T) {
			// Hybrid search for "elephant".
			// Filter to document content only to avoid unrelated matches from semantic search.
			res, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
				Query:             "elephant",
				SearchType:        entities.SearchType_SEARCH_HYBRID,
				IncludeBody:       true,
				ContentTypeFilter: []entities.ContentTypeFilter{entities.ContentTypeFilter_CONTENT_TYPE_DOCUMENT},
			})
			require.NoError(t, err)
			require.Len(t, res.Entities, 2, "hybrid search for 'elephant' must return 2 results")

			for _, e := range res.Entities {
				_, isLatest := parseEntityVersion(e.Id)
				require.False(t, isLatest, "all 'elephant' results must NOT have &l marker in hybrid search")
			}
		})
	})
}

func TestMovedDocumentCommentsFollowRedirects(t *testing.T) {
	t.Parallel()

	setup := func(t *testing.T, name string) (ctx context.Context, app *App, account string, comment *documents.Comment) {
		t.Helper()

		ctx = context.Background()
		app = makeTestApp(t, name, makeTestConfig(t), true)
		account = coretest.NewTester(name).Account.PublicKey.String()

		doc, err := createTestDocumentChange(ctx, t, app, &apitest.DocumentChangeRequest{
			Account:        account,
			Path:           "/comments-move-src",
			SigningKeyName: "main",
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Comment Move Source"},
				}},
				{Op: &documents.DocumentChange_MoveBlock_{
					MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "body", Parent: "", LeftSibling: ""},
				}},
				{Op: &documents.DocumentChange_ReplaceBlock{
					ReplaceBlock: &documents.Block{Id: "body", Type: "paragraph", Text: "document body"},
				}},
			},
		})
		require.NoError(t, err)

		comment, err = app.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
			SigningKeyName: "main",
			TargetAccount:  account,
			TargetPath:     "/comments-move-src",
			TargetVersion:  doc.Version,
			Content: []*documents.BlockNode{
				{Block: &documents.Block{Id: "c1", Type: "paragraph", Text: "helloPearMovedUnique"}},
			},
		})
		require.NoError(t, err)

		moveDocument := func(from, to string) {
			t.Helper()
			info, err := app.RPC.DocumentsV3.GetDocumentInfo(ctx, &documents.GetDocumentInfoRequest{
				Account: account,
				Path:    from,
			})
			require.NoError(t, err)

			_, err = app.RPC.DocumentsV3.CreateRef(ctx, &documents.CreateRefRequest{
				Account:        account,
				Path:           to,
				SigningKeyName: "main",
				Target: &documents.RefTarget{
					Target: &documents.RefTarget_Version_{
						Version: &documents.RefTarget_Version{
							Genesis: info.Genesis,
							Version: info.Version,
						},
					},
				},
			})
			require.NoError(t, err)

			_, err = app.RPC.DocumentsV3.CreateRef(ctx, &documents.CreateRefRequest{
				Account:        account,
				Path:           from,
				SigningKeyName: "main",
				Target: &documents.RefTarget{
					Target: &documents.RefTarget_Redirect_{
						Redirect: &documents.RefTarget_Redirect{
							Account: account,
							Path:    to,
						},
					},
				},
			})
			require.NoError(t, err)
		}

		moveDocument("/comments-move-src", "/comments-move-mid")
		moveDocument("/comments-move-mid", "/comments-move-dst")

		return ctx, app, account, comment
	}

	t.Run("ListComments", func(t *testing.T) {
		ctx, app, account, comment := setup(t, "alice")

		// After a document move, querying any path in the redirect chain (original,
		// intermediate, or destination) must return the same comments. This ensures
		// that notification links — which store the historical path — still work.
		srcComments, err := app.RPC.DocumentsV3.ListComments(ctx, &documents.ListCommentsRequest{
			TargetAccount: account,
			TargetPath:    "/comments-move-src",
		})
		require.NoError(t, err)
		require.Len(t, srcComments.Comments, 1, "comments must be accessible via the original moved path")
		require.Equal(t, comment.Id, srcComments.Comments[0].Id)

		midComments, err := app.RPC.DocumentsV3.ListComments(ctx, &documents.ListCommentsRequest{
			TargetAccount: account,
			TargetPath:    "/comments-move-mid",
		})
		require.NoError(t, err)
		require.Len(t, midComments.Comments, 1, "comments must be accessible via an intermediate moved path")
		require.Equal(t, comment.Id, midComments.Comments[0].Id)

		dstComments, err := app.RPC.DocumentsV3.ListComments(ctx, &documents.ListCommentsRequest{
			TargetAccount: account,
			TargetPath:    "/comments-move-dst",
		})
		require.NoError(t, err)
		require.Len(t, dstComments.Comments, 1, "comments must follow multi-hop document redirects")
		require.Equal(t, comment.Id, dstComments.Comments[0].Id)
		require.Equal(t, account, dstComments.Comments[0].TargetAccount)
		require.Equal(t, "/comments-move-dst", dstComments.Comments[0].TargetPath)
	})

	t.Run("SearchEntities", func(t *testing.T) {
		ctx, app, account, comment := setup(t, "alice")

		search, err := app.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:       "helloPearMovedUnique",
			IncludeBody: true,
			PageSize:    10,
		})
		require.NoError(t, err)
		require.Len(t, search.Entities, 1, "comment search result must survive document moves")
		require.Equal(t, "comment", search.Entities[0].Type)
		require.Equal(t, "hm://"+comment.Id, search.Entities[0].Id)
		require.Equal(t, "hm://"+account+"/comments-move-dst", search.Entities[0].DocId)
		require.Contains(t, search.Entities[0].Content, "helloPearMovedUnique")
	})

	t.Run("ListCitations", func(t *testing.T) {
		ctx, app, account, comment := setup(t, "alice")

		srcCitations, err := app.RPC.DocumentsV3.ListCitations(ctx, &documents.ListCitationsRequest{
			Iri:      "hm://" + account + "/comments-move-src",
			PageSize: 10,
		})
		require.NoError(t, err)
		require.Empty(t, srcCitations.Citations, "comment citations must not remain on the original moved path")

		midCitations, err := app.RPC.DocumentsV3.ListCitations(ctx, &documents.ListCitationsRequest{
			Iri:      "hm://" + account + "/comments-move-mid",
			PageSize: 10,
		})
		require.NoError(t, err)
		require.Empty(t, midCitations.Citations, "comment citations must not remain on an intermediate moved path")

		dstCitations, err := app.RPC.DocumentsV3.ListCitations(ctx, &documents.ListCitationsRequest{
			Iri:      "hm://" + account + "/comments-move-dst",
			PageSize: 10,
		})
		require.NoError(t, err)
		require.Len(t, dstCitations.Citations, 1, "interaction summary must count comments after document moves")
		require.Equal(t, "Comment", dstCitations.Citations[0].SourceType)
		require.Equal(t, "hm://"+comment.Id, dstCitations.Citations[0].Source)
		// SourceDocument is the comment's own target at write time (structural_blobs.resource),
		// not the requested destination. The document moved from /comments-move-src to
		// /comments-move-dst after the comment was written, so the reported home is the
		// original path; it still resolves through the document's redirect chain.
		require.Equal(t, "hm://"+account+"/comments-move-src", dstCitations.Citations[0].SourceDocument)
	})
}

func TestServerModeGetPrivateDocument(t *testing.T) {
	// Private document creation is disabled for users (0f897c776); this test exercises
	// what happens to private documents that exist, so it opts back in.
	documentsimpl.EnablePrivateDocumentCreationForTests()
	t.Parallel()

	ctx := context.Background()

	// Create a single server with ServerMode=true.
	cfg := makeTestConfig(t)
	cfg.Base.ServerMode = true
	alice := makeTestApp(t, "alice", cfg, true)

	// Create a private document.
	privateDoc, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        must.Do2(alice.Storage.KeyStore().GetKey(ctx, "main")).String(),
		Path:           "/private-doc",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Secret Document"},
			}},
		},
	})
	require.NoError(t, err)
	require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE, privateDoc.Visibility)

	// Try to get the document WITH a version - expect PermissionDenied.
	_, err = alice.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: privateDoc.Account,
		Path:    privateDoc.Path,
		Version: privateDoc.Version,
	})
	require.Error(t, err, "GetDocument for private doc with version should fail when ServerMode=true")
	st, ok := status.FromError(err)
	require.True(t, ok)
	require.Equal(t, codes.PermissionDenied, st.Code(), "error should be PermissionDenied")

	// Try to get the document WITHOUT a version - expect PermissionDenied.
	_, err = alice.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: privateDoc.Account,
		Path:    privateDoc.Path,
	})
	require.Error(t, err, "GetDocument for private doc without version should fail when ServerMode=true")
	st, ok = status.FromError(err)
	require.True(t, ok)
	require.Equal(t, codes.PermissionDenied, st.Code(), "error should be PermissionDenied")

	// Try to get the private document resource via GetResource - expect PermissionDenied.
	resourceURL := "hm://" + privateDoc.Account + privateDoc.Path
	_, err = alice.RPC.DocumentsV3.GetResource(ctx, &documents.GetResourceRequest{
		Iri: resourceURL,
	})
	require.Error(t, err, "GetResource for private doc should fail when ServerMode=true")
	st, ok = status.FromError(err)
	require.True(t, ok)
	require.Equal(t, codes.PermissionDenied, st.Code(), "error should be PermissionDenied")

	// Try to fetch the private document blob over the public /ipfs route.
	// ServerMode must not serve private blobs even when the server already has the CID.
	{
		port := alice.HTTPListener.Addr().(*net.TCPAddr).Port
		resp, err := http.Get("http://127.0.0.1:" + strconv.Itoa(port) + "/ipfs/" + privateDoc.Version)
		require.NoError(t, err)
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, resp.Body)
		require.Equal(t, http.StatusNotFound, resp.StatusCode, "public /ipfs route must not serve private document blobs")
	}

	// Create a private comment on the private document.
	comment, err := alice.RPC.DocumentsV3.CreateComment(ctx, &documents.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  privateDoc.Account,
		TargetPath:     privateDoc.Path,
		TargetVersion:  privateDoc.Version,
		Content: []*documents.BlockNode{
			{Block: &documents.Block{Id: "b1", Type: "paragraph", Text: "Private comment"}},
		},
	})
	require.NoError(t, err)
	require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE, comment.Visibility)

	// Try to get the private comment resource via GetResource - expect PermissionDenied.
	commentIRI := "hm://" + comment.Id
	_, err = alice.RPC.DocumentsV3.GetResource(ctx, &documents.GetResourceRequest{Iri: commentIRI})
	st, ok = status.FromError(err)
	require.True(t, ok)
	require.Equal(t, codes.PermissionDenied, st.Code(), "error should be PermissionDenied")

	// Search for the private document content.
	// It should NOT be returned because ServerMode=true.
	searchRes, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
		Query: "Secret",
	})
	require.NoError(t, err)

	for _, e := range searchRes.Entities {
		if strings.Contains(e.Id, privateDoc.Path) {
			t.Errorf("search returned private document: %s", e.Id)
		}
	}

	searchResCmt, err := alice.RPC.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
		Query: "Private comment",
	})
	require.NoError(t, err)

	for _, e := range searchResCmt.Entities {
		if strings.Contains(e.Id, comment.Id) {
			t.Errorf("search returned private comment: %s", e.Id)
		}
	}
}

func TestServerModeAuthenticatedPrivateBlobBlockstoreMethods(t *testing.T) {
	// Private document creation is disabled for users (0f897c776); this test exercises
	// what happens to private documents that exist, so it opts back in.
	documentsimpl.EnablePrivateDocumentCreationForTests()
	t.Parallel()

	ctx := context.Background()

	cfg := makeTestConfig(t)
	cfg.Base.ServerMode = true
	alice := makeTestApp(t, "alice", cfg, true)
	aliceKey := must.Do2(alice.Storage.KeyStore().GetKey(ctx, "main"))

	privateDoc, err := createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        aliceKey.String(),
		Path:           "/private-blob",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Secret Document"},
			}},
		},
	})
	require.NoError(t, err)

	privateCID, err := cid.Decode(privateDoc.Version)
	require.NoError(t, err)

	serverModeAuthCtx := blob.WithServerMode(blob.WithAuthenticatedCaller(ctx, aliceKey.Principal()))

	blk, err := alice.Index.Get(serverModeAuthCtx, privateCID)
	require.NoError(t, err)
	require.Equal(t, privateCID, blk.Cid())

	ok, err := alice.Index.Has(serverModeAuthCtx, privateCID)
	require.NoError(t, err)
	require.True(t, ok)

	size, err := alice.Index.GetSize(serverModeAuthCtx, privateCID)
	require.NoError(t, err)
	require.Equal(t, len(blk.RawData()), size)
}

func TestDiscoveryRepairsMissingImage(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	alice := makeTestApp(t, "alice", makeTestConfig(t), false)
	kp := coretest.NewTester("alice").Account
	img := merkledag.NewRawNode([]byte("missing image"))
	ts := time.Now().Round(blob.ClockPrecision)
	ch, err := blob.NewChange(kp, cid.Undef, nil, 0, blob.ChangeBody{OpCount: 2, Ops: []blob.OpMap{
		blob.NewOpMoveBlocks("", []string{"img"}, nil),
		blob.NewOpReplaceBlock(blob.Block{ID_Good: "img", Type: "Image", Link: "ipfs://" + img.Cid().String()}),
	}}, ts)
	require.NoError(t, err)
	ref, err := blob.NewRef(kp, ts.UnixMilli(), ch.CID, kp.Principal(), "/a", []cid.Cid{ch.CID}, ts.Add(blob.ClockPrecision), blob.VisibilityDefault)
	require.NoError(t, err)

	send := blob.Send{Area: blob.Area{Space: kp.Principal(), Kind: blob.AreaDefault}, Origin: blob.OriginLocal}
	require.NoError(t, alice.Index.Place(ctx, send, []blocks.Block{img, ch, ref}))
	iri := "hm://" + kp.Principal().String() + "/a"

	for _, tc := range []struct {
		name string
		req  *entities.DiscoverEntityRequest
	}{
		{"open document", &entities.DiscoverEntityRequest{Id: iri}},
		{"refresh known version", &entities.DiscoverEntityRequest{Id: iri + "/**", Version: ch.CID.String(), Refresh: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// The push stopped after Bob got all the writes. No subscription
			// or HTTP request should fetch the image instead of discovery.
			bob := makeTestApp(t, "bob", makeTestConfig(t), false)
			require.NoError(t, bob.Index.Place(ctx, send, []blocks.Block{ch, ref}))
			doc, err := bob.RPC.DocumentsV3.GetResource(ctx, &documents.GetResourceRequest{Iri: iri})
			require.NoError(t, err)
			require.Equal(t, ch.CID.String(), doc.Version)
			require.NoError(t, bob.Net.ForceConnect(ctx, alice.Net.AddrInfo()))
			require.False(t, must.Do2(bob.Index.Has(ctx, img.Cid())))

			require.Eventually(t, func() bool {
				resp, err := bob.RPC.Entities.DiscoverEntity(ctx, tc.req)
				tc.req.Refresh = false
				return err == nil && resp.Version == doc.Version
			}, 8*time.Second, 100*time.Millisecond)
			got, err := bob.Index.Get(ctx, img.Cid())
			require.NoError(t, err)
			require.Equal(t, img.RawData(), got.RawData())
		})
	}
}

func TestDiscoveryRepairsCommentBeforeGrants(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	src := makeTestApp(t, "alice", makeTestConfig(t), false)
	dst := makeTestApp(t, "carol", makeTestConfig(t), false)
	alice := coretest.NewTester("alice").Account
	bob := coretest.NewTester("bob").Account
	clock := cclock.New()
	ch := must.Do2(blob.NewChange(alice, cid.Undef, nil, 0, blob.ChangeBody{}, clock.MustNow()))
	ref := must.Do2(blob.NewRef(alice, 0, ch.CID, alice.Principal(), "/doc", []cid.Cid{ch.CID}, clock.MustNow(), blob.VisibilityDefault))
	photo := merkledag.NewRawNode([]byte("Bob's photo"))
	avatar := merkledag.NewRawNode([]byte("Bob's avatar"))
	profile := must.Do2(blob.NewProfile(bob, "Bob", blob.URI("ipfs://"+avatar.Cid().String()), "", blob.ProfileSettings{}, clock.MustNow()))

	// More grants than a single discovery can follow. A session key can
	// also grant back to its issuer, so the chain need not be acyclic.
	issuer := bob
	var grants []blocks.Block

	for i := range 8 {
		next := must.Do2(core.GenerateKeyPair(core.Ed25519, crand.Reader))

		grants = append(grants, must.Do2(blob.NewCapability(issuer, next.Principal(), issuer.Principal(), "", blob.RoleAgent, "", clock.MustNow())))
		if i == 5 {
			grants = append(grants, must.Do2(blob.NewCapability(next, issuer.Principal(), next.Principal(), "", blob.RoleAgent, "", clock.MustNow())))
		}

		issuer = next
	}

	comment := must.Do2(blob.NewComment(issuer, "", bob.Principal(), alice.Principal(), "/doc", []cid.Cid{ch.CID}, cid.Undef, cid.Undef,
		[]blob.CommentBlock{{Block: blob.Block{Type: "Image", Link: "ipfs://" + photo.Cid().String()}}}, blob.VisibilityDefault, clock.MustNow()))
	send := blob.Send{Area: blob.Area{Space: alice.Principal(), Kind: blob.AreaDefault}, Origin: blob.OriginReceived}
	require.NoError(t, dst.Index.Place(ctx, send, []blocks.Block{ch, ref, comment, profile}))
	comments := func() []*documents.Comment {
		t.Helper()
		res, err := dst.RPC.DocumentsV3.ListComments(ctx, &documents.ListCommentsRequest{TargetAccount: alice.Principal().String(), TargetPath: "/doc"})
		require.NoError(t, err)
		return res.Comments
	}
	require.Empty(t, comments())

	// This peer doesn't even have the comment to send again. Discover
	// only Alice's document, never Bob or any of the intermediate keys.
	require.NoError(t, src.Index.PlaceLocal(ctx, ch, ref))
	require.NoError(t, src.Index.PlaceLocal(ctx, grants[1:]...))
	require.NoError(t, dst.Net.ForceConnect(ctx, src.Net.AddrInfo()))
	discover := func() int32 {
		t.Helper()
		prog := syncing.NewDiscoveryProgress()
		_, err := dst.Syncing.DiscoverObjectWithProgress(ctx, blob.IRI("hm://"+alice.Principal().String()+"/doc"), "", false, false, nil, prog)
		require.NoError(t, err)
		return prog.BlobsDownloaded.Load()
	}
	for range 4 {
		if discover() == 0 {
			break
		}
	}

	require.Empty(t, comments(), "only Bob can grant authority to speak for him")
	require.NoError(t, dst.Index.Place(ctx, send, grants[:1]))
	got := comments()
	require.Len(t, got, 1, "the last grant alone must make the stored comment visible")
	require.Equal(t, bob.Principal().String(), got[0].Author)

	// Now both peers have the same writes, but only one has the files.
	require.NoError(t, src.Index.PlaceLocal(ctx, grants[0], comment, photo))
	require.NoError(t, src.Index.PlaceLocal(ctx, profile, avatar))
	require.EqualValues(t, 2, discover(), "only the photo and avatar are missing")
	for _, file := range []blocks.Block{photo, avatar} {
		got, err := dst.Index.Get(ctx, file.Cid())
		require.NoError(t, err)
		require.Equal(t, file.RawData(), got.RawData())
	}

	require.Zero(t, discover(), "once caught up, neither writes nor files should transfer again")
}

// TestServerModeGetRemoteLinkedFile checks that the /ipfs route fetches a
// missing file from the peers of the area where a document links it, and
// that it asks nobody for a CID that nothing it holds links to, because such
// a CID names no area whose readers could be checked. A file only a private
// document links is fetched with the server's own read rights, but an
// anonymous caller still doesn't get it.
func TestServerModeGetRemoteLinkedFile(t *testing.T) {
	documentsimpl.EnablePrivateDocumentCreationForTests()
	t.Parallel()

	ctx := t.Context()

	alice := makeTestApp(t, "alice", makeTestConfig(t), true)
	bobCfg := makeTestConfig(t)
	bobCfg.Base.ServerMode = true
	bob := makeTestApp(t, "bob", bobCfg, true)

	aliceKey := must.Do2(alice.Storage.KeyStore().GetKey(ctx, "main"))

	// The linked files span several chunks, so getting one takes the root,
	// then the chunks the root links.
	const fileSize = 1 << 20

	writeFile := func(seed int64, kind blob.AreaKind) cid.Cid {
		f, err := ipfs.WriteUnixFSFile(alice.Index.DAGService(), io.LimitReader(rand.New(rand.NewSource(seed)), fileSize))
		require.NoError(t, err)
		blks, err := alice.Index.HeldFiles(ctx, []cid.Cid{f.Cid()})
		require.NoError(t, err)
		require.NoError(t, alice.Index.Place(ctx, blob.Send{Area: blob.Area{Space: aliceKey.Principal(), Kind: kind}, Origin: blob.OriginLocal}, blks))
		return f.Cid()
	}

	linked := writeFile(1, blob.AreaDefault)
	unlinked := writeFile(2, blob.AreaDefault)
	secret := writeFile(3, blob.AreaPrivate)

	// Bob is Alice's site server, so Alice serves him her private area.
	bobURL := "http://127.0.0.1:" + strconv.Itoa(bob.HTTPListener.Addr().(*net.TCPAddr).Port)
	profile, err := blob.NewProfile(aliceKey, "Alice", "", "", blob.ProfileSettings{SiteURL: bobURL}, time.Now().Round(blob.ClockPrecision))
	require.NoError(t, err)
	require.NoError(t, alice.Index.Place(ctx, blob.Send{Area: blob.Area{Space: aliceKey.Principal(), Kind: blob.AreaPublic}, Origin: blob.OriginLocal}, []blocks.Block{profile}))

	for _, doc := range []struct {
		path       string
		file       cid.Cid
		visibility documents.ResourceVisibility
	}{
		{"/public-doc", linked, documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT},
		{"/private-doc", secret, documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE},
	} {
		_, err = createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
			Account:        aliceKey.String(),
			Path:           doc.path,
			SigningKeyName: "main",
			Visibility:     doc.visibility,
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_MoveBlock_{
					MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1"},
				}},
				{Op: &documents.DocumentChange_ReplaceBlock{
					ReplaceBlock: &documents.Block{Id: "b1", Type: "image", Link: "ipfs://" + doc.file.String()},
				}},
			},
		})
		require.NoError(t, err)
	}

	// Bob gets Alice's claims and Changes in the areas they're in, but none
	// of her files.
	writes := make(map[blob.AreaKind][]blocks.Block)
	{
		conn, release, err := alice.Storage.DB().ReadConn(ctx)
		require.NoError(t, err)
		require.NoError(t, sqlitex.Exec(conn, `
			SELECT DISTINCT b.codec, b.multihash, a.kind
			FROM structural_blobs sb
			JOIN blobs b ON b.id = sb.id
			JOIN blob_placements p ON p.blob = b.id AND p.live
			JOIN areas a ON a.id = p.area
			WHERE sb.type != 'DagPB'
		`, func(stmt *sqlite.Stmt) error {
			blk, err := alice.Index.Get(ctx, cid.NewCidV1(uint64(stmt.ColumnInt64(0)), bytes.Clone(stmt.ColumnBytes(1)))) //nolint:gosec
			if err != nil {
				return err
			}

			kind := blob.AreaKind(stmt.ColumnText(2))
			writes[kind] = append(writes[kind], blk)

			return nil
		}))
		release()
	}

	for _, kind := range []blob.AreaKind{blob.AreaPublic, blob.AreaDefault, blob.AreaPrivate} {
		if len(writes[kind]) > 0 {
			require.NoError(t, bob.Index.Place(ctx, blob.Send{Area: blob.Area{Space: aliceKey.Principal(), Kind: kind}, Origin: blob.OriginLocal}, writes[kind]))
		}
	}

	for _, c := range []cid.Cid{linked, secret} {
		has, err := bob.Index.Has(ctx, c)
		require.NoError(t, err)
		require.False(t, has, "bob must start without the files")
	}

	require.NoError(t, bob.Net.ForceConnect(ctx, alice.Net.AddrInfo()))

	// Alice introduces herself to Bob with her account key, so Bob knows her
	// peer reads her private area and may ask it for the secret file.
	{
		// Bob dialed Alice, so she may not have learned his addresses yet.
		client, err := alice.Net.Client(ctx, bob.Net.AddrInfo().ID, bob.Net.AddrInfo().Addrs...)
		require.NoError(t, err)
		require.NoError(t, syncing.Authenticate(ctx, client, alice.Net.AddrInfo().ID, bob.Net.AddrInfo().ID, aliceKey))
	}

	get := func(c cid.Cid) (int, []byte) {
		client := &http.Client{Timeout: 30 * time.Second}
		resp, err := client.Get(bobURL + "/ipfs/" + c.String())
		require.NoError(t, err)
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		return resp.StatusCode, body
	}

	code, body := get(linked)
	require.Equal(t, http.StatusOK, code, "a file a live document links must be fetched from the area's peers")
	require.Len(t, body, fileSize)

	code, _ = get(unlinked)
	require.Equal(t, http.StatusNotFound, code, "a CID nothing links to names no area, so nobody is asked")

	code, body = get(secret)
	require.NotEqual(t, http.StatusOK, code, "an anonymous caller must not get a file only a private document links")
	require.Less(t, len(body), 1024, "no file bytes may reach an anonymous caller")
}
