package vault

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"seed/backend/core"

	cid "github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/chacha20poly1305"
	"golang.org/x/crypto/hkdf"
)

const (
	testRemoteUserID       = "user-123"
	testRemoteCredentialID = "cred-1"
)

func testEncodedRemoteCredential() string {
	return base64.RawURLEncoding.EncodeToString([]byte("0123456789abcdef0123456789abcdef"))
}

func testEncodedRemoteAuthKey(t *testing.T) string {
	t.Helper()

	secret, err := base64.RawURLEncoding.DecodeString(testEncodedRemoteCredential())
	require.NoError(t, err)

	authKey := make([]byte, chacha20poly1305.KeySize)
	reader := hkdf.New(sha256.New, secret, nil, []byte("seed-hypermedia-vault-secret-authentication"))
	_, err = io.ReadFull(reader, authKey)
	require.NoError(t, err)

	return base64.RawURLEncoding.EncodeToString(authKey)
}

// withoutNetwork keeps a test vault off the network. Tests that connect to a
// fake remote URL would otherwise sync with a real host in the background
// after every local change.
func withoutNetwork() RemoteOption {
	return WithHTTPClient(&http.Client{Transport: noNetworkTransport{}})
}

type noNetworkTransport struct{}

func (noNetworkTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	return nil, fmt.Errorf("tests make no network requests: %s", req.URL)
}

func TestRemote(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	keyMaterial := []byte("0123456789abcdef0123456789abcdef")
	remoteURL := "https://example.com/vault"
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", keyMaterial))

	ks, err := New(dataDir, secretStore, withoutNetwork())
	require.NoError(t, err)
	connectTestRemoteVault(t, ks, remoteURL, 0, time.Time{})

	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	kp2, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)

	keys, err := ks.ListKeys(ctx)
	require.NoError(t, err)
	require.Len(t, keys, 0)

	require.Error(t, ks.StoreKey(ctx, "invalid name", kp))
	require.Error(t, ks.StoreKey(ctx, "main", nil))

	require.NoError(t, ks.StoreKey(ctx, "main", kp))
	require.Error(t, ks.StoreKey(ctx, "main", kp2))

	got, err := ks.GetKey(ctx, "main")
	require.NoError(t, err)
	require.Equal(t, kp.Principal(), got.Principal())

	require.NoError(t, ks.StoreKey(ctx, "second", kp2))
	keyPairs, err := ks.ListKeyPairs(ctx)
	require.NoError(t, err)
	require.Len(t, keyPairs, 2)
	principalsByName := make(map[string]core.Principal, len(keyPairs))
	for _, keyPair := range keyPairs {
		require.NotNil(t, keyPair.KeyPair)
		principalsByName[keyPair.Name] = keyPair.Principal()
	}
	require.Equal(t, map[string]core.Principal{
		"main":   kp.Principal(),
		"second": kp2.Principal(),
	}, principalsByName)
	require.NoError(t, ks.ChangeKeyName(ctx, "main", "renamed"))
	require.NoError(t, ks.DeleteKey(ctx, "renamed"))
	require.NoError(t, ks.DeleteAllKeys(ctx))

	keys, err = ks.ListKeys(ctx)
	require.NoError(t, err)
	require.Len(t, keys, 0)

	envelope, err := load(dataDir)
	require.NoError(t, err)
	require.NotNil(t, envelope)
	require.NotNil(t, envelope.Remote)
	require.Equal(t, remoteURL, envelope.Remote.VaultURL)
	require.Equal(t, 5, envelope.Remote.LocalVersion)
}

func TestRemoteDeleteKeyRecordsTombstone(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	keyMaterial := []byte("0123456789abcdef0123456789abcdef")
	remoteURL := "https://example.com/vault"
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", keyMaterial))

	ks, err := New(dataDir, secretStore, withoutNetwork())
	require.NoError(t, err)
	connectTestRemoteVault(t, ks, remoteURL, 0, time.Time{})

	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	require.NoError(t, ks.StoreKey(ctx, "main", kp))
	require.NoError(t, ks.DeleteKey(ctx, "main"))
	seed, err := exportedSeed(kp)
	require.NoError(t, err)
	accountID, err := accountIDFromSeed(seed)
	require.NoError(t, err)

	envelope, err := load(dataDir)
	require.NoError(t, err)
	require.NotNil(t, envelope)
	state, err := decodeStateFromEnvelope(t, ks.store, envelope)
	require.NoError(t, err)
	require.Empty(t, state.Accounts)
	require.NotEmpty(t, state.DeletedAccounts)
	require.NotZero(t, state.DeletedAccounts[accountID])
}

func TestRemoteMutationDoesNotWaitForRemoteSync(t *testing.T) {
	ctx := context.Background()
	remoteCredential, err := base64.RawURLEncoding.DecodeString(testEncodedRemoteCredential())
	require.NoError(t, err)
	dek := []byte("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
	wrappedDEK, err := encryptXChaCha20Payload(dek, remoteCredential, "wrapped DEK")
	require.NoError(t, err)
	encryptedData, err := encodeRemoteState(State(newEmptyState()), dek)
	require.NoError(t, err)

	syncStarted := make(chan struct{}, 1)
	syncUploaded := make(chan struct{}, 1)
	releaseSync := make(chan struct{})
	releaseSyncClosed := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			select {
			case syncStarted <- struct{}{}:
			default:
			}
			<-releaseSync
			require.NoError(t, json.NewEncoder(w).Encode(GetVaultResponse{
				EncryptedData: encryptedData,
				RemoteVersion: 0,
				Credentials: []Credential{{
					Kind:         "secret",
					CredentialID: testRemoteCredentialID,
					WrappedDEK:   base64.RawURLEncoding.EncodeToString(wrappedDEK),
				}},
			}))
		case http.MethodPost:
			require.NoError(t, json.NewEncoder(w).Encode(saveResponse{Success: true}))
			select {
			case syncUploaded <- struct{}{}:
			default:
			}
		default:
			t.Errorf("unexpected remote vault method %s", r.Method)
		}
	}))
	defer server.Close()
	defer func() {
		if !releaseSyncClosed {
			close(releaseSync)
		}
	}()

	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", []byte("0123456789abcdef0123456789abcdef")))
	ks, err := New(t.TempDir(), secretStore, WithHTTPClient(server.Client()))
	require.NoError(t, err)
	connectTestRemoteVault(t, ks, server.URL, 0, time.Time{})

	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	done := make(chan error, 1)
	go func() {
		done <- ks.StoreKey(ctx, "main", kp)
	}()

	select {
	case <-syncStarted:
	case <-time.After(time.Second):
		require.FailNow(t, "remote sync did not start")
	}

	select {
	case err := <-done:
		require.NoError(t, err)
	case <-time.After(100 * time.Millisecond):
		require.FailNow(t, "StoreKey waited for remote vault sync")
	}

	close(releaseSync)
	releaseSyncClosed = true
	select {
	case <-syncUploaded:
	case <-time.After(time.Second):
		require.FailNow(t, "remote sync did not finish")
	}

	require.Eventually(t, func() bool {
		envelope, err := load(ks.store.dataDir)
		if err != nil || envelope == nil || envelope.Remote == nil {
			return false
		}
		return envelope.Remote.RemoteVersion == 1
	}, time.Second, 10*time.Millisecond)
}

