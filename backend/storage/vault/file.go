// Package vault implements the encrypted local vault file and optional remote sync state.
package vault

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"time"

	"seed/backend/util/atomicfile"

	"golang.org/x/crypto/chacha20poly1305"
)

const fileName = "vault.json"

// Envelope is the on-disk vault envelope.
type Envelope struct {
	EncryptedData []byte       `json:"encryptedData"`
	WrappedDEK    []byte       `json:"wrappedDEK"`
	Credentials   []Credential `json:"credentials,omitempty"`
	Remote        *RemoteState `json:"remote,omitempty"`
}

// RemoteState stores remote vault connection, version, and last-sync metadata in the envelope.
type RemoteState struct {
	VaultURL           string `json:"vaultUrl"`
	UserID             string `json:"userId"`
	CredentialID       string `json:"credentialId"`
	LocalVersion       int    `json:"localVersion,omitempty"`
	RemoteVersion      int    `json:"remoteVersion,omitempty"`
	SyncedLocalVersion int    `json:"syncedLocalVersion,omitempty"`
	LastSyncTime       int64  `json:"lastSyncTime,omitempty"`
	LastSyncError      string `json:"lastSyncError,omitempty"`
}

// load loads the vault envelope from <data-dir>/vault.json.
func load(dataDir string) (*Envelope, error) {
	envelope, _, err := loadFile(dataDir)
	return envelope, err
}

// loadFile loads the vault envelope together with the state of the file it
// was read from. Both are nil when there is no file.
//
// The state is taken from the open file before its content is read, so a
// writer that changes the file in place while it is being read leaves a
// modification time later than the one returned here.
func loadFile(dataDir string) (*Envelope, os.FileInfo, error) {
	f, err := os.Open(filepath.Join(dataDir, fileName))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}

	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}

	data, err := io.ReadAll(f)
	if err != nil {
		return nil, nil, err
	}

	var envelope Envelope
	if err := json.Unmarshal(data, &envelope); err != nil {
		return nil, nil, fmt.Errorf("failed to decode vault envelope: %w", err)
	}

	if err := envelope.validate(); err != nil {
		return nil, nil, err
	}

	return &envelope, info, nil
}

// saveEnvelopeFile saves the vault envelope to <data-dir>/vault.json.
func saveEnvelopeFile(dataDir string, envelope *Envelope) error {
	if err := envelope.validate(); err != nil {
		return err
	}

	data, err := json.MarshalIndent(envelope, "", "  ")
	if err != nil {
		return fmt.Errorf("failed to encode vault envelope: %w", err)
	}

	return atomicfile.WriteFile(filepath.Join(dataDir, fileName), data, 0600)
}

func (envelope *Envelope) validate() error {
	if envelope == nil {
		return fmt.Errorf("vault envelope is required")
	}
	if len(envelope.EncryptedData) == 0 {
		return fmt.Errorf("vault encrypted data must not be empty")
	}
	if len(envelope.WrappedDEK) == 0 {
		return fmt.Errorf("vault wrapped DEK must not be empty")
	}
	if envelope.Remote != nil && envelope.Remote.VaultURL == "" {
		return fmt.Errorf("remote vault URL is required")
	}
	if envelope.Remote != nil && envelope.Remote.UserID == "" {
		return fmt.Errorf("remote vault user ID is required")
	}

	return nil
}

type fileStore struct {
	dataDir     string
	secretStore SecretStore

	// viewed is the snapshot ViewSnapshot decoded last, kept for as long as
	// the file it came from is unchanged.
	viewed atomic.Pointer[viewedSnapshot]
}

// viewedSnapshot is a decoded snapshot together with what told its file
// apart when it was read.
type viewedSnapshot struct {
	snapshot vaultSnapshot
	file     os.FileInfo
	readAt   time.Time
}

