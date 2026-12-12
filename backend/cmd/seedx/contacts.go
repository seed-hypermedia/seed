package main

import (
	"flag"
	"io"

	"seed/backend/config"
	"seed/backend/core"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/jedib0t/go-pretty/v6/table"
	"github.com/urfave/cli/v3"
)

// newContactsCmd creates the contacts command group.
func newContactsCmd(cfg *config.Config) *cli.Command {
	lsFlags := flag.NewFlagSet("ls", flag.ContinueOnError)
	account := lsFlags.String("account", "", "Only list contacts owned by, or about, this account, or a unique prefix of it")

	return newInspectGroup(cfg, "contacts", "Inspect contacts (read-only)",
		inspectCmd{
			name: "ls", help: "List the live version of each contact", flags: lsFlags,
			run: func(conn *sqlite.Conn, out io.Writer, args []string) error {
				if err := noArgs("contacts ls", args); err != nil {
					return err
				}

				acc, err := parseAccountFlag(conn, *account)
				if err != nil {
					return err
				}

				return inspectContacts(conn, out, acc)
			},
		},
	)
}

// qInspectContacts picks the live version of each contact like the snapshot lookups do:
// the newest blob of each authority and TSID, unless it's a tombstone.
var qInspectContacts = dqb.Str(`
	WITH latest AS (
		SELECT sb.id, sb.ts, sb.extra_attrs,
			COALESCE(sb.extra_attrs->>'account', sb.author) AS account,
			ROW_NUMBER() OVER (
				PARTITION BY sb.extra_attrs->>'tsid', COALESCE(sb.extra_attrs->>'account', sb.author)
				ORDER BY sb.ts DESC, b.multihash DESC
			) AS rn
		FROM structural_blobs sb
		JOIN blobs b ON b.id = sb.id
		WHERE sb.type = 'Contact'
	)
	SELECT b.multihash, b.codec, l.ts, acc.principal, subj.principal, l.extra_attrs->>'name', json(l.extra_attrs->'subscribe')
	FROM latest l
	JOIN blobs b ON b.id = l.id
	LEFT JOIN public_keys acc ON acc.id = l.account
	LEFT JOIN public_keys subj ON subj.id = l.extra_attrs->>'subject'
	WHERE l.rn = 1
	AND l.extra_attrs->>'deleted' IS NULL
	AND (?1 IS NULL OR acc.principal = ?1 OR subj.principal = ?1)
	ORDER BY acc.principal, l.extra_attrs->>'name'
`)

func inspectContacts(conn *sqlite.Conn, out io.Writer, account core.Principal) error {
	t := newTable(out, "CID", "Timestamp", "Account", "Subject", "Name", "Subscribe")

	if err := sqlitex.Exec(conn, qInspectContacts(), func(stmt *sqlite.Stmt) error {
		t.AppendRow(table.Row{
			shortCID(columnCID(stmt, 0, 1)), formatUnixMilli(stmt, 2), shortPrincipal(columnPrincipal(stmt, 3)), shortPrincipal(columnPrincipal(stmt, 4)),
			stmt.ColumnText(5), orDash(stmt.ColumnText(6)),
		})

		return nil
	}, principalArg(account)); err != nil {
		return err
	}

	t.Render()

	return nil
}
