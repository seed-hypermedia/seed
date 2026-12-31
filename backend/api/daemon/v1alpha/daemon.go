// Package daemon assembles everything to boot the seed-daemon program. It's like main, but made a separate package
// to be importable and testable by other packages, because package main can't be imported.
package daemon

import (
	context "context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/core"
	taskmanager "seed/backend/daemon/taskmanager"
	daemon "seed/backend/genproto/daemon/v1alpha"
	"seed/backend/hmnet/syncing"
	"seed/backend/ipfs"
	"seed/backend/storage"
	"seed/backend/storage/vault"
	"seed/backend/util/longrunning"
	"strings"
	sync "sync"
	"time"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/protocol"
	"github.com/multiformats/go-multicodec"
	"github.com/multiformats/go-multihash"
	"go.uber.org/zap"
	"golang.org/x/crypto/argon2"
	"golang.org/x/crypto/chacha20poly1305"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	status "google.golang.org/grpc/status"
	emptypb "google.golang.org/protobuf/types/known/emptypb"
	timestamppb "google.golang.org/protobuf/types/known/timestamppb"
)

// Node is a subset of the p2p node.
type Node interface {
	AddrInfo() peer.AddrInfo
	ProtocolID() protocol.ID
	ProtocolVersion() string
}

// Blockstore is a subset of the IPFS blockstore.
type Blockstore interface {
	PutMany(context.Context, []blocks.Block) error
}

type blobIndex interface {
	CreateRootIfAbsent(context.Context, core.Principal, []blocks.Block) error
	Place(context.Context, blob.Send, []blocks.Block) error
	HeldFiles(context.Context, []cid.Cid) ([]blocks.Block, error)
	CheckLocalRefs(context.Context, []blocks.Block) error
	Reindex(context.Context) error
	ReindexInfo() blob.ReindexInfo
}

const (
	importKeyFileSuffix  = ".hmkey.json"
	importKeyFileMaxSize = 1 << 20 // 1 MiB.
	vaultConnectMaxBody  = 4 << 10 // 4 KiB.
)

type importedKeyFile struct {
	PublicKey  string                     `json:"publicKey"`
	KeyB64     string                     `json:"keyB64"`
	Encryption *importedKeyFileEncryption `json:"encryption,omitempty"`
}

type importedKeyFileEncryption struct {
	KDF    string                 `json:"kdf"`
	Argon2 *importedKeyFileArgon2 `json:"argon2"`
	Cipher string                 `json:"cipher"`
}

type importedKeyFileArgon2 struct {
	MemoryCost  uint32 `json:"memoryCost"`
	TimeCost    uint32 `json:"timeCost"`
	Parallelism uint8  `json:"parallelism"`
	SaltB64     string `json:"saltB64"`
}

type exportedKeyFile struct {
	CreateTime string                     `json:"createTime"`
	PublicKey  string                     `json:"publicKey"`
	KeyB64     string                     `json:"keyB64"`
	Encryption *exportedKeyFileEncryption `json:"encryption,omitempty"`
}

type exportedKeyFileEncryption struct {
	KDF    string                 `json:"kdf"`
	Argon2 *exportedKeyFileArgon2 `json:"argon2"`
	Cipher string                 `json:"cipher"`
}

type exportedKeyFileArgon2 struct {
	MemoryCost  uint32 `json:"memoryCost"`
	TimeCost    uint32 `json:"timeCost"`
	Parallelism uint8  `json:"parallelism"`
	SaltB64     string `json:"saltB64"`
}

// Server implements the Daemon gRPC API.
type Server struct {
	store     *storage.Store
	startTime time.Time
	blocks    blobIndex
	domains   *blob.DomainStore
	log       *zap.Logger

	p2p        Node
	serverMode bool
	// sync is the daemon's shared syncing service in both modes. Tests that
	// construct the API without a running sync service may leave it nil.
	sync *syncing.Service

	// Mainly to ensure there's only one registration request at a time.
	mu sync.Mutex

	vaultConnectionMu   sync.Mutex
	vaultConnectionPoll *vaultConnectionPoll
	// vaultConnectionErr is the error that stopped the most recent Vault Connect
	// poll, kept so GetVaultStatus can report it to the UI. Cleared when a new
	// connection attempt starts.
	vaultConnectionErr error

	taskMgr *taskmanager.TaskManager
}

type vaultConnectionPoll struct {
	cancel context.CancelFunc
}

// NewServer creates a new Server.
func NewServer(cfg config.Base, store *storage.Store, n Node, idx *blob.Index, sync *syncing.Service, taskMgr *taskmanager.TaskManager, log *zap.Logger) *Server {
	return &Server{
		store:      store,
		serverMode: cfg.ServerMode,
		sync:       sync,
		startTime:  time.Now(),
		// wallet:        w, // TODO(hm24): Put the wallet back.
		p2p:     n,
		blocks:  idx,
		domains: idx.Domains,
		taskMgr: taskMgr,
		log:     log,
	}
}

// RegisterServer registers the server with the gRPC server.
func (srv *Server) RegisterServer(rpc grpc.ServiceRegistrar) {
	daemon.RegisterDaemonServer(rpc, srv)
}