func TestRemoteBackgroundSyncDoesNotRestoreDisconnectedRemote(t *testing.T) {
	ctx := context.Background()
	remoteCredential, err := base64.RawURLEncoding.DecodeString(testEncodedRemoteCredential())
	require.NoError(t, err)
	dek := []byte("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
	wrappedDEK, err := encryptXChaCha20Payload(dek, remoteCredential, "wrapped DEK")
	require.NoError(t, err)
	encryptedData, err := encodeRemoteState(State(newEmptyState()), dek)
	require.NoError(t, err)

	syncStarted := make(chan struct{}, 1)
	syncDone := make(chan struct{}, 1)
	releaseSync := make(chan struct{})
	releaseSyncClosed := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			select {
			case syncStarted <- struct{}{}:
			default:
			}
			<-releaseSync
			require.NoError(t, json.NewEncoder(w).Encode(GetVaultResponse{
				EncryptedData: encryptedData,
				RemoteVersion: 0,
				Credentials: []Credential{{
					Kind:         "secret",
					CredentialID: testRemoteCredentialID,
					WrappedDEK:   base64.RawURLEncoding.EncodeToString(wrappedDEK),
				}},
			}))
		case http.MethodPost:
			require.NoError(t, json.NewEncoder(w).Encode(saveResponse{Success: true}))
			select {
			case syncDone <- struct{}{}:
			default:
			}
		default:
			t.Errorf("unexpected remote vault method %s", r.Method)
		}
	}))
	defer server.Close()
	defer func() {
		if !releaseSyncClosed {
			close(releaseSync)
		}
	}()

	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", []byte("0123456789abcdef0123456789abcdef")))
	ks, err := New(t.TempDir(), secretStore, WithHTTPClient(server.Client()))
	require.NoError(t, err)
	connectTestRemoteVault(t, ks, server.URL, 0, time.Time{})

	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	require.NoError(t, ks.StoreKey(ctx, "main", kp))

	select {
	case <-syncStarted:
	case <-time.After(time.Second):
		require.FailNow(t, "remote sync did not start")
	}

	require.NoError(t, ks.Disconnect())
	close(releaseSync)
	releaseSyncClosed = true

	select {
	case <-syncDone:
	case <-time.After(time.Second):
		require.FailNow(t, "remote sync did not finish")
	}

	require.Eventually(t, func() bool {
		envelope, err := load(ks.store.dataDir)
		return err == nil && envelope != nil && envelope.Remote == nil
	}, time.Second, 10*time.Millisecond)
}

func TestRemoteSyncSkipsUploadWhenRemoteMatchesLocal(t *testing.T) {
	ctx := context.Background()
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", []byte("0123456789abcdef0123456789abcdef")))
	ks, err := New(t.TempDir(), secretStore)
	require.NoError(t, err)

	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	require.NoError(t, ks.StoreKey(ctx, "main", kp))

	var posts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			require.Equal(t, "4", r.URL.Query().Get("knownVersion"))
			require.NoError(t, json.NewEncoder(w).Encode(GetVaultResponse{
				Unchanged: true,
			}))
		case http.MethodPost:
			posts.Add(1)
			t.Errorf("sync uploaded an unchanged vault")
		default:
			t.Errorf("unexpected remote vault method %s", r.Method)
		}
	}))
	defer server.Close()

	connectTestRemoteVault(t, ks, server.URL, 4, time.Time{})
	require.NoError(t, ks.ForceSyncNow(ctx))
	require.Zero(t, posts.Load())
}

func TestRemoteSyncUploadsOldVaultFileToBackfillSyncedLocalVersion(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	keyMaterial := []byte("0123456789abcdef0123456789abcdef")
	remoteCredential, err := base64.RawURLEncoding.DecodeString(testEncodedRemoteCredential())
	require.NoError(t, err)
	dek := []byte("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
	plaintext, err := encodeState(newEmptyState())
	require.NoError(t, err)
	encryptedData, err := encryptXChaCha20Payload(plaintext, dek, "local vault payload")
	require.NoError(t, err)
	wrappedDEK, err := encryptXChaCha20Payload(dek, remoteCredential, "wrapped DEK")
	require.NoError(t, err)

	var posts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			require.Equal(t, "4", r.URL.Query().Get("knownVersion"))
			require.NoError(t, json.NewEncoder(w).Encode(GetVaultResponse{Unchanged: true}))
		case http.MethodPost:
			posts.Add(1)
			var req saveRequest
			require.NoError(t, json.NewDecoder(r.Body).Decode(&req))
			require.Equal(t, 4, req.ExpectedVersion)
			require.NotEmpty(t, req.EncryptedData)
			require.NoError(t, json.NewEncoder(w).Encode(saveResponse{Success: true}))
		default:
			t.Errorf("unexpected remote vault method %s", r.Method)
		}
	}))
	defer server.Close()

	require.NoError(t, saveEnvelopeFile(dataDir, &Envelope{
		EncryptedData: encryptedData,
		WrappedDEK:    wrappedDEK,
		Credentials: []Credential{{
			Kind:         "secret",
			CredentialID: testRemoteCredentialID,
			WrappedDEK:   base64.RawURLEncoding.EncodeToString(wrappedDEK),
		}},
		Remote: &RemoteState{
			VaultURL:      server.URL,
			UserID:        testRemoteUserID,
			CredentialID:  testRemoteCredentialID,
			LocalVersion:  3,
			RemoteVersion: 4,
			LastSyncTime:  1234,
		},
	}))

	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", keyMaterial))
	remoteKey, err := remoteVaultKEKName(server.URL, testRemoteUserID)
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(remoteKey, testRemoteCredentialID, remoteCredential))
	ks, err := New(dataDir, secretStore, WithHTTPClient(server.Client()))
	require.NoError(t, err)

	require.NoError(t, ks.ForceSyncNow(ctx))
	require.Equal(t, int32(1), posts.Load())
	envelope, err := load(dataDir)
	require.NoError(t, err)
	require.NotNil(t, envelope)
	require.NotNil(t, envelope.Remote)
	require.Equal(t, 3, envelope.Remote.LocalVersion)
	require.Equal(t, 3, envelope.Remote.SyncedLocalVersion)
	require.Equal(t, 5, envelope.Remote.RemoteVersion)
	require.Empty(t, envelope.Remote.LastSyncError)
}

func TestRemoteSyncDoesNotMarkConcurrentMutationSynced(t *testing.T) {
	ctx := context.Background()
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", []byte("0123456789abcdef0123456789abcdef")))
	ks, err := New(t.TempDir(), secretStore)
	require.NoError(t, err)

	remoteCredential, err := base64.RawURLEncoding.DecodeString(testEncodedRemoteCredential())
	require.NoError(t, err)
	dek := []byte("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
	wrappedDEK, err := encryptXChaCha20Payload(dek, remoteCredential, "wrapped DEK")
	require.NoError(t, err)
	encryptedData, err := encodeRemoteState(State(newEmptyState()), dek)
	require.NoError(t, err)

	var mutatedDuringUpload atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			require.NoError(t, json.NewEncoder(w).Encode(GetVaultResponse{
				EncryptedData: encryptedData,
				RemoteVersion: 0,
				Credentials: []Credential{{
					Kind:         "secret",
					CredentialID: testRemoteCredentialID,
					WrappedDEK:   base64.RawURLEncoding.EncodeToString(wrappedDEK),
				}},
			}))
		case http.MethodPost:
			if mutatedDuringUpload.CompareAndSwap(false, true) {
				kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
				require.NoError(t, err)
				seed, err := exportedSeed(kp)
				require.NoError(t, err)
				shouldSync, err := ks.applyMutation(func(state *State) (bool, error) {
					state.Accounts = append(state.Accounts, payloadAccountFromMetadata("second", seed, KeyMetadata{}))
					return true, nil
				})
				require.NoError(t, err)
				require.True(t, shouldSync)
			}
			require.NoError(t, json.NewEncoder(w).Encode(saveResponse{Success: true}))
		default:
			t.Errorf("unexpected remote vault method %s", r.Method)
		}
	}))
	defer server.Close()
	connectTestRemoteVault(t, ks, server.URL, 0, time.Time{})

	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	seed, err := exportedSeed(kp)
	require.NoError(t, err)
	shouldSync, err := ks.applyMutation(func(state *State) (bool, error) {
		state.Accounts = append(state.Accounts, payloadAccountFromMetadata("main", seed, KeyMetadata{}))
		return true, nil
	})
	require.NoError(t, err)
	require.True(t, shouldSync)

	require.NoError(t, ks.ForceSyncNow(ctx))
	envelope, err := load(ks.store.dataDir)
	require.NoError(t, err)
	require.NotNil(t, envelope)
	require.NotNil(t, envelope.Remote)
	require.Equal(t, 2, envelope.Remote.LocalVersion)
	require.Equal(t, 1, envelope.Remote.SyncedLocalVersion)
	require.Equal(t, 1, envelope.Remote.RemoteVersion)
}

