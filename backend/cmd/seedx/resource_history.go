package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"

	"seed/backend/blob"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/RoaringBitmap/roaring/v2/roaring64"
	"github.com/jedib0t/go-pretty/v6/table"
)

// iriArg parses the single resource argument of cmd: an hm:// URL that names its account, such as
// hm://<account>/path. A version, a view, or a fragment after the path is ignored.
func iriArg(cmd string, args []string) (blob.IRI, error) {
	if len(args) != 1 {
		return "", fmt.Errorf("%s: expected one resource argument, got %q", cmd, args)
	}

	offline := func(context.Context, string) (blob.SiteConfigResponse, error) {
		return blob.SiteConfigResponse{}, errors.New("this command doesn't use the network: name the account, as in hm://<account>/path")
	}

	r, err := parseResource(context.Background(), args[0], offline)
	if err != nil {
		return "", fmt.Errorf("%s: %w", cmd, err)
	}

	return r.iri, nil
}

var qInspectResource = dqb.Str(`
	SELECT r.id, pk.principal, r.create_time, g.multihash, g.codec
	FROM resources r
	LEFT JOIN public_keys pk ON pk.id = r.owner
	LEFT JOIN blobs g ON g.id = r.genesis_blob
	WHERE r.iri = ?
`)

// lookupResource calls fn with the row of qInspectResource for iri, or fails if the database doesn't know it.
func lookupResource(conn *sqlite.Conn, iri blob.IRI, fn func(stmt *sqlite.Stmt) error) (id int64, err error) {
	if err := sqlitex.Exec(conn, qInspectResource(), func(stmt *sqlite.Stmt) error {
		id = stmt.ColumnInt64(0)
		return fn(stmt)
	}, string(iri)); err != nil {
		return 0, err
	}

	if id == 0 {
		return 0, fmt.Errorf("resource %s not found", iri)
	}

	return id, nil
}

// qInspectGenerations lists the generations of a document. The first row is the one the node reads: the highest
// generation, as in blob.Index.resolveLatestGeneration.
var qInspectGenerations = dqb.Str(`
	SELECT generation, genesis, heads, change_count, genesis_change_time, last_change_time,
		last_alive_ref_time, last_tombstone_ref_time, is_deleted, json_array_length(authors), changes
	FROM document_generations
	WHERE resource = ?
	ORDER BY generation DESC, genesis DESC
`)

var qInspectRedirect = dqb.Str(`
	SELECT da.value
	FROM document_attributes da
	WHERE da.resource = ?1
	AND da.key = (SELECT id FROM document_attribute_keys WHERE key = '$db.redirect')
`)

// qInspectRefs lists the Refs that reached the index for a resource, oldest first. Refs still in the stash have no
// structural row, so they aren't here.
var qInspectRefs = dqb.Str(`
	SELECT b.multihash, b.codec, sb.ts, pk.principal, g.multihash, g.codec,
		COALESCE(sb.extra_attrs->>'generation', 0), sb.extra_attrs->>'tombstone', sb.extra_attrs->>'redirect', COALESCE(NULLIF(sb.extra_attrs->>'visibility', ''), 'default'),
		(SELECT count(*) FROM blob_links bl WHERE bl.source = sb.id AND bl.type = 'ref/head'),
		sb.extra_attrs->>'republish'
	FROM structural_blobs sb
	JOIN blobs b ON b.id = sb.id
	LEFT JOIN public_keys pk ON pk.id = sb.author
	LEFT JOIN blobs g ON g.id = sb.genesis_blob
	WHERE sb.resource = ? AND sb.type = 'Ref'
	ORDER BY sb.ts, b.multihash
`)

// qBlobCIDs returns the multihash and codec of each blob in a JSON array of local blob IDs.
var qBlobCIDs = dqb.Str(`
	SELECT j.value, b.multihash, b.codec
	FROM json_each(?) j
	JOIN blobs b ON b.id = j.value
`)

// generation is a row of document_generations, with its times formatted.
type generation struct {
	number, changeCount, authors int64
	genesis                      string
	heads                        []string
	headIDs                      map[int64]bool
	changes                      *roaring64.Bitmap
	deleted                      bool

	firstChange, lastChange, lastAliveRef, lastTombstoneRef string
}

