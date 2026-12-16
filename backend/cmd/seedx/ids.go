package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"strings"

	"seed/backend/core"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/ipfs/go-cid"
)

// Lengths of the abbreviated IDs in listings. Every CID starts with a few characters that only encode
// its version, codec and hash function (bafy2bzace, bafyrei), and every principal with z6Mk,
// so these keep 12 to 16 meaningful characters of a CID and about 8 of a principal.
const (
	shortCIDLen       = 24
	shortPrincipalLen = 12
)

// noTrunc makes listings print full CIDs and principals. Set by the -no-trunc flag of the inspection groups.
var noTrunc bool

// shortCID abbreviates a CID string for listings, unless -no-trunc is set.
func shortCID(s string) string {
	return abbrev(s, shortCIDLen)
}

// shortPrincipal abbreviates a principal string for listings, unless -no-trunc is set.
func shortPrincipal(s string) string {
	return abbrev(s, shortPrincipalLen)
}

func abbrev(s string, n int) string {
	if noTrunc || len(s) <= n {
		return s
	}

	return s[:n]
}

// qResolveCIDPrefix lists the blobs whose multihash starts with the bytes between ?1 and ?2 (exclusive, NULL for no upper bound).
var qResolveCIDPrefix = dqb.Str(`
	SELECT multihash, codec FROM blobs
	WHERE multihash >= ?1 AND (?2 IS NULL OR multihash < ?2) AND codec = ?3
	ORDER BY multihash
`)

// maxCandidates is how many matches an ambiguous prefix reports.
const maxCandidates = 5

// resolveCID returns the CID that s is, or the CID of the only blob in the database whose CID string starts with s, like git resolves short hashes.
// Prefixes are supported for base32 CIDv1 strings, which all of our CIDs are.
func resolveCID(conn *sqlite.Conn, s string) (cid.Cid, error) {
	if c, err := cid.Decode(s); err == nil {
		return c, nil
	}

	s = strings.ToLower(s)

	// A prefix of the string is a prefix of the CID bytes, which are the version, the codec and the multihash.
	raw, ok := decodeBase32Prefix(strings.TrimPrefix(s, "b"))
	if !strings.HasPrefix(s, "b") || !ok {
		return cid.Undef, fmt.Errorf("%q is neither a CID nor the start of a base32 CID", s)
	}

	version, n := binary.Uvarint(raw)
	if n <= 0 || version != 1 {
		return cid.Undef, fmt.Errorf("CID prefix %q is too short", s)
	}

	codec, m := binary.Uvarint(raw[n:])
	if m <= 0 || len(raw[n+m:]) == 0 {
		return cid.Undef, fmt.Errorf("CID prefix %q is too short", s)
	}

	lo := raw[n+m:]

	var hi any

	if next := nextPrefix(lo); next != nil {
		hi = next
	}

	var matches []cid.Cid

	// The last character may carry a few bits that didn't make a whole byte, so the string check has the final word.
	err := sqlitex.Exec(conn, qResolveCIDPrefix(), func(stmt *sqlite.Stmt) error {
		c := cid.NewCidV1(codec, stmt.ColumnBytes(0))
		if strings.HasPrefix(c.String(), s) {
			matches = append(matches, c)
		}

		if len(matches) == maxCandidates {
			return errStopIteration
		}

		return nil
	}, lo, hi, codec)
	if err != nil && !errors.Is(err, errStopIteration) {
		return cid.Undef, err
	}

	switch len(matches) {
	case 0:
		return cid.Undef, fmt.Errorf("no blob with a CID starting with %q", s)
	case 1:
		return matches[0], nil
	default:
		return cid.Undef, ambiguousError("CID", s, matches)
	}
}

// qPrincipals lists every public key the database knows.
var qPrincipals = dqb.Str(`SELECT principal FROM public_keys`)

// resolvePrincipal returns the principal that s is, or the only known principal whose string starts with s.
// Base58 prefixes don't map to byte prefixes, so this scans the public keys, which are few compared to blobs.
func resolvePrincipal(conn *sqlite.Conn, s string) (core.Principal, error) {
	if p, err := core.DecodePrincipal(s); err == nil {
		return p, nil
	}

	var matches []core.Principal

	err := sqlitex.Exec(conn, qPrincipals(), func(stmt *sqlite.Stmt) error {
		p := core.Principal(stmt.ColumnBytes(0))
		if strings.HasPrefix(p.String(), s) {
			matches = append(matches, p)
		}

		if len(matches) == maxCandidates {
			return errStopIteration
		}

		return nil
	})
	if err != nil && !errors.Is(err, errStopIteration) {
		return nil, err
	}

	switch len(matches) {
	case 0:
		return nil, fmt.Errorf("no known account starting with %q", s)
	case 1:
		return matches[0], nil
	default:
		return nil, ambiguousError("account", s, matches)
	}
}

var errStopIteration = errors.New("stop iteration")

func ambiguousError[T fmt.Stringer](what, prefix string, matches []T) error {
	var b strings.Builder

	fmt.Fprintf(&b, "%s prefix %q is ambiguous, it matches:", what, prefix)

	for _, m := range matches {
		b.WriteString("\n  ")
		b.WriteString(m.String())
	}

	if len(matches) == maxCandidates {
		b.WriteString("\n  ...")
	}

	return fmt.Errorf("%s", b.String())
}

const base32Alphabet = "abcdefghijklmnopqrstuvwxyz234567"

// decodeBase32Prefix decodes the whole bytes of a lower-case, unpadded base32 prefix, dropping the leftover bits.
func decodeBase32Prefix(s string) ([]byte, bool) {
	var (
		out  []byte
		acc  uint
		bits uint
	)

	for _, r := range s {
		v := strings.IndexRune(base32Alphabet, r)
		if v < 0 {
			return nil, false
		}

		acc = acc<<5 | uint(v)
		bits += 5

		if bits >= 8 {
			bits -= 8
			out = append(out, byte(acc>>bits)) //nolint:gosec // acc holds at most 12 bits, and the shift leaves the top 8.
			acc &= 1<<bits - 1
		}
	}

	return out, true
}

// nextPrefix returns the smallest byte string greater than every string starting with p, or nil if there is none.
func nextPrefix(p []byte) []byte {
	next := bytes.Clone(p)
	for i := len(next) - 1; i >= 0; i-- {
		if next[i] < 0xff {
			next[i]++
			return next[:i+1]
		}
	}

	return nil
}
