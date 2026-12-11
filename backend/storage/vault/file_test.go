package vault

import (
	"context"
	"crypto/rand"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"seed/backend/core"
	"seed/backend/core/keystore/keystoretest"

	cid "github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/chacha20poly1305"
)

func TestLocalKeyStoreConformance(t *testing.T) {
	keystoretest.RunConformanceTests(t, func(t *testing.T) core.KeyStore {
		t.Helper()
		keyMaterial := []byte("0123456789abcdef0123456789abcdef")
		secretStore, err := NewMemorySecretStore()
		require.NoError(t, err)
		require.NoError(t, secretStore.Store(localVaultKEKName, "", keyMaterial))
		ks, err := New(t.TempDir(), secretStore)
		require.NoError(t, err)
		return ks
	})
}

// TestGetKeyResolvesByPrincipalWhenNameDiffers covers the case where a key's
// name does not equal its principal (e.g. imported keys). GetKey must resolve
// such a key when the caller passes the principal as the identifier — never rely
// on name == principal.
func TestGetKeyResolvesByPrincipalWhenNameDiffers(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	keyMaterial := []byte("0123456789abcdef0123456789abcdef")
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", keyMaterial))

	ks, err := New(dir, secretStore, withoutNetwork())
	require.NoError(t, err)

	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)

	// Store under an arbitrary name that is NOT the principal, as an imported key would be.
	require.NoError(t, ks.StoreKey(ctx, "imported-alice", kp))
	principal := kp.Principal().String()
	require.NotEqual(t, "imported-alice", principal)

	// Lookup by name still works.
	byName, err := ks.GetKey(ctx, "imported-alice")
	require.NoError(t, err)
	require.Equal(t, kp.Principal(), byName.Principal())

	// Lookup by principal (what SignData callers pass) resolves the same key.
	byPrincipal, err := ks.GetKey(ctx, principal)
	require.NoError(t, err)
	require.Equal(t, kp.Principal(), byPrincipal.Principal())

	// A genuinely unknown identifier still errors.
	_, err = ks.GetKey(ctx, "z6MkUnknownPrincipalThatDoesNotExist")
	require.Error(t, err)
}

func TestLocal(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	keyMaterial := []byte("0123456789abcdef0123456789abcdef")
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", keyMaterial))

	ks, err := New(dir, secretStore, withoutNetwork())
	require.NoError(t, err)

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
	keys, err = ks.ListKeys(ctx)
	require.NoError(t, err)
	require.Len(t, keys, 2)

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
	_, err = ks.GetKey(ctx, "main")
	require.Error(t, err)
	got, err = ks.GetKey(ctx, "renamed")
	require.NoError(t, err)
	require.Equal(t, kp.Principal(), got.Principal())

	require.Error(t, ks.DeleteKey(ctx, "missing"))
	require.NoError(t, ks.DeleteKey(ctx, "renamed"))

	keys, err = ks.ListKeys(ctx)
	require.NoError(t, err)
	require.Len(t, keys, 1)
	require.Equal(t, "second", keys[0].Name)
	require.Equal(t, kp2.PublicKey.Principal(), keys[0].PublicKey)

	envelope, err := load(dir)
	require.NoError(t, err)
	require.NotNil(t, envelope)
	require.Nil(t, envelope.Remote)
	require.NotEmpty(t, envelope.EncryptedData)

	require.NoError(t, ks.DeleteAllKeys(ctx))
	keys, err = ks.ListKeys(ctx)
	require.NoError(t, err)
	require.Len(t, keys, 0)
}

func TestLocalPersistsAcrossInstances(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	keyMaterial := []byte("fedcba9876543210fedcba9876543210")
	firstStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, firstStore.Store(localVaultKEKName, "", keyMaterial))

	first, err := New(dir, firstStore, withoutNetwork())
	require.NoError(t, err)

	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	require.NoError(t, first.StoreKey(ctx, "main", kp))

	secondStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secondStore.Store(localVaultKEKName, "", keyMaterial))
	second, err := New(dir, secondStore, withoutNetwork())
	require.NoError(t, err)

	got, err := second.GetKey(ctx, "main")
	require.NoError(t, err)
	require.Equal(t, kp.Principal(), got.Principal())
}