func TestRemoteSyncsDoNotOverlap(t *testing.T) {
	ctx := context.Background()
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", []byte("0123456789abcdef0123456789abcdef")))
	ks, err := New(t.TempDir(), secretStore)
	require.NoError(t, err)

	remoteCredential, err := base64.RawURLEncoding.DecodeString(testEncodedRemoteCredential())
	require.NoError(t, err)
	dek := []byte("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
	wrappedDEK, err := encryptXChaCha20Payload(dek, remoteCredential, "wrapped DEK")
	require.NoError(t, err)
	encryptedData, err := encodeRemoteState(State(newEmptyState()), dek)
	require.NoError(t, err)

	firstStarted := make(chan struct{}, 1)
	releaseFirst := make(chan struct{})
	var gets atomic.Int32
	var active atomic.Int32
	var maxActive atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, http.MethodGet, r.Method)
		nowActive := active.Add(1)
		defer active.Add(-1)
		for {
			current := maxActive.Load()
			if nowActive <= current || maxActive.CompareAndSwap(current, nowActive) {
				break
			}
		}
		if gets.Add(1) == 1 {
			firstStarted <- struct{}{}
			<-releaseFirst
		}
		require.NoError(t, json.NewEncoder(w).Encode(GetVaultResponse{
			EncryptedData: encryptedData,
			RemoteVersion: 0,
			Credentials: []Credential{{
				Kind:         "secret",
				CredentialID: testRemoteCredentialID,
				WrappedDEK:   base64.RawURLEncoding.EncodeToString(wrappedDEK),
			}},
		}))
	}))
	defer server.Close()
	connectTestRemoteVault(t, ks, server.URL, 0, time.Time{})

	done := make(chan error, 2)
	go func() {
		done <- ks.ForceSyncNow(ctx)
	}()
	select {
	case <-firstStarted:
	case <-time.After(time.Second):
		require.FailNow(t, "first remote sync did not start")
	}
	go func() {
		done <- ks.ForceSyncNow(ctx)
	}()

	close(releaseFirst)
	for range 2 {
		select {
		case err := <-done:
			require.NoError(t, err)
		case <-time.After(time.Second):
			require.FailNow(t, "remote sync did not finish")
		}
	}
	require.Equal(t, int32(2), gets.Load())
	require.Equal(t, int32(1), maxActive.Load())
}

func TestRemoteKeepsLocalEnvelopeLocalUntilConnect(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	keyMaterial := []byte("0123456789abcdef0123456789abcdef")
	localSecretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, localSecretStore.Store(localVaultKEKName, "", keyMaterial))
	local, err := New(dataDir, localSecretStore, withoutNetwork())
	require.NoError(t, err)
	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	require.NoError(t, local.StoreKey(ctx, "main", kp))

	remoteSecretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, remoteSecretStore.Store(localVaultKEKName, "", keyMaterial))
	ks, err := New(dataDir, remoteSecretStore, withoutNetwork())
	require.NoError(t, err)

	got, err := ks.GetKey(ctx, "main")
	require.NoError(t, err)
	require.Equal(t, kp.Principal(), got.Principal())

	kp2, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	require.NoError(t, ks.StoreKey(ctx, "second", kp2))

	envelope, err := load(dataDir)
	require.NoError(t, err)
	require.NotNil(t, envelope)
	require.Nil(t, envelope.Remote)
}

func TestRemoteMergeKeepsNewerDeleteTombstone(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	keyMaterial := []byte("0123456789abcdef0123456789abcdef")
	remoteURL := "https://example.com/vault"
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", keyMaterial))

	ks, err := New(dataDir, secretStore, withoutNetwork())
	require.NoError(t, err)
	connectTestRemoteVault(t, ks, remoteURL, 0, time.Time{})

	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	require.NoError(t, ks.StoreKey(ctx, "main", kp))
	require.NoError(t, ks.DeleteKey(ctx, "main"))
	seed, err := exportedSeed(kp)
	require.NoError(t, err)
	accountID, err := accountIDFromSeed(seed)
	require.NoError(t, err)

	require.NoError(t, ks.mergeRemoteAccounts(2, 1, State{
		SchemaVersion: stateSchemaVersion,
		Accounts: []AccountInfo{{
			Name:        "main",
			Seed:        seed,
			CreateTime:  1,
			Delegations: []DelegationInfo{},
		}},
	}))

	envelope, err := load(dataDir)
	require.NoError(t, err)
	require.NotNil(t, envelope)
	state, err := decodeStateFromEnvelope(t, ks.store, envelope)
	require.NoError(t, err)
	require.Empty(t, state.Accounts)
	require.NotZero(t, state.DeletedAccounts[accountID])
}

func TestDisconnectCanClearLocalVaultWithoutTombstones(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	keyMaterial := []byte("0123456789abcdef0123456789abcdef")
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", keyMaterial))

	ks, err := New(dataDir, secretStore, withoutNetwork())
	require.NoError(t, err)
	connectTestRemoteVault(t, ks, "https://example.com/vault", 1, time.Now())

	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	require.NoError(t, ks.StoreKey(ctx, "main", kp))

	require.NoError(t, ks.DisconnectAndClear())

	envelope, err := load(dataDir)
	require.NoError(t, err)
	require.NotNil(t, envelope)
	require.Nil(t, envelope.Remote)
	require.Empty(t, envelope.Credentials)
	state, err := decodeStateFromEnvelope(t, ks.store, envelope)
	require.NoError(t, err)
	require.Empty(t, state.Accounts)
	require.Empty(t, state.DeletedAccounts)
}

func TestMergeNormalizedStatesPrefersNewerNotificationServerURL(t *testing.T) {
	local, err := normalizeLocalState(State{
		SchemaVersion:         stateSchemaVersion,
		NotificationServerURL: "https://notify.local.example.com",
		Accounts:              []AccountInfo{},
	})
	require.NoError(t, err)

	remote, err := normalizeRemoteState(State{
		SchemaVersion:         stateSchemaVersion,
		NotificationServerURL: "https://notify.remote.example.com",
		Accounts:              []AccountInfo{},
	})
	require.NoError(t, err)

	merged, changed, err := mergeNormalizedStates(local, remote, 1, 2)
	require.NoError(t, err)
	require.True(t, changed)
	require.Equal(t, "https://notify.remote.example.com", merged.NotificationServerURL)
}

func TestMergeNormalizedStatesDeduplicatesAccountsByPrincipal(t *testing.T) {
	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	seed, err := exportedSeed(kp)
	require.NoError(t, err)

	local, err := normalizeLocalState(State{
		SchemaVersion: stateSchemaVersion,
		Accounts: []AccountInfo{{
			Name:        "shared",
			Seed:        seed,
			CreateTime:  1,
			Delegations: []DelegationInfo{},
		}},
	})
	require.NoError(t, err)

	remote, err := normalizeRemoteState(State{
		SchemaVersion: stateSchemaVersion,
		Accounts: []AccountInfo{{
			Name:        "renamed",
			Seed:        seed,
			CreateTime:  2,
			Delegations: []DelegationInfo{},
		}},
	})
	require.NoError(t, err)

	merged, changed, err := mergeNormalizedStates(local, remote, 1, 2)
	require.NoError(t, err)
	require.True(t, changed)
	require.Len(t, merged.Accounts, 1)
	require.Equal(t, "shared", merged.Accounts[0].Name)
	require.Equal(t, seed, merged.Accounts[0].Seed)
	require.Equal(t, int64(2), merged.Accounts[0].CreateTime)
}

func TestMergeNormalizedStatesDeletesRenamedAccountByPrincipal(t *testing.T) {
	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	seed, err := exportedSeed(kp)
	require.NoError(t, err)
	accountID, err := accountIDFromSeed(seed)
	require.NoError(t, err)

	local, err := normalizeLocalState(State{
		SchemaVersion: stateSchemaVersion,
		Accounts: []AccountInfo{{
			Name:        "renamed",
			Seed:        seed,
			CreateTime:  10,
			Delegations: []DelegationInfo{},
		}},
	})
	require.NoError(t, err)

	remote, err := normalizeRemoteState(State{
		SchemaVersion: stateSchemaVersion,
		DeletedAccounts: map[string]int64{
			accountID: 20,
		},
		Accounts: []AccountInfo{},
	})
	require.NoError(t, err)

	merged, changed, err := mergeNormalizedStates(local, remote, 1, 2)
	require.NoError(t, err)
	require.True(t, changed)
	require.Empty(t, merged.Accounts)
	require.Equal(t, int64(20), merged.DeletedAccounts[accountID])
}

