package blob

import (
	"context"
	"crypto/cipher"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"

	"seed/backend/core"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"golang.org/x/crypto/chacha20poly1305"
)

// Invite links
//
// The owner of a space makes an invite key, signs an InviteStatement for it,
// and encrypts the key's secret with a random link key. The space's server
// keeps the statement and the encrypted secret under a random ID, and the link
// carries the ID and, in its fragment, the link key. The server never sees the
// fragment, so it can't use an invite it holds. Redeeming returns the row and
// deletes it: the first to open the link signs an InviteGrant with the invite
// key, and nobody else can. Looking an invite up tells which space it's for
// and leaves it waiting, so a person sees what they join before they do.
//
// The ID is derived from the invite key. So an invite key has one invite, and
// whoever holds a grant can tell which link it came from, which lets a join
// that failed halfway be finished with the same link.

const (
	// InviteDefaultTTL is how long an invite waits when its owner doesn't say.
	InviteDefaultTTL = 7 * 24 * time.Hour
	// InviteMaxTTL is the longest an invite waits.
	InviteMaxTTL = 30 * 24 * time.Hour

	// InviteLinkKeySize is the size of the key in a link's fragment.
	InviteLinkKeySize = chacha20poly1305.KeySize

	// sealedInviteKeySize is nonce ‖ secret ‖ tag.
	sealedInviteKeySize = chacha20poly1305.NonceSizeX + ed25519.SeedSize + chacha20poly1305.Overhead
)

// maxInvitesPerSpace bounds the invites waiting for one space, so that an
// owner can't fill the server's table. A variable so tests can lower it.
var maxInvitesPerSpace = 1000

var (
	// ErrInviteNotFound means no invite waits under the ID: there never was
	// one, somebody redeemed it, or it expired.
	ErrInviteNotFound = errors.New("invite not found")
	// ErrInviteExists means the invite key already has an invite waiting.
	ErrInviteExists = errors.New("invite already stored")
	// ErrBadInvite means what was given to store is no valid invite.
	ErrBadInvite = errors.New("bad invite")
	// ErrTooManyInvites means the space has as many invites waiting as it may.
	ErrTooManyInvites = errors.New("too many invites waiting for this space")
)

// inviteIDFormat is the form of InviteID's result.
var inviteIDFormat = regexp.MustCompile(`^[A-Za-z0-9_-]{22}$`)

// InviteID is the ID of the invite made with an invite key: the first 16 bytes
// of SHA-256("seed-invite-id:" ‖ key), in unpadded URL-safe base64.
func InviteID(inviteKey core.Principal) string {
	h := sha256.New()
	h.Write([]byte("seed-invite-id:"))
	h.Write(inviteKey)

	return base64.RawURLEncoding.EncodeToString(h.Sum(nil)[:16])
}

// NewInviteKey makes an invite key and the secret it comes from. The secret is
// an Ed25519 seed, which other implementations derive the same key from.
func NewInviteKey() (secret []byte, key *core.KeyPair, err error) {
	secret = make([]byte, ed25519.SeedSize)
	if _, err := rand.Read(secret); err != nil {
		return nil, nil, err
	}

	return secret, core.NewKeyPair(ed25519.NewKeyFromSeed(secret)), nil
}

// SealInviteKey encrypts an invite key's secret with a link key, using
// XChaCha20-Poly1305 with the nonce in front.
func SealInviteKey(linkKey, secret []byte) ([]byte, error) {
	if len(secret) != ed25519.SeedSize {
		return nil, fmt.Errorf("invite key secret must be %d bytes, got %d", ed25519.SeedSize, len(secret))
	}

	aead, err := inviteCipher(linkKey)
	if err != nil {
		return nil, err
	}

	nonce := make([]byte, chacha20poly1305.NonceSizeX)
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}

	return aead.Seal(nonce, nonce, secret, nil), nil
}

