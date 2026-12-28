package main

import (
	"fmt"
	"io"

	"seed/backend/config"
	"seed/backend/storage"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/jedib0t/go-pretty/v6/table"
	"github.com/urfave/cli/v3"
)

// newDBCmd creates the db command group, which works on the database as a whole: it inspects and reindexes it.
func newDBCmd(cfg *config.Config) *cli.Command {
	group := newInspectGroup(cfg, "db", "Inspect or reindex the database of the data directory",
		inspectCmd{
			name: "info", help: "Show the schema version and a summary of what the database holds",
			run: func(conn *sqlite.Conn, out, _ io.Writer, args []string) error {
				if err := noArgs("db info", args); err != nil {
					return err
				}

				return inspectInfo(conn, out, cfg.Base.DataDir)
			},
		},
	)

	// Only info is read-only: reindex rewrites the index.
	group.Description = "info reads the database through a read-only connection, so it works while the daemon is running. reindex rewrites the index, so the daemon must be stopped."
	group.Commands = append(group.Commands, newReindexCmd(cfg))

	return group
}

var qInspectCounts = dqb.Str(`
	SELECT
		(SELECT count(*) FROM blobs),
		(SELECT count(*) FROM blobs WHERE size < 0),
		(SELECT count(DISTINCT id) FROM stashed_blobs),
		(SELECT count(*) FROM public_keys),
		(SELECT count(*) FROM spaces),
		(SELECT count(*) FROM resources),
		(SELECT count(*) FROM subscriptions),
		(SELECT count(*) FROM peers),
		(SELECT value FROM kv WHERE key = 'last_reindex_time')
`)

// qInspectDocumentCounts counts documents by the state of their latest generation.
var qInspectDocumentCounts = dqb.Str(`
	WITH latest AS (
		SELECT MAX(generation), is_deleted FROM document_generations GROUP BY resource
	)
	SELECT
		(SELECT count(*) FROM latest WHERE NOT is_deleted),
		(SELECT count(*) FROM latest WHERE is_deleted)
`)

var qInspectTypeCounts = dqb.Str(`
	SELECT type, count(*) FROM structural_blobs GROUP BY type ORDER BY type
`)

// countWithHint names the command that lists what a count counts, when there's anything to list.
func countWithHint(n int64, cmd string) string {
	if n == 0 {
		return "0"
	}

	return fmt.Sprintf("%d (%s)", n, cmd)
}

func inspectInfo(conn *sqlite.Conn, out io.Writer, dataDir string) error {
	status, err := storage.CheckMigrations(dataDir)
	if err != nil {
		return err
	}

	dbPath := storage.SQLitePath(dataDir)

	t := newTable(out)
	t.SetTitle("Database")
	t.AppendRows([]table.Row{
		{"Data directory", dataDir},
		{"Schema version", status.CurrentVersion},
		{"Database size", fileSize(dbPath)},
		{"WAL size", fileSize(dbPath + "-wal")},
	})

	if err := sqlitex.Exec(conn, qInspectCounts(), func(stmt *sqlite.Stmt) error {
		t.AppendRows([]table.Row{
			{"Last reindex", orDash(stmt.ColumnText(8))},
			{"Blobs", stmt.ColumnInt64(0)},
			{"Blobs without data", countWithHint(stmt.ColumnInt64(1), "seedx blobs missing")},
			{"Stashed blobs", countWithHint(stmt.ColumnInt64(2), "seedx blobs stashed")},
			{"Public keys", stmt.ColumnInt64(3)},
			{"Spaces", stmt.ColumnInt64(4)},
			{"Resources", stmt.ColumnInt64(5)},
			{"Subscriptions", stmt.ColumnInt64(6)},
			{"Peers", stmt.ColumnInt64(7)},
		})

		return nil
	}); err != nil {
		return err
	}

	if err := sqlitex.Exec(conn, qInspectDocumentCounts(), func(stmt *sqlite.Stmt) error {
		t.AppendRows([]table.Row{
			{"Documents", stmt.ColumnInt64(0)},
			{"Deleted documents", stmt.ColumnInt64(1)},
		})

		return nil
	}); err != nil {
		return err
	}

	t.Render()

	types := newTable(out, "Structural blob type", "Count")

	if err := sqlitex.Exec(conn, qInspectTypeCounts(), func(stmt *sqlite.Stmt) error {
		types.AppendRow(table.Row{stmt.ColumnText(0), stmt.ColumnInt64(1)})
		return nil
	}); err != nil {
		return err
	}

	types.Render()

	return nil
}
