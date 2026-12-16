package main

import (
	"encoding/base64"

	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"

	"github.com/ipld/go-ipld-prime/datamodel"

	"seed/backend/config"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/ipfs/go-cid"
	"github.com/ipld/go-ipld-prime"
	"github.com/ipld/go-ipld-prime/codec/dagjson"
	ipldmc "github.com/ipld/go-ipld-prime/multicodec"
	"github.com/jedib0t/go-pretty/v6/table"
	"github.com/klauspost/compress/zstd"
	"github.com/multiformats/go-multicodec"
	"github.com/multiformats/go-multihash"
	"github.com/urfave/cli/v3"
)

// newBlobsCmd creates the blobs command group.
func newBlobsCmd(cfg *config.Config) *cli.Command {
	lsFlags := flag.NewFlagSet("ls", flag.ContinueOnError)
	typ := lsFlags.String("type", "", "Only list structural blobs of this type, such as Change, Ref, Comment, Capability")
	limit := lsFlags.Int("limit", 50, "Maximum number of blobs to list, 0 for all")

	showFlags := flag.NewFlagSet("show", flag.ContinueOnError)
	format := showFlags.String("f", formatJSON, "Output format: json (links as $link, bytes as $bytes, like atproto), dag-json, or raw (the blob bytes as stored)")

	return newInspectGroup(cfg, "blobs", "Inspect blobs (read-only)",
		inspectCmd{
			name: "ls", help: "List the most recently stored blobs", flags: lsFlags,
			run: func(conn *sqlite.Conn, out io.Writer, args []string) error {
				if err := noArgs("blobs ls", args); err != nil {
					return err
				}

				return inspectBlobs(conn, out, *typ, *limit)
			},
		},
		inspectCmd{
			name: "info", argsUsage: "CID", help: "Show what the database knows about a blob: metadata, index state, placements, and links. CID can be a unique prefix.",
			run: func(conn *sqlite.Conn, out io.Writer, args []string) error {
				c, err := cidArg(conn, "blobs info", args)
				if err != nil {
					return err
				}

				return inspectBlobInfo(conn, out, c)
			},
		},
		inspectCmd{
			name: "show", argsUsage: "CID", help: "Show the content of a blob as JSON, DAG-JSON, or raw bytes. CID can be a unique prefix", flags: showFlags,
			run: func(conn *sqlite.Conn, out io.Writer, args []string) error {
				c, err := cidArg(conn, "blobs show", args)
				if err != nil {
					return err
				}

				// Like git show, name the full CID the argument resolved to. On stderr, so the JSON still pipes into jq.
				fmt.Fprintf(os.Stderr, "blob %s\n", c)

				return inspectBlobShow(conn, out, c, *format)
			},
		},
	)
}

// cidArg resolves the single CID argument of cmd, which can be a unique prefix of a CID.
func cidArg(conn *sqlite.Conn, cmd string, args []string) (cid.Cid, error) {
	if len(args) != 1 {
		return cid.Undef, fmt.Errorf("%s: expected one CID argument, got %q", cmd, args)
	}

	c, err := resolveCID(conn, args[0])
	if err != nil {
		return cid.Undef, fmt.Errorf("%s: %w", cmd, err)
	}

	return c, nil
}

var qInspectBlobs = dqb.Str(`
	SELECT b.multihash, b.codec, b.size, b.insert_time, sb.type, sb.ts, pk.principal
	FROM blobs b
	LEFT JOIN structural_blobs sb ON sb.id = b.id
	LEFT JOIN public_keys pk ON pk.id = sb.author
	WHERE ?1 = '' OR sb.type = ?1
	ORDER BY b.id DESC
	LIMIT ?2
`)

func inspectBlobs(conn *sqlite.Conn, out io.Writer, typ string, limit int) error {
	t := newTable(out, "CID", "Codec", "Size", "Inserted", "Type", "Timestamp", "Author")

	if err := sqlitex.Exec(conn, qInspectBlobs(), func(stmt *sqlite.Stmt) error {
		t.AppendRow(table.Row{
			shortCID(columnCID(stmt, 0, 1)),
			multicodec.Code(stmt.ColumnInt64(1)).String(), //nolint:gosec // Codecs are stored from uint64.
			stmt.ColumnInt64(2),
			formatUnix(stmt, 3),
			orDash(stmt.ColumnText(4)),
			formatUnixMilli(stmt, 5),
			shortPrincipal(columnPrincipal(stmt, 6)),
		})

		return nil
	}, typ, sqlLimit(limit)); err != nil {
		return err
	}

	t.Render()

	return nil
}

var qInspectBlob = dqb.Str(`
	SELECT b.id, b.codec, b.size, b.insert_time, b.data,
		sb.type, sb.ts, pk.principal, r.iri, g.multihash, g.codec, json(sb.extra_attrs)
	FROM blobs b
	LEFT JOIN structural_blobs sb ON sb.id = b.id
	LEFT JOIN public_keys pk ON pk.id = sb.author
	LEFT JOIN resources r ON r.id = sb.resource
	LEFT JOIN blobs g ON g.id = sb.genesis_blob
	WHERE b.multihash = ?
`)