func TestMergeNormalizedStatesKeepsLocalAccountMetadataAcrossRemoteVersionBump(t *testing.T) {
	localKey, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	localSeed, err := exportedSeed(localKey)
	require.NoError(t, err)

	remoteOnlyKey, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	remoteOnlySeed, err := exportedSeed(remoteOnlyKey)
	require.NoError(t, err)

	local, err := normalizeLocalState(State{
		SchemaVersion: stateSchemaVersion,
		Accounts: []AccountInfo{{
			Name:        "renamed",
			Seed:        localSeed,
			CreateTime:  1,
			Delegations: []DelegationInfo{},
			Extra: map[string]any{
				"conflict": "local",
				"local":    "value",
			},
		}},
	})
	require.NoError(t, err)

	remote, err := normalizeRemoteState(State{
		SchemaVersion: stateSchemaVersion,
		Accounts: []AccountInfo{
			{
				Name:        "stale-remote-name",
				Seed:        localSeed,
				CreateTime:  1,
				Delegations: []DelegationInfo{},
				Extra: map[string]any{
					"conflict": "remote",
					"remote":   "value",
				},
			},
			{
				Name:        "remote-only",
				Seed:        remoteOnlySeed,
				CreateTime:  2,
				Delegations: []DelegationInfo{},
			},
		},
	})
	require.NoError(t, err)

	merged, changed, err := mergeNormalizedStates(local, remote, 1, 2)
	require.NoError(t, err)
	require.True(t, changed)
	require.Len(t, merged.Accounts, 2)
	require.Equal(t, "remote-only", merged.Accounts[0].Name)
	require.Equal(t, "renamed", merged.Accounts[1].Name)
	require.Equal(t, localSeed, merged.Accounts[1].Seed)
	require.Equal(t, int64(1), merged.Accounts[1].CreateTime)
	require.Equal(t, map[string]any{
		"conflict": "local",
		"local":    "value",
		"remote":   "value",
	}, merged.Accounts[1].Extra)
}

func TestMergeNormalizedStatesMergesMatchingAccountDelegationsByCID(t *testing.T) {
	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	seed, err := exportedSeed(kp)
	require.NoError(t, err)

	delegateA, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	delegateB, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)

	cidA, err := cid.Decode("bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku")
	require.NoError(t, err)
	cidB, err := cid.Decode("bafyreigx6wfu7t5m3zx6j6ppd4hf6m3r3r4l5xw2l7v6n3wz6n3g5z6x6e")
	require.NoError(t, err)

	local, err := normalizeLocalState(State{
		SchemaVersion: stateSchemaVersion,
		Accounts: []AccountInfo{{
			Name:       "renamed-locally",
			Seed:       seed,
			CreateTime: 3,
			Delegations: []DelegationInfo{
				{
					ClientID:   "client-a-local",
					DeviceType: "mobile",
					Capability: CapabilityInfo{
						CID:      cidA,
						Delegate: delegateA.Principal(),
					},
					CreateTime: 10,
				},
			},
		}},
	})
	require.NoError(t, err)

	remote, err := normalizeRemoteState(State{
		SchemaVersion: stateSchemaVersion,
		Accounts: []AccountInfo{{
			Name:       "stale-remote-name",
			Seed:       seed,
			CreateTime: 3,
			Delegations: []DelegationInfo{
				{
					ClientID:   "client-a-remote",
					DeviceType: "desktop",
					Capability: CapabilityInfo{
						CID:      cidA,
						Delegate: delegateA.Principal(),
					},
					CreateTime: 20,
				},
				{
					ClientID:   "client-b-remote",
					DeviceType: "desktop",
					Capability: CapabilityInfo{
						CID:      cidB,
						Delegate: delegateB.Principal(),
					},
					CreateTime: 30,
				},
			},
		}},
	})
	require.NoError(t, err)

	merged, changed, err := mergeNormalizedStates(local, remote, 1, 2)
	require.NoError(t, err)
	require.True(t, changed)
	require.Len(t, merged.Accounts, 1)
	require.Equal(t, "renamed-locally", merged.Accounts[0].Name)
	require.Len(t, merged.Accounts[0].Delegations, 2)
	delegationsByClient := map[string]DelegationInfo{}
	for _, delegation := range merged.Accounts[0].Delegations {
		delegationsByClient[delegation.ClientID] = delegation
	}
	require.Contains(t, delegationsByClient, "client-a-remote")
	require.Contains(t, delegationsByClient, "client-b-remote")
}

func TestRemotePreservesSyncMetadataAndBumpsLocalVersion(t *testing.T) {
	dataDir := t.TempDir()
	keyMaterial := []byte("0123456789abcdef0123456789abcdef")
	remoteURL := "https://example.com/vault"
	remoteCredential, err := base64.RawURLEncoding.DecodeString(testEncodedRemoteCredential())
	require.NoError(t, err)
	dek := []byte("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
	plaintext, err := encodeState(newEmptyState())
	require.NoError(t, err)
	encryptedData, err := encryptXChaCha20Payload(plaintext, dek, "local vault payload")
	require.NoError(t, err)
	wrappedDEK, err := encryptXChaCha20Payload(dek, remoteCredential, "wrapped DEK")
	require.NoError(t, err)
	require.NoError(t, saveEnvelopeFile(dataDir, &Envelope{
		EncryptedData: encryptedData,
		WrappedDEK:    wrappedDEK,
		Remote: &RemoteState{
			VaultURL:      remoteURL,
			UserID:        testRemoteUserID,
			CredentialID:  testRemoteCredentialID,
			LocalVersion:  10,
			RemoteVersion: 7,
			LastSyncTime:  1234,
			LastSyncError: "transient",
		},
	}))

	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", keyMaterial))
	remoteKey, err := remoteVaultKEKName(remoteURL, testRemoteUserID)
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(remoteKey, testRemoteCredentialID, remoteCredential))
	ks, err := New(dataDir, secretStore, withoutNetwork())
	require.NoError(t, err)

	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	seed, err := exportedSeed(kp)
	require.NoError(t, err)

	shouldSync, err := ks.applyMutation(func(state *State) (bool, error) {
		state.Accounts = append(state.Accounts, payloadAccountFromMetadata("main", seed, KeyMetadata{}))
		return true, nil
	})
	require.NoError(t, err)
	require.True(t, shouldSync)

	envelope, err := load(dataDir)
	require.NoError(t, err)
	require.NotNil(t, envelope)
	require.Equal(t, 11, envelope.Remote.LocalVersion)
	require.Equal(t, 7, envelope.Remote.RemoteVersion)
	require.Equal(t, int64(1234), envelope.Remote.LastSyncTime)
	require.Equal(t, "transient", envelope.Remote.LastSyncError)
}

func TestRemoteConnectCreatesEnvelopeWhenMissing(t *testing.T) {
	dataDir := t.TempDir()
	keyMaterial := []byte("0123456789abcdef0123456789abcdef")
	remoteURL := "https://example.com/vault"
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", keyMaterial))

	ks, err := New(dataDir, secretStore, withoutNetwork())
	require.NoError(t, err)

	connectTestRemoteVault(t, ks, remoteURL, 7, time.Unix(1234, 0).UTC())

	envelope, err := load(dataDir)
	require.NoError(t, err)
	require.NotNil(t, envelope)
	require.NotNil(t, envelope.Remote)
	require.Equal(t, remoteURL, envelope.Remote.VaultURL)
	require.Equal(t, 0, envelope.Remote.LocalVersion)
	require.Equal(t, 7, envelope.Remote.RemoteVersion)
	require.Equal(t, int64(1234), envelope.Remote.LastSyncTime)
	require.Empty(t, envelope.Remote.LastSyncError)

	state, err := decodeStateFromEnvelope(t, ks.store, envelope)
	require.NoError(t, err)
	require.Equal(t, newEmptyState(), state)
}

