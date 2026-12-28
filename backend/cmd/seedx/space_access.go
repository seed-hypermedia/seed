package main

import (
	"context"
	"fmt"
	"io"
	"slices"
	"strings"

	"seed/backend/blob"
	"seed/backend/blob/keylinesqlite"
	"seed/backend/core"
	"seed/backend/keyline"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/jedib0t/go-pretty/v6/table"
)

var areaKinds = []blob.AreaKind{blob.AreaPublic, blob.AreaDefault, blob.AreaPrivate}

// spaceArg resolves the space argument of cmd: an account, a unique prefix of one, or hm://<account>.
func spaceArg(conn *sqlite.Conn, cmd, arg string) (core.Principal, error) {
	p, err := resolvePrincipal(conn, strings.TrimSuffix(strings.TrimPrefix(arg, "hm://"), "/"))
	if err != nil {
		return nil, fmt.Errorf("%s: %w", cmd, err)
	}

	return p, nil
}

// withKeyline runs fn with a Keyline reader on conn. The SQLite store reads only inside a transaction, and a
// savepoint opens one on the read-only connection.
func withKeyline(conn *sqlite.Conn, fn func(tx keylinesqlite.Tx) error) (err error) {
	release := sqlitex.Save(conn)
	defer release(&err)

	return fn(keylinesqlite.Tx{Conn: conn})
}

// qInspectSpace reads what the node recorded about a space from its Profiles, and the siteUrl it syncs with.
var qInspectSpace = dqb.Str(`
	SELECT spaces.private, spaces.site_url, spaces.site_url_profile, ` + blob.SiteURLSQL + `
	FROM spaces
	WHERE spaces.id = ?
`)

// qInspectSpaceProfiles lists the Profiles a space signed, newest first, by timestamp and then by local ID, as the
// documents API orders them. spaces ls takes its name from the newest Profile that has one, which skips alias
// Profiles.
var qInspectSpaceProfiles = dqb.Str(`
	SELECT b.multihash, b.codec, sb.ts, sb.extra_attrs->>'name', sb.extra_attrs->>'description', sb.extra_attrs->>'icon',
		sb.extra_attrs->>'private', sb.extra_attrs->>'siteUrl', alias.principal
	FROM structural_blobs sb
	JOIN blobs b ON b.id = sb.id
	LEFT JOIN public_keys alias ON alias.id = sb.extra_attrs->>'alias'
	WHERE sb.type = 'Profile'
	AND sb.author = (SELECT id FROM public_keys WHERE principal = ?)
	ORDER BY sb.ts DESC, sb.id DESC
`)

// qInspectArea counts what a space's area holds on this node, or returns no row when the area doesn't exist.
var qInspectArea = dqb.Str(`
	SELECT
		(SELECT count(*) FROM blob_placements p WHERE p.area = a.id),
		(SELECT count(*) FROM blob_placements p WHERE p.area = a.id AND p.live),
		(SELECT count(*) FROM sync_indexes si WHERE si.area = a.id)
	FROM areas a
	WHERE a.node = ?
`)

