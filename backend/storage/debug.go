package storage

import (
	"fmt"
	"html/template"
	"os"
	"strings"
	"time"

	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
)

// sizedTables are the tables whose largest rowid the debug page shows, as a
// cheap stand-in for how many rows they have ever held: reading it is one
// seek to the end of the table, where counting rows would scan it. Tables
// declared WITHOUT ROWID have no such shortcut and are left out.
var sizedTables = []string{
	"blobs",
	"public_keys",
	"resources",
	"resource_links",
	"peers",
	"subscriptions",
	"fts_index",
	"embeddings_index",
	"rbsr_scope",
	"keyline_nodes",
}

// databaseState is what the "Database" section of /debug/sqlite shows.
type databaseState struct {
	Path string
	// DBBytes and WALBytes are the sizes of the files on disk.
	DBBytes  int64
	WALBytes int64
	// StartupWALBytes is the size of the WAL the previous run left behind,
	// which this run drained before serving.
	StartupWALBytes int64
	PageSize        int64
	PageCount       int64
	FreePages       int64
	Tables          []tableSize
	// Scopes and StaleScopes count the sync scopes and those among them
	// whose stored blob set is marked stale, which the daemon rebuilds from
	// scratch the next time each is used. HasScopes is false when the schema
	// has no such table.
	HasScopes   bool
	Scopes      int64
	StaleScopes int64
	// ScopeMarks is how often every scope was marked stale at once since the
	// daemon started, by reason.
	ScopeMarks []ScopeMark
	Checkpoint checkpointStats
	// Err is set when the state could only be read in part.
	Err string
}

type tableSize struct {
	Name     string
	MaxRowID int64
}

// state reads the database state. It runs its queries on the checkpointer's
// own connection, so it never takes a connection away from the pool.
func (c *walCheckpointer) state(path string, startupWALBytes int64) databaseState {
	st := databaseState{
		Path:            path,
		StartupWALBytes: startupWALBytes,
		PageSize:        c.pageSize,
		Checkpoint:      c.Stats(),
	}
	if fi, err := os.Stat(path); err == nil {
		st.DBBytes = fi.Size()
	}

	if fi, err := os.Stat(path + "-wal"); err == nil {
		st.WALBytes = fi.Size()
	}

	c.mu.Lock()
	defer c.mu.Unlock()

	if c.closed {
		st.Err = "database is closed"
		return st
	}

	one := func(query string) (int64, error) {
		var v int64

		err := sqlitex.ExecTransient(c.conn, query, func(stmt *sqlite.Stmt) error {
			v = stmt.ColumnInt64(0)
			return nil
		})
		return v, err
	}

	var err error

	if st.PageCount, err = one("PRAGMA page_count;"); err != nil {
		st.Err = err.Error()
		return st
	}

	if st.FreePages, err = one("PRAGMA freelist_count;"); err != nil {
		st.Err = err.Error()
		return st
	}

	for _, name := range sizedTables {
		// A table missing from an older or newer schema is not an error
		// worth reporting here; it is just not listed.
		n, err := one("SELECT MAX(rowid) FROM " + name + ";")
		if err != nil {
			continue
		}

		st.Tables = append(st.Tables, tableSize{Name: name, MaxRowID: n})
	}

	// Two counts over a table of a few thousand rows.
	if n, err := one("SELECT COUNT(*) FROM rbsr_scope;"); err == nil {
		st.HasScopes = true
		st.Scopes = n
		st.StaleScopes, _ = one("SELECT COUNT(*) FROM rbsr_scope WHERE materialized = 0;")
		st.ScopeMarks = staleScopeMarks.list()
	}

	return st
}

// status is the database state as one line, for the timeline of a
// performance debug capture.
func (st databaseState) status() string {
	var b strings.Builder

	fmt.Fprintf(&b, "wal %.1f MiB, checkpoint behind %d", float64(st.WALBytes)/(1<<20), st.Checkpoint.BehindStreak)

	if st.HasScopes {
		fmt.Fprintf(&b, ", sync scopes %d of which stale %d", st.Scopes, st.StaleScopes)

		var times int64

		for _, mark := range st.ScopeMarks {
			times += mark.Times
		}

		fmt.Fprintf(&b, ", all marked stale %d times", times)
	}

	if st.Err != "" {
		fmt.Fprintf(&b, ", incomplete: %s", st.Err)
	}

	return b.String()
}