func TestLocalConcurrentReadsAndWrites(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	keyMaterial := []byte("fedcba9876543210fedcba9876543210")
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", keyMaterial))

	ks, err := New(dir, secretStore, withoutNetwork())
	require.NoError(t, err)

	mainKey, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	require.NoError(t, ks.StoreKey(ctx, "main", mainKey))

	const (
		readerCount      = 6
		readerIterations = 40
		writerIterations = 20
	)

	errCh := make(chan error, readerCount*readerIterations*5+writerIterations)
	start := make(chan struct{})
	var wg sync.WaitGroup

	for range readerCount {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start

			for range readerIterations {
				if _, err := ks.GetKey(ctx, "main"); err != nil {
					errCh <- err
					return
				}
				if _, err := ks.ListKeys(ctx); err != nil {
					errCh <- err
					return
				}
				if _, err := ks.ListKeyPairs(ctx); err != nil {
					errCh <- err
					return
				}
				if _, err := ks.Status(); err != nil {
					errCh <- err
					return
				}
				if _, err := ks.buildRemoteStateFromLocal(); err != nil {
					errCh <- err
					return
				}
			}
		}()
	}

	wg.Add(1)
	go func() {
		defer wg.Done()
		<-start

		for i := range writerIterations {
			kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
			if err != nil {
				errCh <- err
				return
			}
			if err := ks.StoreKey(ctx, fmt.Sprintf("key-%02d", i), kp); err != nil {
				errCh <- err
				return
			}
		}
	}()

	close(start)
	wg.Wait()
	close(errCh)
	for err := range errCh {
		require.NoError(t, err)
	}

	keys, err := ks.ListKeys(ctx)
	require.NoError(t, err)
	require.Len(t, keys, writerIterations+1)
}

func TestLocalStoreKeyWithMetadata(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	keyMaterial := []byte("fedcba9876543210fedcba9876543210")
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", keyMaterial))

	ks, err := New(dir, secretStore, withoutNetwork())
	require.NoError(t, err)

	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	delegateKey, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	capabilityCID, err := cid.Decode("bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku")
	require.NoError(t, err)

	createTime := time.Unix(1_700_000_000, 0).UTC()
	delegationTime := createTime.Add(time.Minute)
	err = ks.StoreKeyWithMetadata(ctx, "main", kp, KeyMetadata{
		CreateTime: createTime,
		Delegations: []Delegation{{
			ClientID:      "https://example.com",
			DeviceType:    "desktop",
			CapabilityCID: capabilityCID,
			Delegate:      delegateKey.Principal(),
			CreateTime:    delegationTime,
		}},
	})
	require.NoError(t, err)

	snapshot, err := ks.store.LoadSnapshot()
	require.NoError(t, err)
	require.NotNil(t, snapshot.Envelope)
	require.Len(t, snapshot.State.Accounts, 1)
	require.Equal(t, createTime.UnixMilli(), snapshot.State.Accounts[0].CreateTime)
	require.Len(t, snapshot.State.Accounts[0].Delegations, 1)
	require.Equal(t, "https://example.com", snapshot.State.Accounts[0].Delegations[0].ClientID)
	require.Equal(t, "desktop", snapshot.State.Accounts[0].Delegations[0].DeviceType)
	require.Equal(t, capabilityCID, snapshot.State.Accounts[0].Delegations[0].Capability.CID)
	require.Equal(t, delegateKey.Principal(), snapshot.State.Accounts[0].Delegations[0].Capability.Delegate)
	require.Equal(t, delegationTime.UnixMilli(), snapshot.State.Accounts[0].Delegations[0].CreateTime)
}

func TestLocalRejectsInvalidConfiguration(t *testing.T) {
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
}