// AuthenticateToSite identifies a local account to the peer the user confirmed.
func (srv *Server) AuthenticateToSite(ctx context.Context, in *daemon.AuthenticateToSiteRequest) (*emptypb.Empty, error) {
	if srv.serverMode {
		return nil, status.Error(codes.PermissionDenied, "site sign-in requires a local daemon")
	}
	if srv.sync == nil {
		return nil, status.Error(codes.FailedPrecondition, "sync service is unavailable")
	}
	account, err := core.DecodePrincipal(in.Account)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "invalid account: %v", err)
	}
	site, err := blob.ParseSiteURL(in.SiteUrl)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, "expected an HTTP or HTTPS server URL without credentials, query or fragment")
	}
	if err := srv.sync.AuthenticateToSite(ctx, account, site); err != nil {
		return nil, err
	}
	return &emptypb.Empty{}, nil
}

// GenMnemonic returns a set of mnemonic words based on bip39 schema. Word count should be 12 or 15 or 18 or 21 or 24.
func (srv *Server) GenMnemonic(_ context.Context, req *daemon.GenMnemonicRequest) (*daemon.GenMnemonicResponse, error) {
	if req.WordCount == 0 {
		req.WordCount = 12
	}

	words, err := core.NewBIP39Mnemonic(uint32(req.WordCount))
	if err != nil {
		return nil, err
	}

	return &daemon.GenMnemonicResponse{Mnemonic: words}, nil
}

// RegisterKey implement the corresponding gRPC method.
func (srv *Server) RegisterKey(ctx context.Context, req *daemon.RegisterKeyRequest) (*daemon.NamedKey, error) {
	// We only want one concurrent register request to happen.
	srv.mu.Lock()
	defer srv.mu.Unlock()

	acc, err := core.KeyPairFromMnemonic(req.Mnemonic, req.Passphrase)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to create account: %v", err)
	}

	if req.Name == "" {
		req.Name = acc.PublicKey.String()
	}

	if err := srv.RegisterAccount(ctx, req.Name, acc); err != nil {
		return nil, err
	}

	return &daemon.NamedKey{
		PublicKey: acc.PublicKey.String(),
		Name:      req.Name,
		AccountId: acc.PublicKey.String(),
	}, nil
}

// ImportKey implements the corresponding gRPC method.
func (srv *Server) ImportKey(ctx context.Context, req *daemon.ImportKeyRequest) (*daemon.NamedKey, error) {
	// We only want one concurrent register/import request to happen.
	srv.mu.Lock()
	defer srv.mu.Unlock()

	if req.FilePath == "" {
		return nil, status.Error(codes.InvalidArgument, "file path is required")
	}

	if !filepath.IsAbs(req.FilePath) {
		return nil, status.Error(codes.InvalidArgument, "file path must be absolute")
	}

	if !isImportKeyFilePath(req.FilePath) {
		return nil, status.Errorf(codes.InvalidArgument, "file path must end with %s", importKeyFileSuffix)
	}

	kp, err := loadKeyPairFromExportFile(req.FilePath, req.Password)
	if err != nil {
		return nil, err
	}

	accountID := kp.PublicKey.String()
	existingKeys, err := srv.store.KeyStore().ListKeys(ctx)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "failed to list existing keys: %v", err)
	}
	for _, key := range existingKeys {
		if key.PublicKey.String() == accountID {
			return nil, status.Errorf(codes.AlreadyExists, "key for account %s already exists as %s", accountID, key.Name)
		}
	}

	if err := srv.RegisterAccount(ctx, accountID, kp); err != nil {
		return nil, err
	}

	return &daemon.NamedKey{
		PublicKey: accountID,
		Name:      accountID,
		AccountId: accountID,
	}, nil
}

// ExportKey implements the corresponding gRPC method.
func (srv *Server) ExportKey(ctx context.Context, req *daemon.ExportKeyRequest) (*emptypb.Empty, error) {
	if req.Name == "" {
		return nil, status.Error(codes.InvalidArgument, "name is required")
	}

	if err := validateExportKeyFilePath(req.FilePath); err != nil {
		return nil, err
	}

	keyPair, err := srv.store.KeyStore().GetKey(ctx, req.Name)
	if err != nil {
		return nil, status.Errorf(codes.NotFound, "key not found: %s", req.Name)
	}

	seed, err := exportedSeed(keyPair)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "failed to extract private key: %v", err)
	}

	payload, err := createExportedKeyFile(keyPair.PublicKey.String(), seed, req.Password)
	if err != nil {
		return nil, err
	}

	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return nil, status.Errorf(codes.Internal, "failed to serialize key file: %v", err)
	}
	data = append(data, '\n')

	if err := os.WriteFile(req.FilePath, data, 0o600); err != nil {
		return nil, status.Errorf(codes.Internal, "failed to write key file %s: %v", req.FilePath, err)
	}

	return &emptypb.Empty{}, nil
}

// DeleteKey implement the corresponding gRPC method.
func (srv *Server) DeleteKey(ctx context.Context, req *daemon.DeleteKeyRequest) (*emptypb.Empty, error) {
	if err := srv.store.KeyStore().DeleteKey(ctx, req.Name); err != nil {
		return nil, err
	}
	return &emptypb.Empty{}, nil
}

// DeleteAllKeys implement the corresponding gRPC method.
func (srv *Server) DeleteAllKeys(ctx context.Context, req *daemon.DeleteAllKeysRequest) (*emptypb.Empty, error) {
	if err := srv.store.KeyStore().DeleteAllKeys(ctx); err != nil {
		return nil, err
	}
	return &emptypb.Empty{}, nil
}