// inspectSpaceInfo shows how the node understands a space: its privacy and server, the latest Profile that says so,
// who reads each area, and who its members are.
func inspectSpaceInfo(conn *sqlite.Conn, out io.Writer, space core.Principal) error {
	details := newTable(out)
	details.SetTitle("Space")
	details.AppendRow(table.Row{"Space", space})

	var recorded bool

	if err := sqlitex.Exec(conn, qInspectSpace(), func(stmt *sqlite.Stmt) error {
		recorded = true

		private := "no"
		if stmt.ColumnInt64(0) != 0 {
			private = "yes: a Profile said so, and a space stays private"
		}

		fromProfiles := orDash(stmt.ColumnText(1))
		if p := stmt.ColumnText(2); p != "" {
			fromProfiles += " (Profile " + shortCID(p) + ")"
		}

		server := orDash(stmt.ColumnText(3))
		if stmt.ColumnText(1) == "" && stmt.ColumnText(3) != "" {
			server += " (from the home document, as no Profile names one)"
		}

		details.AppendRows([]table.Row{
			{"Private", private},
			{"Site URL in Profiles", fromProfiles},
			{"Server", server},
		})

		return nil
	}, space.String()); err != nil {
		return err
	}

	if !recorded {
		details.AppendRow(table.Row{"Recorded", "no: the node has no Profile, Ref, or Comment of this space"})
	}

	profiles, err := loadSpaceProfiles(conn, space)
	if err != nil {
		return err
	}

	if len(profiles) > 0 {
		latest := profiles[0]
		details.AppendRows([]table.Row{
			{"Latest Profile", fmt.Sprintf("%s at %s", shortCID(latest.cid), latest.ts)},
			{"Name", orDash(latest.name)},
		})

		// An alias Profile redirects the identity to another key and carries nothing else. It's shown as stored.
		if latest.alias != "-" {
			details.AppendRow(table.Row{"Alias", latest.alias})
		}
	}

	stashed, err := stashedSignedBy(conn, space)
	if err != nil {
		return err
	}

	details.AppendRow(table.Row{"Evidence", fmt.Sprintf("only the blobs this node holds; %d blobs signed by the space wait in the stash (seedx blobs stashed)", len(stashed))})

	known, err := spaceKnown(conn, space)
	if err != nil {
		return err
	}

	if !known {
		details.AppendRow(table.Row{"Areas", "none yet: the node treats the space as public until it learns otherwise"})
	}

	details.Render()

	if !known {
		return nil
	}

	areas := newTable(out, "Area", "Readers", "Open", "Placed", "Live", "Sync indexes")
	areas.SetTitle("Areas")

	members := newTable(out, "Member", "Power", "Private member")
	members.SetTitle("Members")

	agents := newTable(out, "Agent", "Power")
	agents.SetTitle("Agents acting for the space key")

	if err := withKeyline(conn, func(tx keylinesqlite.Tx) error {
		for _, kind := range areaKinds {
			a := blob.Area{Space: space, Kind: kind}

			readers, err := tx.StoredEdges(context.Background(), a.Node())
			if err != nil {
				return err
			}

			open, err := blob.CanReadInDB(conn, a)
			if err != nil {
				return err
			}

			row := table.Row{kind, describeEdges(readers), yesNo(open), 0, 0, 0}

			if err := sqlitex.Exec(conn, qInspectArea(), func(stmt *sqlite.Stmt) error {
				row[3], row[4], row[5] = stmt.ColumnInt64(0), stmt.ColumnInt64(1), stmt.ColumnInt64(2)
				return nil
			}, string(a.Node())); err != nil {
				return err
			}

			areas.AppendRow(row)
		}

		edges, err := tx.StoredEdges(context.Background(), blob.SpaceNode(space))
		if err != nil {
			return err
		}

		for _, n := range sortedNodes(edges) {
			member := "-"

			if p, ok := strings.CutPrefix(string(n), "key:"); ok {
				key, err := core.DecodePrincipal(p)
				if err != nil {
					return err
				}

				ok, err := blob.IsPrivateMemberInDB(conn, space, key)
				if err != nil {
					return err
				}

				member = yesNo(ok)
			}

			members.AppendRow(table.Row{describeNode(string(n)), edges[n], member})
		}

		// An account delegates to other accounts and to its own signing key.
		keyEdges, err := tx.StoredEdges(context.Background(), blob.AccountNode(space))
		if err != nil {
			return err
		}

		for _, n := range sortedNodes(keyEdges) {
			if n == blob.KeyNode(space) {
				continue
			}

			agents.AppendRow(table.Row{describeNode(string(n)), keyEdges[n]})
		}

		return nil
	}); err != nil {
		return err
	}

	areas.Render()

	if members.Length() > 0 {
		members.Render()
	}

	if agents.Length() > 0 {
		agents.Render()
	}

	return nil
}

var qSpaceKnown = dqb.Str(`
	SELECT EXISTS (SELECT 1 FROM areas WHERE space = (SELECT id FROM public_keys WHERE principal = ?))
`)

// spaceKnown reports whether the node has any area of the space, which records who reads all three.
func spaceKnown(conn *sqlite.Conn, space core.Principal) (bool, error) {
	n, err := sqlitex.QueryOne[int](conn, qSpaceKnown(), []byte(space))
	return n != 0, err
}

// stashedSignedBy returns the stashed blobs the key signed.
func stashedSignedBy(conn *sqlite.Conn, key core.Principal) ([]stashedBlob, error) {
	all, err := loadStashed(conn, "", 0)
	if err != nil {
		return nil, err
	}

	return slices.DeleteFunc(all, func(sb stashedBlob) bool { return sb.signer != key.String() }), nil
}