var databaseSectionTpl = template.Must(template.New("database").Funcs(template.FuncMap{
	"bytes": func(n int64) string {
		switch {
		case n >= 1<<30:
			return fmt.Sprintf("%.2f GiB", float64(n)/(1<<30))
		case n >= 1<<20:
			return fmt.Sprintf("%.1f MiB", float64(n)/(1<<20))
		default:
			return fmt.Sprintf("%d B", n)
		}
	},
	"ago": func(t time.Time) string {
		if t.IsZero() {
			return "never"
		}

		return time.Since(t).Truncate(time.Millisecond).String() + " ago"
	},
	"mul":   func(a int, b int64) int64 { return int64(a) * b },
	"mul64": func(a, b int64) int64 { return a * b },
}).Parse(`
<div class="subtitle">The files behind the database and the state of the write-ahead log (WAL). Every commit appends pages to the WAL, and a background checkpointer copies them into the main file once a second. The WAL can only start over when every page in it has been copied, which a reader that is still looking at an older state prevents. A WAL that keeps growing makes every read slower, because each page has to be looked up in it first. <code>{{.Path}}</code></div>
{{if .Err}}<div class="subtitle" style="color:#c00">Incomplete: {{.Err}}</div>{{end}}
<table>
<thead><tr><th class="num">database file</th><th class="num">WAL file</th><th class="num">WAL left by previous run</th><th class="num">pages</th><th class="num">free pages</th><th class="num">page size</th></tr></thead>
<tbody><tr><td class="num">{{bytes .DBBytes}}</td><td class="num">{{bytes .WALBytes}}</td><td class="num">{{bytes .StartupWALBytes}}</td><td class="num">{{.PageCount}}</td><td class="num">{{.FreePages}} ({{bytes (mul64 .FreePages .PageSize)}})</td><td class="num">{{.PageSize}}</td></tr></tbody>
</table>
{{with .Checkpoint}}
<table>
<thead><tr><th>last checkpoint</th><th class="num">took</th><th class="num">slowest</th><th class="num">busy</th><th class="num">WAL pages</th><th class="num">copied</th><th class="num">behind in a row</th><th class="num">longest run behind</th><th>WAL last fully copied</th><th class="num">largest WAL</th><th class="num">passes</th><th class="num">failed</th><th class="num">truncates</th><th class="num">failed</th></tr></thead>
<tbody><tr><td>{{ago .LastAt}}</td><td class="num">{{.LastTook}}</td><td class="num">{{.SlowestTook}}</td><td class="num{{if .Busy}} warn{{end}}">{{if .Busy}}yes{{else}}no{{end}}</td><td class="num">{{.WALFrames}}</td><td class="num">{{.Checkpointed}}</td><td class="num{{if .BehindStreak}} note{{end}}">{{.BehindStreak}}</td><td class="num">{{.LongestBehindStreak}}</td><td>{{ago .LastDrainedAt}}</td><td class="num">{{bytes (mul .LargestWALFrames $.PageSize)}}</td><td class="num">{{.Passes}}</td><td class="num">{{.Failures}}</td><td class="num">{{.Truncates}}</td><td class="num">{{.TruncateFailures}}</td></tr></tbody>
</table>
<div class="subtitle"><em>Behind</em> counts checkpoints that left WAL pages uncopied because a reader was still using an older state; at one checkpoint a second it reads as seconds. <em>Busy</em> means the checkpoint could not get its locks at all.</div>
{{end}}
{{if .HasScopes}}
<table>
<thead><tr><th class="num">sync scopes</th><th class="num">stale</th></tr></thead>
<tbody><tr><td class="num">{{.Scopes}}</td><td class="num{{if .StaleScopes}} note{{end}}">{{.StaleScopes}}</td></tr></tbody>
</table>
<div class="subtitle">A sync scope is the stored set of blobs behind one resource that the daemon syncs. A <em>stale</em> scope is rebuilt from scratch the next time it is used, inside a write transaction. Nothing rebuilds it before that.</div>
{{if .ScopeMarks}}
<table>
<thead><tr><th>every scope was marked stale because</th><th class="num">times</th><th class="num">scopes marked</th><th>last</th></tr></thead>
<tbody>
{{range .ScopeMarks}}<tr><td>{{.Reason}}</td><td class="num">{{.Times}}</td><td class="num">{{.Scopes}}</td><td>{{ago .LastAt}}</td></tr>
{{end}}
</tbody>
</table>
<div class="subtitle">Counted since the daemon started. <em>Scopes marked</em> adds up the scopes that were not stale yet each time. A migration can also mark every scope stale; it runs before the daemon serves and is not counted here.</div>
{{else}}
<div class="subtitle">Nothing has marked every scope stale since the daemon started. Indexing a Capability blob, a failed index update and some migrations do.</div>
{{end}}
{{end}}
{{if .Tables}}
<table>
<thead><tr><th>table</th><th class="num">largest rowid</th></tr></thead>
<tbody>
{{range .Tables}}<tr><td>{{.Name}}</td><td class="num">{{.MaxRowID}}</td></tr>
{{end}}
</tbody>
</table>
<div class="subtitle">The largest rowid is how many rows the table has ever been given, which is an upper bound on how many it holds. Tables without a rowid are not listed.</div>
{{end}}
`))

// renderDatabaseSection renders st as the body of the "Database" section.
func renderDatabaseSection(st databaseState) template.HTML {
	var b strings.Builder

	if err := databaseSectionTpl.Execute(&b, st); err != nil {
		return template.HTML(template.HTMLEscapeString("failed to render database state: " + err.Error())) //nolint:gosec // Escaped above.
	}

	return template.HTML(b.String()) //nolint:gosec // Produced by html/template, which escapes every value.
}
