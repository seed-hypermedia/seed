package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"seed/backend/config"
	"seed/backend/core"
	"seed/backend/storage"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/ipfs/go-cid"
	"github.com/jedib0t/go-pretty/v6/table"
	"github.com/urfave/cli/v3"
)

const inspectLongHelp = `Read-only commands for debugging and administration. They read the SQLite database of the data directory directly, through a read-only connection, so they work while the daemon is running.

They refuse to run unless the schema version of the data directory is the one this build expects.`

// inspectCmd is a read-only subcommand of a command group, such as "ls" in "blobs ls".
type inspectCmd struct {
	name string
	// argsUsage names the positional arguments in help, if any.
	argsUsage string
	help      string
	flags     []cli.Flag
	// run writes its result to stdout, and anything else to stderr.
	run func(conn *sqlite.Conn, stdout, stderr io.Writer, args []string) error
}

// newInspectGroup creates a command group, such as "blobs", whose subcommands run on a read-only connection
// to the database of the data directory. They read the data directory from cfg once the flags are parsed.
// Without a subcommand, the group prints its help.
func newInspectGroup(cfg *config.Config, name, help string, cmds ...inspectCmd) *cli.Command {
	group := &cli.Command{
		Name:         name,
		Usage:        help,
		Description:  inspectLongHelp,
		OnUsageError: usageError,
		Flags: []cli.Flag{
			&cli.BoolFlag{Name: "no-trunc", Usage: "Print full CIDs and account IDs instead of abbreviating them", Destination: &noTrunc},
		},
	}

	for _, c := range cmds {
		group.Commands = append(group.Commands, &cli.Command{
			Name:         c.name,
			Usage:        c.help,
			ArgsUsage:    c.argsUsage,
			Description:  inspectLongHelp,
			OnUsageError: usageError,
			Flags:        c.flags,
			Action: func(ctx context.Context, cmd *cli.Command) error {
				pool, err := openInspectDB(cfg.Base)
				if err != nil {
					return err
				}
				defer pool.Close()

				// The connection is interrupted when ctx is canceled, which stops a running query.
				conn, release, err := pool.ReadConn(ctx)
				if err != nil {
					return err
				}
				defer release()

				err = c.run(conn, cmd.Root().Writer, cmd.Root().ErrWriter, cmd.Args().Slice())

				if ctx.Err() != nil {
					// An interrupted query fails with SQLITE_INTERRUPT. Report the cancellation instead,
					// which main treats as a clean exit.
					return ctx.Err()
				}

				return err
			},
		})
	}

	return group
}

func noArgs(cmd string, args []string) error {
	if len(args) > 0 {
		return fmt.Errorf("%s: unexpected arguments %q", cmd, args)
	}

	return nil
}

// parseAccountFlag resolves an optional account flag, which can be a unique prefix of a known account.
// The empty string means no filter, returned as nil.
func parseAccountFlag(conn *sqlite.Conn, s string) (core.Principal, error) {
	if s == "" {
		return nil, nil
	}

	p, err := resolvePrincipal(conn, s)
	if err != nil {
		return nil, fmt.Errorf("invalid --account %q: %w", s, err)
	}

	return p, nil
}

// openInspectDB opens the database of the data directory read-only,
// after checking that its schema version is the one this build expects.
func openInspectDB(base config.Base) (*sqlitex.Pool, error) {
	if err := base.ExpandDataDir(); err != nil {
		return nil, err
	}

	status, err := storage.CheckMigrations(base.DataDir)
	if err != nil {
		return nil, err
	}

	switch {
	case status.CurrentVersion == "":
		return nil, fmt.Errorf("data directory %q is not initialized", base.DataDir)
	case status.CurrentVersion != status.DesiredVersion:
		return nil, fmt.Errorf("data directory %q has schema version %s, but this build expects %s: run the matching version of seedx",
			base.DataDir, status.CurrentVersion, status.DesiredVersion)
	}

	dbPath, err := filepath.Abs(storage.SQLitePath(base.DataDir))
	if err != nil {
		return nil, err
	}

	if _, err := os.Stat(dbPath); err != nil {
		return nil, fmt.Errorf("no database in data directory %q: %w", base.DataDir, err)
	}

	// A read-only pool of size 1 is a single read-only connection.
	pool, err := storage.OpenSQLite("file:"+dbPath, sqlite.SQLITE_OPEN_READONLY|sqlite.SQLITE_OPEN_URI|sqlite.SQLITE_OPEN_NOMUTEX, 1)
	if err != nil {
		return nil, fmt.Errorf("failed to open database: %w", err)
	}

	return pool, nil
}

