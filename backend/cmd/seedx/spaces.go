package main

import (
	"fmt"
	"io"

	"seed/backend/config"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/jedib0t/go-pretty/v6/table"
	"github.com/urfave/cli/v3"
)

// newSpacesCmd creates the spaces command group.
func newSpacesCmd(cfg *config.Config) *cli.Command {
	var limit int

	return newInspectGroup(cfg, "spaces", "Inspect spaces (read-only)",
		inspectCmd{
			name: "ls", help: "List spaces with their document, comment, and capability counts, most recently active first",
			flags: []cli.Flag{
				&cli.IntFlag{Name: "limit", Usage: "Maximum number of spaces to list, 0 for all", Value: 100, Destination: &limit},
			},
			run: func(conn *sqlite.Conn, out, _ io.Writer, args []string) error {
				if err := noArgs("spaces ls", args); err != nil {
					return err
				}

				return inspectSpaces(conn, out, limit)
			},
		},
		inspectCmd{
			name: "info", argsUsage: "SPACE",
			help: "Show how the node understands a space: privacy, server, latest Profile, who reads each area, and its members. SPACE is an account or a unique prefix of one",
			run: func(conn *sqlite.Conn, out, _ io.Writer, args []string) error {
				if len(args) != 1 {
					return fmt.Errorf("spaces info: expected one SPACE argument, got %q", args)
				}

				space, err := spaceArg(conn, "spaces info", args[0])
				if err != nil {
					return err
				}

				return inspectSpaceInfo(conn, out, space)
			},
		},
		inspectCmd{
			name: "profiles", argsUsage: "SPACE",
			help: "List every Profile of a space, newest first, marking the latest, and its Profiles that wait in the stash",
			run: func(conn *sqlite.Conn, out, _ io.Writer, args []string) error {
				if len(args) != 1 {
					return fmt.Errorf("spaces profiles: expected one SPACE argument, got %q", args)
				}

				space, err := spaceArg(conn, "spaces profiles", args[0])
				if err != nil {
					return err
				}

				return inspectSpaceProfiles(conn, out, space)
			},
		},
		inspectCmd{
			name: "access", argsUsage: "SPACE WHO",
			help: "Explain whether WHO reads each area of a space, with the Keyline path and the delegations behind it. WHO is an account or a unique prefix of one, anyone, or domain:<host> for a server",
			run: func(conn *sqlite.Conn, out, _ io.Writer, args []string) error {
				if len(args) != 2 {
					return fmt.Errorf("spaces access: expected SPACE and WHO arguments, got %q", args)
				}

				space, err := spaceArg(conn, "spaces access", args[0])
				if err != nil {
					return err
				}

				who, err := principalNode(conn, args[1])
				if err != nil {
					return fmt.Errorf("spaces access: %w", err)
				}

				return inspectSpaceAccess(conn, out, space, who)
			},
		},
	)
}

// qInspectSpaces lists the spaces with their activity, newest first.
// Documents and capabilities are attributed to the space in the authority of their IRI, hm://<space>/<path>.
// A space is named by the newest Profile its owner signed, or else by the name of its home document.
var qInspectSpaces = dqb.Str(`
	WITH latest AS (
		SELECT dg.resource, MAX(dg.generation), dg.is_deleted
		FROM document_generations dg
		GROUP BY dg.resource
	), docs AS (
		SELECT
			substr(r.iri, 6, instr(substr(r.iri, 6) || '/', '/') - 1) AS space,
			count(*) FILTER (WHERE NOT l.is_deleted) AS live,
			count(*) FILTER (WHERE l.is_deleted) AS deleted
		FROM latest l
		JOIN resources r ON r.id = l.resource
		GROUP BY space
	), caps AS (
		SELECT substr(r.iri, 6, instr(substr(r.iri, 6) || '/', '/') - 1) AS space, count(*) AS n
		FROM structural_blobs sb
		JOIN resources r ON r.id = sb.resource
		WHERE sb.type IN ('Capability', 'InviteGrant')
		GROUP BY space
	)
	SELECT
		s.id,
		COALESCE(
			(
				SELECT sb.extra_attrs->>'name'
				FROM resources r
				CROSS JOIN structural_blobs sb INDEXED BY structural_blobs_by_resource ON sb.resource = r.id AND sb.type = 'Profile'
				WHERE r.iri = 'hm://' || s.id
				AND sb.author = r.owner
				AND sb.extra_attrs->>'name' IS NOT NULL
				ORDER BY sb.ts DESC, sb.id DESC
				LIMIT 1
			),
			(
				SELECT da.value
				FROM resources r
				JOIN document_attributes da ON da.resource = r.id
				WHERE r.iri = 'hm://' || s.id
				AND da.key = (SELECT id FROM document_attribute_keys WHERE key = 'name')
				AND da.kind = 's'
			)
		),
		COALESCE(docs.live, 0),
		COALESCE(docs.deleted, 0),
		s.comment_count,
		COALESCE(caps.n, 0),
		s.private,
		s.site_url,
		NULLIF(s.last_change_time, 0),
		NULLIF(s.last_comment_time, 0)
	FROM spaces s
	LEFT JOIN docs ON docs.space = s.id
	LEFT JOIN caps ON caps.space = s.id
	ORDER BY MAX(s.last_change_time, s.last_comment_time) DESC, s.id
	LIMIT ?
`)

func inspectSpaces(conn *sqlite.Conn, out io.Writer, limit int) error {
	t := newTable(out, "Space", "Name", "Docs", "Deleted", "Comments", "Caps", "Private", "Site URL", "Last change", "Last comment")

	if err := sqlitex.Exec(conn, qInspectSpaces(), func(stmt *sqlite.Stmt) error {
		t.AppendRow(table.Row{
			shortPrincipal(stmt.ColumnText(0)),
			orDash(stmt.ColumnText(1)),
			stmt.ColumnInt64(2),
			stmt.ColumnInt64(3),
			stmt.ColumnInt64(4),
			stmt.ColumnInt64(5),
			yesNo(stmt.ColumnInt64(6) != 0),
			orDash(stmt.ColumnText(7)),
			formatUnixMilli(stmt, 8),
			formatUnixMilli(stmt, 9),
		})

		return nil
	}, sqlLimit(limit)); err != nil {
		return err
	}

	t.Render()

	return nil
}
