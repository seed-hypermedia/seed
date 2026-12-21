package main

import (
	"encoding/json"
	"io"
	"regexp"
	"strings"

	"seed/backend/core"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/ipfs/go-cid"
	"github.com/ipld/go-ipld-prime"
	"github.com/ipld/go-ipld-prime/codec/dagcbor"
	"github.com/jedib0t/go-pretty/v6/table"
	"github.com/multiformats/go-multicodec"
)

// qInspectMissing lists the blobs the node knows of but has no data for, newest first, with how many blobs link to
// each and how many stashed blobs wait for it. A stash wait names a blob by its CID string.
var qInspectMissing = dqb.Str(`
	SELECT b.id, b.multihash, b.codec, b.insert_time,
		(SELECT count(*) FROM blob_links bl WHERE bl.target = b.id)
	FROM blobs b
	WHERE b.size < 0
	ORDER BY b.id DESC
	LIMIT ?
`)

// qInspectWaitingFor counts the stashed blobs that wait for the blob with the CID string ?1, or for its placement
// in some area, which a wait names as CID@area.
var qInspectWaitingFor = dqb.Str(`
	SELECT count(DISTINCT blob) FROM stash_waits
	WHERE key = ?1 OR (key >= ?1 || '@' AND key < ?1 || 'A')
`)

func inspectMissing(conn *sqlite.Conn, out io.Writer, limit int) error {
	t := newTable(out, "CID", "Codec", "Known since", "Linked from", "Waiting for it")

	type row struct {
		cid, codec, since string
		links             int64
	}

	var rows []row

	if err := sqlitex.Exec(conn, qInspectMissing(), func(stmt *sqlite.Stmt) error {
		rows = append(rows, row{
			cid:   columnCID(stmt, 1, 2),
			codec: multicodec.Code(stmt.ColumnInt64(2)).String(), //nolint:gosec // Codecs are stored from uint64.
			since: formatUnix(stmt, 3),
			links: stmt.ColumnInt64(4),
		})

		return nil
	}, sqlLimit(limit)); err != nil {
		return err
	}

	for _, r := range rows {
		waiting, err := countWaitingFor(conn, r.cid)
		if err != nil {
			return err
		}

		t.AppendRow(table.Row{shortCID(r.cid), r.codec, r.since, r.links, waiting})
	}

	t.Render()

	return nil
}

func countWaitingFor(conn *sqlite.Conn, c string) (n int64, err error) {
	err = sqlitex.Exec(conn, qInspectWaitingFor(), func(stmt *sqlite.Stmt) error {
		n = stmt.ColumnInt64(0)
		return nil
	}, c)

	return n, err
}

// qInspectStashed lists the stashed blobs, newest first, with what each waits for.
var qInspectStashed = dqb.Str(`
	SELECT b.multihash, b.codec, b.size, b.data, s.reason, s.extra_attrs->>'details',
		(SELECT json_group_array(w.key) FROM stash_waits w WHERE w.blob = b.id)
	FROM stashed_blobs s
	JOIN blobs b ON b.id = s.id
	WHERE ?1 = '' OR s.reason = ?1
	ORDER BY b.id DESC
	LIMIT ?2
`)

// stashedBlob is a blob the indexer couldn't index yet, and why.
type stashedBlob struct {
	cid            cid.Cid
	typ, signer    string
	reason, detail string
	waits          []string
}

// loadStashed reads the stashed blobs with the given reason, or all of them for "". Stashed blobs have no structural
// row, so their type and signer come from their content.
func loadStashed(conn *sqlite.Conn, reason string, limit int) ([]stashedBlob, error) {
	var out []stashedBlob

	err := sqlitex.Exec(conn, qInspectStashed(), func(stmt *sqlite.Stmt) error {
		c := cid.NewCidV1(uint64(stmt.ColumnInt64(1)), stmt.ColumnBytes(0)) //nolint:gosec // Codecs are stored from uint64.
		sb := stashedBlob{cid: c, reason: stmt.ColumnText(4), detail: stmt.ColumnText(5)}

		if err := json.Unmarshal([]byte(stmt.ColumnText(6)), &sb.waits); err != nil {
			return err
		}

		if content, err := blobContent(c, stmt.ColumnInt64(2), stmt.ColumnBytes(3)); err == nil && content != nil {
			sb.typ, sb.signer = blobHeader(content)
		}

		out = append(out, sb)

		return nil
	}, reason, sqlLimit(limit))

	return out, err
}

