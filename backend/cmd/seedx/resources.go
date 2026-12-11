package main

import (
	"flag"
	"io"

	"seed/backend/config"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/jedib0t/go-pretty/v6/table"
	"github.com/urfave/cli/v3"
)

// newResourcesCmd creates the resources command group.
func newResourcesCmd(cfg *config.Config) *cli.Command {
	lsFlags := flag.NewFlagSet("ls", flag.ContinueOnError)
	prefix := lsFlags.String("prefix", "", "Only list resources whose IRI starts with this prefix, such as hm://<account>")
	limit := lsFlags.Int("limit", 100, "Maximum number of resources to list, 0 for all")

	return newInspectGroup(cfg, "resources", "Inspect resources (read-only)",
		inspectCmd{
			name: "ls", help: "List resources by IRI", flags: lsFlags,
			run: func(conn *sqlite.Conn, out io.Writer, args []string) error {
				if err := noArgs("resources ls", args); err != nil {
					return err
				}

				return inspectResources(conn, out, *prefix, *limit)
			},
		},
	)
}

var qInspectResources = dqb.Str(`
	SELECT r.iri, pk.principal, r.create_time, g.multihash, g.codec
	FROM resources r
	LEFT JOIN public_keys pk ON pk.id = r.owner
	LEFT JOIN blobs g ON g.id = r.genesis_blob
	WHERE r.iri >= ?1 AND r.iri < ?2
	ORDER BY r.iri
	LIMIT ?3
`)

func inspectResources(conn *sqlite.Conn, out io.Writer, prefix string, limit int) error {
	t := newTable(out, "IRI", "Owner", "Created", "Genesis")

	// The range keeps the lookup on the unique index of the IRI. IRIs never contain U+10FFFF.
	if err := sqlitex.Exec(conn, qInspectResources(), func(stmt *sqlite.Stmt) error {
		t.AppendRow(table.Row{stmt.ColumnText(0), shortPrincipal(columnPrincipal(stmt, 1)), formatUnix(stmt, 2), shortCID(columnCID(stmt, 3, 4))})
		return nil
	}, prefix, prefix+"\U0010FFFF", sqlLimit(limit)); err != nil {
		return err
	}

	t.Render()

	return nil
}