// fileSettleTime is how long a file must have been left alone before it was
// read for its modification time to tell later changes apart.
//
// File systems stamp modification times in steps (a few milliseconds on Linux,
// two seconds on FAT). A writer that changes the file in place within the same
// step as an earlier write, keeping its size, leaves the time unchanged, so a
// file read that soon after a write cannot be trusted to look different once
// it changes again. Such a read is used once and not kept.
const fileSettleTime = 2 * time.Second

// describes reports whether file is still the file the snapshot was read
// from, unchanged: the same file (a writer that replaces the file by renaming
// a new one over it, as this package does, makes a different one), of the same
// size, last modified at the same time, and settled when it was read.
func (v *viewedSnapshot) describes(file os.FileInfo) bool {
	return os.SameFile(v.file, file) &&
		v.file.Size() == file.Size() &&
		v.file.ModTime().Equal(file.ModTime()) &&
		v.readAt.Sub(v.file.ModTime()) > fileSettleTime
}

type vaultSnapshot struct {
	Envelope *Envelope
	State    State
	DEK      []byte
}

var errLocalKeyNotFound = errors.New("named key not found")

var (
	localKeyNameFormat       = regexp.MustCompile(`^[a-zA-Z0-9_-]+$`)
	errLocalCiphertextFormat = errors.New("invalid local vault ciphertext")
)

func newFileStore(dataDir string, secretStore SecretStore) (*fileStore, error) {
	if strings.TrimSpace(dataDir) == "" {
		return nil, fmt.Errorf("data directory is required")
	}
	if !filepath.IsAbs(dataDir) {
		return nil, fmt.Errorf("data directory must be absolute: %q", dataDir)
	}
	if secretStore == nil {
		return nil, fmt.Errorf("vault KEK store is required")
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, fmt.Errorf("failed to ensure data directory: %w", err)
	}

	// Fail fast if the local KEK is unreadable or malformed. Otherwise the
	// first envelope decrypt would fail later, far from the actual cause.
	localKey, err := secretStore.Load(localVaultKEKName, "")
	if err != nil {
		return nil, fmt.Errorf("failed to load local vault KEK: %w", err)
	}
	if len(localKey) != chacha20poly1305.KeySize {
		return nil, fmt.Errorf("invalid local vault KEK length: got %d bytes", len(localKey))
	}

	return &fileStore{
		dataDir:     dataDir,
		secretStore: secretStore,
	}, nil
}

func (s *fileStore) LoadEnvelope() (*Envelope, error) {
	return load(s.dataDir)
}

func (s *fileStore) SaveEnvelope(envelope *Envelope) error {
	return saveEnvelopeFile(s.dataDir, envelope)
}

// LoadSnapshot reads and decodes the vault file. The snapshot belongs to the
// caller, who may change it and save it.
func (s *fileStore) LoadSnapshot() (vaultSnapshot, error) {
	snapshot, _, err := s.loadSnapshot()
	return snapshot, err
}

// ViewSnapshot returns the snapshot for reading only. It is shared with other
// readers and must not be modified.
//
// Reading the file means a call to the secret store, a decryption and a
// decode, and the daemon reads keys many times a second. So the decoded
// snapshot is kept, and every call asks the file system whether the file is
// still the one it was decoded from. Nothing is assumed about who writes the
// file: another process changing it is seen on the next call.
func (s *fileStore) ViewSnapshot() (vaultSnapshot, error) {
	if viewed := s.viewed.Load(); viewed != nil {
		file, err := os.Stat(filepath.Join(s.dataDir, fileName))
		if err == nil && viewed.describes(file) {
			return viewed.snapshot, nil
		}
	}

	readAt := time.Now()

	snapshot, file, err := s.loadSnapshot()
	if err != nil || file == nil {
		s.viewed.Store(nil)
		return snapshot, err
	}

	s.viewed.Store(&viewedSnapshot{snapshot: snapshot, file: file, readAt: readAt})

	return snapshot, nil
}

