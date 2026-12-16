package blob

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"

	"seed/backend/storage/sqlaccess"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/ipfs/go-cid"
)

// ResolveCommentSources returns current source documents for the given comment
// blob IDs. It uses the per-version genesis recorded by settleComment, the same
// identity that populates comments_live, rather than treating redirects as moves.
// readableAreas is the caller's ReadableAreas result.
//
// A still-live original address wins over other locations of the same identity.
// Otherwise the lexically first readable live address is used. If none exists,
// the historical address is retained unless a different document now occupies it;
// that case returns an empty source document, leaving the comment ID usable.
// Non-comment blobs and comments without an indexed identity are omitted.
func ResolveCommentSources(conn *sqlite.Conn, blobIDs []int64, readableAreas any) (map[int64]string, error) {
	if len(blobIDs) == 0 {
		return nil, nil
	}

	encoded, err := json.Marshal(blobIDs)
	if err != nil {
		return nil, err
	}

	type source struct {
		id                           int64
		iri, genesis, currentGenesis string
	}
	type identity struct {
		Genesis string `json:"genesis"`
		Codec   uint64 `json:"codec"`
		Hash    string `json:"hash"`
	}

	var sources []source
	var identities []identity

	seen := make(map[string]bool)

	if err := sqlitex.Exec(conn, qCommentSources(), func(stmt *sqlite.Stmt) error {
		s := source{id: stmt.ColumnInt64(0), iri: stmt.ColumnText(1), genesis: stmt.ColumnText(2), currentGenesis: stmt.ColumnText(3)}
		sources = append(sources, s)

		if seen[s.genesis] {
			return nil
		}

		genesis, err := cid.Decode(s.genesis)
		if err != nil {
			return fmt.Errorf("invalid indexed comment genesis: %w", err)
		}

		seen[s.genesis] = true
		identities = append(identities, identity{Genesis: s.genesis, Codec: genesis.Type(), Hash: hex.EncodeToString(genesis.Hash())})
		return nil
	}, string(encoded)); err != nil {
		return nil, err
	}

	if len(sources) == 0 {
		return nil, nil
	}

	encoded, err = json.Marshal(identities)
	if err != nil {
		return nil, err
	}

	locations := make(map[string][]string)

	if err := sqlitex.Exec(conn, qCommentSourceLocations(), func(stmt *sqlite.Stmt) error {
		genesis := stmt.ColumnText(0)
		locations[genesis] = append(locations[genesis], stmt.ColumnText(1))
		return nil
	}, string(encoded), readableAreas); err != nil {
		return nil, err
	}

	resolved := make(map[int64]string, len(sources))
	for _, s := range sources {
		paths := locations[s.genesis]
		switch {
		case slices.Contains(paths, s.iri):
			resolved[s.id] = s.iri
		case len(paths) > 0:
			resolved[s.id] = paths[0]
		case s.currentGenesis != "" && s.currentGenesis != s.genesis:
			resolved[s.id] = ""
		default:
			resolved[s.id] = s.iri
		}
	}

	return resolved, nil
}

// Version-specific identity matters: an edited comment can target another
// document. Looking up the live winner would misattribute older citation blobs.
var qCommentSources = dqb.Str(`
	SELECT sb.id, r.iri, sb.extra_attrs->>'genesis',
	       (SELECT dg.genesis FROM document_generations dg
	        WHERE dg.resource = r.id ORDER BY dg.generation DESC LIMIT 1)
	FROM (SELECT DISTINCT value FROM json_each(?1)) ids
	CROSS JOIN structural_blobs sb ON sb.id = ids.value
	JOIN resources r ON r.id = sb.resource
	WHERE sb.type = 'Comment' AND sb.extra_attrs->>'genesis' IS NOT NULL;
`)

// Resolve only the page's distinct identities, through the existing blob and
// Ref indexes. Never scan all generations or resolve once per citation. The
// resource's recorded genesis can be stale after path reuse, so current ownership
// comes from its latest generation. Only readable Refs of that generation qualify.
var qCommentSourceLocations = dqb.Str(`
	WITH candidates AS MATERIALIZED (
		SELECT DISTINCT seed.value->>'genesis' AS genesis, ref.resource
		FROM json_each(?1) seed
		CROSS JOIN blobs b
		  ON b.codec = seed.value->>'codec' AND b.multihash = unhex(seed.value->>'hash')
		CROSS JOIN structural_blobs ref INDEXED BY structural_blobs_by_genesis_blob
		  ON ref.genesis_blob = b.id
		WHERE ref.type = 'Ref'
		AND COALESCE(ref.extra_attrs->>'generation', 0) = (
			SELECT dg.generation FROM document_generations dg
			WHERE dg.resource = ref.resource ORDER BY dg.generation DESC LIMIT 1
		)
		AND ` + sqlaccess.BlobReadable("ref.id", "?2") + `
	)
	SELECT c.genesis, r.iri
	FROM candidates c
	JOIN resources r ON r.id = c.resource
	JOIN document_generations dg ON dg.resource = c.resource AND dg.genesis = c.genesis
	WHERE (dg.generation, dg.genesis) = (
		SELECT latest.generation, latest.genesis FROM document_generations latest
		WHERE latest.resource = c.resource ORDER BY latest.generation DESC LIMIT 1
	)
	AND dg.is_deleted = 0
	AND NOT EXISTS (
		SELECT 1 FROM document_attributes da
		WHERE da.resource = c.resource
		AND da.key = (SELECT id FROM document_attribute_keys WHERE key = '$db.redirect')
		AND da.kind = 's'
	)
	ORDER BY c.genesis, r.iri;
`)