func TestNewMigratesLegacyLocalCredentialRecord(t *testing.T) {
	dataDir := t.TempDir()
	localKey := []byte("0123456789abcdef0123456789abcdef")
	legacyEncoded := base64.StdEncoding.EncodeToString(localKey)

	backend := newTestKeyringStore()
	require.NoError(t, backend.Set(legacyVaultKEKKeychainService, localVaultKEKName, legacyEncoded))
	secretStore := newTestOSKeychainSecretStore(backend)

	_, err := New(dataDir, secretStore, withoutNetwork())
	require.NoError(t, err)

	legacyStored, ok := backend.Secret(legacyVaultKEKKeychainService, localVaultKEKName)
	require.True(t, ok)
	require.Equal(t, legacyEncoded, legacyStored)
	v2Stored, ok := backend.Secret(vaultKEKKeychainService, localVaultKEKName)
	require.True(t, ok)
	bundle, legacy, err := decodeSecretBundle(v2Stored)
	require.NoError(t, err)
	require.False(t, legacy)
	require.Equal(t, localKey, bundle.Credentials[""])
}

func TestNewMigratesLegacyRemoteCredentialRecord(t *testing.T) {
	dataDir := t.TempDir()
	localKey := []byte("0123456789abcdef0123456789abcdef")
	remoteSecret := []byte("fedcba9876543210fedcba9876543210")
	remoteURL := "https://example.com/vault"
	require.NoError(t, saveRemoteWrappedTestEnvelope(dataDir, remoteURL, testRemoteUserID, testRemoteCredentialID, remoteSecret))

	backend := newTestKeyringStore()
	localBundle, err := encodeSecretBundle(newSecretBundle("", localKey))
	require.NoError(t, err)
	require.NoError(t, backend.Set(vaultKEKKeychainService, localVaultKEKName, localBundle))
	legacyName, err := remoteVaultKEKName(remoteURL, testRemoteUserID)
	require.NoError(t, err)
	legacyEncoded := base64.StdEncoding.EncodeToString(remoteSecret)
	require.NoError(t, backend.Set(legacyVaultKEKKeychainService, legacyName, legacyEncoded))
	secretStore := newTestOSKeychainSecretStore(backend)

	ks, err := New(dataDir, secretStore, withoutNetwork())
	require.NoError(t, err)
	status, err := ks.Status()
	require.NoError(t, err)
	require.True(t, status.RemoteMode)

	remoteKey, err := remoteVaultKEKName(remoteURL, testRemoteUserID)
	require.NoError(t, err)
	loadedRemoteSecret, err := secretStore.Load(remoteKey, testRemoteCredentialID)
	require.NoError(t, err)
	require.Equal(t, remoteSecret, loadedRemoteSecret)
	legacyStored, ok := backend.Secret(legacyVaultKEKKeychainService, legacyName)
	require.True(t, ok)
	require.Equal(t, legacyEncoded, legacyStored)
	v2Stored, ok := backend.Secret(vaultKEKKeychainService, legacyName)
	require.True(t, ok)
	bundle, legacy, err := decodeSecretBundle(v2Stored)
	require.NoError(t, err)
	require.False(t, legacy)
	require.Equal(t, remoteSecret, bundle.Credentials[testRemoteCredentialID])
}

func TestNewKeepsExistingRemoteSecretBundle(t *testing.T) {
	dataDir := t.TempDir()
	localKey := []byte("0123456789abcdef0123456789abcdef")
	remoteSecret := []byte("fedcba9876543210fedcba9876543210")
	remoteURL := "https://example.com/vault"
	require.NoError(t, saveRemoteWrappedTestEnvelope(dataDir, remoteURL, testRemoteUserID, testRemoteCredentialID, remoteSecret))

	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", localKey))
	remoteKey, err := remoteVaultKEKName(remoteURL, testRemoteUserID)
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(remoteKey, testRemoteCredentialID, remoteSecret))
	require.NoError(t, secretStore.Store(remoteKey, "cred-2", bytes.Repeat([]byte{0x44}, vaultSecretSize)))

	_, err = New(dataDir, secretStore, withoutNetwork())
	require.NoError(t, err)

	credentialIDs, err := secretStore.ListCredentialIDs(remoteKey)
	require.NoError(t, err)
	require.Contains(t, credentialIDs, testRemoteCredentialID)
	require.Contains(t, credentialIDs, "cred-2")
}

func TestNewRejectsUndecryptableLegacyRemoteCredentialRecord(t *testing.T) {
	dataDir := t.TempDir()
	localKey := []byte("0123456789abcdef0123456789abcdef")
	remoteSecret := []byte("fedcba9876543210fedcba9876543210")
	wrongRemoteSecret := []byte("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	remoteURL := "https://example.com/vault"
	require.NoError(t, saveRemoteWrappedTestEnvelope(dataDir, remoteURL, testRemoteUserID, testRemoteCredentialID, remoteSecret))

	backend := newTestKeyringStore()
	localBundle, err := encodeSecretBundle(newSecretBundle("", localKey))
	require.NoError(t, err)
	require.NoError(t, backend.Set(vaultKEKKeychainService, localVaultKEKName, localBundle))
	legacyName, err := remoteVaultKEKName(remoteURL, testRemoteUserID)
	require.NoError(t, err)
	require.NoError(t, backend.Set(legacyVaultKEKKeychainService, legacyName, base64.StdEncoding.EncodeToString(wrongRemoteSecret)))
	secretStore := newTestOSKeychainSecretStore(backend)

	_, err = New(dataDir, secretStore, withoutNetwork())
	require.Error(t, err)
	require.Contains(t, err.Error(), "failed to verify legacy remote vault secret")
	remoteKey, err := remoteVaultKEKName(remoteURL, testRemoteUserID)
	require.NoError(t, err)
	_, bundleErr := secretStore.ListCredentialIDs(remoteKey)
	require.ErrorIs(t, bundleErr, errLegacyRemoteCredentialRecord)
}

func TestRemoteRecordsSyncFailureWithoutRemoteIsNoop(t *testing.T) {
	dataDir := t.TempDir()
	keyMaterial := []byte("0123456789abcdef0123456789abcdef")
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", keyMaterial))

	ks, err := New(dataDir, secretStore, withoutNetwork())
	require.NoError(t, err)

	ks.recordSyncFailure("temporary failure")

	envelope, err := load(dataDir)
	require.NoError(t, err)
	require.Nil(t, envelope, "recording a sync failure without a remote connection must not create a vault file")
}

func TestRemoteRejectsInvalidConfiguration(t *testing.T) {
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", []byte("0123456789abcdef0123456789abcdef")))
	_, err = New("relative/path", secretStore, withoutNetwork())
	require.Error(t, err)
	require.Contains(t, err.Error(), "must be absolute")

	shortSecretStore := newFixedTestSecretStore(map[string][]byte{
		localVaultKEKName: []byte("too-short"),
	})
	_, err = New(t.TempDir(), shortSecretStore)
	require.Error(t, err)
	require.Contains(t, err.Error(), "invalid local vault KEK length")

	validSecretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, validSecretStore.Store(localVaultKEKName, "", []byte("0123456789abcdef0123456789abcdef")))
	ks, err := New(t.TempDir(), validSecretStore)
	require.NoError(t, err)

	_, err = ks.StartConnection("", false)
	require.Error(t, err)
	require.Contains(t, err.Error(), "invalid vault URL")
}

func TestRemoteGetAllowsLargeFetchResponses(t *testing.T) {
	ctx := context.Background()
	payload := GetVaultResponse{
		EncryptedData: strings.Repeat("a", controlMaxBody+1024),
		RemoteVersion: 7,
		Credentials: []Credential{{
			Kind:         "secret",
			CredentialID: "cred-1",
			WrappedDEK:   "wrapped-dek",
		}},
	}

	responseBody, err := json.Marshal(payload)
	require.NoError(t, err)
	require.Greater(t, len(responseBody), controlMaxBody)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, "/api/vault", r.URL.Path)
		require.Equal(t, "Bearer bearer-token", r.Header.Get("Authorization"))
		w.Header().Set("Content-Type", "application/json")
		_, err := w.Write(responseBody)
		require.NoError(t, err)
	}))
	defer server.Close()

	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", []byte("0123456789abcdef0123456789abcdef")))
	ks, err := New(t.TempDir(), secretStore, WithHTTPClient(server.Client()))
	require.NoError(t, err)

	got, err := ks.getRemote(ctx, server.URL, "bearer-token", 0)
	require.NoError(t, err)
	require.Equal(t, payload.EncryptedData, got.EncryptedData)
	require.Equal(t, payload.RemoteVersion, got.RemoteVersion)
	require.Equal(t, payload.Credentials, got.Credentials)
}