// ListKeys implement the corresponding gRPC method.
func (srv *Server) ListKeys(ctx context.Context, req *daemon.ListKeysRequest) (*daemon.ListKeysResponse, error) {
	out := &daemon.ListKeysResponse{}
	keys, err := srv.store.KeyStore().ListKeys(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to list keys: %w", err)
	}
	out.Keys = make([]*daemon.NamedKey, len(keys))
	for i, key := range keys {
		out.Keys[i] = &daemon.NamedKey{
			Name:      key.Name,
			PublicKey: key.PublicKey.String(),
			AccountId: key.PublicKey.String(),
		}
	}
	return out, nil
}

// UpdateKey implement the corresponding gRPC method.
func (srv *Server) UpdateKey(ctx context.Context, req *daemon.UpdateKeyRequest) (*daemon.NamedKey, error) {
	if err := srv.store.KeyStore().ChangeKeyName(ctx, req.CurrentName, req.NewName); err != nil {
		return &daemon.NamedKey{}, err
	}

	kp, err := srv.store.KeyStore().GetKey(ctx, req.NewName)
	if err != nil {
		return &daemon.NamedKey{}, err
	}

	return &daemon.NamedKey{
		PublicKey: kp.PublicKey.String(),
		Name:      req.NewName,
		AccountId: kp.PublicKey.String(),
	}, nil
}

// RegisterAccount stores the keypair in the key store.
func (srv *Server) RegisterAccount(ctx context.Context, name string, kp *core.KeyPair) error {
	if kp, err := srv.store.KeyStore().GetKey(ctx, name); err == nil || kp != nil {
		return status.Errorf(codes.AlreadyExists, "key with name %s already exists: %v", name, err)
	}

	if err := srv.store.KeyStore().StoreKey(ctx, name, kp); err != nil {
		return err
	}

	return nil
}

func isImportKeyFilePath(filePath string) bool {
	return strings.HasSuffix(strings.ToLower(filePath), importKeyFileSuffix)
}

func validateExportKeyFilePath(filePath string) error {
	if filePath == "" {
		return status.Error(codes.InvalidArgument, "file path is required")
	}
	if !filepath.IsAbs(filePath) {
		return status.Error(codes.InvalidArgument, "file path must be absolute")
	}
	if !isImportKeyFilePath(filePath) {
		return status.Errorf(codes.InvalidArgument, "file path must end with %s", importKeyFileSuffix)
	}

	info, err := os.Stat(filePath)
	switch {
	case err == nil:
		if !info.Mode().IsRegular() {
			return status.Errorf(codes.InvalidArgument, "key file must be a regular file: %s", filePath)
		}
	case os.IsNotExist(err):
		parent := filepath.Dir(filePath)
		parentInfo, parentErr := os.Stat(parent)
		if parentErr != nil {
			if os.IsNotExist(parentErr) {
				return status.Errorf(codes.InvalidArgument, "parent directory does not exist: %s", parent)
			}
			return status.Errorf(codes.Internal, "failed to stat parent directory %s: %v", parent, parentErr)
		}
		if !parentInfo.IsDir() {
			return status.Errorf(codes.InvalidArgument, "parent path is not a directory: %s", parent)
		}
	default:
		return status.Errorf(codes.Internal, "failed to stat key file %s: %v", filePath, err)
	}

	return nil
}

func exportedSeed(keyPair *core.KeyPair) ([]byte, error) {
	rawKey, err := keyPair.Libp2pKey().Raw()
	if err != nil {
		return nil, err
	}
	if len(rawKey) != ed25519.PrivateKeySize {
		return nil, fmt.Errorf("invalid ed25519 private key length: expected %d bytes, got %d", ed25519.PrivateKeySize, len(rawKey))
	}

	seed := ed25519.PrivateKey(rawKey).Seed()
	return seed, nil
}

func createExportedKeyFile(publicKey string, seed []byte, password string) (*exportedKeyFile, error) {
	payload := &exportedKeyFile{
		CreateTime: time.Now().UTC().Format(time.RFC3339Nano),
		PublicKey:  publicKey,
	}

	if password == "" {
		payload.KeyB64 = base64.RawURLEncoding.EncodeToString(seed)
		return payload, nil
	}

	ciphertext, salt, err := encryptExportedSeed(seed, password)
	if err != nil {
		return nil, err
	}

	payload.KeyB64 = base64.RawURLEncoding.EncodeToString(ciphertext)
	payload.Encryption = &exportedKeyFileEncryption{
		KDF:    "argon2id",
		Cipher: "xchacha20poly1305",
		Argon2: &exportedKeyFileArgon2{
			MemoryCost:  65536,
			TimeCost:    3,
			Parallelism: 4,
			SaltB64:     base64.RawURLEncoding.EncodeToString(salt),
		},
	}

	return payload, nil
}

func encryptExportedSeed(seed []byte, password string) ([]byte, []byte, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return nil, nil, status.Errorf(codes.Internal, "failed to generate encryption salt: %v", err)
	}

	derivedKey := argon2.IDKey([]byte(password), salt, 3, 65536, 4, chacha20poly1305.KeySize)
	aead, err := chacha20poly1305.NewX(derivedKey)
	if err != nil {
		return nil, nil, status.Errorf(codes.Internal, "failed to initialize cipher: %v", err)
	}

	nonce := make([]byte, chacha20poly1305.NonceSizeX)
	if _, err := rand.Read(nonce); err != nil {
		return nil, nil, status.Errorf(codes.Internal, "failed to generate encryption nonce: %v", err)
	}

	ciphertext := aead.Seal(nil, nonce, seed, nil)
	output := make([]byte, 0, len(nonce)+len(ciphertext))
	output = append(output, nonce...)
	output = append(output, ciphertext...)
	return output, salt, nil
}