var qInspectBlobStash = dqb.Str(`
	SELECT reason, extra_attrs FROM stashed_blobs WHERE id = ?
`)

var qInspectBlobPlacements = dqb.Str(`
	SELECT a.node, p.live, p.origin, p.peer, p.ts
	FROM blob_placements p
	JOIN areas a ON a.id = p.area
	WHERE p.blob = ?
	ORDER BY a.node
`)

var qInspectBlobLinks = dqb.Str(`
	SELECT 'out', bl.type, b.multihash, b.codec
	FROM blob_links bl
	JOIN blobs b ON b.id = bl.target
	WHERE bl.source = ?1
	UNION ALL
	SELECT 'in', bl.type, b.multihash, b.codec
	FROM blob_links bl
	JOIN blobs b ON b.id = bl.source
	WHERE bl.target = ?1
`)

// Output formats of blobs show.
const (
	formatJSON    = "json"
	formatDAGJSON = "dag-json"
	formatRaw     = "raw"
)

// inspectBlobShow writes the content of a blob to out in format: formatJSON, formatDAGJSON, or formatRaw.
func inspectBlobShow(conn *sqlite.Conn, out io.Writer, c cid.Cid, format string) error {
	if format != formatJSON && format != formatDAGJSON && format != formatRaw {
		return fmt.Errorf("unknown format %q: use json, dag-json, or raw", format)
	}

	codec, content, err := loadBlob(conn, c)
	if err != nil {
		return err
	}

	if format == formatRaw {
		_, err = out.Write(content)
		return err
	}

	if codec != multicodec.DagCbor && codec != multicodec.DagJson {
		return fmt.Errorf("blob %s holds %d bytes of %s data, not IPLD data: use -f raw to dump them", c, len(content), codec)
	}

	js, err := blobJSON(codec, content, format == formatDAGJSON)
	if err != nil {
		return err
	}

	_, err = fmt.Fprintf(out, "%s\n", js)

	return err
}

// loadBlob returns the codec and the original data of a blob. It fails if the data isn't stored locally.
func loadBlob(conn *sqlite.Conn, c cid.Cid) (codec multicodec.Code, content []byte, err error) {
	if err := lookupBlob(conn, c, func(stmt *sqlite.Stmt) (err error) {
		codec = multicodec.Code(stmt.ColumnInt64(1)) //nolint:gosec // Codecs are stored from uint64.
		content, err = blobContent(c, stmt.ColumnInt64(2), stmt.ColumnBytes(4))

		return err
	}); err != nil {
		return 0, nil, err
	}

	if content == nil {
		return 0, nil, fmt.Errorf("the data of blob %s is not stored locally", c)
	}

	return codec, content, nil
}

// inspectBlobInfo shows what the database knows about a blob.
func inspectBlobInfo(conn *sqlite.Conn, out io.Writer, c cid.Cid) error {
	var id int64

	details := newTable(out)
	details.SetTitle("Blob")

	if err := lookupBlob(conn, c, func(stmt *sqlite.Stmt) error {
		id = stmt.ColumnInt64(0)
		codec := multicodec.Code(stmt.ColumnInt64(1)) //nolint:gosec // Codecs are stored from uint64.

		details.AppendRows([]table.Row{
			{"CID", c},
			{"Stored CID", cid.NewCidV1(uint64(codec), c.Hash())},
			{"Local ID", id},
			{"Codec", codec.String()},
			{"Size", stmt.ColumnInt64(2)},
			{"Inserted", formatUnix(stmt, 3)},
			{"Type", orDash(stmt.ColumnText(5))},
			{"Timestamp", formatUnixMilli(stmt, 6)},
			{"Author", columnPrincipal(stmt, 7)},
			{"Resource", orDash(stmt.ColumnText(8))},
			{"Genesis", columnCID(stmt, 9, 10)},
			{"Extra attributes", orDash(stmt.ColumnText(11))},
		})

		return nil
	}); err != nil {
		return err
	}

	if err := sqlitex.Exec(conn, qInspectBlobStash(), func(stmt *sqlite.Stmt) error {
		details.AppendRow(table.Row{"Stashed", stmt.ColumnText(0) + " " + stmt.ColumnText(1)})
		return nil
	}, id); err != nil {
		return err
	}

	details.Render()

	placements := newTable(out, "Area", "Live", "Origin", "Peer", "Placed")
	placements.SetTitle("Placements")

	if err := sqlitex.Exec(conn, qInspectBlobPlacements(), func(stmt *sqlite.Stmt) error {
		placements.AppendRow(table.Row{
			stmt.ColumnText(0), yesNo(stmt.ColumnInt64(1) != 0), stmt.ColumnText(2), orDash(stmt.ColumnText(3)), formatUnixMilli(stmt, 4),
		})

		return nil
	}, id); err != nil {
		return err
	}

	if placements.Length() > 0 {
		placements.Render()
	}

	links := newTable(out, "Direction", "Type", "CID")
	links.SetTitle("Links")

	if err := sqlitex.Exec(conn, qInspectBlobLinks(), func(stmt *sqlite.Stmt) error {
		links.AppendRow(table.Row{stmt.ColumnText(0), stmt.ColumnText(1), columnCID(stmt, 2, 3)})
		return nil
	}, id); err != nil {
		return err
	}

	if links.Length() > 0 {
		links.Render()
	}

	return nil
}