// columnsStyle renders plain aligned columns without a grid, like the docker CLI:
// columns three spaces apart, upper-case headers, and no borders or separators.
var columnsStyle = func() table.Style {
	s := table.StyleDefault
	s.Name = "Columns"
	s.Box.PaddingLeft = ""
	s.Box.PaddingRight = "   "
	s.Options = table.Options{}

	return s
}()

// trimWriter drops the padding go-pretty leaves after the last column of every line.
// go-pretty writes a whole rendered table in one Write call.
type trimWriter struct{ w io.Writer }

func (t trimWriter) Write(p []byte) (int, error) {
	lines := bytes.Split(p, []byte("\n"))
	for i, l := range lines {
		lines[i] = bytes.TrimRight(l, " ")
	}

	if _, err := t.w.Write(bytes.Join(lines, []byte("\n"))); err != nil {
		return 0, err
	}

	return len(p), nil
}

// newTable creates a table that renders to out. Without a header it's a key-value table.
func newTable(out io.Writer, header ...any) table.Writer {
	t := table.NewWriter()
	t.SetOutputMirror(trimWriter{out})
	t.SetStyle(columnsStyle)

	if len(header) > 0 {
		t.AppendHeader(header)
	}

	return t
}

// sqlLimit turns a --limit flag into a LIMIT value, where 0 or less means no limit.
func sqlLimit(n int) int {
	if n <= 0 {
		return -1
	}

	return n
}

// principalArg binds a principal as a BLOB, or as NULL when there is none.
func principalArg(p core.Principal) any {
	if p == nil {
		return nil
	}

	return []byte(p)
}

func columnCID(stmt *sqlite.Stmt, hashCol, codecCol int) string {
	if stmt.ColumnType(hashCol) == sqlite.SQLITE_NULL {
		return "-"
	}

	return cid.NewCidV1(uint64(stmt.ColumnInt64(codecCol)), stmt.ColumnBytes(hashCol)).String() //nolint:gosec // Codecs are stored from uint64.
}

func columnPrincipal(stmt *sqlite.Stmt, col int) string {
	if stmt.ColumnType(col) == sqlite.SQLITE_NULL {
		return "-"
	}

	return core.Principal(stmt.ColumnBytes(col)).String()
}

const timeLayout = time.RFC3339

func formatUnix(stmt *sqlite.Stmt, col int) string {
	if stmt.ColumnType(col) == sqlite.SQLITE_NULL {
		return "-"
	}

	return time.Unix(stmt.ColumnInt64(col), 0).UTC().Format(timeLayout)
}

func formatUnixMilli(stmt *sqlite.Stmt, col int) string {
	if stmt.ColumnType(col) == sqlite.SQLITE_NULL {
		return "-"
	}

	return time.UnixMilli(stmt.ColumnInt64(col)).UTC().Format(timeLayout)
}

// formatMilliOrDash formats Unix milliseconds, where 0 means never.
func formatMilliOrDash(ms int64) string {
	if ms == 0 {
		return "-"
	}

	return time.UnixMilli(ms).UTC().Format(timeLayout)
}

func fileSize(path string) string {
	fi, err := os.Stat(path)
	if err != nil {
		return "-"
	}

	return fmt.Sprintf("%.1f MiB", float64(fi.Size())/(1<<20))
}

func yesNo(b bool) string {
	if b {
		return "yes"
	}

	return "no"
}

func orDash(s string) string {
	if s == "" {
		return "-"
	}

	return s
}