func TestGetVaultEmailPrevalidation(t *testing.T) {
	signer := []byte{0xed, 0x01, 1, 2, 3}
	sig := []byte{9, 8, 7}
	var prevalidation any = map[string]string{
		"email":  "alice@example.com",
		"signer": base64.RawURLEncoding.EncodeToString(signer),
		"host":   "https://vault.example.com",
		"sig":    base64.RawURLEncoding.EncodeToString(sig),
	}

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, http.MethodGet, r.Method)
		require.Equal(t, "/api/vault", r.URL.Path)
		require.Empty(t, r.URL.RawQuery, "must not send knownVersion, unchanged responses carry no prevalidation")
		require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
			"version":            3,
			"credentials":        []Credential{},
			"emailPrevalidation": prevalidation,
		}))
	}))
	defer server.Close()

	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", []byte("0123456789abcdef0123456789abcdef")))
	ks, err := New(t.TempDir(), secretStore, WithHTTPClient(server.Client()))
	require.NoError(t, err)

	_, err = ks.GetVaultEmailPrevalidation(t.Context())
	require.Error(t, err, "must fail when not connected to a remote vault")

	connectTestRemoteVault(t, ks, server.URL, 3, time.Now())

	got, err := ks.GetVaultEmailPrevalidation(t.Context())
	require.NoError(t, err)
	require.Equal(t, EmailPrevalidation{
		Email:  "alice@example.com",
		Signer: signer,
		Host:   "https://vault.example.com",
		Sig:    sig,
	}, got)

	prevalidation = nil
	_, err = ks.GetVaultEmailPrevalidation(t.Context())
	require.Error(t, err, "must fail when the vault provides no prevalidation")
}

func TestDecodeRemoteStateUsesAuthenticatedWrappedDEK(t *testing.T) {
	remoteSecret := []byte("0123456789abcdef0123456789abcdef")
	otherSecret := []byte("fedcba9876543210fedcba9876543210")
	dek := []byte("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
	encryptedData, err := encodeRemoteState(State(newEmptyState()), dek)
	require.NoError(t, err)

	goodWrappedDEK, err := encryptXChaCha20Payload(dek, remoteSecret, "wrapped DEK")
	require.NoError(t, err)
	wrongWrappedDEK, err := encryptXChaCha20Payload(dek, otherSecret, "wrapped DEK")
	require.NoError(t, err)

	decoded, err := decodeRemoteState(
		base64.RawURLEncoding.EncodeToString(remoteSecret),
		base64.RawURLEncoding.EncodeToString(goodWrappedDEK),
		GetVaultResponse{
			EncryptedData: encryptedData,
			Credentials: []Credential{{
				Kind:         "secret",
				CredentialID: "other-device",
				WrappedDEK:   base64.RawURLEncoding.EncodeToString(wrongWrappedDEK),
			}},
		},
	)
	require.NoError(t, err)
	require.Equal(t, newEmptyState(), State(decoded))
}

func TestDecodeRemoteStateRequiresWrappedDEK(t *testing.T) {
	remoteSecret := []byte("0123456789abcdef0123456789abcdef")
	dek := []byte("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
	encryptedData, err := encodeRemoteState(State(newEmptyState()), dek)
	require.NoError(t, err)

	_, err = decodeRemoteState(
		base64.RawURLEncoding.EncodeToString(remoteSecret),
		"",
		GetVaultResponse{EncryptedData: encryptedData},
	)
	require.EqualError(t, err, "wrapped DEK is required")
}

func TestRemoteLoadRemoteSyncStateLoadsStoredRemoteSecretAfterRestart(t *testing.T) {
	dataDir := t.TempDir()
	localKey := []byte("0123456789abcdef0123456789abcdef")
	remoteURL := "https://example.com/vault"
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", localKey))

	ks, err := New(dataDir, secretStore, withoutNetwork())
	require.NoError(t, err)
	connectTestRemoteVault(t, ks, remoteURL, 7, time.Unix(1234, 0).UTC())

	reopened, err := New(dataDir, secretStore, withoutNetwork())
	require.NoError(t, err)

	remote, credential, remoteSecret, enabled, err := reopened.loadRemoteSyncState()
	require.NoError(t, err)
	require.True(t, enabled)
	require.Equal(t, remoteURL, remote.VaultURL)
	require.Equal(t, testRemoteUserID, remote.UserID)
	require.Equal(t, testRemoteCredentialID, remote.CredentialID)
	require.Equal(t, testRemoteCredentialID, credential.CredentialID)
	require.NotEmpty(t, credential.WrappedDEK)
	require.Equal(t, testEncodedRemoteCredential(), remoteSecret)
}

func TestProbeConnectionCredentialsTriesStoredCredentialsUntilOneConnects(t *testing.T) {
	dataDir := t.TempDir()
	localKey := []byte("0123456789abcdef0123456789abcdef")
	goodSecret, err := base64.RawURLEncoding.DecodeString(testEncodedRemoteCredential())
	require.NoError(t, err)
	badSecret := bytes.Repeat([]byte{0x44}, vaultSecretSize)

	dek := []byte("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
	encryptedData, err := encodeRemoteState(State(newEmptyState()), dek)
	require.NoError(t, err)
	wrappedDEK, err := encryptXChaCha20Payload(dek, goodSecret, "wrapped DEK")
	require.NoError(t, err)

	var badAttempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+testRemoteCredentialID+":"+testEncodedRemoteAuthKey(t) {
			badAttempts.Add(1)
			http.Error(w, "invalid credentials", http.StatusUnauthorized)
			return
		}
		require.Equal(t, http.MethodGet, r.Method)
		require.NoError(t, json.NewEncoder(w).Encode(GetVaultResponse{
			EncryptedData: encryptedData,
			RemoteVersion: 3,
			Credentials: []Credential{{
				Kind:         "secret",
				CredentialID: testRemoteCredentialID,
				WrappedDEK:   base64.RawURLEncoding.EncodeToString(wrappedDEK),
			}},
		}))
	}))
	defer server.Close()

	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", localKey))
	remoteKey, err := remoteVaultKEKName(server.URL, testRemoteUserID)
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(remoteKey, "bad-credential", badSecret))
	require.NoError(t, secretStore.Store(remoteKey, testRemoteCredentialID, goodSecret))

	ks, err := New(dataDir, secretStore, WithHTTPClient(server.Client()))
	require.NoError(t, err)
	start, err := ks.StartConnection(server.URL, false)
	require.NoError(t, err)

	probe, err := ks.ProbeConnectionCredentials(context.Background(), start.ConnectToken, server.URL, testRemoteUserID)
	require.NoError(t, err)
	require.True(t, probe.Connected)
	require.Equal(t, int32(1), badAttempts.Load())

	status, err := ks.Status()
	require.NoError(t, err)
	require.True(t, status.RemoteMode)
	require.Equal(t, server.URL, status.RemoteURL)
	require.Equal(t, 3, status.RemoteVersion)
}