// describeEdges lists the audiences of a node's edges with the power each has, such as "anyone read".
func describeEdges(edges map[keyline.Node]keyline.Power) string {
	parts := make([]string, 0, len(edges))
	for _, n := range sortedNodes(edges) {
		parts = append(parts, describeNode(string(n))+" "+edges[n].String())
	}

	return orDash(strings.Join(parts, ", "))
}

func sortedNodes(edges map[keyline.Node]keyline.Power) []keyline.Node {
	nodes := make([]keyline.Node, 0, len(edges))
	for n := range edges {
		nodes = append(nodes, n)
	}

	slices.Sort(nodes)

	return nodes
}

// spaceProfile is a Profile a space signed.
type spaceProfile struct {
	cid, ts, name, description, icon, siteURL, alias string
	private                                          bool
}

func loadSpaceProfiles(conn *sqlite.Conn, space core.Principal) ([]spaceProfile, error) {
	var out []spaceProfile

	err := sqlitex.Exec(conn, qInspectSpaceProfiles(), func(stmt *sqlite.Stmt) error {
		out = append(out, spaceProfile{
			cid:         columnCID(stmt, 0, 1),
			ts:          formatUnixMilli(stmt, 2),
			name:        stmt.ColumnText(3),
			description: stmt.ColumnText(4),
			icon:        stmt.ColumnText(5),
			private:     stmt.ColumnText(6) == "true",
			siteURL:     stmt.ColumnText(7),
			alias:       columnPrincipal(stmt, 8),
		})

		return nil
	}, []byte(space))

	return out, err
}

// inspectSpaceProfiles lists every Profile of a space, newest first, marking the latest, and the Profiles signed by
// the space that wait in the stash.
func inspectSpaceProfiles(conn *sqlite.Conn, out io.Writer, space core.Principal) error {
	profiles, err := loadSpaceProfiles(conn, space)
	if err != nil {
		return err
	}

	t := newTable(out, "Timestamp", "CID", "Name", "Description", "Icon", "Private", "Site URL", "Alias", "Latest")
	t.SetTitle("Profiles")

	for i, p := range profiles {
		alias := "-"
		if p.alias != "-" {
			alias = shortPrincipal(p.alias)
		}

		t.AppendRow(table.Row{
			p.ts, shortCID(p.cid), orDash(p.name), orDash(truncate(p.description, 40)), orDash(p.icon),
			yesNo(p.private), orDash(p.siteURL), alias, yesNo(i == 0),
		})
	}

	t.Render()

	stashed, err := stashedSignedBy(conn, space)
	if err != nil {
		return err
	}

	pending := newTable(out, "CID", "Reason", "Waits for", "Details")
	pending.SetTitle("Profiles in the stash")

	for _, sb := range stashed {
		if sb.typ != string(blob.TypeProfile) {
			continue
		}

		waits := make([]string, len(sb.waits))
		for i, w := range sb.waits {
			waits[i] = describeWait(w)
		}

		pending.AppendRow(table.Row{shortCID(sb.cid.String()), sb.reason, orDash(strings.Join(waits, ", ")), orDash(sb.detail)})
	}

	if pending.Length() > 0 {
		pending.Render()
	}

	return nil
}

func truncate(s string, n int) string {
	if len([]rune(s)) <= n {
		return s
	}

	return string([]rune(s)[:n-1]) + "…"
}

// principalNode parses who an access question is about: an account or a unique prefix of one, anyone, or a server
// as domain:<host>.
func principalNode(conn *sqlite.Conn, arg string) (keyline.Node, error) {
	switch {
	case arg == string(blob.AnyoneNode()):
		return blob.AnyoneNode(), nil
	case strings.HasPrefix(arg, "domain:"):
		return blob.DomainNode(strings.TrimPrefix(arg, "domain:")), nil
	}

	p, err := resolvePrincipal(conn, arg)
	if err != nil {
		return "", err
	}

	return blob.KeyNode(p), nil
}

// hop is one evaluated Keyline edge on a path.
type hop struct {
	subject, audience keyline.Node
	power             keyline.Power
}

