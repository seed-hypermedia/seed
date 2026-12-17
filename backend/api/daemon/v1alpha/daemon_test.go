package daemon

import (
	context "context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/core"
	"seed/backend/core/coretest"
	taskmanager "seed/backend/daemon/taskmanager"
	daemon "seed/backend/genproto/daemon/v1alpha"
	"seed/backend/storage"
	"seed/backend/storage/vault"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"strings"
	"sync"
	"testing"
	"time"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/protocol"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"golang.org/x/crypto/argon2"
	"golang.org/x/crypto/chacha20poly1305"
	"golang.org/x/crypto/hkdf"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const (
	testVaultConnectionTokenRawLength = 32
	testVaultConnectionTokenTTL       = 15 * time.Minute
)

func testVaultRemoteCredential() string {
	return base64.RawURLEncoding.EncodeToString([]byte("0123456789abcdef0123456789abcdef"))
}

func testVaultRemoteAuthKey(t *testing.T) string {
	t.Helper()

	secret, err := base64.RawURLEncoding.DecodeString(testVaultRemoteCredential())
	require.NoError(t, err)

	authKey := make([]byte, chacha20poly1305.KeySize)
	reader := hkdf.New(sha256.New, secret, nil, []byte("seed-hypermedia-vault-secret-authentication"))
	_, err = io.ReadFull(reader, authKey)
	require.NoError(t, err)

	return base64.RawURLEncoding.EncodeToString(authKey)
}

// vaultConnectResponse mirrors the anonymous struct returned by HandleVaultConnect.
type vaultConnectResponse struct {
	Success   bool `json:"success"`
	Connected bool `json:"connected"`
}

func TestDomainRPCsKeepBareHTTPSHosts(t *testing.T) {
	srv := newTestServer(t, "alice")
	ctx := t.Context()
	require.NoError(t, srv.domains.PutDomain(ctx, "https://site.example"))
	require.NoError(t, srv.domains.PutDomain(ctx, "http://site.example:8080"))
	info, err := srv.GetDomain(ctx, &daemon.GetDomainRequest{Domain: "site.example"})
	require.NoError(t, err)
	require.Equal(t, "site.example", info.Domain)
	_, err = srv.RemoveDomain(ctx, &daemon.RemoveDomainRequest{Domain: info.Domain})
	require.NoError(t, err)
	_, err = srv.GetDomain(ctx, &daemon.GetDomainRequest{Domain: "site.example"})
	require.Equal(t, codes.NotFound, status.Code(err))
	list, err := srv.ListDomains(ctx, &daemon.ListDomainsRequest{})
	require.NoError(t, err)
	require.Len(t, list.Domains, 1)
	require.Equal(t, "http://site.example:8080", list.Domains[0].Domain)
}

func TestGenMnemonic(t *testing.T) {
	srv := newTestServer(t, "alice")
	ctx := context.Background()

	resp, err := srv.GenMnemonic(ctx, &daemon.GenMnemonicRequest{WordCount: 18})
	require.NoError(t, err)
	require.Equal(t, 18, len(resp.Mnemonic))
}

func TestGetInfo(t *testing.T) {
	srv := newTestServer(t, "alice")
	ctx := context.Background()

	resp, err := srv.GetInfo(ctx, &daemon.GetInfoRequest{})
	require.NoError(t, err)

	require.Equal(t, testProtocolID, resp.ProtocolId)
}

func TestAuthenticationDoesNotWaitForWriter(t *testing.T) {
	srv := newTestServer(t, "alice")
	u := coretest.NewTester("bob")
	peerID, err := peer.IDFromPrivateKey(u.Device.Libp2pKey())
	require.NoError(t, err)
	srv.p2p = &mockedP2PNode{addrInfo: peer.AddrInfo{ID: peerID}}

	require.NoError(t, srv.store.DB().WithTx(t.Context(), func(conn *sqlite.Conn) error {
		_, err := blob.DbPublicKeysInsert(conn, u.Account.Principal())
		return err
	}))
	assertion := &blob.Capability{
		BaseBlob: blob.BaseBlob{
			Type:   blob.TypeCapability,
			Signer: u.Account.Principal(),
			Ts:     time.Now().Truncate(time.Millisecond),
		},
		Delegate: u.Account.Principal(),
		Audience: u.Device.Principal(),
	}
	require.NoError(t, blob.Sign(u.Account, assertion, &assertion.Sig))
	req := &daemon.AuthenticateRequest{
		Account:   assertion.Signer,
		Timestamp: assertion.Ts.UnixMilli(),
		Signature: assertion.Sig,
	}
	initial, err := srv.Authenticate(t.Context(), req)
	require.NoError(t, err)

	conn, release, err := srv.store.DB().WriteConn(t.Context())
	require.NoError(t, err)
	defer release()
	require.NoError(t, sqlitex.WithTx(conn, func() error {
		for _, operation := range []string{"authenticate", "verify bearer"} {
			t.Run(operation, func(t *testing.T) {
				ctx, cancel := context.WithTimeout(t.Context(), time.Second)
				defer cancel()
				token := initial.BearerToken

				if operation == "authenticate" {
					response, err := srv.Authenticate(ctx, req)
					require.NoError(t, err)
					token = response.BearerToken
				}

				caller, err := srv.AuthenticateBearerToken(ctx, token)
				require.NoError(t, err)
				require.Equal(t, u.Account.Principal(), caller)
			})
		}

		return nil
	}))
}

func TestGetStatusDefaultsToLocal(t *testing.T) {
	srv := newTestServer(t, "alice")

	resp, err := srv.GetVaultStatus(t.Context(), &daemon.GetVaultStatusRequest{})
	require.NoError(t, err)
	require.Equal(t, daemon.VaultBackendMode_VAULT_BACKEND_MODE_LOCAL, resp.BackendMode)
	require.Equal(t, daemon.VaultConnectionStatus_VAULT_CONNECTION_STATUS_DISCONNECTED, resp.ConnectionStatus)
	require.Empty(t, resp.RemoteVaultUrl)
	require.NotNil(t, resp.SyncStatus)
	require.Zero(t, resp.SyncStatus.LocalVersion)
	require.Zero(t, resp.SyncStatus.RemoteVersion)
	require.Nil(t, resp.SyncStatus.LastSyncTime)
	require.Empty(t, resp.SyncStatus.LastSyncError)
}

func TestGetStatusRemote(t *testing.T) {
	user := coretest.NewTester("alice")
	dataDir := t.TempDir()
	localKey := []byte("0123456789abcdef0123456789abcdef")
	ks, remoteURL := newConnectedTestVault(t, dataDir, localKey, user.Device)

	store, err := storage.Open(dataDir, user.Device.Libp2pKey(), ks, "debug")
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, store.Close()) })

	tMgr := taskmanager.NewTaskManager()
	idx, err := blob.OpenIndex(t.Context(), store.DB(), zap.NewNop())
	require.NoError(t, err)
	idx.PlaceOnPutForTests()

	srv := NewServer(config.Base{}, store, &mockedP2PNode{}, idx, nil, tMgr, zap.NewNop())

	resp, err := srv.GetVaultStatus(t.Context(), &daemon.GetVaultStatusRequest{})
	require.NoError(t, err)
	require.Equal(t, daemon.VaultBackendMode_VAULT_BACKEND_MODE_REMOTE, resp.BackendMode)
	require.Equal(t, daemon.VaultConnectionStatus_VAULT_CONNECTION_STATUS_CONNECTED, resp.ConnectionStatus)
	require.Equal(t, remoteURL, resp.RemoteVaultUrl)
	require.NotNil(t, resp.SyncStatus)
	require.Zero(t, resp.SyncStatus.LocalVersion)
	require.Equal(t, int64(1), resp.SyncStatus.RemoteVersion)
	require.NotNil(t, resp.SyncStatus.LastSyncTime)
	require.Empty(t, resp.SyncStatus.LastSyncError)
}