func TestHandleConnectionIgnoresOldCredentialCleanupFailure(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	localKey := []byte("0123456789abcdef0123456789abcdef")
	remoteSecret, err := base64.RawURLEncoding.DecodeString(testEncodedRemoteCredential())
	require.NoError(t, err)
	dek := []byte("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
	wrappedDEK, err := encryptXChaCha20Payload(dek, remoteSecret, "wrapped DEK")
	require.NoError(t, err)

	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", localKey))

	const newCredentialID = "cred-2"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/vault":
			require.Equal(t, "Bearer "+newCredentialID+":"+testEncodedRemoteAuthKey(t), r.Header.Get("Authorization"))
			require.NoError(t, json.NewEncoder(w).Encode(GetVaultResponse{
				RemoteVersion: 4,
				Credentials: []Credential{
					{
						Kind:         "secret",
						CredentialID: testRemoteCredentialID,
						WrappedDEK:   base64.RawURLEncoding.EncodeToString(wrappedDEK),
					},
					{
						Kind:         "secret",
						CredentialID: newCredentialID,
						WrappedDEK:   base64.RawURLEncoding.EncodeToString(wrappedDEK),
					},
				},
			}))
		case r.Method == http.MethodDelete && r.URL.Path == "/api/credentials/secret/"+testRemoteCredentialID:
			http.Error(w, "old server does not support deletion", http.StatusNotFound)
		default:
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
	}))
	defer server.Close()

	ks, err := New(dataDir, secretStore, WithHTTPClient(server.Client()))
	require.NoError(t, err)
	connectTestRemoteVault(t, ks, server.URL, 3, time.Unix(1234, 0).UTC())

	start, err := ks.StartConnection(server.URL, true)
	require.NoError(t, err)
	require.NoError(t, ks.HandleConnection(ctx, start.ConnectToken, ConnectPayload{
		RemoteURL:    server.URL,
		UserID:       testRemoteUserID,
		CredentialID: newCredentialID,
		Credential:   testEncodedRemoteCredential(),
	}))

	status, err := ks.Status()
	require.NoError(t, err)
	require.True(t, status.RemoteMode)
	require.Equal(t, 4, status.RemoteVersion)

	remoteKey, err := remoteVaultKEKName(server.URL, testRemoteUserID)
	require.NoError(t, err)
	_, err = secretStore.Load(remoteKey, testRemoteCredentialID)
	require.Error(t, err)

	envelope, err := ks.store.LoadEnvelope()
	require.NoError(t, err)
	require.NotNil(t, envelope)
	require.NotNil(t, envelope.Remote)
	require.Equal(t, newCredentialID, envelope.Remote.CredentialID)
	require.Len(t, envelope.Credentials, 1)
	require.Equal(t, newCredentialID, envelope.Credentials[0].CredentialID)
}

func TestPollConnectionConsumesVaultConnectPayload(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	localKey := []byte("0123456789abcdef0123456789abcdef")
	remoteSecret, err := base64.RawURLEncoding.DecodeString(testEncodedRemoteCredential())
	require.NoError(t, err)
	dek := []byte("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
	wrappedDEK, err := encryptXChaCha20Payload(dek, remoteSecret, "wrapped DEK")
	require.NoError(t, err)

	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", localKey))

	var serverURL string
	var encryptedVaultConnectPayload string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/api/vault-connect/"):
			require.NotEmpty(t, encryptedVaultConnectPayload)
			require.NoError(t, json.NewEncoder(w).Encode(vaultConnectResponse{
				Found:   true,
				Payload: encryptedVaultConnectPayload,
			}))
		case r.Method == http.MethodGet && r.URL.Path == "/api/vault":
			require.Equal(t, "Bearer "+testRemoteCredentialID+":"+testEncodedRemoteAuthKey(t), r.Header.Get("Authorization"))
			require.NoError(t, json.NewEncoder(w).Encode(GetVaultResponse{
				RemoteVersion: 11,
				Credentials: []Credential{{
					Kind:         "secret",
					CredentialID: testRemoteCredentialID,
					WrappedDEK:   base64.RawURLEncoding.EncodeToString(wrappedDEK),
				}},
			}))
		default:
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
	}))
	defer server.Close()
	serverURL = server.URL

	ks, err := New(dataDir, secretStore, WithHTTPClient(server.Client()), WithPollingConfig(time.Millisecond, time.Second))
	require.NoError(t, err)
	start, err := ks.StartConnection(serverURL, false)
	require.NoError(t, err)

	connectSecret, err := base64.RawURLEncoding.DecodeString(start.ConnectToken)
	require.NoError(t, err)
	connectPayloadJSON, err := json.Marshal(map[string]string{
		"vaultUrl":     serverURL,
		"userId":       testRemoteUserID,
		"credentialId": testRemoteCredentialID,
		"secret":       testEncodedRemoteCredential(),
	})
	require.NoError(t, err)
	encryptedPayload, err := encryptXChaCha20Payload(connectPayloadJSON, connectSecret, "vault connect payload")
	require.NoError(t, err)
	encryptedVaultConnectPayload = base64.RawURLEncoding.EncodeToString(encryptedPayload)

	require.NoError(t, ks.PollConnection(ctx, start.ConnectToken))

	status, err := ks.Status()
	require.NoError(t, err)
	require.True(t, status.RemoteMode)
	require.Equal(t, serverURL, status.RemoteURL)
	require.Equal(t, 11, status.RemoteVersion)
}

func TestResolveRemoteDaemonEndpointURL(t *testing.T) {
	tests := []struct {
		name         string
		remoteURL    string
		endpointPath string
		want         string
	}{
		{
			name:         "root-based vault stays at root",
			remoteURL:    "https://vault.example.com",
			endpointPath: vaultPath,
			want:         "https://vault.example.com/api/vault",
		},
		{
			name:         "path-based vault keeps explicit base path",
			remoteURL:    "https://example.com/custom/base",
			endpointPath: vaultPath,
			want:         "https://example.com/custom/base/api/vault",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := resolveDaemonEndpointURL(tt.remoteURL, tt.endpointPath)
			require.NoError(t, err)
			require.Equal(t, tt.want, got)
		})
	}
}

func TestBuildRemoteBearerAuth(t *testing.T) {
	got, err := buildRemoteBearerAuth(testRemoteCredentialID, testEncodedRemoteCredential())
	require.NoError(t, err)
	require.Equal(t, testRemoteCredentialID+":"+testEncodedRemoteAuthKey(t), got)
}

func TestFindCredential(t *testing.T) {
	credential, err := (GetVaultResponse{
		Credentials: []Credential{
			{Kind: "passkey", CredentialID: "passkey-1", WrappedDEK: "ignored"},
			{Kind: "secret", CredentialID: testRemoteCredentialID, WrappedDEK: "wrapped-dek"},
		},
	}).findCredential(testRemoteCredentialID)
	require.NoError(t, err)
	require.Equal(t, Credential{
		Kind:         "secret",
		CredentialID: testRemoteCredentialID,
		WrappedDEK:   "wrapped-dek",
	}, credential)

	_, err = (GetVaultResponse{
		Credentials: []Credential{{Kind: "secret", CredentialID: "other", WrappedDEK: "wrapped-dek"}},
	}).findCredential(testRemoteCredentialID)
	require.EqualError(t, err, `remote vault response is missing secret credential "cred-1"`)
}

func decodeStateFromEnvelope(t *testing.T, store *fileStore, envelope *Envelope) (State, error) {
	t.Helper()

	dek, err := store.loadDataEncryptionKey(envelope)
	if err != nil {
		return State{}, err
	}

	plaintext, err := store.decrypt(envelope.EncryptedData, dek)
	if err != nil {
		return State{}, err
	}

	return decodeState(plaintext)
}