// widestPath finds the path of stored edges from subject to audience whose weakest edge is strongest, which is the
// power the path conveys. It returns nil when no path reaches the audience.
func widestPath(ctx context.Context, tx keylinesqlite.Tx, subject, audience keyline.Node) ([]hop, error) {
	best := map[keyline.Node]keyline.Power{subject: keyline.Admin}
	via := map[keyline.Node]hop{}
	queue := []keyline.Node{subject}

	for len(queue) > 0 {
		n := queue[0]
		queue = queue[1:]

		edges, err := tx.StoredEdges(ctx, n)
		if err != nil {
			return nil, err
		}

		for _, next := range sortedNodes(edges) {
			p := min(best[n], edges[next])
			if p <= best[next] {
				continue
			}

			best[next] = p
			via[next] = hop{subject: n, audience: next, power: edges[next]}
			queue = append(queue, next)
		}
	}

	if _, ok := via[audience]; !ok {
		return nil, nil
	}

	var path []hop

	for n := audience; n != subject; n = via[n].subject {
		path = append(path, via[n])
	}

	slices.Reverse(path)

	return path, nil
}

// inspectSpaceAccess explains whether who reads each area of a space, and through which delegations.
func inspectSpaceAccess(conn *sqlite.Conn, out io.Writer, space core.Principal, who keyline.Node) error {
	known, err := spaceKnown(conn, space)
	if err != nil {
		return err
	}

	t := newTable(out, "Area", "Reads", "Power", "Because")
	t.SetTitle(fmt.Sprintf("Access of %s to %s", describeNode(string(who)), shortPrincipal(space.String())))

	delegations := newTable(out, "Edge", "Delegation", "Source")
	delegations.SetTitle("Delegations behind the edges")

	var principals []keyline.Node

	if who != blob.AnyoneNode() {
		principals = append(principals, who)
	}

	seen := map[hop]bool{}

	if err := withKeyline(conn, func(tx keylinesqlite.Tx) error {
		ctx := context.Background()

		for _, kind := range areaKinds {
			a := blob.Area{Space: space, Kind: kind}

			reads, err := blob.CanReadInDB(conn, a, principals...)
			if err != nil {
				return err
			}

			if !known {
				t.AppendRow(table.Row{kind, yesNo(reads), "-", "the node knows no area of this space, so it treats it as public"})
				continue
			}

			power, err := keyline.EffectivePower(ctx, tx, a.Node(), who)
			if err != nil {
				return err
			}

			because := "no delegation reaches it"

			path, err := widestPath(ctx, tx, a.Node(), who)
			if err != nil {
				return err
			}

			if len(path) > 0 {
				because = describePath(path)
			}

			// Everyone reads an open area, whoever asks.
			if who != blob.AnyoneNode() && reads && power < keyline.Read {
				because = "everyone reads it"
			}

			t.AppendRow(table.Row{kind, yesNo(reads), power, because})

			for _, h := range path {
				if seen[h] {
					continue
				}

				seen[h] = true

				for d, err := range tx.DelegationsTo(ctx, h.subject, h.audience) {
					if err != nil {
						return err
					}

					source := "implied by how nodes are named"

					if !d.Implied() {
						cids, err := blobCIDs(conn, []int64{d.BlobID})
						if err != nil {
							return err
						}

						source = "blob " + shortCID(cids[d.BlobID])
					}

					// A delegation conveys less than it grants when its issuer lacks the power, or when it's revoked.
					conveyed, err := keyline.Conveyed(ctx, tx, d.ID)
					if err != nil {
						return err
					}

					power := conveyed.String()
					if conveyed != d.Power {
						power = fmt.Sprintf("%s (grants %s)", conveyed, d.Power)
					}

					delegations.AppendRow(table.Row{
						describeNode(string(h.subject)) + " → " + describeNode(string(h.audience)),
						describeNode(string(d.ID)) + " " + power,
						source,
					})
				}
			}
		}

		return nil
	}); err != nil {
		return err
	}

	t.Render()

	if delegations.Length() > 0 {
		delegations.Render()
	}

	if p, ok := strings.CutPrefix(string(who), "key:"); ok {
		key, err := core.DecodePrincipal(p)
		if err != nil {
			return err
		}

		member, err := blob.IsPrivateMemberInDB(conn, space, key)
		if err != nil {
			return err
		}

		why := "no: it's neither the space's key nor named by a writer Capability for the whole space"
		if member {
			why = "yes: it may write to the private area"
		}

		fmt.Fprintf(out, "Private member: %s\n", why)
	}

	return nil
}

// describePath renders a path of edges as subject → audience (power) → ...
func describePath(path []hop) string {
	parts := []string{describeNode(string(path[0].subject))}
	for _, h := range path {
		parts = append(parts, fmt.Sprintf("%s (%s)", describeNode(string(h.audience)), h.power))
	}

	return strings.Join(parts, " → ")
}
