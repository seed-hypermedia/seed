package blob

import (
	"context"
	"encoding/json"
	"seed/backend/keyline"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
)

// ReadableAreas returns what the caller in ctx may see, as the value to bind
// for the areas of sqlaccess.BlobReadable. Outside server mode it's nil: the local
// user reads everything. In server mode it's a JSON array with the IDs of the
// closed areas the caller reads, empty for anonymous callers, who see only
// open blobs. The caller is an authenticated account, or a service of this
// node's own deployment that reads as the site server.
func ReadableAreas(ctx context.Context, conn *sqlite.Conn, serverMode bool) (any, error) {
	if !serverMode {
		return nil, nil
	}

	nodes, ok := CallerNodes(ctx)
	if !ok || len(nodes) == 0 {
		return "[]", nil
	}

	return readableAreas(conn, nodes...)
}

// readableAreas returns the IDs of the closed areas any of the nodes reads, as
// a JSON array.
func readableAreas(conn *sqlite.Conn, nodes ...keyline.Node) (string, error) {
	names, err := json.Marshal(nodes)
	if err != nil {
		return "", err
	}

	return sqlitex.QueryOne[string](conn, qReadableAreas(), string(names), int(keyline.Read))
}

// qReadableAreas walks the Keyline edges backwards from the caller's nodes,
// given as a JSON array of names, to every node
// that grants it at least the required power, each edge on the way conveying
// that much, as keyline.Allows does forwards, and keeps the nodes that are
// areas.
var qReadableAreas = dqb.Str(`
	WITH RECURSIVE granters(n) AS (
		SELECT id FROM keyline_nodes WHERE name IN (SELECT value FROM json_each(?1))
		UNION
		SELECT e.subject
		FROM keyline_edges e
		JOIN granters g ON e.audience = g.n
		WHERE e.power >= ?2
	)
	SELECT json_group_array(a.id)
	FROM areas a
	JOIN keyline_nodes kn ON kn.name = a.node
	WHERE kn.id IN (SELECT n FROM granters)
`)