func loadKeyPairFromExportFile(filePath string, password string) (*core.KeyPair, error) {
	info, err := os.Stat(filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, status.Errorf(codes.NotFound, "key file not found: %s", filePath)
		}
		return nil, status.Errorf(codes.Internal, "failed to stat key file %s: %v", filePath, err)
	}
	if !info.Mode().IsRegular() {
		return nil, status.Errorf(codes.InvalidArgument, "key file must be a regular file: %s", filePath)
	}
	if info.Size() > importKeyFileMaxSize {
		return nil, status.Errorf(codes.InvalidArgument, "key file exceeds size limit: %d bytes", importKeyFileMaxSize)
	}

	data, err := os.ReadFile(filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, status.Errorf(codes.NotFound, "key file not found: %s", filePath)
		}
		return nil, status.Errorf(codes.Internal, "failed to read key file %s: %v", filePath, err)
	}

	var keyFile importedKeyFile
	if err := json.Unmarshal(data, &keyFile); err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "invalid key file JSON: %v", err)
	}

	if keyFile.KeyB64 == "" {
		return nil, status.Error(codes.InvalidArgument, "keyB64 is required")
	}

	var seed []byte
	if keyFile.Encryption != nil {
		seed, err = decryptImportedSeed(keyFile, password)
		if err != nil {
			return nil, err
		}
	} else {
		seed, err = decodeBase64URL(keyFile.KeyB64)
		if err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "invalid keyB64: %v", err)
		}
	}

	if len(seed) != ed25519.SeedSize {
		return nil, status.Errorf(codes.InvalidArgument, "invalid private key length: expected %d bytes, got %d", ed25519.SeedSize, len(seed))
	}

	privateKey := ed25519.NewKeyFromSeed(seed)
	derivedPublicKey := core.NewPublicKey(privateKey.Public().(ed25519.PublicKey))
	if keyFile.PublicKey != "" {
		decodedPublicKey, err := core.DecodePublicKey(keyFile.PublicKey)
		if err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "invalid publicKey: %v", err)
		}
		if !decodedPublicKey.Equal(derivedPublicKey) {
			return nil, status.Error(codes.InvalidArgument, "publicKey does not match private key")
		}
	}

	return core.NewKeyPair(privateKey), nil
}

func decryptImportedSeed(keyFile importedKeyFile, password string) ([]byte, error) {
	encryption := keyFile.Encryption
	if encryption == nil {
		return nil, status.Error(codes.InvalidArgument, "encryption metadata is required")
	}
	if password == "" {
		return nil, status.Error(codes.InvalidArgument, "password is required for encrypted key files")
	}
	if encryption.KDF != "argon2id" {
		return nil, status.Errorf(codes.InvalidArgument, "unsupported key derivation function %q", encryption.KDF)
	}
	if encryption.Cipher != "xchacha20poly1305" {
		return nil, status.Errorf(codes.InvalidArgument, "unsupported cipher %q", encryption.Cipher)
	}
	if encryption.Argon2 == nil {
		return nil, status.Error(codes.InvalidArgument, "argon2 parameters are required")
	}
	if encryption.Argon2.MemoryCost == 0 || encryption.Argon2.TimeCost == 0 || encryption.Argon2.Parallelism == 0 {
		return nil, status.Error(codes.InvalidArgument, "argon2 parameters must be greater than zero")
	}
	if encryption.Argon2.SaltB64 == "" {
		return nil, status.Error(codes.InvalidArgument, "saltB64 is required for encrypted key files")
	}

	salt, err := decodeBase64URL(encryption.Argon2.SaltB64)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "invalid saltB64: %v", err)
	}

	data, err := decodeBase64URL(keyFile.KeyB64)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "invalid keyB64: %v", err)
	}
	if len(data) < chacha20poly1305.NonceSizeX {
		return nil, status.Errorf(codes.InvalidArgument, "invalid encrypted key length: expected at least %d bytes, got %d", chacha20poly1305.NonceSizeX, len(data))
	}
	nonce := data[:chacha20poly1305.NonceSizeX]
	ciphertext := data[chacha20poly1305.NonceSizeX:]

	derivedKey := argon2.IDKey(
		[]byte(password),
		salt,
		encryption.Argon2.TimeCost,
		encryption.Argon2.MemoryCost,
		encryption.Argon2.Parallelism,
		chacha20poly1305.KeySize,
	)

	aead, err := chacha20poly1305.NewX(derivedKey)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "failed to initialize cipher: %v", err)
	}

	seed, err := aead.Open(nil, nonce, ciphertext, nil)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, "failed to decrypt key material")
	}

	return seed, nil
}

func decodeBase64URL(value string) ([]byte, error) {
	decoded, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil {
		return nil, fmt.Errorf("must be base64url without padding: %w", err)
	}

	return decoded, nil
}

// GetInfo implements the corresponding gRPC method.
func (srv *Server) GetInfo(context.Context, *daemon.GetInfoRequest) (*daemon.Info, error) {
	resp := &daemon.Info{
		PeerId:     srv.store.Device().PeerID().String(),
		StartTime:  timestamppb.New(srv.startTime),
		State:      srv.taskMgr.GlobalState(),
		ProtocolId: string(srv.p2p.ProtocolID()),
		Tasks:      srv.taskMgr.Tasks(),
	}

	return resp, nil
}