// lookupBlob calls fn with the row of qInspectBlob for c, or fails if the database doesn't know the blob.
func lookupBlob(conn *sqlite.Conn, c cid.Cid, fn func(stmt *sqlite.Stmt) error) error {
	var found bool

	if err := sqlitex.Exec(conn, qInspectBlob(), func(stmt *sqlite.Stmt) error {
		found = true
		return fn(stmt)
	}, []byte(c.Hash())); err != nil {
		return err
	}

	if !found {
		return fmt.Errorf("blob %s not found", c)
	}

	return nil
}

// blobContent returns the original data of a blob from its stored form, or nil when the data isn't stored.
func blobContent(c cid.Cid, size int64, data []byte) ([]byte, error) {
	switch {
	case size < 0:
		return nil, nil
	case size == 0:
		// Inline data, stored in the identity multihash.
		dmh, err := multihash.Decode(c.Hash())
		if err != nil {
			return nil, err
		}

		return dmh.Digest, nil
	}

	dec, err := zstd.NewReader(nil)
	if err != nil {
		return nil, err
	}
	defer dec.Close()

	out, err := dec.DecodeAll(data, make([]byte, 0, size))
	if err != nil {
		return nil, fmt.Errorf("failed to decompress blob %s: %w", c, err)
	}

	return out, nil
}

// blobJSON renders IPLD data as JSON indented with two spaces.
//
// Unless asDAGJSON is set, it uses the JSON conventions of atproto, which DASL recommends too:
// a link is {"$link": "<CID>"} and bytes are {"$bytes": "<base64>"}, instead of DAG-JSON's {"/": ...} objects.
func blobJSON(codec multicodec.Code, data []byte, asDAGJSON bool) ([]byte, error) {
	dec, err := ipldmc.LookupDecoder(uint64(codec))
	if err != nil {
		return nil, err
	}

	node, err := ipld.Decode(data, dec)
	if err != nil {
		return nil, fmt.Errorf("failed to decode blob: %w", err)
	}

	if asDAGJSON {
		js, err := ipld.Encode(node, dagjson.Encode)
		if err != nil {
			return nil, err
		}

		var b bytes.Buffer

		if err := json.Indent(&b, js, "", "  "); err != nil {
			return nil, err
		}

		return b.Bytes(), nil
	}

	v, err := lexValue(node)
	if err != nil {
		return nil, err
	}

	var b bytes.Buffer

	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")

	if err := enc.Encode(v); err != nil {
		return nil, err
	}

	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), nil
}

// lexValue converts an IPLD node into plain Go values that encoding/json renders as atproto JSON.
func lexValue(n datamodel.Node) (any, error) {
	switch n.Kind() {
	case datamodel.Kind_Null:
		return nil, nil
	case datamodel.Kind_Bool:
		return n.AsBool()
	case datamodel.Kind_Int:
		return n.AsInt()
	case datamodel.Kind_Float:
		return n.AsFloat()
	case datamodel.Kind_String:
		return n.AsString()
	case datamodel.Kind_Bytes:
		b, err := n.AsBytes()
		if err != nil {
			return nil, err
		}

		return map[string]any{"$bytes": base64.RawStdEncoding.EncodeToString(b)}, nil
	case datamodel.Kind_Link:
		l, err := n.AsLink()
		if err != nil {
			return nil, err
		}

		return map[string]any{"$link": l.String()}, nil
	case datamodel.Kind_List:
		out := make([]any, 0, n.Length())

		for it := n.ListIterator(); !it.Done(); {
			_, item, err := it.Next()
			if err != nil {
				return nil, err
			}

			v, err := lexValue(item)
			if err != nil {
				return nil, err
			}

			out = append(out, v)
		}

		return out, nil
	case datamodel.Kind_Map:
		out := make(map[string]any, n.Length())

		for it := n.MapIterator(); !it.Done(); {
			k, item, err := it.Next()
			if err != nil {
				return nil, err
			}

			key, err := k.AsString()
			if err != nil {
				return nil, err
			}

			v, err := lexValue(item)
			if err != nil {
				return nil, err
			}

			out[key] = v
		}

		return out, nil
	default:
		return nil, fmt.Errorf("unsupported IPLD kind %s", n.Kind())
	}
}
