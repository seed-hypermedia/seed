package blob

import (
	"context"
	"fmt"
	"net/url"
	"strings"

	"seed/backend/blob/keylinesqlite"
	"seed/backend/core"
	"seed/backend/keyline"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
)

// AreaKind names one of a space's areas.
type AreaKind string

// Every space has these three areas.
const (
	// AreaPublic is read by everyone.
	AreaPublic AreaKind = "public"
	// AreaDefault is read by everyone while the space is public, and by its
	// private members once any Profile of the space says it's private.
	AreaDefault AreaKind = "default"
	// AreaPrivate is read by the space's private members and its server.
	AreaPrivate AreaKind = "private"
)

// Area is an access area of a space. A node gives a blob only to someone who
// reads an area where the blob is live.
type Area struct {
	Space core.Principal
	Kind  AreaKind
}

// NewArea checks the kind and returns the area.
func NewArea(space core.Principal, kind string) (Area, error) {
	if len(space) == 0 {
		return Area{}, fmt.Errorf("area needs a space")
	}

	switch k := AreaKind(kind); k {
	case AreaPublic, AreaDefault, AreaPrivate:
		return Area{Space: space, Kind: k}, nil
	default:
		return Area{}, fmt.Errorf("unknown area %q: must be one of public, default or private", kind)
	}
}

// Node is the area's Keyline node, which answers who reads it.
func (a Area) Node() keyline.Node {
	return keyline.Node(areaNodePrefix + a.Space.String() + "/" + string(a.Kind))
}

// String implements fmt.Stringer.
func (a Area) String() string {
	return string(a.Node())
}

// Equal reports whether two areas are the same.
func (a Area) Equal(b Area) bool {
	return a.Kind == b.Kind && a.Space.Equal(b.Space)
}

const areaNodePrefix = "area:"

// anyoneNode stands for everyone. Open areas grant it Write, but document
// scopes never do. A Ref needs Write over both subjects.
const anyoneNode keyline.Node = "anyone"

// AnyoneNode is the Keyline principal that stands for everyone.
func AnyoneNode() keyline.Node { return anyoneNode }

// DomainNode is the Keyline principal of a space's server, named by its host.
func DomainNode(host string) keyline.Node {
	return keyline.Node("domain:" + strings.ToLower(host))
}

// KeyNode is the Keyline principal of an account key.
func KeyNode(p core.Principal) keyline.Node {
	return keyNode(p)
}

// SpaceNode is the Keyline node of a space, whose members are its own key and the keys its writer Capabilities name.
func SpaceNode(space core.Principal) keyline.Node {
	return keyline.Node(authoritySpacePrefix + space.String())
}

// areaForVisibility is the area a Ref or a Comment names: Public names the
// public area, Private the private area, and no visibility the default area.
func areaForVisibility(space core.Principal, v Visibility) (Area, error) {
	switch v {
	case VisibilityDefault:
		return Area{Space: space, Kind: AreaDefault}, nil
	case VisibilityPrivate:
		return Area{Space: space, Kind: AreaPrivate}, nil
	case VisibilityPublic:
		return Area{Space: space, Kind: AreaPublic}, nil
	default:
		return Area{}, fmt.Errorf("unknown visibility %q", v)
	}
}

// ensureArea returns the local ID of an area, creating it and the Keyline
// delegations that say who reads it.
func ensureArea(conn *sqlite.Conn, a Area) (int64, error) {
	id, err := sqlitex.QueryOne[int64](conn, qAreaID(), string(a.Node()))
	if err != nil || id != 0 {
		return id, err
	}

	spaceID, err := ensurePublicKey(conn, a.Space)
	if err != nil {
		return 0, err
	}

	known, err := sqlitex.QueryOne[int](conn, qSpaceKnown(), []byte(a.Space))
	if err != nil {
		return 0, err
	}

	if known == 0 {
		if err := initSpaceAuthority(conn, a.Space); err != nil {
			return 0, err
		}
	}

	if err := sqlitex.Exec(conn, qInsertArea(), nil, string(a.Node()), spaceID, string(a.Kind)); err != nil {
		return 0, err
	}

	return conn.LastInsertRowID(), nil
}

var qAreaID = dqb.Str(`SELECT COALESCE((SELECT id FROM areas WHERE node = ?1), 0)`)

var qInsertArea = dqb.Str(`INSERT INTO areas (node, space, kind) VALUES (?1, ?2, ?3)`)