func TestFileStoreReadsAndWritesRemoteEnvelope(t *testing.T) {
	dir := t.TempDir()
	keyMaterial := []byte("0123456789abcdef0123456789abcdef")
	remoteSecret := []byte("fedcba9876543210fedcba9876543210")
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", keyMaterial))
	remoteKey, err := remoteVaultKEKName("https://example.com/vault", testRemoteUserID)
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(remoteKey, testRemoteCredentialID, remoteSecret))

	dek := []byte("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	plaintext, err := encodeState(newEmptyState())
	require.NoError(t, err)
	encryptedData, err := encryptXChaCha20Payload(plaintext, dek, "local vault payload")
	require.NoError(t, err)
	wrappedDEK, err := encryptXChaCha20Payload(dek, remoteSecret, "wrapped DEK")
	require.NoError(t, err)

	require.NoError(t, saveEnvelopeFile(dir, &Envelope{
		EncryptedData: encryptedData,
		WrappedDEK:    wrappedDEK,
		Remote: &RemoteState{
			VaultURL:      "https://example.com/vault",
			UserID:        testRemoteUserID,
			CredentialID:  testRemoteCredentialID,
			LocalVersion:  7,
			RemoteVersion: 6,
			LastSyncTime:  1234,
			LastSyncError: "previous error",
		},
	}))

	store, err := newFileStore(dir, secretStore)
	require.NoError(t, err)

	snapshot, err := store.LoadSnapshot()
	require.NoError(t, err)
	require.Empty(t, snapshot.State.Accounts)

	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	seed, err := exportedSeed(kp)
	require.NoError(t, err)
	accountID, err := accountIDFromSeed(seed)
	require.NoError(t, err)

	snapshot.State.Accounts = append(snapshot.State.Accounts, payloadAccountFromMetadata("main", seed, KeyMetadata{}))
	delete(snapshot.State.DeletedAccounts, accountID)
	snapshot.Envelope.Remote.LocalVersion++
	require.NoError(t, store.SaveSnapshot(snapshot))

	envelope, err := load(dir)
	require.NoError(t, err)
	require.NotNil(t, envelope)
	require.NotNil(t, envelope.Remote)
	require.Equal(t, "https://example.com/vault", envelope.Remote.VaultURL)
	require.Equal(t, 8, envelope.Remote.LocalVersion)
	require.Equal(t, 6, envelope.Remote.RemoteVersion)
	require.Equal(t, int64(1234), envelope.Remote.LastSyncTime)
	require.Equal(t, "previous error", envelope.Remote.LastSyncError)
}

func TestLocalRejectsUndecryptablePayload(t *testing.T) {
	dir := t.TempDir()
	keyMaterial := []byte("0123456789abcdef0123456789abcdef")
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", keyMaterial))

	require.NoError(t, saveEnvelopeFile(dir, &Envelope{
		EncryptedData: []byte("short"),
		WrappedDEK:    mustWrapLocalTestDEK(t, keyMaterial),
	}))

	ks, err := New(dir, secretStore, withoutNetwork())
	require.NoError(t, err)

	_, err = ks.ListKeys(context.Background())
	require.Error(t, err)
	require.Contains(t, err.Error(), "invalid local vault ciphertext")
}

func TestLocalRejectsWrongKeyForExisting(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	keyMaterial := []byte("0123456789abcdef0123456789abcdef")
	differentKeyMaterial := []byte("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	firstStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, firstStore.Store(localVaultKEKName, "", keyMaterial))

	first, err := New(dir, firstStore, withoutNetwork())
	require.NoError(t, err)

	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	require.NoError(t, first.StoreKey(ctx, "main", kp))

	secondStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secondStore.Store(localVaultKEKName, "", differentKeyMaterial))
	second, err := New(dir, secondStore, withoutNetwork())
	require.NoError(t, err)

	_, err = second.ListKeys(ctx)
	require.Error(t, err)
	require.Contains(t, err.Error(), "failed to decrypt wrapped DEK")
}

