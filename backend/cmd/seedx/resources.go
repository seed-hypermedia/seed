package main

import (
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
	var (
		prefix string
		limit  int
	)

	return newInspectGroup(cfg, "resources", "Inspect resources (read-only)",
		inspectCmd{
			name: "ls", help: "List resources by IRI",
			flags: []cli.Flag{
				&cli.StringFlag{Name: "prefix", Usage: "Only list resources whose IRI starts with this prefix, such as hm://<account>", Destination: &prefix},
				&cli.IntFlag{Name: "limit", Usage: "Maximum number of resources to list, 0 for all", Value: 100, Destination: &limit},
			},
			run: func(conn *sqlite.Conn, out, _ io.Writer, args []string) error {
				if err := noArgs("resources ls", args); err != nil {
					return err
				}

				return inspectResources(conn, out, prefix, limit)
			},
		},
		inspectCmd{
			name: "info", argsUsage: "IRI",
			help: "Show a resource, the generations of its document with their heads, and every Ref that moved them. IRI is hm://<account>/path",
			run: func(conn *sqlite.Conn, out, _ io.Writer, args []string) error {
				iri, err := iriArg("resources info", args)
				if err != nil {
					return err
				}

				return inspectResourceInfo(conn, out, iri)
			},
		},
		inspectCmd{
			name: "changes", argsUsage: "IRI",
			help: "List the changes each generation of a document applied, oldest first, marking its heads",
			run: func(conn *sqlite.Conn, out, _ io.Writer, args []string) error {
				iri, err := iriArg("resources changes", args)
				if err != nil {
					return err
				}

				return inspectResourceChanges(conn, out, iri)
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