func TestStartConnection(t *testing.T) {
	srv := newTestServer(t, "alice")

	resp, err := srv.StartVaultConnection(t.Context(), &daemon.StartVaultConnectionRequest{
		VaultUrl: "https://example.com/vault/",
	})
	require.NoError(t, err)
	require.Equal(t, "https://example.com/vault", resp.VaultUrl)
	require.NotNil(t, resp.ExpireTime)

	tokenRaw, err := base64.RawURLEncoding.DecodeString(resp.ConnectToken)
	require.NoError(t, err)
	require.Len(t, tokenRaw, testVaultConnectionTokenRawLength)

	expireAt := resp.ExpireTime.AsTime()
	require.WithinDuration(t, time.Now().Add(testVaultConnectionTokenTTL), expireAt, 5*time.Second)
}

func TestDisconnect(t *testing.T) {
	user := coretest.NewTester("alice")
	dataDir := t.TempDir()
	localKey := []byte("0123456789abcdef0123456789abcdef")
	ks, _ := newConnectedTestVault(t, dataDir, localKey, user.Device)

	store, err := storage.Open(dataDir, user.Device.Libp2pKey(), ks, "debug")
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, store.Close()) })

	tMgr := taskmanager.NewTaskManager()
	idx, err := blob.OpenIndex(t.Context(), store.DB(), zap.NewNop())
	require.NoError(t, err)
	idx.PlaceOnPutForTests()

	srv := NewServer(config.Base{}, store, &mockedP2PNode{}, idx, nil, tMgr, zap.NewNop())

	_, err = srv.DisconnectVault(t.Context(), &daemon.DisconnectVaultRequest{})
	require.NoError(t, err)

	statusResp, err := srv.GetVaultStatus(t.Context(), &daemon.GetVaultStatusRequest{})
	require.NoError(t, err)
	require.Equal(t, daemon.VaultBackendMode_VAULT_BACKEND_MODE_LOCAL, statusResp.BackendMode)
	require.Equal(t, daemon.VaultConnectionStatus_VAULT_CONNECTION_STATUS_DISCONNECTED, statusResp.ConnectionStatus)
	require.Empty(t, statusResp.RemoteVaultUrl)
}