// OpenInviteKey decrypts an invite key with the link key.
func OpenInviteKey(linkKey, sealed []byte) (*core.KeyPair, error) {
	if len(sealed) != sealedInviteKeySize {
		return nil, fmt.Errorf("encrypted invite key must be %d bytes, got %d", sealedInviteKeySize, len(sealed))
	}

	aead, err := inviteCipher(linkKey)
	if err != nil {
		return nil, err
	}

	secret, err := aead.Open(nil, sealed[:chacha20poly1305.NonceSizeX], sealed[chacha20poly1305.NonceSizeX:], nil)
	if err != nil {
		return nil, errors.New("the link's key doesn't open this invite")
	}

	return core.NewKeyPair(ed25519.NewKeyFromSeed(secret)), nil
}

func inviteCipher(linkKey []byte) (cipher.AEAD, error) {
	if len(linkKey) != InviteLinkKeySize {
		return nil, fmt.Errorf("link key must be %d bytes, got %d", InviteLinkKeySize, len(linkKey))
	}

	return chacha20poly1305.NewX(linkKey)
}

// StoredInvite is what a server keeps for an invite link.
type StoredInvite struct {
	// Statement is the DAG-CBOR of the InviteStatement.
	Statement []byte
	// EncryptedKey is the invite key's secret, sealed with the link key.
	EncryptedKey []byte
}

// StoreInvite keeps an invite until it's redeemed or ttl passes. A ttl of zero
// is the default, and one over the maximum is the maximum. The statement must
// carry a valid signature of its space. Whether this node serves that space is
// for the caller to decide.
func (idx *Index) StoreInvite(ctx context.Context, inv StoredInvite, ttl time.Duration) (id string, expire time.Time, err error) {
	return idx.storeInviteAt(ctx, time.Now(), inv, ttl)
}

func (idx *Index) storeInviteAt(ctx context.Context, now time.Time, inv StoredInvite, ttl time.Duration) (id string, expire time.Time, err error) {
	st, err := DecodeInviteStatement(inv.Statement)
	if err != nil {
		return "", expire, fmt.Errorf("%w: bad statement: %w", ErrBadInvite, err)
	}

	if len(inv.EncryptedKey) != sealedInviteKeySize {
		return "", expire, fmt.Errorf("%w: encrypted invite key must be %d bytes, got %d", ErrBadInvite, sealedInviteKeySize, len(inv.EncryptedKey))
	}

	switch {
	case ttl < 0:
		return "", expire, fmt.Errorf("%w: lifetime can't be negative", ErrBadInvite)
	case ttl == 0:
		ttl = InviteDefaultTTL
	case ttl > InviteMaxTTL:
		ttl = InviteMaxTTL
	}

	id = InviteID(st.InviteKey)
	expire = now.Add(ttl).Truncate(time.Second)

	return id, expire, idx.db.WithTx(ctx, func(conn *sqlite.Conn) error {
		// Expired invites are deleted here and not when links are redeemed,
		// which anyone may ask for at any rate.
		if err := sqlitex.Exec(conn, qDeleteExpiredInvites(), nil, now.Unix()); err != nil {
			return err
		}

		waiting, err := sqlitex.QueryOne[int](conn, qCountSpaceInvites(), []byte(st.Space))
		if err != nil {
			return err
		}

		if waiting >= maxInvitesPerSpace {
			return ErrTooManyInvites
		}

		if err := sqlitex.Exec(conn, qInsertInvite(), nil, id, []byte(st.Space), inv.Statement, inv.EncryptedKey, expire.Unix()); err != nil {
			return err
		}

		if conn.Changes() == 0 {
			return ErrInviteExists
		}

		return nil
	})
}

// RedeemInvite returns the invite stored under the ID and deletes it, in one
// statement, so only one caller ever gets it.
func (idx *Index) RedeemInvite(ctx context.Context, id string) (StoredInvite, error) {
	return idx.redeemInviteAt(ctx, time.Now(), id)
}

func (idx *Index) redeemInviteAt(ctx context.Context, now time.Time, id string) (inv StoredInvite, err error) {
	if !inviteIDFormat.MatchString(id) {
		return inv, ErrInviteNotFound
	}

	var expire int64

	found := false

	if err := idx.db.WithTx(ctx, func(conn *sqlite.Conn) error {
		return sqlitex.Exec(conn, qRedeemInvite(), func(stmt *sqlite.Stmt) error {
			found = true
			inv.Statement = stmt.ColumnBytes(0)
			inv.EncryptedKey = stmt.ColumnBytes(1)
			expire = stmt.ColumnInt64(2)
			return nil
		}, id)
	}); err != nil {
		return StoredInvite{}, err
	}

	// An expired invite is gone like a redeemed one, and nobody gets it.
	if !found || expire <= now.Unix() {
		return StoredInvite{}, ErrInviteNotFound
	}

	return inv, nil
}