// loadSnapshot reads and decodes the vault file, and returns the state of the
// file it read, which is nil when there is no file.
func (s *fileStore) loadSnapshot() (vaultSnapshot, os.FileInfo, error) {
	envelope, file, err := loadFile(s.dataDir)
	if err != nil {
		return vaultSnapshot{}, nil, err
	}
	if envelope == nil {
		return vaultSnapshot{State: newEmptyState()}, nil, nil
	}

	dek, err := s.loadDataEncryptionKey(envelope)
	if err != nil {
		return vaultSnapshot{}, nil, err
	}

	plaintext, err := s.decrypt(envelope.EncryptedData, dek)
	if err != nil {
		return vaultSnapshot{}, nil, err
	}

	state, err := decodeState(plaintext)
	if err != nil {
		return vaultSnapshot{}, nil, fmt.Errorf("failed to decode local vault state: %w", err)
	}

	return vaultSnapshot{
		Envelope: envelope,
		State:    state,
		DEK:      dek,
	}, file, nil
}

func (s *fileStore) SaveSnapshot(snapshot vaultSnapshot) error {
	plaintext, err := encodeState(snapshot.State)
	if err != nil {
		return fmt.Errorf("failed to encode local vault state: %w", err)
	}

	dek := snapshot.DEK
	if len(dek) == 0 {
		dek, err = newRandomSecret()
		if err != nil {
			return err
		}
	}

	ciphertext, err := s.encrypt(plaintext, dek)
	if err != nil {
		return err
	}

	envelope := snapshot.Envelope
	if envelope == nil {
		envelope = &Envelope{}
	}
	envelope.EncryptedData = ciphertext
	envelope.WrappedDEK, err = s.wrapDataEncryptionKey(envelope.Remote, dek)
	if err != nil {
		return err
	}

	return s.SaveEnvelope(envelope)
}

func (s *fileStore) loadDataEncryptionKey(envelope *Envelope) ([]byte, error) {
	if envelope == nil {
		return nil, fmt.Errorf("vault envelope is required")
	}
	if len(envelope.WrappedDEK) == 0 {
		return nil, fmt.Errorf("wrapped DEK is required")
	}

	wrappingKey, err := s.loadWrappingKey(envelope.Remote)
	if err != nil {
		return nil, err
	}

	return decryptXChaCha20Payload(envelope.WrappedDEK, wrappingKey, "wrapped DEK")
}

func (s *fileStore) wrapDataEncryptionKey(remote *RemoteState, dek []byte) ([]byte, error) {
	wrappingKey, err := s.loadWrappingKey(remote)
	if err != nil {
		return nil, err
	}

	return encryptXChaCha20Payload(dek, wrappingKey, "wrapped DEK")
}

func (s *fileStore) loadWrappingKey(remote *RemoteState) ([]byte, error) {
	if remote == nil {
		secret, err := s.secretStore.Load(localVaultKEKName, "")
		if err != nil {
			return nil, fmt.Errorf("failed to load local vault KEK: %w", err)
		}
		if len(secret) != chacha20poly1305.KeySize {
			return nil, fmt.Errorf("invalid local vault KEK length: got %d bytes", len(secret))
		}
		return secret, nil
	}

	secret, err := loadRemoteCredentialSecret(s.secretStore, remote.VaultURL, remote.UserID, remote.CredentialID)
	if err != nil {
		return nil, fmt.Errorf("failed to load remote vault KEK: %w", err)
	}
	if len(secret) != chacha20poly1305.KeySize {
		return nil, fmt.Errorf("invalid remote vault KEK length: got %d bytes", len(secret))
	}

	return secret, nil
}

func (s *fileStore) encrypt(plaintext []byte, dek []byte) ([]byte, error) {
	return encryptXChaCha20Payload(plaintext, dek, "local vault payload")
}

func (s *fileStore) decrypt(ciphertext []byte, dek []byte) ([]byte, error) {
	if len(ciphertext) < chacha20poly1305.NonceSizeX {
		return nil, fmt.Errorf("%w: expected at least %d bytes, got %d", errLocalCiphertextFormat, chacha20poly1305.NonceSizeX, len(ciphertext))
	}

	return decryptXChaCha20Payload(ciphertext, dek, "local vault payload")
}