func TestHandleVaultConnect(t *testing.T) {
	remoteServer := newRemoteVaultServer(t)
	srv := newTestServer(t, "alice", vault.WithHTTPClient(remoteServer.Client()))

	startResp, err := srv.StartVaultConnection(t.Context(), &daemon.StartVaultConnectionRequest{
		VaultUrl: remoteServer.URL,
	})
	require.NoError(t, err)

	rec := performVaultConnectRequest(t, srv, http.MethodPost, `{"connectToken":"`+startResp.ConnectToken+`","vaultUrl":"`+remoteServer.URL+`","userId":"user-123","credentialId":"cred-1","secret":"`+testVaultRemoteCredential()+`"}`)
	require.Equal(t, http.StatusOK, rec.Code)

	var resp vaultConnectResponse
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &resp))
	require.True(t, resp.Success)
}

func TestHandleVaultConnectProbeConnectsStoredCredential(t *testing.T) {
	remoteServer := newRemoteVaultServer(t)
	srv := newTestServer(t, "alice", vault.WithHTTPClient(remoteServer.Client()))

	firstStart, err := srv.StartVaultConnection(t.Context(), &daemon.StartVaultConnectionRequest{
		VaultUrl: remoteServer.URL,
	})
	require.NoError(t, err)
	firstRec := performVaultConnectRequest(t, srv, http.MethodPost, `{"connectToken":"`+firstStart.ConnectToken+`","vaultUrl":"`+remoteServer.URL+`","userId":"user-123","credentialId":"cred-1","secret":"`+testVaultRemoteCredential()+`"}`)
	require.Equal(t, http.StatusOK, firstRec.Code)

	startResp, err := srv.StartVaultConnection(t.Context(), &daemon.StartVaultConnectionRequest{
		VaultUrl: remoteServer.URL,
		Force:    true,
	})
	require.NoError(t, err)

	probeRec := performVaultConnectRequest(t, srv, http.MethodPost, `{"connectToken":"`+startResp.ConnectToken+`","vaultUrl":"`+remoteServer.URL+`","userId":"user-123"}`)
	require.Equal(t, http.StatusOK, probeRec.Code)
	var probeResp vaultConnectResponse
	require.NoError(t, json.Unmarshal(probeRec.Body.Bytes(), &probeResp))
	require.True(t, probeResp.Success)
	require.True(t, probeResp.Connected)
}

func TestHandleVaultConnectSecretlessFinishRequiresStoredCredential(t *testing.T) {
	remoteServer := newRemoteVaultServer(t)
	srv := newTestServer(t, "alice", vault.WithHTTPClient(remoteServer.Client()))

	startResp, err := srv.StartVaultConnection(t.Context(), &daemon.StartVaultConnectionRequest{
		VaultUrl: remoteServer.URL,
	})
	require.NoError(t, err)

	rec := performVaultConnectRequest(t, srv, http.MethodPost, `{"connectToken":"`+startResp.ConnectToken+`","vaultUrl":"`+remoteServer.URL+`","userId":"user-123","credentialId":"cred-1"}`)
	require.Equal(t, http.StatusBadRequest, rec.Code)
	require.Contains(t, rec.Body.String(), "remote credential not found")
}

