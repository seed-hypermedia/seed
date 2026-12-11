package blob

import (
	"seed/backend/storage"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestDBQueries(t *testing.T) {
	db, err := storage.OpenSQLite("file::memory:?mode=memory", 0, 1)
	require.NoError(t, err)
	defer db.Close()
	require.NoError(t, storage.InitSQLiteSchema(db))
	require.NoError(t, dqb.GlobalQueries.Test(db))
}

// Every Change and Comment indexed, every placement and every signer's new
// authority wakes the stashed blobs that wait for it. Reading the whole stash
// each time made indexing data that arrived out of order quadratic in the size
// of the stash, which a reindex of synced data fills as it goes.
func TestStashWakesReadOnlyTheirKey(t *testing.T) {
	t.Parallel()

	db := storage.MakeTestDB(t)
	conn, release, err := db.ReadConn(t.Context())
	require.NoError(t, err)

	defer release()

	var sb strings.Builder

	require.NoError(t, sqlitex.ExecTransient(conn, "EXPLAIN QUERY PLAN "+qLoadStashedBlobs(), func(stmt *sqlite.Stmt) error {
		sb.WriteString(stmt.ColumnText(3))
		sb.WriteString("\n")

		return nil
	}))

	got := sb.String()
	require.Contains(t, got, "SEARCH stash_waits USING PRIMARY KEY (key=?)",
		"a wake must look its key up\nplan:\n%s", got)
	require.NotContains(t, got, "SCAN stashed_blobs",
		"reading every stashed blob puts the whole stash on every wake\nplan:\n%s", got)
}

// The walks run once for every claim filed and every Ref signed, so each has
// to cost what the walk reaches, not what the database holds. SQLite has no
// estimate of a walk's size, and left to itself it reads every row of blobs
// and looks each one up in the walk: on a desktop with 183,000 blobs that was
// a tenth of a second per claim.
func TestWalkQueriesStartFromTheWalk(t *testing.T) {
	t.Parallel()

	// The write connection, which holds the walk's temp table.
	db := storage.MakeTestDB(t)
	conn, release, err := db.WriteConn(t.Context())
	require.NoError(t, err)

	defer release()

	for name, query := range map[string]string{
		"items of a claim's walk": qWalkedItems,
		"history of a Ref":        qLocalHistory(),
	} {
		t.Run(name, func(t *testing.T) {
			var sb strings.Builder

			require.NoError(t, sqlitex.ExecTransient(conn, "EXPLAIN QUERY PLAN "+strings.TrimSpace(query), func(stmt *sqlite.Stmt) error {
				sb.WriteString(stmt.ColumnText(3))
				sb.WriteString("\n")

				return nil
			}))

			got := sb.String()
			require.Contains(t, got, "SEARCH b USING COVERING INDEX blobs_metadata (id=?)",
				"each walked blob must be looked up in blobs_metadata, one at a time\nplan:\n%s", got)
			require.NotContains(t, got, "SCAN b ",
				"reading every blob puts the whole database on every walk\nplan:\n%s", got)
		})
	}

	// Every blob a batch places asks this.
	t.Run("indexes that link to a placed blob", func(t *testing.T) {
		var sb strings.Builder

		require.NoError(t, sqlitex.ExecTransient(conn, "EXPLAIN QUERY PLAN "+qLinkingIndexes(), func(stmt *sqlite.Stmt) error {
			sb.WriteString(stmt.ColumnText(3))
			sb.WriteString("\n")

			return nil
		}))

		got := sb.String()
		require.True(t, strings.HasPrefix(got, "SEARCH bl USING COVERING INDEX blob_backlinks (target=?)"),
			"the blob's backlinks must drive the query\nplan:\n%s", got)
		require.NotContains(t, got, "(area=?)",
			"going through every index of the area puts the whole area on every placement\nplan:\n%s", got)
	})
}