// GetVaultStatus implements the corresponding gRPC method.
func (srv *Server) GetVaultStatus(ctx context.Context, req *daemon.GetVaultStatusRequest) (*daemon.GetVaultStatusResponse, error) {
	resp := &daemon.GetVaultStatusResponse{
		BackendMode:      daemon.VaultBackendMode_VAULT_BACKEND_MODE_LOCAL,
		ConnectionStatus: daemon.VaultConnectionStatus_VAULT_CONNECTION_STATUS_DISCONNECTED,
		SyncStatus:       &daemon.VaultSyncStatus{},
	}

	vlt, err := srv.store.Vault()
	if err != nil {
		return nil, err
	}

	if req.ForceSync {
		if !vlt.IsConnected() {
			return nil, status.Error(codes.FailedPrecondition, "remote vault is not connected")
		}
		if err := vlt.ForceSyncNow(ctx); err != nil {
			return nil, status.Errorf(codes.Internal, "failed to force sync: %v", err)
		}
	}

	vaultStatus, err := vlt.Status()
	if err != nil {
		return nil, status.Errorf(codes.Internal, "failed to load vault status: %v", err)
	}

	resp.SyncStatus.LocalVersion = int64(vaultStatus.LocalVersion)
	resp.SyncStatus.RemoteVersion = int64(vaultStatus.RemoteVersion)
	resp.SyncStatus.LastSyncError = vaultStatus.LastSyncError
	if vaultStatus.RemoteMode {
		resp.BackendMode = daemon.VaultBackendMode_VAULT_BACKEND_MODE_REMOTE
		resp.ConnectionStatus = daemon.VaultConnectionStatus_VAULT_CONNECTION_STATUS_CONNECTED
		resp.RemoteVaultUrl = vaultStatus.RemoteURL
	} else if err := srv.lastVaultConnectionError(); err != nil {
		resp.LastConnectError = err.Error()
	}
	if !vaultStatus.LastSyncTime.IsZero() {
		resp.SyncStatus.LastSyncTime = timestamppb.New(vaultStatus.LastSyncTime)
	}

	return resp, nil
}

// StartVaultConnection implements the corresponding gRPC method.
func (srv *Server) StartVaultConnection(_ context.Context, in *daemon.StartVaultConnectionRequest) (*daemon.StartVaultConnectionResponse, error) {
	vlt, err := srv.store.Vault()
	if err != nil {
		return nil, err
	}

	start, err := vlt.StartConnection(in.VaultUrl, in.Force)
	if err != nil {
		switch {
		case errors.Is(err, vault.ErrInvalidRemoteURL):
			return nil, status.Errorf(codes.InvalidArgument, "%v", err)
		case errors.Is(err, vault.ErrAlreadyConnected), errors.Is(err, vault.ErrConnectionInProgress):
			return nil, status.Errorf(codes.FailedPrecondition, "%v", err)
		default:
			return nil, status.Errorf(codes.FailedPrecondition, "%v", err)
		}
	}

	pollCtx, cancel := context.WithDeadline(context.Background(), start.ExpireTime)
	poll := srv.replaceVaultConnectionPoll(cancel)

	go func() {
		defer srv.clearVaultConnectionPoll(poll)
		if err := vlt.PollConnection(pollCtx, start.ConnectToken); err != nil {
			if errors.Is(err, context.Canceled) {
				return
			}
			srv.setVaultConnectionError(err)
			srv.log.Warn("Vault connection polling stopped", zap.Error(err))
		}
	}()

	return &daemon.StartVaultConnectionResponse{
		VaultUrl:     start.RemoteURL,
		ConnectToken: start.ConnectToken,
		ExpireTime:   timestamppb.New(start.ExpireTime),
	}, nil
}

func (srv *Server) replaceVaultConnectionPoll(cancel context.CancelFunc) *vaultConnectionPoll {
	srv.vaultConnectionMu.Lock()
	defer srv.vaultConnectionMu.Unlock()

	if srv.vaultConnectionPoll != nil {
		srv.vaultConnectionPoll.cancel()
	}
	poll := &vaultConnectionPoll{cancel: cancel}
	srv.vaultConnectionPoll = poll
	srv.vaultConnectionErr = nil
	return poll
}

func (srv *Server) clearVaultConnectionPoll(poll *vaultConnectionPoll) {
	srv.vaultConnectionMu.Lock()
	defer srv.vaultConnectionMu.Unlock()

	if srv.vaultConnectionPoll == poll {
		srv.vaultConnectionPoll = nil
	}
}

func (srv *Server) setVaultConnectionError(err error) {
	srv.vaultConnectionMu.Lock()
	defer srv.vaultConnectionMu.Unlock()

	srv.vaultConnectionErr = err
}

func (srv *Server) lastVaultConnectionError() error {
	srv.vaultConnectionMu.Lock()
	defer srv.vaultConnectionMu.Unlock()

	return srv.vaultConnectionErr
}

// GetVaultEmail implements the corresponding gRPC method.
func (srv *Server) GetVaultEmail(ctx context.Context, _ *daemon.GetVaultEmailRequest) (*daemon.GetVaultEmailResponse, error) {
	vlt, err := srv.store.Vault()
	if err != nil {
		return nil, err
	}
	email, err := vlt.GetVaultEmail(ctx)
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "%v", err)
	}
	return &daemon.GetVaultEmailResponse{Email: email}, nil
}