// loadGenerations reads the generations of a resource, the one the node reads first.
func loadGenerations(conn *sqlite.Conn, resource int64) ([]generation, error) {
	var gens []generation

	if err := sqlitex.Exec(conn, qInspectGenerations(), func(stmt *sqlite.Stmt) error {
		g := generation{
			number:           stmt.ColumnInt64(0),
			genesis:          stmt.ColumnText(1),
			changeCount:      stmt.ColumnInt64(3),
			firstChange:      formatMilliOrDash(stmt.ColumnInt64(4)),
			lastChange:       formatMilliOrDash(stmt.ColumnInt64(5)),
			lastAliveRef:     formatMilliOrDash(stmt.ColumnInt64(6)),
			lastTombstoneRef: formatMilliOrDash(stmt.ColumnInt64(7)),
			deleted:          stmt.ColumnInt64(8) != 0,
			authors:          stmt.ColumnInt64(9),
			changes:          roaring64.New(),
			headIDs:          map[int64]bool{},
		}

		var heads []int64

		if err := json.Unmarshal([]byte(stmt.ColumnText(2)), &heads); err != nil {
			return fmt.Errorf("bad heads of generation %d: %w", g.number, err)
		}

		for _, h := range heads {
			g.headIDs[h] = true
		}

		if raw := stmt.ColumnBytes(10); len(raw) > 0 {
			if _, err := g.changes.FromUnsafeBytes(raw); err != nil {
				return fmt.Errorf("bad change bitmap of generation %d: %w", g.number, err)
			}
		}

		gens = append(gens, g)

		return nil
	}, resource); err != nil {
		return nil, err
	}

	for i := range gens {
		ids := make([]int64, 0, len(gens[i].headIDs))
		for id := range gens[i].headIDs {
			ids = append(ids, id)
		}

		cids, err := blobCIDs(conn, ids)
		if err != nil {
			return nil, err
		}

		for _, id := range ids {
			gens[i].heads = append(gens[i].heads, cids[id])
		}
	}

	return gens, nil
}

// blobCIDs returns the CID strings of the blobs with the given local IDs.
func blobCIDs(conn *sqlite.Conn, ids []int64) (map[int64]string, error) {
	out := make(map[int64]string, len(ids))
	if len(ids) == 0 {
		return out, nil
	}

	js, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}

	if err := sqlitex.Exec(conn, qBlobCIDs(), func(stmt *sqlite.Stmt) error {
		out[stmt.ColumnInt64(0)] = columnCID(stmt, 1, 2)
		return nil
	}, string(js)); err != nil {
		return nil, err
	}

	return out, nil
}

