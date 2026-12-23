package blob

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"testing"
	"time"

	"seed/backend/core"
	"seed/backend/util/must"

	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/chacha20poly1305"
)

// The invite link test vector. frontend/packages/client/src/invite.test.ts
// holds the same inputs and expects the same outputs, so a browser and a
// daemon make the same bytes from the same keys, and each takes what the
// other makes. Change one file and the other must follow.
//
// Inputs: every key is an Ed25519 seed of 32 equal bytes.
const (
	vectorSpaceSeed    = 0x01
	vectorInviteSeed   = 0x02
	vectorDelegateSeed = 0x03
	vectorSessionSeed  = 0x04
	vectorLinkKeyByte  = 0x05
	vectorNonceByte    = 0x06
	vectorTimeMillis   = 1_700_000_000_000
)

// Outputs.
const (
	vectorInviteID           = "R06I9ejidPYSO3N-rX-h7Q"
	vectorStatementHex       = "a464726f6c65665752495445526573706163655822ed018a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c68737061636553696758407aa354ded2690b829359eaed0ef9a35e87b4fe8f6f8e56b361f783854f44d753bb63cde89247c173ac9f99e99764753a92e0985c6f3da0082b00462519a5360069696e766974654b65795822ed018139770ea87d175f56a35466c34c7ecccb8d8a91b4ee37a25df60f5b8fc9b394"
	vectorSealedKeyHex       = "060606060606060606060606060606060606060606060606c2536030335ee167062227478f5047419d2fda4844ca4af07dd8b13f75a2e0aed5dfb8887dabc40cd2ba44e5a564a5a0"
	vectorGrantSHA256        = "c991160c8769eb6f85c0d18f61999c6af5b8a5f12a05a4783f8d01e4c8f0ce1d"
	vectorSessionGrantSHA256 = "cb25f1538fde02a43fac6071129f6ea69f1c01e28ab34a6fc6349bfcb4003834"
)

func vectorKey(b byte) *core.KeyPair {
	return core.NewKeyPair(ed25519.NewKeyFromSeed(bytes.Repeat([]byte{b}, ed25519.SeedSize)))
}

func TestInviteVector(t *testing.T) {
	space, invite := vectorKey(vectorSpaceSeed), vectorKey(vectorInviteSeed)
	delegate, session := vectorKey(vectorDelegateSeed), vectorKey(vectorSessionSeed)
	ts := time.UnixMilli(vectorTimeMillis)

	require.Equal(t, vectorInviteID, InviteID(invite.Principal()))

	st, err := NewInviteStatement(space, invite.Principal())
	require.NoError(t, err)
	encoded, err := st.Encode()
	require.NoError(t, err)
	require.Equal(t, vectorStatementHex, hex.EncodeToString(encoded))

	// The statement as the other side wrote it.
	theirs, err := DecodeInviteStatement(must.Do2(hex.DecodeString(vectorStatementHex)))
	require.NoError(t, err)
	require.Equal(t, st, theirs)

	// SealInviteKey picks a random nonce, so the vector is sealed by hand.
	linkKey := bytes.Repeat([]byte{vectorLinkKeyByte}, InviteLinkKeySize)
	nonce := bytes.Repeat([]byte{vectorNonceByte}, chacha20poly1305.NonceSizeX)
	aead, err := chacha20poly1305.NewX(linkKey)
	require.NoError(t, err)
	sealed := aead.Seal(nonce, nonce, bytes.Repeat([]byte{vectorInviteSeed}, ed25519.SeedSize), nil)
	require.Equal(t, vectorSealedKeyHex, hex.EncodeToString(sealed))

	opened, err := OpenInviteKey(linkKey, must.Do2(hex.DecodeString(vectorSealedKeyHex)))
	require.NoError(t, err)
	require.True(t, opened.Principal().Equal(invite.Principal()))

	grant, err := NewInviteGrant(delegate, opened, theirs, delegate.Principal(), ts)
	require.NoError(t, err)
	require.Equal(t, vectorGrantSHA256, sha256Hex(grant.Data))

	bySession, err := NewInviteGrant(session, opened, theirs, delegate.Principal(), ts)
	require.NoError(t, err)
	require.Equal(t, vectorSessionGrantSHA256, sha256Hex(bySession.Data))
}

// The two sides name a blob with different hashes, so the vector compares the
// grant's bytes, by their SHA-256.
func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