func TestForceReindexDisabled(t *testing.T) {
	srv := newTestServer(t, "alice")
	fake := &fakeBlobIndex{}
	fake.reindexFn = func(context.Context) error {
		t.Fatal("ForceReindex must not reindex")
		return nil
	}
	srv.blocks = fake

	_, err := srv.ForceReindex(t.Context(), &daemon.ForceReindexRequest{})
	require.Equal(t, codes.Unimplemented, status.Code(err))
}

func TestStoreBlobsUnavailableDuringReindex(t *testing.T) {
	srv := newTestServer(t, "alice")
	fake := &fakeBlobIndex{}
	fake.setReindexInfo(blob.ReindexInfo{State: blob.ReindexStateInProgress})
	srv.blocks = fake

	_, err := srv.StoreBlobs(t.Context(), &daemon.StoreBlobsRequest{
		Blobs: []*daemon.Blob{{Data: []byte("hello")}},
		Space: coretest.NewTester("alice").Account.Principal().String(),
		Area:  string(blob.AreaDefault),
	})
	require.Error(t, err)

	stat, ok := status.FromError(err)
	require.True(t, ok)
	require.Equal(t, codes.Unavailable, stat.Code())
	require.Equal(t, 0, fake.placeCalls)
}

func TestRegister(t *testing.T) {
	testMnemonic := []string{"satisfy", "quit", "charge", "arrest", "prevent", "credit", "wreck", "amount", "swim", "snow", "system", "cluster", "skull", "slight", "dismiss"}
	testPassphrase := "testpass"
	srv := newTestServer(t, "alice")
	ctx := context.Background()

	resp, err := srv.RegisterKey(ctx, &daemon.RegisterKeyRequest{
		Name:       "main",
		Mnemonic:   testMnemonic,
		Passphrase: testPassphrase,
	})
	require.NoError(t, err)
	require.Equal(t, "z6MkujA2tVCu6hcYvnuehpVZuhijVXNAqHgk3rpYtsgxebeb", resp.PublicKey)

	_, err = srv.RegisterKey(ctx, &daemon.RegisterKeyRequest{
		Name:     "main",
		Mnemonic: testMnemonic,
	})
	require.Error(t, err, "calling Register more than once must fail")

	stat, ok := status.FromError(err)
	require.True(t, ok)
	require.Equal(t, codes.AlreadyExists, stat.Code())
}