// GetVaultEmailPrevalidation implements the corresponding gRPC method.
func (srv *Server) GetVaultEmailPrevalidation(ctx context.Context, _ *daemon.GetVaultEmailPrevalidationRequest) (*daemon.GetVaultEmailPrevalidationResponse, error) {
	vlt, err := srv.store.Vault()
	if err != nil {
		return nil, err
	}
	prevalidation, err := vlt.GetVaultEmailPrevalidation(ctx)
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "%v", err)
	}
	return &daemon.GetVaultEmailPrevalidationResponse{
		Email:  prevalidation.Email,
		Signer: prevalidation.Signer,
		Host:   prevalidation.Host,
		Sig:    prevalidation.Sig,
	}, nil
}

// ChangeVaultEmailStart implements the corresponding gRPC method.
func (srv *Server) ChangeVaultEmailStart(ctx context.Context, in *daemon.ChangeVaultEmailStartRequest) (*daemon.ChangeVaultEmailStartResponse, error) {
	vlt, err := srv.store.Vault()
	if err != nil {
		return nil, err
	}
	binding, expireMs, resendMs, err := vlt.ChangeVaultEmailStart(ctx, in.NewEmail)
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "%v", err)
	}
	resp := &daemon.ChangeVaultEmailStartResponse{Binding: binding}
	if expireMs > 0 {
		resp.ExpireTime = timestamppb.New(time.UnixMilli(expireMs))
	}
	if resendMs > 0 {
		resp.ResendAllowedTime = timestamppb.New(time.UnixMilli(resendMs))
	}
	return resp, nil
}

// ChangeVaultEmailVerify implements the corresponding gRPC method.
func (srv *Server) ChangeVaultEmailVerify(ctx context.Context, in *daemon.ChangeVaultEmailVerifyRequest) (*daemon.ChangeVaultEmailVerifyResponse, error) {
	vlt, err := srv.store.Vault()
	if err != nil {
		return nil, err
	}
	newEmail, err := vlt.ChangeVaultEmailVerify(ctx, in.Code, in.Binding)
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "%v", err)
	}
	return &daemon.ChangeVaultEmailVerifyResponse{NewEmail: newEmail}, nil
}

// GetVaultPasswordStatus implements the corresponding gRPC method.
func (srv *Server) GetVaultPasswordStatus(ctx context.Context, _ *daemon.GetVaultPasswordStatusRequest) (*daemon.GetVaultPasswordStatusResponse, error) {
	vlt, err := srv.store.Vault()
	if err != nil {
		return nil, err
	}
	isSet, err := vlt.VaultPasswordIsSet(ctx)
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "%v", err)
	}
	return &daemon.GetVaultPasswordStatusResponse{IsSet: isSet}, nil
}

// SetVaultMasterPassword implements the corresponding gRPC method.
func (srv *Server) SetVaultMasterPassword(ctx context.Context, in *daemon.SetVaultMasterPasswordRequest) (*daemon.SetVaultMasterPasswordResponse, error) {
	vlt, err := srv.store.Vault()
	if err != nil {
		return nil, err
	}
	if err := vlt.SetVaultMasterPassword(ctx, in.Password); err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "%v", err)
	}
	return &daemon.SetVaultMasterPasswordResponse{}, nil
}

// GetVaultNotificationServer implements the corresponding gRPC method.
func (srv *Server) GetVaultNotificationServer(_ context.Context, _ *daemon.GetVaultNotificationServerRequest) (*daemon.GetVaultNotificationServerResponse, error) {
	vlt, err := srv.store.Vault()
	if err != nil {
		return nil, err
	}
	url, err := vlt.GetVaultNotificationServerURL()
	if err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "%v", err)
	}
	return &daemon.GetVaultNotificationServerResponse{Url: url}, nil
}

// SetVaultNotificationServer implements the corresponding gRPC method.
func (srv *Server) SetVaultNotificationServer(_ context.Context, in *daemon.SetVaultNotificationServerRequest) (*daemon.SetVaultNotificationServerResponse, error) {
	vlt, err := srv.store.Vault()
	if err != nil {
		return nil, err
	}
	if err := vlt.SetVaultNotificationServerURL(in.Url); err != nil {
		return nil, status.Errorf(codes.FailedPrecondition, "%v", err)
	}
	return &daemon.SetVaultNotificationServerResponse{}, nil
}

// DisconnectVault implements the corresponding gRPC method.
func (srv *Server) DisconnectVault(_ context.Context, req *daemon.DisconnectVaultRequest) (*emptypb.Empty, error) {
	vlt, err := srv.store.Vault()
	if err != nil {
		return nil, err
	}

	if req.ClearLocalVault {
		err = vlt.DisconnectAndClear()
	} else {
		err = vlt.Disconnect()
	}
	if err != nil {
		return nil, status.Errorf(codes.Internal, "failed to disconnect vault: %v", err)
	}

	return &emptypb.Empty{}, nil
}