func inspectStashed(conn *sqlite.Conn, out io.Writer, reason string, limit int) error {
	stashed, err := loadStashed(conn, reason, limit)
	if err != nil {
		return err
	}

	t := newTable(out, "CID", "Type", "Signer", "Reason", "Waits for", "Waiting for it", "Details")

	for _, sb := range stashed {
		waiting, err := countWaitingFor(conn, sb.cid.String())
		if err != nil {
			return err
		}

		waits := make([]string, len(sb.waits))
		for i, w := range sb.waits {
			waits[i] = describeWait(w)
		}

		t.AppendRow(table.Row{
			shortCID(sb.cid.String()), orDash(sb.typ), shortPrincipal(orDash(sb.signer)), sb.reason,
			orDash(strings.Join(waits, ", ")), waiting, orDash(sb.detail),
		})
	}

	t.Render()

	return nil
}

// describeWait says what a stash wait key waits for: a blob by its CID, its placement in an area as CID@area, or
// authority for a signer by its principal.
func describeWait(key string) string {
	if c, area, ok := strings.Cut(key, "@"); ok {
		return "placement of " + shortCID(c) + " in " + describeNode(area)
	}

	if _, err := cid.Decode(key); err == nil {
		return "blob " + shortCID(key)
	}

	if _, err := core.DecodePrincipal(key); err == nil {
		return "authority of " + shortPrincipal(key)
	}

	return key
}

// describeNode abbreviates the accounts and CIDs in a Keyline node name, such as area:<space>/<kind>.
func describeNode(node string) string {
	return idPattern.ReplaceAllStringFunc(node, func(m string) string {
		if strings.HasPrefix(m, "z") {
			return shortPrincipal(m)
		}

		return shortCID(m)
	})
}

// idPattern matches the principals and the base32 CIDs in a string.
var idPattern = regexp.MustCompile(`z[1-9A-HJ-NP-Za-km-z]{40,}|baf[a-z2-7]{50,}`)

// blobHeader returns the type and the signer of a signed DAG-CBOR blob, or empty strings for other blobs.
func blobHeader(data []byte) (typ, signer string) {
	node, err := ipld.Decode(data, dagcbor.Decode)
	if err != nil {
		return "", ""
	}

	if n, err := node.LookupByString("type"); err == nil {
		typ, _ = n.AsString()
	}

	if n, err := node.LookupByString("signer"); err == nil {
		if b, err := n.AsBytes(); err == nil {
			if p, err := core.DecodePrincipal(b); err == nil {
				signer = p.String()
			}
		}
	}

	return typ, signer
}

// qInspectBlobWaits lists what a stashed blob waits for.
var qInspectBlobWaits = dqb.Str(`
	SELECT key FROM stash_waits WHERE blob = ? ORDER BY key
`)

// qInspectBlockedBy lists the stashed blobs that wait for the blob with the CID string ?1, or for its placement.
var qInspectBlockedBy = dqb.Str(`
	SELECT DISTINCT b.multihash, b.codec, w.key, s.reason
	FROM stash_waits w
	JOIN blobs b ON b.id = w.blob
	JOIN stashed_blobs s ON s.id = w.blob
	WHERE w.key = ?1 OR (w.key >= ?1 || '@' AND w.key < ?1 || 'A')
	ORDER BY b.id
`)

// inspectBlobStashState adds to a blob's details what it waits for, if it's stashed, and renders the stashed blobs
// that wait for it.
func inspectBlobStashState(conn *sqlite.Conn, out io.Writer, details table.Writer, id int64, c cid.Cid) (blocked table.Writer, err error) {
	if err := sqlitex.Exec(conn, qInspectBlobWaits(), func(stmt *sqlite.Stmt) error {
		details.AppendRow(table.Row{"Waits for", describeWait(stmt.ColumnText(0))})
		return nil
	}, id); err != nil {
		return nil, err
	}

	blocked = newTable(out, "CID", "Waits for", "Reason")
	blocked.SetTitle("Stashed blobs waiting for it")

	if err := sqlitex.Exec(conn, qInspectBlockedBy(), func(stmt *sqlite.Stmt) error {
		blocked.AppendRow(table.Row{shortCID(columnCID(stmt, 0, 1)), describeWait(stmt.ColumnText(2)), stmt.ColumnText(3)})
		return nil
	}, c.String()); err != nil {
		return nil, err
	}

	return blocked, nil
}
