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

// anyoneNode is the Keyline node that stands for everyone. An area grants it
// Read while everyone reads the area.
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

	if err := sqlitex.Exec(conn, qInsertArea(), nil, string(a.Node()), spaceID, string(a.Kind)); err != nil {
		return 0, err
	}

	id = conn.LastInsertRowID()

	if a.Kind == AreaPrivate {
		// A space that keeps something private is one its server reads.
		closedSpacesGen.Add(1)
	}

	if err := applySpaceReaders(conn, a.Space); err != nil {
		return 0, err
	}

	return id, nil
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

// applySpaceReaders derives the Keyline delegations that say who reads each
// area of a space, from how areas are named and from the space's Profiles:
//
//   - The space's private members read every area: each area grants Read to the
//     space node, whose members are its own key and the account keys its
//     writer Capabilities name.
//   - Everyone reads the public area, and the default area while the space
//     is public. Once it's private, the default area's readers are its private members.
//   - The server named by the newest siteUrl reads the default and private
//     areas, as a domain principal.
//
// The delegations are implied, so a change in the Profiles replaces them
// instead of piling up. The inputs don't depend on arrival order: private is
// sticky, and the siteUrl comes from the newest Profile that names one.
func applySpaceReaders(conn *sqlite.Conn, space core.Principal) error {
	private, siteURL, err := spaceSettings(conn, space)
	if err != nil {
		return err
	}

	spaceName := space.String()
	spaceNode := keyline.Node(authoritySpacePrefix + spaceName)

	facts := []keyline.Delegation{{
		// The same root edge writer Capabilities ground themselves in.
		ID: keyline.ID(authoritySpaceOwnerPrefix + spaceName), Issuer: spaceNode, Audience: keyNode(space), Subject: spaceNode, Power: keyline.Admin,
	}}

	area := func(kind AreaKind) keyline.Node { return Area{Space: space, Kind: kind}.Node() }

	for _, kind := range []AreaKind{AreaPublic, AreaDefault, AreaPrivate} {
		n := area(kind)
		facts = append(facts, keyline.Delegation{
			ID: keyline.ID("area-private-members:" + string(n)), Issuer: n, Audience: spaceNode, Subject: n, Power: keyline.Read,
		})
	}

	defaultReaders := anyoneNode
	if private {
		defaultReaders = spaceNode
	}

	facts = append(facts,
		keyline.Delegation{ID: keyline.ID("area-readers:" + string(area(AreaPublic))), Issuer: area(AreaPublic), Audience: anyoneNode, Subject: area(AreaPublic), Power: keyline.Read},
		keyline.Delegation{ID: keyline.ID("area-readers:" + string(area(AreaDefault))), Issuer: area(AreaDefault), Audience: defaultReaders, Subject: area(AreaDefault), Power: keyline.Read},
	)

	// Implied edges are replaced by ID. When a private Profile rules out a
	// legacy home server, replace its grant with the existing members' grant.
	server := spaceNode
	if host := siteHost(siteURL); host != "" {
		server = DomainNode(host)
	}

	for _, kind := range []AreaKind{AreaDefault, AreaPrivate} {
		n := area(kind)
		facts = append(facts, keyline.Delegation{
			ID: keyline.ID("area-server:" + string(n)), Issuer: n, Audience: server, Subject: n, Power: keyline.Read,
		})
	}

	_, err = (keylinesqlite.Tx{Conn: conn}).Apply(context.Background(), keyline.Batch{Delegations: facts})
	return err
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

// IsPrivateMemberInDB reports whether a key is a private member of a space: the space's own key,
// or an account key that a writer Capability for the whole space names.
// Agent keys and path writers are not private members.
func IsPrivateMemberInDB(conn *sqlite.Conn, space, key core.Principal) (bool, error) {
	if space.Equal(key) {
		return true, nil
	}

	found, err := sqlitex.QueryOne[int](conn, qIsPrivateMember(), authoritySpacePrefix+space.String(), string(keyNode(key)), int(keyline.Write))
	return found == 1, err
}

// A writer Capability for the space root gives its delegate a direct edge from
// the space node. Agents only get edges from the key they act for.
var qIsPrivateMember = dqb.Str(`
	SELECT EXISTS (
		SELECT 1
		FROM keyline_edges e
		JOIN keyline_nodes s ON s.id = e.subject
		JOIN keyline_nodes a ON a.id = e.audience
		WHERE s.name = ?1
		AND a.name = ?2
		AND e.power >= ?3
	)
`)

// CanReadInDB reports whether any of the principals, or everyone, reads the area.
func CanReadInDB(conn *sqlite.Conn, a Area, principals ...keyline.Node) (bool, error) {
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
		ok, err := tx.Allows(context.Background(), a.Node(), p, keyline.Read)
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
// Everyone always reads a public area: applySpaceReaders says so whatever the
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

// IsPrivateMember reports whether a key is a private member of a space.
func (idx *Index) IsPrivateMember(ctx context.Context, space, key core.Principal) (bool, error) {
	return sqlitex.Read(ctx, idx.db, func(conn *sqlite.Conn) (bool, error) {
		return IsPrivateMemberInDB(conn, space, key)
	})
}