func ensurePublicKey(conn *sqlite.Conn, p core.Principal) (int64, error) {
	id, err := DbPublicKeysLookupID(conn, p)
	if err != nil || id != 0 {
		return id, err
	}

	return DbPublicKeysInsert(conn, p)
}

// initSpaceAuthority establishes ownership before the first claim, even for
// a legacy space with no Profile or capabilities. All three areas are known
// to Keyline even if only one has placements.
func initSpaceAuthority(conn *sqlite.Conn, space core.Principal) error {
	account, membership, key := AccountNode(space), SpaceNode(space), KeyNode(space)
	root := IRI("hm://" + space.String())
	facts := []keyline.Delegation{
		resourceOwner(root, account),
		{ID: keyline.ID("account-owner:" + space.String()), Issuer: account, Subject: account, Audience: key, Power: keyline.Admin},
		{ID: keyline.ID("space-owner:" + space.String()), Issuer: membership, Subject: membership, Audience: key, Power: keyline.Admin},
	}
	for _, kind := range []AreaKind{AreaPublic, AreaDefault, AreaPrivate} {
		n := Area{Space: space, Kind: kind}.Node()
		facts = append(facts, keyline.Delegation{
			ID: keyline.ID("area-private-members:" + string(n)), Issuer: n, Audience: membership, Subject: n, Power: keyline.Write,
		})
	}

	public := Area{Space: space, Kind: AreaPublic}.Node()
	facts = append(facts, keyline.Delegation{ID: keyline.ID("area-readers:" + string(public)), Issuer: public, Subject: public, Audience: anyoneNode, Power: keyline.Write})
	return applySpaceReaders(conn, space, facts)
}

// applySpaceReaders updates only the grants that depend on visibility or the
// site URL. A missing reader withdraws its old grant, including a legacy home
// server that a private Profile no longer permits.
func applySpaceReaders(conn *sqlite.Conn, space core.Principal, facts []keyline.Delegation) error {
	private, siteURL, err := spaceSettings(conn, space)
	if err != nil {
		return err
	}

	var obsolete []keyline.ID

	grant := func(kind AreaKind, prefix string, audience keyline.Node, power keyline.Power) {
		n := Area{Space: space, Kind: kind}.Node()

		id := keyline.ID(prefix + string(n))
		if audience == "" {
			obsolete = append(obsolete, id)
			return
		}

		facts = append(facts, keyline.Delegation{
			ID: id, Issuer: n, Audience: audience, Subject: n, Power: power,
		})
	}

	var everyone, server keyline.Node

	if !private {
		everyone = anyoneNode
	}

	if host := siteHost(siteURL); host != "" {
		server = DomainNode(host)
	}
	grant(AreaDefault, "area-readers:", everyone, keyline.Write)
	grant(AreaDefault, "area-server:", server, keyline.Read)
	grant(AreaPrivate, "area-server:", server, keyline.Read)
	return (keylinesqlite.Tx{Conn: conn}).UpdateImplied(context.Background(), facts, obsolete)
}

// siteHost is the host a siteUrl names, or "" if it names none.
func siteHost(siteURL string) string {
	if siteURL == "" {
		return ""
	}

	u, err := url.Parse(siteURL)
	if err != nil {
		return ""
	}

	return strings.ToLower(u.Hostname())
}

// spaceSettings reads what the space's Profiles say about it.
func spaceSettings(conn *sqlite.Conn, space core.Principal) (private bool, siteURL string, err error) {
	err = sqlitex.Exec(conn, qSpaceSettings(), func(stmt *sqlite.Stmt) error {
		private = stmt.ColumnInt(0) != 0
		siteURL = stmt.ColumnText(1)
		return nil
	}, space.String())

	return private, siteURL, err
}

var qSpaceSettings = dqb.Str(`
	SELECT
		COALESCE((SELECT private FROM spaces WHERE id = ?1), 0),
		COALESCE((SELECT ` + SiteURLSQL + ` FROM spaces WHERE spaces.id = ?1), '')
`)

// The area check is independent of document authority and comment authorship.
func (a Area) checkClaimSigner(conn *sqlite.Conn, signer core.Principal, power keyline.Power) error {
	ok, err := a.allows(conn, power, keyNode(signer))
	if err != nil || ok {
		return err
	}

	return stashError{
		Reason:   stashReasonPermissionDenied,
		Metadata: stashMetadata{DeniedSigners: []core.Principal{signer}},
	}
}