func mustWrapLocalTestDEK(t *testing.T, localKey []byte) []byte {
	t.Helper()

	dek := []byte("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	return mustWrapExplicitTestDEK(t, localKey, dek)
}

func mustWrapExplicitTestDEK(t *testing.T, localKey []byte, dek []byte) []byte {
	t.Helper()

	wrapped, err := encryptXChaCha20Payload(dek, localKey, "wrapped DEK")
	require.NoError(t, err)
	return wrapped
}

func saveRemoteWrappedTestEnvelope(dataDir string, remoteURL string, userID string, credentialID string, remoteSecret []byte) error {
	dek := []byte("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
	plaintext, err := encodeState(newEmptyState())
	if err != nil {
		return err
	}
	encryptedData, err := encryptXChaCha20Payload(plaintext, dek, "local vault payload")
	if err != nil {
		return err
	}
	wrappedDEK, err := encryptXChaCha20Payload(dek, remoteSecret, "wrapped DEK")
	if err != nil {
		return err
	}

	return saveEnvelopeFile(dataDir, &Envelope{
		EncryptedData: encryptedData,
		WrappedDEK:    wrappedDEK,
		Remote: &RemoteState{
			VaultURL:     remoteURL,
			UserID:       userID,
			CredentialID: credentialID,
		},
	})
}

func connectTestRemoteVault(t *testing.T, ks *Vault, remoteURL string, remoteVersion int, syncTime time.Time) {
	t.Helper()

	// A connected vault syncs in the background after every mutation and records a failed sync
	// in its data directory. Wait for those before t.TempDir removes that directory.
	t.Cleanup(func() { require.NoError(t, ks.Close()) })

	remoteCredential, err := base64.RawURLEncoding.DecodeString(testEncodedRemoteCredential())
	require.NoError(t, err)
	remoteKey, err := remoteVaultKEKName(remoteURL, testRemoteUserID)
	require.NoError(t, err)
	require.NoError(t, ks.secretStore.Store(remoteKey, testRemoteCredentialID, remoteCredential))

	dek := []byte("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
	wrappedDEK, err := encryptXChaCha20Payload(dek, remoteCredential, "wrapped DEK")
	require.NoError(t, err)

	require.NoError(t, ks.connect(
		remoteURL,
		testRemoteUserID,
		testRemoteCredentialID,
		testEncodedRemoteCredential(),
		base64.RawURLEncoding.EncodeToString(wrappedDEK),
		[]Credential{{
			Kind:         "secret",
			CredentialID: testRemoteCredentialID,
			WrappedDEK:   base64.RawURLEncoding.EncodeToString(wrappedDEK),
		}},
		remoteVersion,
		0,
		syncTime,
	))
}

// Two devices that hold one key under different labels used to rewrite the remote vault on every
// sync, each restoring its own label (one production vault reached version 242,000 this way).
func TestRemoteSyncSettlesWhenDevicesLabelOneKeyDifferently(t *testing.T) {
	ctx := context.Background()
	remoteCredential, err := base64.RawURLEncoding.DecodeString(testEncodedRemoteCredential())
	require.NoError(t, err)
	wrappedDEK, err := encryptXChaCha20Payload([]byte("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"), remoteCredential, "wrapped DEK")
	require.NoError(t, err)

	var (
		mu            sync.Mutex
		encryptedData string
		version       int
		posts         int
	)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case http.MethodGet:
			if version > 0 && r.URL.Query().Get("knownVersion") == strconv.Itoa(version) {
				require.NoError(t, json.NewEncoder(w).Encode(GetVaultResponse{Unchanged: true}))
				return
			}

			require.NoError(t, json.NewEncoder(w).Encode(GetVaultResponse{
				EncryptedData: encryptedData,
				RemoteVersion: version,
				Credentials: []Credential{{
					Kind:         "secret",
					CredentialID: testRemoteCredentialID,
					WrappedDEK:   base64.RawURLEncoding.EncodeToString(wrappedDEK),
				}},
			}))
		case http.MethodPost:
			var req saveRequest

			require.NoError(t, json.NewDecoder(r.Body).Decode(&req))

			if req.ExpectedVersion != version {
				w.WriteHeader(http.StatusConflict)
				return
			}

			encryptedData = req.EncryptedData
			version++
			posts++
			require.NoError(t, json.NewEncoder(w).Encode(saveResponse{Success: true}))
		default:
			t.Errorf("unexpected remote vault method %s", r.Method)
		}
	}))
	defer server.Close()
	uploads := func() int {
		mu.Lock()
		defer mu.Unlock()
		return posts
	}

	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	newDevice := func(name string) *Vault {
		secretStore, err := NewMemorySecretStore()
		require.NoError(t, err)
		require.NoError(t, secretStore.Store(localVaultKEKName, "", []byte("0123456789abcdef0123456789abcdef")))
		ks, err := New(t.TempDir(), secretStore)
		require.NoError(t, err)
		require.NoError(t, ks.StoreKey(ctx, name, kp))
		connectTestRemoteVault(t, ks, server.URL, 0, time.Time{})
		return ks
	}
	nameOf := func(ks *Vault) string {
		keys, err := ks.ListKeys(ctx)
		require.NoError(t, err)
		require.Len(t, keys, 1)
		return keys[0].Name
	}
	syncBoth := func(devices ...*Vault) {
		for round := 0; round < 3; round++ {
			for _, ks := range devices {
				require.NoError(t, ks.ForceSyncNow(ctx))
			}
		}
	}

	one := newDevice("hm-sync-hypermedia")
	two := newDevice("hm-sync-hypermedia-tzWdT55r")

	syncBoth(one, two)
	settled := uploads()
	require.Equal(t, "hm-sync-hypermedia", nameOf(one), "a device keeps its own label")
	require.Equal(t, "hm-sync-hypermedia-tzWdT55r", nameOf(two), "a device keeps its own label")

	syncBoth(one, two)
	require.Equal(t, settled, uploads(), "two labels for one key must not rewrite the remote vault")

	// A device that has no label for the key (its name is the principal) takes the remote's.
	three := newDevice(kp.Principal().String())
	syncBoth(three, one, two)
	require.Contains(t, []string{"hm-sync-hypermedia", "hm-sync-hypermedia-tzWdT55r"}, nameOf(three))
	require.Equal(t, "hm-sync-hypermedia", nameOf(one))
	require.Equal(t, "hm-sync-hypermedia-tzWdT55r", nameOf(two))

	// Joining uploads once (the later creation time); after that all three are quiet.
	settled = uploads()
	syncBoth(three, one, two)
	require.Equal(t, settled, uploads())
}

// A label set on one device reaches the remote, and through it the devices that have none.
func TestStatesEqualTreatsTwoLabelsAsEqualButNotALabelAndNone(t *testing.T) {
	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	seed, err := exportedSeed(kp)
	require.NoError(t, err)

	principal := kp.Principal().String()
	state := func(name string) State {
		return State{
			SchemaVersion: stateSchemaVersion,
			Accounts:      []AccountInfo{{Name: name, Seed: seed, CreateTime: 1, Delegations: []DelegationInfo{}}},
		}
	}
	equal := func(left string, right string) bool {
		ok, err := statesEqual(state(left), state(right))
		require.NoError(t, err)

		return ok
	}

	require.True(t, equal("one-label", "another-label"))
	require.False(t, equal("one-label", principal))
	require.False(t, equal(principal, "one-label"))
	require.True(t, equal(principal, principal))

	merge := func(localName string, remoteName string) (string, bool) {
		local, err := normalizeLocalState(state(localName))
		require.NoError(t, err)
		remote, err := normalizeRemoteState(state(remoteName))
		require.NoError(t, err)
		merged, changed, err := mergeNormalizedStates(local, remote, 1, 2)
		require.NoError(t, err)

		return merged.Accounts[0].Name, changed
	}

	name, changed := merge("one-label", "another-label")
	require.Equal(t, "one-label", name)
	require.False(t, changed)

	name, changed = merge(principal, "another-label")
	require.Equal(t, "another-label", name)
	require.True(t, changed)

	name, changed = merge("one-label", principal)
	require.Equal(t, "one-label", name)
	require.False(t, changed)
}

// Taking a label from the remote must never leave two local accounts under one name.
func TestMergeTakesATakenLabelWithTheAccountSuffix(t *testing.T) {
	account := func(name string) (AccountInfo, string) {
		kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
		require.NoError(t, err)
		seed, err := exportedSeed(kp)
		require.NoError(t, err)

		principal := kp.Principal().String()
		if name == "" {
			name = principal
		}

		return AccountInfo{Name: name, Seed: seed, CreateTime: 1, Delegations: []DelegationInfo{}}, principal
	}
	unlabelled, principal := account("")
	holder, holderPrincipal := account("shared")
	remoteHolder := holder
	remoteHolder.Name = "other"
	labelled := unlabelled
	labelled.Name = "shared"

	localState := State{SchemaVersion: stateSchemaVersion, Accounts: []AccountInfo{unlabelled, holder}}
	remoteState := State{SchemaVersion: stateSchemaVersion, Accounts: []AccountInfo{labelled, remoteHolder}}
	local, err := normalizeLocalState(localState)
	require.NoError(t, err)
	remote, err := normalizeRemoteState(remoteState)
	require.NoError(t, err)

	merged, changed, err := mergeNormalizedStates(local, remote, 1, 2)
	require.NoError(t, err)
	require.True(t, changed)

	names := map[string]string{}
	for _, a := range merged.Accounts {
		id, err := principalStringFromSeed(a.Seed)
		require.NoError(t, err)

		names[id] = a.Name
	}

	require.Equal(t, "shared", names[holderPrincipal])
	require.Equal(t, "shared-"+principal[len(principal)-8:], names[principal])

	// Both sides now hold a label for each key, so there is nothing to upload.
	equal, err := statesEqual(remoteState, merged)
	require.NoError(t, err)
	require.True(t, equal)
}