func TestImportKey(t *testing.T) {
	srv := newTestServer(t, "alice")
	ctx := context.Background()

	seed := make([]byte, ed25519.SeedSize)
	for i := range seed {
		seed[i] = byte(i + 1)
	}
	privateKey := ed25519.NewKeyFromSeed(seed)

	filePath := writeImportKeyFile(t, importedKeyFile{
		PublicKey: core.NewPublicKey(privateKey.Public().(ed25519.PublicKey)).String(),
		KeyB64:    base64.RawURLEncoding.EncodeToString(seed),
	}, "valid.hmkey.json")

	resp, err := srv.ImportKey(ctx, &daemon.ImportKeyRequest{FilePath: filePath})
	require.NoError(t, err)
	require.NotEmpty(t, resp.AccountId)
	require.Equal(t, resp.AccountId, resp.Name)
	require.Equal(t, resp.AccountId, resp.PublicKey)

	stored, err := srv.store.KeyStore().GetKey(ctx, resp.AccountId)
	require.NoError(t, err)
	require.Equal(t, resp.AccountId, stored.PublicKey.String())

	t.Run("duplicate import", func(t *testing.T) {
		_, err := srv.ImportKey(ctx, &daemon.ImportKeyRequest{FilePath: filePath})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.AlreadyExists, stat.Code())
	})

	t.Run("duplicate public key under another name", func(t *testing.T) {
		otherSrv := newTestServer(t, "bob")
		otherCtx := context.Background()
		keyPair := core.NewKeyPair(ed25519.NewKeyFromSeed(seed))
		require.NoError(t, otherSrv.store.KeyStore().StoreKey(otherCtx, "main", keyPair))

		_, err := otherSrv.ImportKey(otherCtx, &daemon.ImportKeyRequest{FilePath: filePath})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.AlreadyExists, stat.Code())
	})

	t.Run("relative path", func(t *testing.T) {
		_, err := srv.ImportKey(ctx, &daemon.ImportKeyRequest{FilePath: "valid.hmkey.json"})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.InvalidArgument, stat.Code())
	})

	t.Run("wrong file suffix", func(t *testing.T) {
		wrongExtPath := writeImportKeyFile(t, importedKeyFile{
			PublicKey: core.NewPublicKey(privateKey.Public().(ed25519.PublicKey)).String(),
			KeyB64:    base64.RawURLEncoding.EncodeToString(seed),
		}, "valid.json")

		_, err := srv.ImportKey(ctx, &daemon.ImportKeyRequest{FilePath: wrongExtPath})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.InvalidArgument, stat.Code())
	})

	t.Run("oversized file", func(t *testing.T) {
		oversizedPath := filepath.Join(t.TempDir(), "oversized.hmkey.json")
		oversizedData := make([]byte, importKeyFileMaxSize+1)
		require.NoError(t, os.WriteFile(oversizedPath, oversizedData, 0600))

		_, err := srv.ImportKey(ctx, &daemon.ImportKeyRequest{FilePath: oversizedPath})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.InvalidArgument, stat.Code())
	})

	t.Run("missing file", func(t *testing.T) {
		_, err := srv.ImportKey(ctx, &daemon.ImportKeyRequest{FilePath: filepath.Join(t.TempDir(), "missing.hmkey.json")})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.NotFound, stat.Code())
	})

	t.Run("invalid json", func(t *testing.T) {
		badPath := filepath.Join(t.TempDir(), "bad.hmkey.json")
		require.NoError(t, os.WriteFile(badPath, []byte("{not-json"), 0600))

		_, err := srv.ImportKey(ctx, &daemon.ImportKeyRequest{FilePath: badPath})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.InvalidArgument, stat.Code())
	})

	t.Run("missing keyB64", func(t *testing.T) {
		path := writeImportKeyFile(t, importedKeyFile{
			PublicKey: core.NewPublicKey(privateKey.Public().(ed25519.PublicKey)).String(),
		}, "missing-key.hmkey.json")

		_, err := srv.ImportKey(ctx, &daemon.ImportKeyRequest{FilePath: path})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.InvalidArgument, stat.Code())
	})

	t.Run("encrypted file with password", func(t *testing.T) {
		password := "correct horse battery staple"
		path := writeEncryptedImportKeyFile(t, seed, privateKey.Public().(ed25519.PublicKey), password, "encrypted.hmkey.json")
		encryptedSrv := newTestServer(t, "carol")
		encryptedCtx := context.Background()

		resp, err := encryptedSrv.ImportKey(encryptedCtx, &daemon.ImportKeyRequest{FilePath: path, Password: password})
		require.NoError(t, err)
		require.NotEmpty(t, resp.AccountId)
	})

	t.Run("encrypted file missing password", func(t *testing.T) {
		password := "another password"
		path := writeEncryptedImportKeyFile(t, seed, privateKey.Public().(ed25519.PublicKey), password, "encrypted-missing-password.hmkey.json")
		encryptedSrv := newTestServer(t, "carol")
		encryptedCtx := context.Background()

		_, err := encryptedSrv.ImportKey(encryptedCtx, &daemon.ImportKeyRequest{FilePath: path})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.InvalidArgument, stat.Code())
	})

	t.Run("encrypted file wrong password", func(t *testing.T) {
		password := "right-password"
		path := writeEncryptedImportKeyFile(t, seed, privateKey.Public().(ed25519.PublicKey), password, "encrypted-wrong-password.hmkey.json")
		encryptedSrv := newTestServer(t, "david")
		encryptedCtx := context.Background()

		_, err := encryptedSrv.ImportKey(encryptedCtx, &daemon.ImportKeyRequest{FilePath: path, Password: "wrong-password"})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.InvalidArgument, stat.Code())
	})

	t.Run("mismatched public key", func(t *testing.T) {
		otherSeed := make([]byte, ed25519.SeedSize)
		for i := range otherSeed {
			otherSeed[i] = byte(i + 100)
		}
		otherPrivateKey := ed25519.NewKeyFromSeed(otherSeed)

		path := writeImportKeyFile(t, importedKeyFile{
			PublicKey: core.NewPublicKey(otherPrivateKey.Public().(ed25519.PublicKey)).String(),
			KeyB64:    base64.RawURLEncoding.EncodeToString(seed),
		}, "mismatch.hmkey.json")

		_, err := srv.ImportKey(ctx, &daemon.ImportKeyRequest{FilePath: path})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.InvalidArgument, stat.Code())
	})
}