// HandleVaultConnect completes a browser-mediated remote Vault Connect request.
func (srv *Server) HandleVaultConnect(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Cache-Control", "no-store")

	defer r.Body.Close()

	var req struct {
		ConnectToken string `json:"connectToken"`
		VaultURL     string `json:"vaultUrl"`
		UserID       string `json:"userId"`
		CredentialID string `json:"credentialId"`
		Secret       string `json:"secret"` //nolint:gosec // This runtime payload carries the remote KEK to the local daemon; it is not a hardcoded secret.
	}
	body := io.LimitReader(r.Body, vaultConnectMaxBody)
	decoder := json.NewDecoder(body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&req); err != nil {
		http.Error(w, "invalid request body", http.StatusBadRequest)
		return
	}

	var trailingToken json.RawMessage
	if err := decoder.Decode(&trailingToken); err != io.EOF {
		http.Error(w, "invalid request body", http.StatusBadRequest)
		return
	}

	connectToken := strings.TrimSpace(req.ConnectToken)
	if connectToken == "" {
		http.Error(w, "connectToken is required", http.StatusBadRequest)
		return
	}
	vaultURL := strings.TrimSpace(req.VaultURL)
	if vaultURL == "" {
		http.Error(w, "vaultUrl is required", http.StatusBadRequest)
		return
	}
	userID := strings.TrimSpace(req.UserID)
	if userID == "" {
		http.Error(w, "userId is required", http.StatusBadRequest)
		return
	}
	credentialID := strings.TrimSpace(req.CredentialID)
	secret := strings.TrimSpace(req.Secret)

	vlt, err := srv.store.Vault()
	if err != nil {
		http.Error(w, err.Error(), http.StatusFailedDependency)
		return
	}

	if credentialID == "" && secret == "" {
		probe, err := vlt.ProbeConnectionCredentials(r.Context(), connectToken, vaultURL, userID)
		switch {
		case err == nil:
		case errors.Is(err, vault.ErrConnectionTokenExpired):
			http.Error(w, "connect token expired", http.StatusUnauthorized)
			return
		case errors.Is(err, vault.ErrConnectionTokenInvalid):
			http.Error(w, "invalid connect token", http.StatusUnauthorized)
			return
		case errors.Is(err, vault.ErrConnectionRemoteURLMismatch):
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		default:
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		resp := struct {
			Success   bool `json:"success"`
			Connected bool `json:"connected,omitempty"`
		}{
			Success:   true,
			Connected: probe.Connected,
		}
		if err := json.NewEncoder(w).Encode(resp); err != nil {
			srv.log.Warn("Failed to encode vault connect probe response", zap.Error(err))
		}
		return
	}
	if credentialID == "" {
		http.Error(w, "credentialId is required", http.StatusBadRequest)
		return
	}

	err = vlt.HandleConnection(r.Context(), connectToken, vault.ConnectPayload{
		RemoteURL:    vaultURL,
		UserID:       userID,
		CredentialID: credentialID,
		Credential:   secret,
	})
	switch {
	case err == nil:
	case errors.Is(err, vault.ErrConnectionTokenExpired):
		http.Error(w, "connect token expired", http.StatusUnauthorized)
		return
	case errors.Is(err, vault.ErrConnectionTokenInvalid):
		http.Error(w, "invalid connect token", http.StatusUnauthorized)
		return
	case errors.Is(err, vault.ErrConnectionRemoteURLMismatch):
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	case errors.Is(err, vault.ErrRemoteCredentialNotFound):
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	default:
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	resp := struct {
		Success bool `json:"success"`
	}{
		Success: true,
	}
	if err := json.NewEncoder(w).Encode(resp); err != nil {
		srv.log.Warn("Failed to encode vault connect response", zap.Error(err))
	}
}

// ForceSync implements the corresponding gRPC method.
// Deprecated: This method is no longer supported.
func (srv *Server) ForceSync(context.Context, *daemon.ForceSyncRequest) (*emptypb.Empty, error) {
	return nil, status.Error(codes.Unimplemented, "ForceSync is deprecated and no longer supported")
}

// ForceReindex implements the corresponding gRPC method.
// Disabled: a reindex empties the index before rebuilding it, so tying it to an
// RPC whose cancellation aborts the rebuild would leave the index empty.
func (srv *Server) ForceReindex(context.Context, *daemon.ForceReindexRequest) (*daemon.ForceReindexResponse, error) {
	return nil, status.Error(codes.Unimplemented, "ForceReindex is disabled")
}

// StoreBlobs implements the corresponding gRPC method.
func (srv *Server) StoreBlobs(ctx context.Context, in *daemon.StoreBlobsRequest) (*daemon.StoreBlobsResponse, error) {
	if srv.blocks.ReindexInfo().State == blob.ReindexStateInProgress {
		return nil, status.Error(codes.Unavailable, "server is reindexing blobs; retry later")
	}

	if srv.serverMode {
		ctx = blob.WithServerMode(ctx)
	}

	space, err := core.DecodePrincipal(in.Space)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "space is required and must be an account ID: %v", err)
	}

	area, err := blob.NewArea(space, in.Area)
	if err != nil {
		return nil, status.Error(codes.InvalidArgument, err.Error())
	}

	blks := make([]blocks.Block, 0, len(in.Blobs))
	// A blob named by CID alone is one this node holds already, placed in the
	// area by its hash, with the rest of its file. Apps use it to move files
	// they uploaded into the area of the document that links them.
	var held []cid.Cid

	for i, b := range in.Blobs {
		if b.Cid != "" && len(b.Data) == 0 {
			c, err := cid.Decode(b.Cid)
			if err != nil {
				return nil, status.Errorf(codes.InvalidArgument, "failed to decode cid at index %d: %v", i, err)
			}

			held = append(held, c)
			continue
		}

		if b.Cid != "" {
			c, err := cid.Decode(b.Cid)
			if err != nil {
				return nil, status.Errorf(codes.InvalidArgument, "failed to decode cid at index %d: %v", i, err)
			}

			cc, err := c.Prefix().Sum(b.Data)
			if err != nil {
				return nil, status.Errorf(codes.Internal, "failed to hash data at index %d: %v", i, err)
			}

			if !c.Equals(cc) {
				return nil, status.Errorf(codes.InvalidArgument, "cid at index %d doesn't match its data", i)
			}

			blk, err := blocks.NewBlockWithCid(b.Data, cc)
			if err != nil {
				return nil, status.Errorf(codes.Internal, "failed to process block at index %d: %v", i, err)
			}
			blks = append(blks, blk)
		} else {
			blks = append(blks, ipfs.NewBlock(multicodec.DagCbor, b.Data))
		}
	}

	if len(held) > 0 {
		files, err := srv.blocks.HeldFiles(ctx, held)
		if err != nil {
			return nil, status.Errorf(codes.FailedPrecondition, "failed to load blobs named by CID: %v", err)
		}

		blks = append(files, blks...)
	}

	if err := srv.blocks.CheckLocalRefs(ctx, blks); err != nil {
		if errors.Is(err, blob.ErrUnmarkedPrivateRef) {
			return nil, status.Error(codes.FailedPrecondition, err.Error())
		}

		return nil, status.Errorf(codes.Internal, "failed to check Refs: %v", err)
	}

	tracker := longrunning.Start(srv.log, "StoreBlobsWrite", 30*time.Second, zap.Int("blobCount", len(blks)))
	defer func() {
		tracker.Finish(nil)
	}()

	if err := srv.blocks.Place(ctx, blob.Send{Area: area, Origin: blob.OriginLocal}, blks); err != nil {
		tracker.Finish(err)

		if errors.Is(err, blob.ErrClaimArea) {
			return nil, status.Error(codes.InvalidArgument, err.Error())
		}

		if errors.Is(err, blob.ErrAreaDenied) {
			return nil, status.Error(codes.PermissionDenied, err.Error())
		}

		return nil, status.Errorf(codes.Internal, "failed to store blocks: %v", err)
	}

	resp := &daemon.StoreBlobsResponse{
		Cids: make([]string, len(blks)),
	}

	for i, b := range blks {
		resp.Cids[i] = b.Cid().String()
	}

	return resp, nil
}