// inspectResourceInfo shows what the node knows about a resource, and how its document reached its current state:
// its generations, and the Refs that moved them.
func inspectResourceInfo(conn *sqlite.Conn, out io.Writer, iri blob.IRI) error {
	details := newTable(out)
	details.SetTitle("Resource")

	id, err := lookupResource(conn, iri, func(stmt *sqlite.Stmt) error {
		details.AppendRows([]table.Row{
			{"IRI", iri},
			{"Owner", columnPrincipal(stmt, 1)},
			{"Created", formatUnix(stmt, 2)},
			{"Genesis", columnCID(stmt, 3, 4)},
		})

		return nil
	})
	if err != nil {
		return err
	}

	gens, err := loadGenerations(conn, id)
	if err != nil {
		return err
	}

	state := "no document: no Ref for it reached the index, or something only links to it"
	if len(gens) > 0 {
		state = "live"
		if gens[0].deleted {
			state = "deleted: its newest tombstone Ref is newer than its newest Ref with heads"
		}
	}

	if err := sqlitex.Exec(conn, qInspectRedirect(), func(stmt *sqlite.Stmt) error {
		state = "redirected to " + stmt.ColumnText(0)
		return nil
	}, id); err != nil {
		return err
	}

	details.AppendRow(table.Row{"State", state})
	details.Render()

	if len(gens) > 0 {
		t := newTable(out, "Generation", "Genesis", "Changes", "Authors", "Heads", "First change", "Last change", "Last alive Ref", "Last tombstone Ref", "Deleted", "Read")
		t.SetTitle("Generations")

		for i, g := range gens {
			heads := make([]string, len(g.heads))
			for j, h := range g.heads {
				heads[j] = shortCID(h)
			}

			t.AppendRow(table.Row{
				g.number, shortCID(g.genesis), g.changeCount, g.authors, orDash(strings.Join(heads, " ")),
				g.firstChange, g.lastChange, g.lastAliveRef, g.lastTombstoneRef, yesNo(g.deleted), yesNo(i == 0),
			})
		}

		t.Render()
	}

	refs := newTable(out, "Timestamp", "CID", "Signer", "Generation", "Genesis", "Kind", "Heads", "Visibility")
	refs.SetTitle("Refs")

	if err := sqlitex.Exec(conn, qInspectRefs(), func(stmt *sqlite.Stmt) error {
		heads := stmt.ColumnInt64(10)
		kind := "heads"

		// A Ref without heads is a tombstone or a redirect, and a republish is a redirect that says so.
		switch {
		case stmt.ColumnText(8) != "" && stmt.ColumnInt64(11) != 0:
			kind = "republish of " + stmt.ColumnText(8)
		case stmt.ColumnText(8) != "":
			kind = "redirect to " + stmt.ColumnText(8)
		case stmt.ColumnInt64(7) != 0:
			kind = "tombstone"
		}

		refs.AppendRow(table.Row{
			formatUnixMilli(stmt, 2), shortCID(columnCID(stmt, 0, 1)), shortPrincipal(columnPrincipal(stmt, 3)),
			stmt.ColumnInt64(6), shortCID(columnCID(stmt, 4, 5)), kind, heads, stmt.ColumnText(9),
		})

		return nil
	}, id); err != nil {
		return err
	}

	if refs.Length() > 0 {
		refs.Render()
	}

	return nil
}

var qInspectChanges = dqb.Str(`
	SELECT j.value, b.multihash, b.codec, sb.ts, pk.principal,
		(SELECT count(*) FROM blob_links bl WHERE bl.source = sb.id AND bl.type = 'change/dep')
	FROM json_each(?) j
	JOIN blobs b ON b.id = j.value
	LEFT JOIN structural_blobs sb ON sb.id = b.id
	LEFT JOIN public_keys pk ON pk.id = sb.author
	ORDER BY sb.ts, b.multihash
`)

// inspectResourceChanges lists the changes of each generation of a document, oldest first, marking its heads.
// These are the changes the generation applied, which the indexer records once a Ref names heads that reach them.
func inspectResourceChanges(conn *sqlite.Conn, out io.Writer, iri blob.IRI) error {
	id, err := lookupResource(conn, iri, func(*sqlite.Stmt) error { return nil })
	if err != nil {
		return err
	}

	gens, err := loadGenerations(conn, id)
	if err != nil {
		return err
	}

	if len(gens) == 0 {
		return fmt.Errorf("resource %s has no document generations", iri)
	}

	// Oldest generation first, like the changes within each.
	for i := len(gens) - 1; i >= 0; i-- {
		g := gens[i]

		ids, err := json.Marshal(g.changes.ToArray())
		if err != nil {
			return err
		}

		t := newTable(out, "Timestamp", "CID", "Author", "Deps", "Head")
		t.SetTitle(fmt.Sprintf("Generation %d, genesis %s", g.number, shortCID(g.genesis)))

		if err := sqlitex.Exec(conn, qInspectChanges(), func(stmt *sqlite.Stmt) error {
			t.AppendRow(table.Row{
				formatUnixMilli(stmt, 3), shortCID(columnCID(stmt, 1, 2)), shortPrincipal(columnPrincipal(stmt, 4)),
				stmt.ColumnInt64(5), yesNo(g.headIDs[stmt.ColumnInt64(0)]),
			})

			return nil
		}, string(ids)); err != nil {
			return err
		}

		t.Render()
	}

	return nil
}