// InviteInfo is what anyone who holds a link's ID may know about the invite
// while it waits: nothing that helps to use it.
type InviteInfo struct {
	// Space is the space the invite is for.
	Space core.Principal
	// ExpireTime is when the invite stops working.
	ExpireTime time.Time
}

// LookupInvite tells what waits under the ID, and leaves it there. An invite
// that was redeemed or that expired is not found, like one that never was.
func (idx *Index) LookupInvite(ctx context.Context, id string) (InviteInfo, error) {
	return idx.lookupInviteAt(ctx, time.Now(), id)
}

func (idx *Index) lookupInviteAt(ctx context.Context, now time.Time, id string) (info InviteInfo, err error) {
	if !inviteIDFormat.MatchString(id) {
		return info, ErrInviteNotFound
	}

	conn, release, err := idx.db.ReadConn(ctx)
	if err != nil {
		return info, err
	}
	defer release()

	found := false

	if err := sqlitex.Exec(conn, qLookupInvite(), func(stmt *sqlite.Stmt) error {
		found = true
		info.Space = core.Principal(stmt.ColumnBytes(0))
		info.ExpireTime = time.Unix(stmt.ColumnInt64(1), 0)
		return nil
	}, id); err != nil {
		return InviteInfo{}, err
	}

	if !found || info.ExpireTime.Unix() <= now.Unix() {
		return InviteInfo{}, ErrInviteNotFound
	}

	return info, nil
}

var qLookupInvite = dqb.Str(`SELECT space, expire_time FROM invites WHERE id = ?1`)

var qDeleteExpiredInvites = dqb.Str(`DELETE FROM invites WHERE expire_time <= ?1`)

var qCountSpaceInvites = dqb.Str(`SELECT count(*) FROM invites WHERE space = ?1`)

var qInsertInvite = dqb.Str(`
	INSERT OR IGNORE INTO invites (id, space, statement, encrypted_key, expire_time)
	VALUES (?1, ?2, ?3, ?4, ?5)
`)

var qRedeemInvite = dqb.Str(`
	DELETE FROM invites WHERE id = ?1
	RETURNING statement, encrypted_key, expire_time
`)

// invitePath is where a site serves invite links: <site>/hm/invite/<id>.
const invitePath = "/hm/invite/"

// InviteURL is the link for an invite stored on a site. The link key goes in
// the fragment, which browsers and apps never send to the server.
func InviteURL(siteURL, id string, linkKey []byte) string {
	return siteURL + invitePath + id + "#" + base64.RawURLEncoding.EncodeToString(linkKey)
}

// ParseInviteURL splits an invite link into the site that holds the invite,
// the invite's ID and the link key.
func ParseInviteURL(raw string) (siteURL, id string, linkKey []byte, err error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return "", "", nil, fmt.Errorf("not an invite link: %w", err)
	}

	id, ok := strings.CutPrefix(u.Path, invitePath)
	if !ok || !inviteIDFormat.MatchString(id) {
		return "", "", nil, errors.New("not an invite link: expected <site>/hm/invite/<id>#<key>")
	}

	linkKey, err = base64.RawURLEncoding.DecodeString(u.Fragment)
	if err != nil || len(linkKey) != InviteLinkKeySize {
		return "", "", nil, errors.New("the invite link is incomplete: its key is missing or cut short")
	}

	if u.RawQuery != "" || u.User != nil {
		return "", "", nil, errors.New("not an invite link: unexpected query or credentials")
	}

	siteURL, err = ParseSiteURL(u.Scheme + "://" + u.Host)
	if err != nil {
		return "", "", nil, fmt.Errorf("not an invite link: %w", err)
	}

	return siteURL, id, linkKey, nil
}