// CreateRootIfAbsent implements the corresponding gRPC method.
func (srv *Server) CreateRootIfAbsent(ctx context.Context, in *daemon.CreateRootIfAbsentRequest) (*daemon.CreateRootIfAbsentResponse, error) {
	if srv.blocks.ReindexInfo().State == blob.ReindexStateInProgress {
		return nil, status.Error(codes.Unavailable, "server is reindexing blobs; retry later")
	}

	space, err := core.DecodePrincipal(in.GetSpace())
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "space must be an account ID: %v", err)
	}

	if len(in.GetBlobs()) != 3 {
		return nil, status.Error(codes.InvalidArgument, "expected signed genesis, change and ref")
	}

	blks := make([]blocks.Block, 0, 3)
	for i, b := range in.GetBlobs() {
		c, err := cid.Decode(b.GetCid())
		if err != nil || len(b.GetData()) == 0 {
			return nil, status.Errorf(codes.InvalidArgument, "expected CID and data at index %d", i)
		}

		p := c.Prefix()
		if p.Version != 1 || p.Codec != uint64(multicodec.DagCbor) || p.MhLength != 32 ||
			(p.MhType != multihash.SHA2_256 && p.MhType != multihash.BLAKE2B_MIN+31) {
			return nil, status.Errorf(codes.InvalidArgument, "unsupported signed blob CID at index %d", i)
		}

		actual, err := p.Sum(b.GetData())
		if err != nil || !actual.Equals(c) {
			return nil, status.Errorf(codes.InvalidArgument, "CID at index %d doesn't match its data", i)
		}

		blk, err := blocks.NewBlockWithCid(b.GetData(), actual)
		if err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "invalid block at index %d: %v", i, err)
		}

		blks = append(blks, blk)
	}

	if err := srv.blocks.CreateRootIfAbsent(ctx, space, blks); err != nil {
		switch {
		case errors.Is(err, blob.ErrRootExists):
			return nil, status.Error(codes.AlreadyExists, err.Error())
		case errors.Is(err, blob.ErrInvalidFirstRoot):
			return nil, status.Error(codes.InvalidArgument, err.Error())
		case errors.Is(err, blob.ErrFirstRootNotIndexed):
			return nil, status.Error(codes.FailedPrecondition, err.Error())
		case errors.Is(err, blob.ErrFirstRootReindexing):
			return nil, status.Error(codes.Unavailable, err.Error())
		default:
			return nil, status.Errorf(codes.Internal, "failed to create first root: %v", err)
		}
	}

	return &daemon.CreateRootIfAbsentResponse{Version: blks[1].Cid().String()}, nil
}

// SignData implements the corresponding gRPC method.
func (srv *Server) SignData(ctx context.Context, in *daemon.SignDataRequest) (*daemon.SignDataResponse, error) {
	if in.SigningKeyName == "" {
		return nil, status.Errorf(codes.InvalidArgument, "signing key name is required")
	}

	if len(in.Data) == 0 {
		return nil, status.Errorf(codes.InvalidArgument, "data to sign is required")
	}

	keyPair, err := srv.store.KeyStore().GetKey(ctx, in.SigningKeyName)
	if err != nil {
		return nil, status.Errorf(codes.NotFound, "key %s: %v", in.SigningKeyName, err)
	}

	signature, err := keyPair.Sign(in.Data)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "failed to sign data: %v", err)
	}

	return &daemon.SignDataResponse{
		Signature: signature,
	}, nil
}