func TestExportKey(t *testing.T) {
	srv := newTestServer(t, "alice")
	ctx := context.Background()

	seed := make([]byte, ed25519.SeedSize)
	for i := range seed {
		seed[i] = byte(i + 1)
	}
	keyPair := core.NewKeyPair(ed25519.NewKeyFromSeed(seed))
	require.NoError(t, srv.RegisterAccount(ctx, "main", keyPair))

	t.Run("exports plaintext file that can be re-imported", func(t *testing.T) {
		filePath := filepath.Join(t.TempDir(), "plaintext.hmkey.json")

		_, err := srv.ExportKey(ctx, &daemon.ExportKeyRequest{
			Name:     "main",
			FilePath: filePath,
		})
		require.NoError(t, err)

		data, err := os.ReadFile(filePath)
		require.NoError(t, err)
		require.Equal(t, byte('\n'), data[len(data)-1])

		otherSrv := newTestServer(t, "bob")
		resp, err := otherSrv.ImportKey(ctx, &daemon.ImportKeyRequest{FilePath: filePath})
		require.NoError(t, err)
		require.Equal(t, keyPair.PublicKey.String(), resp.PublicKey)
	})

	t.Run("exports encrypted file that can be re-imported with password", func(t *testing.T) {
		filePath := filepath.Join(t.TempDir(), "encrypted.hmkey.json")
		password := "correct horse battery staple"

		_, err := srv.ExportKey(ctx, &daemon.ExportKeyRequest{
			Name:     "main",
			FilePath: filePath,
			Password: password,
		})
		require.NoError(t, err)

		var exported exportedKeyFile
		data, err := os.ReadFile(filePath)
		require.NoError(t, err)
		require.NoError(t, json.Unmarshal(data, &exported))
		require.NotNil(t, exported.Encryption)
		require.Equal(t, "argon2id", exported.Encryption.KDF)
		require.Equal(t, "xchacha20poly1305", exported.Encryption.Cipher)

		otherSrv := newTestServer(t, "carol")
		resp, err := otherSrv.ImportKey(ctx, &daemon.ImportKeyRequest{FilePath: filePath, Password: password})
		require.NoError(t, err)
		require.Equal(t, keyPair.PublicKey.String(), resp.PublicKey)
	})

	t.Run("missing key name", func(t *testing.T) {
		_, err := srv.ExportKey(ctx, &daemon.ExportKeyRequest{
			FilePath: filepath.Join(t.TempDir(), "missing-name.hmkey.json"),
		})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.InvalidArgument, stat.Code())
	})

	t.Run("missing key", func(t *testing.T) {
		_, err := srv.ExportKey(ctx, &daemon.ExportKeyRequest{
			Name:     "unknown",
			FilePath: filepath.Join(t.TempDir(), "missing-key.hmkey.json"),
		})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.NotFound, stat.Code())
	})

	t.Run("relative path", func(t *testing.T) {
		_, err := srv.ExportKey(ctx, &daemon.ExportKeyRequest{
			Name:     "main",
			FilePath: "relative.hmkey.json",
		})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.InvalidArgument, stat.Code())
	})

	t.Run("wrong file suffix", func(t *testing.T) {
		_, err := srv.ExportKey(ctx, &daemon.ExportKeyRequest{
			Name:     "main",
			FilePath: filepath.Join(t.TempDir(), "wrong.json"),
		})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.InvalidArgument, stat.Code())
	})

	t.Run("missing parent directory", func(t *testing.T) {
		_, err := srv.ExportKey(ctx, &daemon.ExportKeyRequest{
			Name:     "main",
			FilePath: filepath.Join(t.TempDir(), "missing", "dir.hmkey.json"),
		})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.InvalidArgument, stat.Code())
	})
}

func TestSignData(t *testing.T) {
	srv := newTestServer(t, "alice")
	ctx := context.Background()

	// Store the test key that was generated by coretest.NewTester
	u := coretest.NewTester("alice")
	err := srv.RegisterAccount(ctx, "main", u.Device)
	require.NoError(t, err)

	// Test successful signing
	testData := []byte("hello world")
	resp, err := srv.SignData(ctx, &daemon.SignDataRequest{
		SigningKeyName: "main",
		Data:           testData,
	})
	require.NoError(t, err)
	require.NotNil(t, resp)
	require.NotEmpty(t, resp.Signature)

	// Test error cases
	t.Run("missing key name", func(t *testing.T) {
		_, err := srv.SignData(ctx, &daemon.SignDataRequest{
			Data: testData,
		})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.InvalidArgument, stat.Code())
	})

	t.Run("missing data", func(t *testing.T) {
		_, err := srv.SignData(ctx, &daemon.SignDataRequest{
			SigningKeyName: "main",
		})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.InvalidArgument, stat.Code())
	})

	t.Run("non-existent key", func(t *testing.T) {
		_, err := srv.SignData(ctx, &daemon.SignDataRequest{
			SigningKeyName: "non-existent-key",
			Data:           testData,
		})
		require.Error(t, err)
		stat, ok := status.FromError(err)
		require.True(t, ok)
		require.Equal(t, codes.NotFound, stat.Code())
	})
}

