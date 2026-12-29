package main

import (
	"io"

	"seed/backend/config"
	"seed/backend/core"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/jedib0t/go-pretty/v6/table"
	"github.com/urfave/cli/v3"
)

// newCapsCmd creates the caps command group, which inspects capabilities.
func newCapsCmd(cfg *config.Config) *cli.Command {
	var account string

	return newInspectGroup(cfg, "caps", "Inspect capabilities (read-only)",
		inspectCmd{
			name: "ls", help: "List capabilities and invite grants, newest first",
			flags: []cli.Flag{
				&cli.StringFlag{Name: "account", Usage: "Only list capabilities signed by, delegated to, or about the space of this account, or a unique prefix of it", Destination: &account},
			},
			run: func(conn *sqlite.Conn, out, _ io.Writer, args []string) error {
				if err := noArgs("caps ls", args); err != nil {
					return err
				}

				acc, err := parseAccountFlag(conn, account)
				if err != nil {
					return err
				}

				return inspectCapabilities(conn, out, acc)
			},
		},
	)
}

var qInspectCapabilities = dqb.Str(`
	SELECT b.multihash, b.codec, sb.ts, iss.principal, del.principal, sb.extra_attrs->>'role' || IIF(sb.type = 'InviteGrant', ' (invite link)', ''), r.iri
	FROM structural_blobs sb
	JOIN blobs b ON b.id = sb.id
	LEFT JOIN public_keys iss ON iss.id = sb.author
	LEFT JOIN public_keys del ON del.id = sb.extra_attrs->>'del'
	LEFT JOIN resources r ON r.id = sb.resource
	WHERE sb.type IN ('Capability', 'InviteGrant')
	AND (?1 IS NULL OR iss.principal = ?1 OR del.principal = ?1 OR r.iri = ?2 OR r.iri LIKE ?2 || '/%')
	ORDER BY sb.ts DESC
`)

func inspectCapabilities(conn *sqlite.Conn, out io.Writer, account core.Principal) error {
	// An InviteGrant is signed by the account that took the invite, or by a
	// key acting for it, so the column is the signer, which for a Capability
	// is its issuer.
	t := newTable(out, "CID", "Timestamp", "Role", "Signer", "Delegate", "Resource")

	if err := sqlitex.Exec(conn, qInspectCapabilities(), func(stmt *sqlite.Stmt) error {
		t.AppendRow(table.Row{
			shortCID(columnCID(stmt, 0, 1)), formatUnixMilli(stmt, 2), orDash(stmt.ColumnText(5)),
			shortPrincipal(columnPrincipal(stmt, 3)), shortPrincipal(columnPrincipal(stmt, 4)), orDash(stmt.ColumnText(6)),
		})

		return nil
	}, principalArg(account), spaceIRI(account)); err != nil {
		return err
	}

	t.Render()

	return nil
}

// spaceIRI is the IRI of the home document of an account, or the empty string when there is none.
func spaceIRI(p core.Principal) string {
	if p == nil {
		return ""
	}

	return "hm://" + p.String()
}