// Before the first placement only the space's own key can bootstrap it.
// After that, preflight and indexing must agree on the stored grants.
func isUnplacedOwner(conn *sqlite.Conn, space, key core.Principal) (bool, error) {
	if !space.Equal(key) {
		return false, nil
	}

	known, err := sqlitex.QueryOne[int](conn, qSpaceKnown(), []byte(space))
	return known == 0 && err == nil, err
}

// IsPrivateMemberInDB checks Write over the membership scope.
func IsPrivateMemberInDB(conn *sqlite.Conn, space, key core.Principal) (ok bool, err error) {
	defer sqlitex.Save(conn)(&err)

	if ok, err := isUnplacedOwner(conn, space, key); ok || err != nil {
		return ok, err
	}

	return (keylinesqlite.Tx{Conn: conn}).Allows(context.Background(), SpaceNode(space), keyNode(key), keyline.Write)
}

// CanReadInDB reports whether any of the principals, or everyone, reads the area.
func CanReadInDB(conn *sqlite.Conn, a Area, principals ...keyline.Node) (bool, error) {
	return a.allows(conn, keyline.Read, principals...)
}

func (a Area) allows(conn *sqlite.Conn, power keyline.Power, principals ...keyline.Node) (bool, error) {
	// A space this node knows nothing of yet has no readers recorded. With no
	// Profile it's public, so its public and default areas are open. Nothing
	// is placed there yet, so this reveals nothing.
	known, err := sqlitex.QueryOne[int](conn, qSpaceKnown(), []byte(a.Space))
	if err != nil {
		return false, err
	}

	if known == 0 {
		return a.Kind != AreaPrivate, nil
	}

	tx := keylinesqlite.Tx{Conn: conn}
	for _, p := range append([]keyline.Node{anyoneNode}, principals...) {
		ok, err := tx.Allows(context.Background(), a.Node(), p, power)
		if err != nil || ok {
			return ok, err
		}
	}

	return false, nil
}

// Any area of a space makes it known: creating one records the readers of all
// three, so Keyline answers even for an area nothing is placed in yet.
var qSpaceKnown = dqb.Str(`
	SELECT EXISTS (
		SELECT 1
		FROM areas
		WHERE space = (SELECT id FROM public_keys WHERE principal = ?1)
	)
`)

// CanRead reports whether any of the principals, or everyone, reads the area.
//
// Everyone always reads a public area: initSpaceAuthority says so whatever the
// space's Profiles say, and so does CanReadInDB for a space this node knows
// nothing of. So that answer needs no database. Syncing asks it about every
// account that signed something in a space, many times a second.
func (idx *Index) CanRead(ctx context.Context, a Area, principals ...keyline.Node) (bool, error) {
	if a.Kind == AreaPublic {
		return true, nil
	}

	return sqlitex.Read(ctx, idx.db, func(conn *sqlite.Conn) (bool, error) {
		return CanReadInDB(conn, a, principals...)
	})
}

// IsOpen reports whether everyone reads the area.
func (idx *Index) IsOpen(ctx context.Context, a Area) (bool, error) {
	return idx.CanRead(ctx, a)
}

// IsPrivateMember reports whether any of the keys is a private member of a
// space. It reads the database once, however many keys there are.
func (idx *Index) IsPrivateMember(ctx context.Context, space core.Principal, keys ...core.Principal) (bool, error) {
	if len(keys) == 0 {
		return false, nil
	}

	return sqlitex.Read(ctx, idx.db, func(conn *sqlite.Conn) (bool, error) {
		return anyPrivateMember(conn, []core.Principal{space}, keys)
	})
}

// PrivateMembers reports, for each key, whether it is a private member of any
// of the spaces. It reads the database once.
func (idx *Index) PrivateMembers(ctx context.Context, spaces, keys []core.Principal) ([]bool, error) {
	if len(spaces) == 0 || len(keys) == 0 {
		return make([]bool, len(keys)), nil
	}

	return sqlitex.Read(ctx, idx.db, func(conn *sqlite.Conn) ([]bool, error) {
		out := make([]bool, len(keys))

		for i := range keys {
			ok, err := anyPrivateMember(conn, spaces, keys[i:i+1])
			if err != nil {
				return nil, err
			}

			out[i] = ok
		}

		return out, nil
	})
}

func anyPrivateMember(conn *sqlite.Conn, spaces, keys []core.Principal) (bool, error) {
	for _, space := range spaces {
		for _, key := range keys {
			ok, err := IsPrivateMemberInDB(conn, space, key)
			if err != nil || ok {
				return ok, err
			}
		}
	}

	return false, nil
}