// withoutNetwork keeps a test vault from dialing any remote host.
func withoutNetwork() vault.RemoteOption {
	return vault.WithHTTPClient(&http.Client{Transport: noNetworkTransport{}})
}

type noNetworkTransport struct{}

func (noNetworkTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	return nil, fmt.Errorf("tests make no network requests: %s", req.URL)
}

func newTestServer(t *testing.T, name string, opts ...vault.RemoteOption) *Server {
	u := coretest.NewTester(name)
	keyMaterial := []byte("0123456789abcdef0123456789abcdef")
	dataDir := t.TempDir()
	secretStore, err := vault.NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store("local", "", keyMaterial))

	// Tests that connect to a fake remote must not sync with a real host;
	// a test that runs its own remote passes that server's client instead.
	ks, err := vault.New(dataDir, secretStore, append([]vault.RemoteOption{withoutNetwork()}, opts...)...)
	require.NoError(t, err)

	store, err := storage.Open(dataDir, u.Device.Libp2pKey(), ks, "debug")
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, store.Close()) })
	tMgr := taskmanager.NewTaskManager()
	idx, err := blob.OpenIndex(t.Context(), store.DB(), zap.NewNop())
	require.NoError(t, err)
	idx.PlaceOnPutForTests()

	return NewServer(config.Base{}, store, &mockedP2PNode{}, idx, nil, tMgr, zap.NewNop())
}

func newConnectedTestVault(t *testing.T, dataDir string, localKey []byte, kp *core.KeyPair) (*vault.Vault, string) {
	t.Helper()

	remoteServer := newRemoteVaultServer(t)
	secretStore, err := vault.NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store("local", "", localKey))

	ks, err := vault.New(
		dataDir,
		secretStore,
		vault.WithHTTPClient(remoteServer.Client()),
		vault.WithPollingConfig(10*time.Millisecond, time.Second),
	)
	require.NoError(t, err)

	if kp != nil {
		require.NoError(t, ks.StoreKey(t.Context(), "main", kp))
	}

	start, err := ks.StartConnection(remoteServer.URL, false)
	require.NoError(t, err)
	err = ks.HandleConnection(t.Context(), start.ConnectToken, vault.ConnectPayload{
		RemoteURL:    remoteServer.URL,
		UserID:       "user-123",
		CredentialID: "cred-1",
		Credential:   testVaultRemoteCredential(),
	})
	require.NoError(t, err)

	require.Eventually(t, func() bool {
		status, err := ks.Status()
		return err == nil && status.RemoteMode && status.RemoteURL == remoteServer.URL && status.RemoteVersion == 1
	}, time.Second, 10*time.Millisecond)

	return ks, remoteServer.URL
}

func newRemoteVaultServer(t *testing.T) *httptest.Server {
	t.Helper()

	type saveRequest struct {
		EncryptedData   string `json:"encryptedData"`
		ExpectedVersion int    `json:"version"`
	}

	dek := []byte("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")

	var mu sync.Mutex
	version := 0
	encryptedData := ""

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/vault":
			require.Equal(t, "Bearer cred-1:"+testVaultRemoteAuthKey(t), r.Header.Get("Authorization"))

			switch r.Method {
			case http.MethodGet:
				remoteSecret, err := base64.RawURLEncoding.DecodeString(testVaultRemoteCredential())
				require.NoError(t, err)
				wrappedDEK, err := encryptTestPayload(dek, remoteSecret)
				require.NoError(t, err)

				mu.Lock()
				resp := map[string]any{
					"encryptedData": encryptedData,
					"version":       version,
					"credentials": []map[string]string{{
						"kind":         "secret",
						"credentialId": "cred-1",
						"wrappedDEK":   base64.RawURLEncoding.EncodeToString(wrappedDEK),
					}},
				}
				mu.Unlock()

				w.Header().Set("Content-Type", "application/json")
				require.NoError(t, json.NewEncoder(w).Encode(resp))
			case http.MethodPost:
				var req saveRequest
				require.NoError(t, json.NewDecoder(r.Body).Decode(&req))

				mu.Lock()
				if req.ExpectedVersion != version {
					mu.Unlock()
					http.Error(w, "version conflict", http.StatusConflict)
					return
				}
				encryptedData = req.EncryptedData
				version++
				mu.Unlock()

				w.Header().Set("Content-Type", "application/json")
				require.NoError(t, json.NewEncoder(w).Encode(map[string]bool{"success": true}))
			default:
				http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)

	return server
}