func TestLocalRejectsCorruptStatePayload(t *testing.T) {
	dir := t.TempDir()
	keyMaterial := []byte("0123456789abcdef0123456789abcdef")
	dek := []byte("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	secretStore, err := NewMemorySecretStore()
	require.NoError(t, err)
	require.NoError(t, secretStore.Store(localVaultKEKName, "", keyMaterial))

	aead, err := chacha20poly1305.NewX(dek)
	require.NoError(t, err)

	nonce := make([]byte, chacha20poly1305.NonceSizeX)
	_, err = rand.Read(nonce)
	require.NoError(t, err)

	ciphertext := aead.Seal(nil, nonce, []byte("not-a-gzip-payload"), nil)
	encryptedData := append(append([]byte(nil), nonce...), ciphertext...)

	require.NoError(t, saveEnvelopeFile(dir, &Envelope{
		EncryptedData: encryptedData,
		WrappedDEK:    mustWrapExplicitTestDEK(t, keyMaterial, dek),
	}))

	ks, err := New(dir, secretStore, withoutNetwork())
	require.NoError(t, err)

	_, err = ks.ListKeys(context.Background())
	require.Error(t, err)
	require.Contains(t, err.Error(), "failed to decode local vault state")
}

// countingSecretStore counts the secrets read from it. Decoding the vault file
// reads the key that wraps it, so the count says how often the file was
// decoded.
type countingSecretStore struct {
	SecretStore
	loads atomic.Int64
}

func (s *countingSecretStore) Load(key string, credentialID string) ([]byte, error) {
	s.loads.Add(1)
	return s.SecretStore.Load(key, credentialID)
}

// TestFileStoreViewSnapshot covers the snapshot the read paths share: it is
// decoded once for as long as the file is left alone, and any change to the
// file, by whoever and however, is seen by the next read.
func TestFileStoreViewSnapshot(t *testing.T) {
	t.Parallel()

	// settled gives the vault file a modification time old enough for a read
	// of it to be kept. Files written during a test are otherwise too fresh.
	settled := func(t *testing.T, dir string, age time.Duration) {
		t.Helper()

		at := time.Now().Add(-age)
		require.NoError(t, os.Chtimes(filepath.Join(dir, fileName), at, at))
	}

	// setup returns a store whose file holds one notification server URL, and
	// a second store on the same file standing in for another process.
	setup := func(t *testing.T) (reader, writer *fileStore, secrets *countingSecretStore, dir string) {
		t.Helper()

		dir = t.TempDir()
		memory, err := NewMemorySecretStore()
		require.NoError(t, err)

		secrets = &countingSecretStore{SecretStore: memory}
		reader, err = newFileStore(dir, secrets)
		require.NoError(t, err)
		writer, err = newFileStore(dir, memory)
		require.NoError(t, err)

		write(t, writer, "https://one.example")
		secrets.loads.Store(0)

		return reader, writer, secrets, dir
	}

	t.Run("a settled file is decoded once", func(t *testing.T) {
		t.Parallel()

		reader, _, secrets, dir := setup(t)
		settled(t, dir, time.Minute)

		for range 5 {
			snapshot, err := reader.ViewSnapshot()
			require.NoError(t, err)
			require.Equal(t, "https://one.example", snapshot.State.NotificationServerURL)
		}

		require.Equal(t, int64(1), secrets.loads.Load())
	})

	t.Run("a file just written is decoded every time", func(t *testing.T) {
		t.Parallel()

		reader, _, secrets, _ := setup(t)

		for range 3 {
			_, err := reader.ViewSnapshot()
			require.NoError(t, err)
		}

		require.Equal(t, int64(3), secrets.loads.Load())
	})

	t.Run("a file replaced by another writer is read again", func(t *testing.T) {
		t.Parallel()

		reader, writer, _, dir := setup(t)
		settled(t, dir, time.Minute)

		_, err := reader.ViewSnapshot()
		require.NoError(t, err)

		before, err := os.Stat(filepath.Join(dir, fileName))
		require.NoError(t, err)

		// The new file gets the old one's modification time, so that only its
		// being a different file tells them apart.
		write(t, writer, "https://two.example")
		require.NoError(t, os.Chtimes(filepath.Join(dir, fileName), before.ModTime(), before.ModTime()))

		snapshot, err := reader.ViewSnapshot()
		require.NoError(t, err)
		require.Equal(t, "https://two.example", snapshot.State.NotificationServerURL)
	})

	t.Run("a file rewritten in place is read again", func(t *testing.T) {
		t.Parallel()

		reader, writer, _, dir := setup(t)
		settled(t, dir, time.Minute)

		_, err := reader.ViewSnapshot()
		require.NoError(t, err)

		// Take the bytes another save would write, and put them into the same
		// file without replacing it.
		original, err := os.ReadFile(filepath.Join(dir, fileName))
		require.NoError(t, err)
		write(t, writer, "https://two.example")
		changed, err := os.ReadFile(filepath.Join(dir, fileName))
		require.NoError(t, err)

		require.NoError(t, os.WriteFile(filepath.Join(dir, fileName), original, 0o600)) //nolint:gosec // The path is inside the test's own directory.
		settled(t, dir, time.Minute)
		snapshot, err := reader.ViewSnapshot()
		require.NoError(t, err)
		require.Equal(t, "https://one.example", snapshot.State.NotificationServerURL)

		require.NoError(t, os.WriteFile(filepath.Join(dir, fileName), changed, 0o600)) //nolint:gosec // The path is inside the test's own directory.
		settled(t, dir, 30*time.Second)

		snapshot, err = reader.ViewSnapshot()
		require.NoError(t, err)
		require.Equal(t, "https://two.example", snapshot.State.NotificationServerURL)
	})

	t.Run("a removed file reads as an empty vault", func(t *testing.T) {
		t.Parallel()

		reader, _, _, dir := setup(t)
		settled(t, dir, time.Minute)

		_, err := reader.ViewSnapshot()
		require.NoError(t, err)

		require.NoError(t, os.Remove(filepath.Join(dir, fileName)))

		snapshot, err := reader.ViewSnapshot()
		require.NoError(t, err)
		require.Empty(t, snapshot.State.NotificationServerURL)
	})
}

// write saves a vault file that holds the given notification server URL.
func write(t *testing.T, store *fileStore, url string) {
	t.Helper()

	snapshot, err := store.LoadSnapshot()
	require.NoError(t, err)

	snapshot.State.NotificationServerURL = url
	require.NoError(t, store.SaveSnapshot(snapshot))
}

// TestVaultReadsSeeAnotherWriter makes sure a vault that has already read its
// keys notices a change made through another vault on the same file, which is
// what another process writing the file looks like.
func TestVaultReadsSeeAnotherWriter(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	dir := t.TempDir()
	secrets, err := NewMemorySecretStore()
	require.NoError(t, err)

	first, err := New(dir, secrets, withoutNetwork())
	require.NoError(t, err)
	second, err := New(dir, secrets, withoutNetwork())
	require.NoError(t, err)

	kp, err := core.GenerateKeyPair(core.Ed25519, rand.Reader)
	require.NoError(t, err)
	require.NoError(t, first.StoreKey(ctx, "main", kp))

	// Age the file, so that the first vault keeps what it reads.
	path := filepath.Join(dir, fileName)
	old := time.Now().Add(-time.Minute)
	require.NoError(t, os.Chtimes(path, old, old))

	got, err := first.GetKey(ctx, "main")
	require.NoError(t, err)
	require.Equal(t, kp.Principal(), got.Principal())

	require.NoError(t, second.DeleteKey(ctx, "main"))
	require.NoError(t, os.Chtimes(path, old, old))

	_, err = first.GetKey(ctx, "main")
	require.ErrorIs(t, err, errLocalKeyNotFound)

	keys, err := first.ListKeys(ctx)
	require.NoError(t, err)
	require.Empty(t, keys)
}