func encryptTestPayload(plaintext []byte, key []byte) ([]byte, error) {
	aead, err := chacha20poly1305.NewX(key[:chacha20poly1305.KeySize])
	if err != nil {
		return nil, err
	}

	nonce := make([]byte, chacha20poly1305.NonceSizeX)
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}

	ciphertext := aead.Seal(nil, nonce, plaintext, nil)
	return append(nonce, ciphertext...), nil
}

func performVaultConnectRequest(t *testing.T, srv *Server, method string, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, "/vault-connect", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.HandleVaultConnect(rec, req)
	return rec
}

type fakeBlobIndex struct {
	mu          sync.Mutex
	reindexInfo blob.ReindexInfo
	reindexFn   func(context.Context) error
	placeErr    error
	placeCalls  int
}

func (f *fakeBlobIndex) CreateRootIfAbsent(ctx context.Context, space core.Principal, blks []blocks.Block) error {
	return f.Place(ctx, blob.Send{Area: blob.Area{Space: space, Kind: blob.AreaDefault}, Origin: blob.OriginLocal}, blks)
}

func (f *fakeBlobIndex) Place(context.Context, blob.Send, []blocks.Block) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.placeCalls++
	return f.placeErr
}

func (f *fakeBlobIndex) HeldFiles(context.Context, []cid.Cid) ([]blocks.Block, error) {
	return nil, nil
}

func (f *fakeBlobIndex) CheckLocalRefs(context.Context, []blocks.Block) error {
	return nil
}

func (f *fakeBlobIndex) Reindex(ctx context.Context) error {
	if f.reindexFn != nil {
		return f.reindexFn(ctx)
	}

	return nil
}

func (f *fakeBlobIndex) ReindexInfo() blob.ReindexInfo {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.reindexInfo
}

func (f *fakeBlobIndex) setReindexInfo(info blob.ReindexInfo) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reindexInfo = info
}

func writeImportKeyFile(t *testing.T, payload importedKeyFile, filename string) string {
	t.Helper()

	data, err := json.Marshal(payload)
	require.NoError(t, err)

	filePath := filepath.Join(t.TempDir(), filename)
	require.NoError(t, os.WriteFile(filePath, data, 0600))
	return filePath
}

func writeEncryptedImportKeyFile(
	t *testing.T,
	seed []byte,
	publicKey ed25519.PublicKey,
	password string,
	filename string,
) string {
	t.Helper()

	salt := []byte("0123456789abcdef")
	params := importedKeyFileArgon2{
		MemoryCost:  64 * 1024,
		TimeCost:    3,
		Parallelism: 4,
		SaltB64:     base64.RawURLEncoding.EncodeToString(salt),
	}
	derivedKey := argon2.IDKey([]byte(password), salt, params.TimeCost, params.MemoryCost, params.Parallelism, chacha20poly1305.KeySize)
	nonce := []byte("123456789012345678901234")
	aead, err := chacha20poly1305.NewX(derivedKey)
	require.NoError(t, err)
	ciphertext := aead.Seal(nil, nonce, seed, nil)
	encrypted := append(append([]byte{}, nonce...), ciphertext...)

	return writeImportKeyFile(t, importedKeyFile{
		PublicKey: core.NewPublicKey(publicKey).String(),
		KeyB64:    base64.RawURLEncoding.EncodeToString(encrypted),
		Encryption: &importedKeyFileEncryption{
			KDF:    "argon2id",
			Argon2: &params,
			Cipher: "xchacha20poly1305",
		},
	}, filename)
}

type mockedP2PNode struct {
	addrInfo peer.AddrInfo
}

const testProtocolID = "/seed/testing/1.0.0"

func (m *mockedP2PNode) ProtocolID() protocol.ID {
	return protocol.ID(testProtocolID)
}

func (m *mockedP2PNode) ProtocolVersion() string {
	return "1.0.0"
}

func (m *mockedP2PNode) AddrInfo() peer.AddrInfo {
	return m.addrInfo
}
