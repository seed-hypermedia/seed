package storage

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"seed/backend/core"
	"slices"

	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/libp2p/go-libp2p/core/crypto"
)

/*
Current data dir layout:

<data-dir>/
├─ db/
│  ├─ db.sqlite
├─ keys/
│  ├─ libp2p_id_ed25519
├─ seed-daemon.conf
├─ VERSION

When making changes to database schema or directory layout,
make sure to update the initialization code which creates everything from scratch,
and add the necessary migrations to drive the current state of the directory to the new desired state.
*/

// migration specifies the version of the desired state of the directory,
// and provides a run function to drive the directory to that state from the previous version.
// The Run function should be as idempotent as possible to avoid issues with partially applied migrations.
// The DB connection inside the Run function is already wrapped into an immediate write transaction.
type migration struct {
	Version string
	Run     func(*Store, *sqlite.Conn) error
}

// In order for a migration to actually run, it has to have a version higher than the version of the data directory.
// Care has to be taken when migrations are being added in main, and feature branches in parallel.
// Specifically, don't run code with migrations in feature branches on top of your production database!
//
// It's important to backup your data directory when trying out the code from a feature branch that has a migration.
// Otherwise when you switch back to the main branch the program will complain about an unknown version of the data directory.
//
// Migrations should be idempotant as much as we can make them, to prevent issues with partially applied migrations.
//
// The list of migration is in descending order, because it's easier to add them to the top than having to scroll to the bottom all the time.
//
// To add a new migration, follow the pattern of the existing ones, and choose the current date accordingly as a version.
// If multiple migrations need to be made in the same day, the incrementing suffix can be used.
//
// The safest way to get the migration version is to run this command in the terminal (assuming your clock is accurate):
//
//	```
//	date +%Y-%m-%d.%H%M%S
//	```
//
// In case of even the most minor doubts, consult with the team before adding a new migration, and submit the code to review if needed.
var migrations = []migration{
	// File roots that clients sent under raw CIDs were stored as raw blocks, so
	// nothing knew they link to chunks, and the upgrade to areas left those
	// chunks out: the root was served and the file wasn't. The blob index
	// corrects them once, after any pending reindex. It needs no reindex of its
	// own, so embeddings stay.
	{Version: "2026-12-31.105030", Run: func(_ *Store, conn *sqlite.Conn) error {
		return SetKV(context.Background(), conn, FileCodecRepairKey, "pending", true)
	}},

	// Rebuild account delegations separately from space membership and
	// re-evaluate claims authorized through the old graph.
	{Version: "2026-12-22.145545", Run: func(_ *Store, conn *sqlite.Conn) error {
		return scheduleReindex(conn)
	}},

	// Bare hosts were polled over HTTPS. If both forms exist, the latest
	// check may have failed, so keep the latest successful config separately.
	{Version: "2026-12-17.150840", Run: func(_ *Store, conn *sqlite.Conn) error {
		done, err := sqlitex.QueryOne[int64](conn, "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name = 'site_configs'")
		if err != nil || done != 0 {
			return err
		}
		return sqlitex.ExecScript(conn, `
			UPDATE OR IGNORE domains SET domain = 'https://' || domain WHERE instr(domain, '://') = 0;

			-- Only colliding bare hosts remain.
			UPDATE domains AS site SET last_check = old.last_check, last_status = old.last_status, last_error = old.last_error
			FROM domains AS old
			WHERE instr(old.domain, '://') = 0 AND site.domain = 'https://' || old.domain
			  AND old.last_check > coalesce(site.last_check, -1);

			UPDATE domains AS site SET last_success = old.last_success, last_config = old.last_config
			FROM domains AS old
			WHERE instr(old.domain, '://') = 0 AND site.domain = 'https://' || old.domain
			  AND old.last_success > coalesce(site.last_success, -1);

			DELETE FROM domains WHERE instr(domain, '://') = 0;
			ALTER TABLE domains RENAME TO site_configs;
			ALTER TABLE site_configs RENAME COLUMN domain TO site_url;
		`)
	}},
	// Stashed blobs are woken through what they wait for, instead of by
	// searching the JSON of every stashed blob each time a Change, a Comment,
	// a placement or a signer's authority arrives. Indexing works the same, so
	// no reindex: the keys come from the metadata the stash already holds.
	{Version: "2026-12-11.170704", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, sqlfmt(`
			CREATE TABLE IF NOT EXISTS stash_waits (
				key TEXT NOT NULL,
				blob INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
				PRIMARY KEY (key, blob)
			) WITHOUT ROWID;

			CREATE INDEX IF NOT EXISTS stash_waits_by_blob ON stash_waits (blob);

			INSERT OR IGNORE INTO stash_waits (key, blob)
			SELECT key, id FROM (
				SELECT json_extract(j.value, '$."/"') AS key, sb.id
				FROM stashed_blobs sb, json_each(sb.extra_attrs, '$.missingBlobs') j
				UNION ALL
				SELECT j.value, sb.id
				FROM stashed_blobs sb, json_each(sb.extra_attrs, '$.missingPlacements') j
				UNION ALL
				SELECT j.value, sb.id
				FROM stashed_blobs sb, json_each(sb.extra_attrs, '$.deniedSigners') j
			)
			WHERE key IS NOT NULL;
		`))
	}},
	// Areas replace link-based visibility. Each blob now sits in the areas of
	// its space it was deliberately sent into, recorded in blob_placements, and
	// is live only where a claim reaches it inside the same area. Placements
	// are primary data: the reindex this schedules works them out once from the
	// signed data we hold (see the placements_upgrade key), and never again.
	// A document's visibility is no longer stored; it follows from where its
	// Refs sit. Sync reads ranges of keys per area, which sync_indexes and
	// sync_items keep with a sum per index; the reindex fills them too.
	//
	// Builds of the private spaces branch ran earlier versions of this
	// migration under other numbers. This number is new, so their data
	// directories are refused instead of half migrated.
	{Version: "2026-12-11.071927", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := scheduleReindex(conn); err != nil {
			return err
		}

		if err := SetKV(context.Background(), conn, PlacementsUpgradeKey, "pending", true); err != nil {
			return err
		}

		return sqlitex.ExecScript(conn, sqlfmt(`
			DROP VIEW IF EXISTS public_blobs;
			DROP TABLE IF EXISTS blob_visibility;
			DROP TABLE IF EXISTS rbsr_item;
			DROP TABLE IF EXISTS rbsr_scope;

			CREATE TABLE IF NOT EXISTS areas (
				id INTEGER PRIMARY KEY,
				node TEXT UNIQUE NOT NULL CHECK (node != ''),
				space INTEGER REFERENCES public_keys (id) NOT NULL,
				kind TEXT NOT NULL CHECK (kind != ''),
				UNIQUE (space, kind)
			);

			CREATE TABLE IF NOT EXISTS blob_placements (
				blob INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
				area INTEGER REFERENCES areas (id) NOT NULL,
				live INTEGER NOT NULL DEFAULT 0,
				origin TEXT NOT NULL,
				peer TEXT,
				ts INTEGER NOT NULL,
				PRIMARY KEY (blob, area)
			) WITHOUT ROWID;

			CREATE INDEX IF NOT EXISTS blob_placements_by_area ON blob_placements (area, live, blob);

			CREATE VIEW IF NOT EXISTS open_placements (blob, area) AS
			SELECT p.blob, p.area
			FROM blob_placements p
			JOIN areas a ON a.id = p.area
			JOIN keyline_nodes kn ON kn.name = a.node
			JOIN keyline_edges e ON e.subject = kn.id
			WHERE p.live
			AND e.audience = (SELECT id FROM keyline_nodes WHERE name = 'anyone')
			AND e.power >= 2;

			CREATE TABLE IF NOT EXISTS sync_indexes (
				id INTEGER PRIMARY KEY,
				area INTEGER REFERENCES areas (id) NOT NULL,
				key BLOB NOT NULL,
				sum BLOB NOT NULL,
				count INTEGER NOT NULL,
				UNIQUE (area, key)
			);

			CREATE TABLE IF NOT EXISTS sync_items (
				idx INTEGER REFERENCES sync_indexes (id) ON DELETE CASCADE NOT NULL,
				tail BLOB NOT NULL,
				blob INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
				hash BLOB NOT NULL,
				PRIMARY KEY (idx, tail)
			) WITHOUT ROWID;

			CREATE INDEX IF NOT EXISTS sync_items_by_blob ON sync_items (blob);

			ALTER TABLE document_generations DROP COLUMN visibility;
			ALTER TABLE document_generations DROP COLUMN visibility_timestamp;

			ALTER TABLE spaces ADD COLUMN private INTEGER NOT NULL DEFAULT (0);
			ALTER TABLE spaces ADD COLUMN site_url TEXT;
			ALTER TABLE spaces ADD COLUMN site_url_ts INTEGER NOT NULL DEFAULT (0);
			ALTER TABLE spaces ADD COLUMN site_url_profile TEXT NOT NULL DEFAULT ('');
		`))
	}},
	// Let unsigned DAG-CBOR data, such as a schema, take the visibility of the
	// blobs that link to it. The migration before this one stopped typing every
	// blob we hadn't indexed as Raw, and a schema is neither a signed blob nor
	// raw media, so it was left with no type and no visibility: a server refused
	// to serve the schemas a public document names. Such a blob is now indexed
	// as an Object, which this rule covers. The reindex types the ones we hold.
	// Blobs are also routed to their indexer by their top-level type now, rather
	// than by a type name found anywhere in their bytes, and the same reindex
	// applies that to the blobs we hold.
	{Version: "2026-12-01.123413", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := scheduleReindex(conn); err != nil {
			return err
		}

		return sqlitex.ExecScript(conn, sqlfmt(`
			INSERT OR IGNORE INTO blob_visibility_rules VALUES ('*', '*', 'Object');
		`))
	}},
	// Assign no visibility to a blob until we have it. The view typed every
	// blob we hadn't indexed as Raw, so a link to a Change or DagPB blob that
	// hadn't arrived matched the Raw visibility rule, and a private Change
	// embedded by a public blob became public once it arrived. Now only a stored
	// raw-codec blob, which is never indexed, is Raw, and a blob we don't have
	// matches no rule. The reindex recomputes the visibility those links leaked.
	{Version: "2026-11-26.083541", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := scheduleReindex(conn); err != nil {
			return err
		}

		return sqlitex.ExecScript(conn, sqlfmt(`
			DROP VIEW blob_links_with_types;
			CREATE VIEW blob_links_with_types (
			    source,
			    source_type,
			    link_type,
			    target,
			    target_type
			) AS
			SELECT
			    bl.source,
			    COALESCE(sb1.type, 'Raw') AS source_type,
			    bl.type AS link_type,
			    bl.target,
			    COALESCE(sb2.type, CASE WHEN b2.codec = 85 AND b2.size >= 0 THEN 'Raw' END) AS target_type
			FROM blob_links bl
			LEFT JOIN structural_blobs sb1 ON sb1.id = bl.source
			LEFT JOIN structural_blobs sb2 ON sb2.id = bl.target
			LEFT JOIN blobs b2 ON b2.id = bl.target;
		`))
	}},
	// Drop the per-generation comment columns. document_comment_stats replaced
	// them, and indexing kept writing them for every comment while nothing read
	// them. last_comment is a foreign key, which SQLite can't drop as a column,
	// so the table is rebuilt with its rows. No reindex is needed.
	{Version: "2026-11-26.024551", Run: func(_ *Store, conn *sqlite.Conn) error {
		hasComments, err := sqlitex.QueryOne[int](conn, `SELECT EXISTS (SELECT 1 FROM pragma_table_info('document_generations') WHERE name = 'comment_count')`)
		if err != nil {
			return err
		}

		if hasComments == 0 {
			return nil
		}

		return sqlitex.ExecScript(conn, sqlfmt(`
			DROP TABLE IF EXISTS document_generations_old;
			ALTER TABLE document_generations RENAME TO document_generations_old;
			CREATE TABLE document_generations (
			    resource INTEGER REFERENCES resources (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
			    generation INTEGER NOT NULL,
			    genesis TEXT NOT NULL,
			    heads JSON NOT NULL DEFAULT ('[]'),
			    change_count INTEGER NOT NULL DEFAULT (0),
			    genesis_change_time INTEGER NOT NULL,
			    last_change_time INTEGER NOT NULL DEFAULT (0),
			    last_tombstone_ref_time INTEGER NOT NULL DEFAULT (0),
			    last_alive_ref_time INTEGER NOT NULL DEFAULT (0),
			    is_deleted GENERATED ALWAYS AS (last_tombstone_ref_time > last_alive_ref_time) VIRTUAL,
			    authors JSON NOT NULL DEFAULT ('[]'),
			    changes BLOB,
			    visibility TEXT NOT NULL DEFAULT '',
			    visibility_timestamp INTEGER NOT NULL DEFAULT 0,
			    PRIMARY KEY (resource, generation, genesis)
			) WITHOUT ROWID;
			INSERT INTO document_generations (
			    resource, generation, genesis, heads, change_count, genesis_change_time, last_change_time,
			    last_tombstone_ref_time, last_alive_ref_time, authors, changes, visibility, visibility_timestamp
			)
			SELECT
			    resource, generation, genesis, heads, change_count, genesis_change_time, last_change_time,
			    last_tombstone_ref_time, last_alive_ref_time, authors, changes, visibility, visibility_timestamp
			FROM document_generations_old;
			DROP TABLE document_generations_old;
		`))
	}},

	// Index each distinct text once. The full-text table keeps only the text,
	// fts_texts finds an already indexed text by its hash, and fts_index records
	// every occurrence of a text, including blocks that only moved, which now
	// point at their existing text instead of copying it. Embeddings, keyed by
	// the full-text row, are then computed once per text. The rebuild needs a
	// reindex, which also clears and recomputes the embeddings.
	{Version: "2026-11-26.012715", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			DROP TABLE IF EXISTS fts;
			CREATE VIRTUAL TABLE fts USING fts5(
			    raw_content
			);
			DROP TABLE IF EXISTS fts_texts;
			CREATE TABLE fts_texts (
			    id INTEGER PRIMARY KEY,
			    hash BLOB UNIQUE NOT NULL
			);
			DROP TABLE IF EXISTS fts_index;
			CREATE TABLE fts_index (
			    id INTEGER PRIMARY KEY,
			    text INTEGER,
			    blob_id INTEGER NOT NULL,
			    version TEXT NOT NULL,
			    block_id TEXT NOT NULL,
			    type TEXT NOT NULL,
			    ts INTEGER,
			    genesis_blob INTEGER
			);
			CREATE INDEX fts_index_by_text ON fts_index (text, type) WHERE text IS NOT NULL;
			CREATE INDEX fts_index_by_genesis_block ON fts_index (genesis_blob, block_id) WHERE text IS NOT NULL;
			CREATE INDEX fts_index_by_blob ON fts_index (blob_id);
			CREATE INDEX fts_index_by_version ON fts_index (version);
			CREATE INDEX fts_index_by_block ON fts_index (block_id);
			CREATE INDEX fts_index_by_type ON fts_index (type);
			CREATE INDEX fts_index_by_ts ON fts_index (ts);
			CREATE INDEX fts_index_by_genesis_blob ON fts_index (genesis_blob);
		`)); err != nil {
			return err
		}

		return scheduleReindex(conn)
	}},

	// Attribute comments and feed entries to the account they act for. Comment
	// identity is account authority + TSID: comments signed by an agent key on
	// behalf of an account belong to the account, so the live-comment table
	// (renamed to comments_live) is rebuilt with that compound key. Rotating
	// delegated keys keeps one comment, and unrelated authorities can never
	// compete for the same TSID. Author-filtered feeds key on the same
	// account-or-author expression for every blob type, so it gets an index over
	// all structural blobs, and one over comments alone.
	{Version: "2026-11-17.072139", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			DROP INDEX IF EXISTS structural_blobs_by_tsid;
			CREATE INDEX structural_blobs_by_tsid ON structural_blobs (extra_attrs->>'tsid', COALESCE(extra_attrs->>'account', author), ts DESC, extra_attrs->>'hash' DESC) WHERE extra_attrs->>'tsid' IS NOT NULL;
			CREATE INDEX IF NOT EXISTS structural_blobs_by_account ON structural_blobs (COALESCE(extra_attrs->>'account', author), ts);
			CREATE INDEX IF NOT EXISTS comments_by_account ON structural_blobs (COALESCE(extra_attrs->>'account', author)) WHERE type = 'Comment';

			DROP TABLE IF EXISTS comment_live;
			CREATE TABLE comments_live (
			    authority INTEGER REFERENCES public_keys (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
			    tsid TEXT NOT NULL,
			    blob_id INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
			    genesis TEXT NOT NULL,
			    resource INTEGER REFERENCES resources (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
			    ts INTEGER NOT NULL,
			    hash TEXT NOT NULL,
			    PRIMARY KEY (authority, tsid)
			) WITHOUT ROWID;
			CREATE INDEX comments_live_by_genesis ON comments_live (genesis, ts, hash, blob_id);
			CREATE INDEX comments_live_by_resource ON comments_live (resource, ts, hash, blob_id);
			CREATE INDEX comments_live_by_blob ON comments_live (blob_id);
		`)); err != nil {
			return err
		}

		return scheduleReindex(conn)
	}},

	// Rebuild document indexes. Drop the unreferenced-document index: its
	// writes and its RPC were disabled on 2026-09-15, the tables have stayed
	// empty since, and sidebar navigation now comes from Cards. A full
	// reindex then resolves document attributes by op ID, so the order changes
	// arrive in no longer matters, and derives navigation Cards and the other
	// derived document fields for every document. They change what readers see,
	// so they are derived during indexing, never by a lagging background job.
	{Version: "2026-11-16.135116", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			DROP INDEX IF EXISTS document_reference_targets_by_target;
			DROP TABLE IF EXISTS document_reference_targets;
			DROP TABLE IF EXISTS document_reference_summaries;
		`)); err != nil {
			return err
		}

		return scheduleReindex(conn)
	}},

	// Create Keyline's authority graph. Its tables are derived from Capability
	// blobs, so a full reindex fills them, and sync scopes are rebuilt under the
	// authority they now enforce.
	{Version: "2026-11-03.104504", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			DROP TABLE IF EXISTS keyline_edges;
			DROP TABLE IF EXISTS keyline_revocations;
			DROP TABLE IF EXISTS keyline_delegations;
			DROP TABLE IF EXISTS keyline_nodes;
			CREATE TABLE keyline_nodes (
				id INTEGER PRIMARY KEY,
				name TEXT UNIQUE NOT NULL CHECK (name != ''),
				blob_id INTEGER REFERENCES blobs (id) ON UPDATE CASCADE CHECK (blob_id > 0),
				ts INTEGER,
				blob_key TEXT CHECK (blob_key != ''),
				CHECK ((blob_id IS NULL AND ts IS NULL AND blob_key IS NULL) OR (blob_id IS NOT NULL AND ts IS NOT NULL AND blob_key IS NOT NULL))
			) STRICT;
			CREATE INDEX keyline_nodes_by_blob ON keyline_nodes (blob_id) WHERE blob_id IS NOT NULL;
			CREATE TABLE keyline_delegations (
				id TEXT UNIQUE NOT NULL CHECK (id != ''),
				issuer INTEGER NOT NULL REFERENCES keyline_nodes (id),
				audience INTEGER NOT NULL REFERENCES keyline_nodes (id),
				subject INTEGER NOT NULL REFERENCES keyline_nodes (id),
				power INTEGER NOT NULL CHECK (power BETWEEN 1 AND 4),
				blob_id INTEGER REFERENCES blobs (id) ON UPDATE CASCADE CHECK (blob_id > 0)
			) STRICT;
			CREATE TABLE keyline_revocations (
				id TEXT UNIQUE NOT NULL CHECK (id != ''),
				issuer INTEGER NOT NULL REFERENCES keyline_nodes (id),
				target TEXT NOT NULL CHECK (target != ''),
				blob_id INTEGER NOT NULL REFERENCES blobs (id) ON UPDATE CASCADE CHECK (blob_id > 0)
			) STRICT;
			CREATE INDEX keyline_outgoing ON keyline_delegations (subject, issuer, audience);
			CREATE INDEX keyline_delegations_by_issuer ON keyline_delegations (issuer);
			CREATE INDEX keyline_delegations_by_audience ON keyline_delegations (audience, subject);
			CREATE INDEX keyline_delegations_by_blob ON keyline_delegations (blob_id) WHERE blob_id IS NOT NULL;
			CREATE INDEX keyline_targeting ON keyline_revocations (target);
			CREATE INDEX keyline_revocations_by_issuer ON keyline_revocations (issuer);
			CREATE INDEX keyline_revocations_by_blob ON keyline_revocations (blob_id);
			CREATE TABLE keyline_edges (
				subject INTEGER NOT NULL REFERENCES keyline_nodes (id),
				audience INTEGER NOT NULL REFERENCES keyline_nodes (id),
				power INTEGER NOT NULL CHECK (power BETWEEN 1 AND 4),
				PRIMARY KEY (subject, audience)
			) STRICT, WITHOUT ROWID;
			CREATE INDEX keyline_edges_by_audience ON keyline_edges (audience, subject);
			UPDATE rbsr_scope SET materialized = 0 WHERE materialized = 1;
		`)); err != nil {
			return err
		}

		return scheduleReindex(conn)
	}},

	// Give the feed an index holding only redirecting Refs, so resolving moved
	// documents for a page no longer walks every blob sharing a genesis. Index
	// only: one scan of structural_blobs at startup, no reindex.
	{Version: "2026-10-13.102918", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, sqlfmt(`
			CREATE INDEX IF NOT EXISTS structural_blobs_by_redirect ON structural_blobs (genesis_blob, extra_attrs->>'redirect', resource) WHERE type = 'Ref' AND extra_attrs->>'redirect' != '';
		`))
	}},

	// Add independently backfilled summaries of references in published
	// document content. This is intentionally additive and does not schedule a
	// full blob reindex; the bounded document-fields worker populates it.
	{Version: "2026-09-09.120000", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, sqlfmt(`
			CREATE TABLE IF NOT EXISTS document_reference_summaries (
				resource INTEGER PRIMARY KEY REFERENCES resources (id) ON UPDATE CASCADE ON DELETE CASCADE,
				generation INTEGER NOT NULL,
				genesis TEXT NOT NULL,
				heads JSON NOT NULL,
				status INTEGER NOT NULL CHECK (status IN (1, 2)),
				has_self_query INTEGER NOT NULL DEFAULT 0
			) WITHOUT ROWID;
			CREATE TABLE IF NOT EXISTS document_reference_targets (
				parent INTEGER NOT NULL REFERENCES document_reference_summaries (resource) ON UPDATE CASCADE ON DELETE CASCADE,
				target_iri TEXT NOT NULL,
				PRIMARY KEY (parent, target_iri)
			) WITHOUT ROWID;
			CREATE INDEX IF NOT EXISTS document_reference_targets_by_target ON document_reference_targets (target_iri, parent);
		`))
	}},
	// Materialize comment activity so the document listings can read it instead of
	// deriving it per request. ListDirectory used to spend 53ms of a 60ms call
	// re-deciding which blob is the live version of every comment in the listed
	// scope, and GetAccount paid the same for its home document. Measured on a
	// 6.2 GB production database: ListDirectory 52ms -> 2.3ms, getDocumentInfo
	// 3.0ms -> 0.11ms.
	//
	// Keyed by genesis, so comment activity follows a document's identity rather
	// than its current path. See the schema comments on document_comment_stats.
	//
	// Reindex rather than backfill: both tables are derived from Comment blobs, and
	// indexComment maintains them, so replaying the blobs is both the simplest and
	// the most trustworthy way to fill them.
	{Version: "2026-09-07.100001", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			CREATE TABLE IF NOT EXISTS comment_live (
			    tsid TEXT PRIMARY KEY,
			    blob_id INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
			    genesis TEXT NOT NULL,
			    resource INTEGER REFERENCES resources (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
			    ts INTEGER NOT NULL
			) WITHOUT ROWID;

			CREATE INDEX IF NOT EXISTS comment_live_by_genesis ON comment_live (genesis, ts);
			CREATE INDEX IF NOT EXISTS comment_live_by_resource ON comment_live (resource, ts);
			CREATE INDEX IF NOT EXISTS comment_live_by_blob ON comment_live (blob_id);

			CREATE TABLE IF NOT EXISTS document_comment_stats (
			    genesis TEXT PRIMARY KEY,
			    comment_count INTEGER NOT NULL,
			    last_comment INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE,
			    last_comment_time INTEGER NOT NULL
			) WITHOUT ROWID;

			CREATE INDEX IF NOT EXISTS document_comment_stats_by_last_comment ON document_comment_stats (last_comment) WHERE last_comment IS NOT NULL;
		`)); err != nil {
			return err
		}

		return scheduleReindex(conn)
	}},

	// Feed ordering index. Both activity-feed queries sort by claimed time with a
	// LIMIT, and nothing could serve that ordering: structural_blobs_by_type leads
	// with `type`, so the feed's `type != 'Change'` filter can't range-scan it. The
	// planner materialized every surviving row — 40k of them, carrying the whole
	// extra_attrs JSONB — into a temp b-tree and then threw away all but 30.
	// Measured on a 6.2 GB production database: main feed query 175ms -> 0.05ms,
	// listMentionsCore 250ms -> 0.06ms (the index also flips its driving table from
	// a full resource_links scan to structural_blobs). No reindex needed: an index
	// is derived from rows that are already correct.
	{Version: "2026-09-07.100000", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, sqlfmt(`
			CREATE INDEX IF NOT EXISTS structural_blobs_by_ts ON structural_blobs (ts, id);
		`))
	}},

	// Stale-mark every maintained RBSR scope so it re-materializes lazily on
	// its next serve: earlier builds could leave permanent holes in rbsr_item
	// (Capability/Contact blobs missing from the advertised set — the oracle's
	// incompleteness flag was discarded, failed hook chunks were dropped, and
	// the cold-skip sweep never healed actively-served scopes whose
	// last_access had gone stale). Idempotent, and cheap: materialization is
	// lazy by design, so this only costs one collectBlobs per scope on first
	// touch after the upgrade.
	{Version: "2026-08-19.120000", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, sqlfmt(`
			UPDATE rbsr_scope SET materialized = 0 WHERE materialized = 1;
		`))
	}},

	// Move resolved document attributes out of the generation JSON envelope. A
	// kind tag preserves Seed's bool/int64 distinction, which SQLite's dynamic
	// INTEGER storage class cannot represent by itself. Reindex from blobs rather
	// than backfilling the old envelope, which lacks the complete CRDT ordering
	// tuple.
	{Version: "2026-08-06.170309", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			DROP TABLE IF EXISTS document_attributes;
			DROP TABLE IF EXISTS document_attribute_keys;

			CREATE TABLE IF NOT EXISTS document_attribute_keys (
				id INTEGER PRIMARY KEY,
				key TEXT NOT NULL,
				search_key TEXT NOT NULL,
				UNIQUE (key)
			) STRICT;

			CREATE INDEX document_attribute_keys_by_search ON document_attribute_keys (search_key, key);

			CREATE TABLE IF NOT EXISTS document_attributes (
				resource INTEGER REFERENCES resources (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
				key INTEGER REFERENCES document_attribute_keys (id) ON UPDATE CASCADE ON DELETE RESTRICT NOT NULL,
				kind TEXT NOT NULL,
				value,
				timestamp INTEGER NOT NULL,
				operation INTEGER NOT NULL,
				actor INTEGER NOT NULL,
				PRIMARY KEY (resource, key)
			) WITHOUT ROWID;

			DROP INDEX IF EXISTS document_generations_by_redirect;

			CREATE INDEX document_attributes_by_key ON document_attributes (key, kind, value);
		`)); err != nil {
			return err
		}

		hasVisibility, err := sqlitex.QueryOne[int](conn, `SELECT EXISTS (SELECT 1 FROM pragma_table_info('document_generations') WHERE name = 'visibility')`)
		if err != nil {
			return err
		}
		if hasVisibility == 0 {
			if err := sqlitex.ExecScript(conn, `
				ALTER TABLE document_generations ADD COLUMN visibility TEXT NOT NULL DEFAULT '';
				ALTER TABLE document_generations ADD COLUMN visibility_timestamp INTEGER NOT NULL DEFAULT 0;
			`); err != nil {
				return err
			}
		}

		hasMetadata, err := sqlitex.QueryOne[int](conn, `SELECT EXISTS (SELECT 1 FROM pragma_table_info('document_generations') WHERE name = 'metadata')`)
		if err != nil {
			return err
		}
		if hasMetadata != 0 {
			if err := sqlitex.Exec(conn, `ALTER TABLE document_generations DROP COLUMN metadata`, nil); err != nil {
				return err
			}
		}

		return scheduleReindex(conn)
	}},
	// This is a bug-fix migration which re-creates the RBSR-related tables if they are missing.
	// Some users have reported daemon startup issues that's caused by these tables missing.
	// During the development of this feature we did some weird things and seems like we might have updated a past migration
	// without bumping its version number, and it could be that some users have ran those pre-release versions.
	// This migration simply ensures those tables exist.
	{Version: "2026-08-05.103117", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, sqlfmt(`
			DROP TABLE IF EXISTS rbsr_item;
			DROP TABLE IF EXISTS rbsr_scope;
			CREATE TABLE IF NOT EXISTS rbsr_scope (
			    id INTEGER PRIMARY KEY,
			    iri TEXT NOT NULL,
			    kind INTEGER NOT NULL,
			    materialized INTEGER NOT NULL DEFAULT 0,
			    last_access INTEGER NOT NULL DEFAULT 0,
			    UNIQUE (iri, kind)
			);
			CREATE TABLE IF NOT EXISTS rbsr_item (
			    scope INTEGER NOT NULL REFERENCES rbsr_scope (id) ON UPDATE CASCADE ON DELETE CASCADE,
			    blob INTEGER NOT NULL REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE,
			    PRIMARY KEY (scope, blob)
			) WITHOUT ROWID;
			CREATE INDEX IF NOT EXISTS rbsr_item_by_blob ON rbsr_item (blob);
		`))
	}},
	// Add an expression index on the redirect target of document generations, so
	// that the comment-activity aggregation in document listings can walk redirect
	// chains with indexed lookups instead of scanning the whole table.
	{Version: "2026-07-28.193121", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, sqlfmt(`
			DROP INDEX IF EXISTS document_generations_by_redirect;
			CREATE INDEX document_generations_by_redirect ON document_generations ((metadata->>'$."$db.redirect".v')) WHERE metadata->>'$."$db.redirect".v' IS NOT NULL;
		`))
	}},
	// Reindex to backfill the derived fallback-cover image (see
	// blob.FirstImageInContentAttr), so directory cards can render a thumbnail
	// from fast metadata instead of fetching each child's full document.
	{Version: "2026-07-28.104351", Run: func(_ *Store, conn *sqlite.Conn) error {
		return scheduleReindex(conn)
	}},
	// Add the embeddings_index bookkeeping table: one row per fts entry that has
	// been embedded. The vec0 embeddings table can't be indexed on fts_id, so the
	// embedder's pending scan had to full-scan the vector table on every pass;
	// this table gives that anti-join an integer primary key to probe. Backfilled from the
	// existing embeddings so already-embedded content isn't re-embedded.
	{Version: "2026-07-24.124310", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, sqlfmt(`
			DROP TABLE IF EXISTS embeddings_index;
			CREATE TABLE embeddings_index (
			    fts_id INTEGER PRIMARY KEY
			);
			INSERT OR IGNORE INTO embeddings_index (fts_id)
			SELECT DISTINCT fts_id FROM embeddings WHERE fts_id IS NOT NULL;
		`))
	}},
	// Add the maintained RBSR fingerprint index tables (rbsr_scope / rbsr_item).
	// They're derived, incremental acceleration for syncing and re-materialize
	// lazily, so the migration only needs to create the empty tables.
	{Version: "2026-06-09.094401", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, sqlfmt(`
			DROP TABLE IF EXISTS rbsr_item;
			DROP TABLE IF EXISTS rbsr_scope;
			CREATE TABLE rbsr_scope (
			    id INTEGER PRIMARY KEY,
			    iri TEXT NOT NULL,
			    kind INTEGER NOT NULL,
			    materialized INTEGER NOT NULL DEFAULT 0,
			    last_access INTEGER NOT NULL DEFAULT 0,
			    UNIQUE (iri, kind)
			);
			CREATE TABLE rbsr_item (
			    scope INTEGER NOT NULL REFERENCES rbsr_scope (id) ON UPDATE CASCADE ON DELETE CASCADE,
			    blob INTEGER NOT NULL REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE,
			    PRIMARY KEY (scope, blob)
			) WITHOUT ROWID;
			CREATE INDEX rbsr_item_by_blob ON rbsr_item (blob);
		`))
	}},
	// Drop the UNIQUE constraint from peers.addresses. Two peers can legitimately
	// share an address set (relay-shared, NAT-shared, address reuse after a peer
	// leaves) and the old constraint aborted entire bulk peer-exchange INSERTs
	// on the first colliding row.
	{Version: "2026-05-19.151347", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, sqlfmt(`
			CREATE TABLE peers_tmp AS SELECT id, pid, addresses, explicitly_connected, created_at, updated_at FROM peers;
			DROP TABLE peers;
			CREATE TABLE peers (
			    id INTEGER PRIMARY KEY,
			    pid TEXT UNIQUE NOT NULL,
			    addresses TEXT NOT NULL,
			    explicitly_connected BOOLEAN DEFAULT false NOT NULL,
			    created_at INTEGER DEFAULT (strftime('%s', 'now')) NOT NULL,
			    updated_at INTEGER DEFAULT (strftime('%s', 'now')) NOT NULL
			);
			INSERT INTO peers (id, pid, addresses, explicitly_connected, created_at, updated_at)
			    SELECT id, pid, addresses, explicitly_connected, created_at, updated_at FROM peers_tmp;
			DROP TABLE peers_tmp;
		`))
	}},
	// Reindex to recompute comment counts after deduping edited/deleted comment blobs.
	{Version: "2026-05-11.010000", Run: func(_ *Store, conn *sqlite.Conn) error {
		return scheduleReindex(conn)
	}},
	// Marker migration for the vault production data-dir version bump.
	{Version: "2026-04-19.010000", Run: func(_ *Store, _ *sqlite.Conn) error {
		return nil
	}},
	// Add domains table for caching domain configurations.
	{Version: "2026-04-08.010000", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, sqlfmt(`
			CREATE TABLE IF NOT EXISTS domains (
				domain TEXT PRIMARY KEY NOT NULL,
				last_check INTEGER,
				last_status TEXT NOT NULL DEFAULT 'unknown',
				last_success INTEGER,
				last_config JSON,
				last_error TEXT
			) WITHOUT ROWID;
		`))
	}},
	// Reindexing to populate effective contact accounts for delegated signers.
	{Version: "2026-03-13.010000", Run: func(_ *Store, conn *sqlite.Conn) error {
		return scheduleReindex(conn)
	}},
	// Reindexing to fix convergence of duplicate-timestamp metadata.
	{Version: "2026-02-26.235349", Run: func(_ *Store, conn *sqlite.Conn) error {
		return scheduleReindex(conn)
	}},
	// Reindexing the database after private documents fix.
	{Version: "2026-02-20.101920", Run: func(_ *Store, conn *sqlite.Conn) error {
		return scheduleReindex(conn)
	}},
	// Delete content of embeddings table before reindexing with new schema.
	{Version: "2026-01-24.1", Run: func(_ *Store, conn *sqlite.Conn) error {
		// Drop first to make idempotent (vec0 doesn't support IF NOT EXISTS).
		if err := sqlitex.ExecScript(conn, "DROP TABLE IF EXISTS embeddings;"); err != nil {
			return err
		}
		return sqlitex.ExecScript(conn, sqlfmt(`
			CREATE VIRTUAL TABLE embeddings USING vec0(
    			multilingual_minilm_l12_v2 int8[384] distance_metric=cosine,
				fts_id int
			);
		`))
	}},
	{Version: "2025-12-30.173837", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, sqlfmt(`
			DROP VIEW public_blobs;

			CREATE VIEW public_blobs AS
			SELECT id FROM blob_visibility WHERE space = 0;
		`))
	}},
	{Version: "2025-12-30.173836", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, "CREATE INDEX blob_visibility_by_space ON blob_visibility (space, id);")
	}},
	{Version: "2025-12-07.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		// Migrate from public_blobs table to blob_visibility table with space tracking.
		if err := scheduleReindex(conn); err != nil {
			return err
		}
		return sqlitex.ExecScript(conn, sqlfmt(`
			DROP TABLE public_blobs;

			CREATE TABLE blob_visibility (
			    id INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
			    space INTEGER NOT NULL,
			    PRIMARY KEY (id, space)
			) WITHOUT ROWID;

			CREATE VIEW public_blobs AS
			SELECT DISTINCT id FROM blob_visibility WHERE space = 0;
		`))
	}},
	{Version: "2025-11-18.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := scheduleReindex(conn); err != nil {
			return err
		}
		return sqlitex.ExecScript(conn, sqlfmt(`
			CREATE TABLE public_blobs (
    			id INTEGER PRIMARY KEY REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL
       		) WITHOUT ROWID;

			CREATE VIEW blob_links_with_types (
			    source,
			    source_type,
			    link_type,
			    target,
			    target_type
			) AS
		    SELECT
		        bl.source,
		        COALESCE(sb1.type, 'Raw') AS source_type,
		        bl.type AS link_type,
		        bl.target,
		        COALESCE(sb2.type, 'Raw') AS target_type
		    FROM blob_links bl
		    LEFT JOIN structural_blobs sb1 ON sb1.id = bl.source
		    LEFT JOIN structural_blobs sb2 ON sb2.id = bl.target;

			CREATE TABLE blob_visibility_rules (
			    source_type TEXT NOT NULL,
			    link_type TEXT NOT NULL,
			    target_type TEXT NOT NULL,
				PRIMARY KEY (source_type, link_type, target_type)
			) WITHOUT ROWID;

			INSERT INTO blob_visibility_rules VALUES
			('Change', 'change/dep', 'Change'),
			('Ref', 'ref/head', 'Change'),
			('*', '*', 'DagPB'),
			('*', '*', 'Raw');
		`))
	}},

	{Version: "2025-08-04.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		// Remove trailing slashes from subscription IRIs and add a DB check to avoid it.
		return sqlitex.ExecScript(conn, sqlfmt(`
			ALTER TABLE subscriptions RENAME TO subscriptions_old;
			CREATE TABLE subscriptions (
			    id INTEGER PRIMARY KEY,
			    iri TEXT UNIQUE NOT NULL CHECK (iri NOT LIKE '%/'),
			    is_recursive BOOLEAN DEFAULT false NOT NULL,
			    insert_time INTEGER DEFAULT (strftime('%s', 'now')) NOT NULL
			);
			INSERT OR IGNORE INTO subscriptions
			SELECT id, rtrim(iri, '/'), is_recursive, insert_time
			FROM subscriptions_old;
			DROP TABLE subscriptions_old;
		`))
	}},
	{Version: "2025-07-30.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		// Reindexing to take into account delete blobcks changes into fts.
		return scheduleReindex(conn)
	}},
	{Version: "2025-07-29.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		// Reindexing to take into account move blocks changes into fts.
		return scheduleReindex(conn)
	}},
	{Version: "2025-07-28.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			DROP INDEX structural_blobs_by_tsid;
			CREATE INDEX structural_blobs_by_tsid ON structural_blobs (extra_attrs->>'tsid', author) WHERE extra_attrs->>'tsid' IS NOT NULL;
		`)); err != nil {
			return err
		}
		return scheduleReindex(conn)
	}},
	{Version: "2025-07-25.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			ALTER TABLE fts_index
			ADD COLUMN ts INTEGER;
			`)); err != nil {
			return err
		}
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			ALTER TABLE fts_index
			ADD COLUMN genesis_blob INTEGER;
			`)); err != nil {
			return err
		}
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			CREATE INDEX fts_index_by_ts ON fts_index (ts);
			`)); err != nil {
			return err
		}
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			CREATE INDEX fts_index_by_genesis_blob ON fts_index (genesis_blob);
			`)); err != nil {
			return err
		}
		// Reindexing to fix comment causality issues again.
		return scheduleReindex(conn)
	}},
	{Version: "2025-07-22.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		// Reindexing to fix comment causality issues again.
		return scheduleReindex(conn)
	}},
	{Version: "2025-07-15.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			DROP TABLE IF EXISTS fts;

			CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
				raw_content,
				type UNINDEXED,
				blob_id UNINDEXED,
				block_id UNINDEXED,
				version UNINDEXED
			);

			DROP TABLE IF EXISTS fts_index;

			CREATE TABLE IF NOT EXISTS fts_index (
				rowid INTEGER PRIMARY KEY,
				blob_id INTEGER NOT NULL,
				version TEXT NOT NULL,
				block_id TEXT NOT NULL,
				type TEXT NOT NULL
			) WITHOUT ROWID;
			CREATE INDEX fts_index_by_blob ON fts_index (blob_id);
			CREATE INDEX fts_index_by_version ON fts_index (version);
			CREATE INDEX fts_index_by_block ON fts_index (block_id);
			CREATE INDEX fts_index_by_type ON fts_index (type);
		`)); err != nil {
			return err
		}

		return scheduleReindex(conn)
	}},
	{Version: "2025-07-09.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		// Reindexing to fix comment causality issues again.
		return scheduleReindex(conn)
	}},
	{Version: "2025-07-03.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		// Add blob type to the index.
		return sqlitex.ExecScript(conn, sqlfmt(`
			DROP INDEX IF EXISTS structural_blobs_by_resource;
			CREATE INDEX IF NOT EXISTS structural_blobs_by_resource ON structural_blobs (resource, type);
		`))
	}},
	{Version: "2025-06-30.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		// Reindexing to fix comment causality issues.
		return scheduleReindex(conn)
	}},
	{Version: "2025-06-20.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			CREATE INDEX structural_blobs_by_tsid ON structural_blobs (extra_attrs->>'tsid') WHERE extra_attrs->>'tsid' IS NOT NULL;
		`)); err != nil {
			return err
		}

		return scheduleReindex(conn)
	}},
	{Version: "2025-06-19.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		// Reindexing to add Profiles to search.
		return scheduleReindex(conn)
	}},
	{Version: "2025-06-12.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		// Reindexing to add IDs for comments.
		return scheduleReindex(conn)
	}},
	{Version: "2025-06-09.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		// Reindexing to get the home document titles in search.
		return scheduleReindex(conn)
	}},
	{Version: "2025-06-02.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		// Reindexing to add IDs for contacts.
		return scheduleReindex(conn)
	}},
	{Version: "2025-05-25.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			CREATE INDEX contacts_by_subject ON structural_blobs (extra_attrs->>'subject', ts, author) WHERE type = 'Contact';
			CREATE INDEX structural_blobs_by_type ON structural_blobs (type, ts, resource, author);
		`)); err != nil {
			return err
		}
		return nil
	}},
	{Version: "2025-05-22.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		// Reindexing to support having profiles without home documents.
		return scheduleReindex(conn)
	}},
	{Version: "2025-04-28.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			DROP TABLE IF EXISTS fts5;
		`)); err != nil {
			return err
		}
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
				raw_content,
				type,
				blob_id,
				block_id,
				version
			);
		`)); err != nil {
			return err
		}
		return scheduleReindex(conn)
	}},
	{Version: "2025-04-14.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, sqlfmt(`
			CREATE INDEX profiles_by_alias ON structural_blobs (extra_attrs->>'alias', author) WHERE type = 'Profile' AND extra_attrs->>'alias' IS NOT NULL;
		`))
	}},
	{Version: "2025-03-27.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			CREATE INDEX capabilities_by_delegate ON structural_blobs (extra_attrs->>'del', resource, author) WHERE type = 'Capability';
		`)); err != nil {
			return err
		}

		return scheduleReindex(conn)
	}},
	{Version: "2025-02-06.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, sqlfmt(`
			DROP VIEW IF EXISTS meta_view;
		`))
	}},
	{Version: "2025-02-02.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := scheduleReindex(conn); err != nil {
			return err
		}

		return sqlitex.ExecScript(conn, sqlfmt(`
			CREATE TABLE IF NOT EXISTS stashed_blobs (
			    id INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
			    reason TEXT NOT NULL,
			    extra_attrs JSON NOT NULL,
				PRIMARY KEY (id, reason, extra_attrs)
			) WITHOUT ROWID;
		`))
	}},
	{Version: "2025-01-16.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		return scheduleReindex(conn)
	}},
	{Version: "2025-01-09.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, sqlfmt(`
			CREATE TABLE unread_resources (
			    iri TEXT PRIMARY KEY NOT NULL
			) WITHOUT ROWID;
		`))
	}},
	{Version: "2025-01-01.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		return scheduleReindex(conn)
	}},
	{Version: "2024-12-16.02", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := sqlitex.ExecScript(conn, sqlfmt(`
			CREATE TABLE spaces (
				id TEXT PRIMARY KEY CHECK (id != ''),
				last_comment INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE,
				last_comment_time INTEGER NOT NULL DEFAULT (0),
				comment_count INTEGER NOT NULL DEFAULT (0),
				last_change_time INTEGER NOT NULL DEFAULT (0)
			) WITHOUT ROWID;

			CREATE INDEX spaces_by_last_comment ON spaces (last_comment) WHERE last_comment IS NOT NULL;

			CREATE TABLE document_generations (
				resource INTEGER REFERENCES resources (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
				generation INTEGER NOT NULL,
				genesis TEXT NOT NULL,
				heads JSON NOT NULL DEFAULT ('[]'),
				change_count INTEGER NOT NULL DEFAULT (0),
				genesis_change_time INTEGER NOT NULL,
				last_change_time INTEGER NOT NULL DEFAULT (0),
				last_tombstone_ref_time INTEGER NOT NULL DEFAULT (0),
				last_alive_ref_time INTEGER NOT NULL DEFAULT (0),
				is_deleted GENERATED ALWAYS AS (last_tombstone_ref_time > last_alive_ref_time) VIRTUAL,
				last_comment INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE,
			    last_comment_time INTEGER NOT NULL DEFAULT (0),
				last_activity_time GENERATED ALWAYS AS (MAX(last_comment_time, last_alive_ref_time)) VIRTUAL,
			    comment_count INTEGER NOT NULL DEFAULT (0),
				authors JSON NOT NULL DEFAULT ('[]'),
				metadata JSON NOT NULL DEFAULT ('{}'),
				changes BLOB,
				PRIMARY KEY (resource, generation, genesis)
			) WITHOUT ROWID;

			CREATE INDEX document_generations_by_last_comment ON document_generations (last_comment) WHERE last_comment IS NOT NULL;
		`)); err != nil {
			return err
		}

		return scheduleReindex(conn)
	}},
	{Version: "2024-11-27.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, sqlfmt(`DELETE FROM wallets`)) // User will have to recreate the wallet
	}},
	{Version: "2024-11-11.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		if err := sqlitex.ExecScript(conn, "DROP TABLE IF EXISTS deleted_resources;"); err != nil {
			return err
		}

		return scheduleReindex(conn)
	}},
	{Version: "2024-11-01.01", Run: func(_ *Store, conn *sqlite.Conn) error {
		return sqlitex.ExecScript(conn, sqlfmt(`
			DROP TABLE IF EXISTS wallets;
			CREATE TABLE wallets (
				id TEXT PRIMARY KEY,
				account INTEGER REFERENCES public_keys (id) ON DELETE CASCADE NOT NULL,
				type TEXT CHECK( type IN ('lnd','lndhub.go','lndhub') ) NOT NULL DEFAULT 'lndhub.go',
				address TEXT NOT NULL,
				login BLOB NOT NULL,
				password BLOB NOT NULL,
				token BLOB,
				name TEXT NOT NULL
			);
			CREATE INDEX wallets_by_account ON wallets (account);
			DELETE FROM kv WHERE key = 'default_wallet';
			DELETE FROM kv WHERE key = 'lndhub_login_signature';
		`))
	}},
	// New beginning.
	{Version: "2024-10-19.01", Run: func(_ *Store, _ *sqlite.Conn) error {
		return nil
	}},
}

func init() {
	// Reversing the migrations because all the code depends on them being in ascending order (newest in the end),
	// but for humans it's easier to write them the other way around, to prevent having to scroll the list to the bottom when it grows.
	slices.Reverse(migrations)
}

// FileCodecRepairKey is the kv key that asks the blob index to correct, once,
// the file roots stored as raw blocks. The index deletes it when it's done.
const FileCodecRepairKey = "file_codec_repair"

// PlacementsUpgradeKey is the kv key that asks the next reindex to work out
// blob placements from the signed data, once, as the upgrade to areas did.
// The reindex deletes it when it's done.
const PlacementsUpgradeKey = "placements_upgrade"

func scheduleReindex(conn *sqlite.Conn) error {
	return SetKV(context.Background(), conn, "last_reindex_time", "", true)
}

func desiredVersion() string {
	ver := migrations[len(migrations)-1].Version
	if ver == "" {
		panic("BUG: couldn't find the desired storage schema version")
	}

	return ver
}

const (
	keysDir = "keys"
	dbDir   = "db"

	devicePrivateKeyPath = keysDir + "/libp2p_id_ed25519"

	versionFilename = "VERSION"
)

// MigrationStatus describes the schema version of a data directory relative to this build.
type MigrationStatus struct {
	// CurrentVersion is the version of the data directory. Empty if the directory is not initialized.
	CurrentVersion string
	// DesiredVersion is the latest version this build knows about.
	DesiredVersion string
	// Pending lists the versions of the migrations that [Open] would apply, in order.
	Pending []string
}

// CheckMigrations reports which migrations [Open] would apply to the data directory, without modifying anything.
// An uninitialized data directory reports no pending migrations.
func CheckMigrations(dataDir string) (MigrationStatus, error) {
	ver, err := readVersionFile(dataDir)
	if err != nil {
		return MigrationStatus{}, fmt.Errorf("failed to read version file: %w", err)
	}

	status := MigrationStatus{
		CurrentVersion: ver,
		DesiredVersion: desiredVersion(),
	}

	if ver == "" {
		return status, nil
	}

	pending, err := pendingMigrations(dataDir, ver)
	if err != nil {
		return status, err
	}

	for _, m := range pending {
		status.Pending = append(status.Pending, m.Version)
	}

	return status, nil
}

// pendingMigrations returns the migrations needed to bring the data directory from currentVersion to the desired version.
func pendingMigrations(dataDir, currentVersion string) ([]migration, error) {
	desiredVersion := desiredVersion()
	if currentVersion > desiredVersion {
		return nil, fmt.Errorf("OLD VERSION: you are running an old version of Seed: your data dir version is %q and it can't be downgraded to %q", currentVersion, desiredVersion)
	}

	idx, ok := slices.BinarySearchFunc(migrations, currentVersion, func(m migration, target string) int {
		if m.Version == target {
			return 0
		}

		if m.Version < target {
			return -1
		}

		return +1
	})
	if !ok {
		return nil, fmt.Errorf("BREAKING CHANGE: this version of Seed is incompatible with your existing data: remove your data directory located in %q", dataDir)
	}

	return migrations[idx+1:], nil
}

func (s *Store) migrate(currentVersion string) error {
	// Running migrations if necessary.
	{
		pending, err := pendingMigrations(s.path, currentVersion)
		if err != nil {
			return err
		}

		conn, release, err := s.db.WriteConn(context.Background())
		if err != nil {
			return err
		}
		defer release()

		if len(pending) > 0 {
			// There's no easy way to lock the entire database for a long time to prevent other connections to access it.
			// PRAGMA locking_mode = EXCLUSIVE doesn't seem to work as expected, or at least it doesn't fit this use case.
			// We attempt to work around this by starting an immediate transaction for the entire migration process.
			// We use savepoints for each migration, but we still may hit some limitations if transaction gets too big.
			// Hopefully this will never happen in practice.
			if err := sqlitex.ExecTransient(conn, "BEGIN IMMEDIATE;", nil); err != nil {
				return err
			}

			for _, mig := range pending {
				// In case of a problem like a power outage, we could end up with an applied migration,
				// but without the version file being written, in which case things will be bad.
				// To reduce this risk to some extent, we write the version file after each migration.
				// We should also make migrations idempotent as much as we can.
				//
				// TODO(burdiyan): maybe move the version information into the database so everything could be done atomically,
				// or implement some sort of recovery mechanism for these situations.

				save := sqlitex.Save(conn)
				if err := mig.Run(s, conn); err != nil {
					return err
				}
				save(&err)
				if err != nil {
					return err
				}

				if err := writeVersionFile(s.path, mig.Version); err != nil {
					return fmt.Errorf("failed to write version file: %w", err)
				}
			}

			// We need to unlock the database so it be used after we've done the migration.
			if err := sqlitex.ExecTransient(conn, "COMMIT;", nil); err != nil {
				return err
			}
		}
	}

	// Preparing the device key.
	{
		kp, err := readDeviceKeyFile(s.path)
		if err != nil {
			return fmt.Errorf("failed to load device key from file: %w", err)
		}

		if s.device.Libp2pKey() != nil {
			if !s.device.Libp2pKey().Equals(kp.Libp2pKey()) {
				return fmt.Errorf("device key loaded from file (%s) doesn't match the desired key (%s)", kp.PeerID(), s.device.PeerID())
			}
		} else {
			s.device = kp
		}
	}

	return nil
}

func readVersionFile(dir string) (string, error) {
	data, err := os.ReadFile(filepath.Join(dir, versionFilename))
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}

	return string(data), err
}

func writeVersionFile(dir, version string) error {
	return os.WriteFile(filepath.Join(dir, versionFilename), []byte(version), 0600)
}

func writeDeviceKeyFile(dir string, pk crypto.PrivKey) error {
	data, err := crypto.MarshalPrivateKey(pk)
	if err != nil {
		return err
	}

	return os.WriteFile(filepath.Join(dir, devicePrivateKeyPath), data, 0600)
}

func readDeviceKeyFile(dir string) (kp *core.KeyPair, err error) {
	data, err := os.ReadFile(filepath.Join(dir, devicePrivateKeyPath))
	if err != nil {
		return kp, fmt.Errorf("failed to read the file: %w", err)
	}

	pk, err := crypto.UnmarshalPrivateKey(data)
	if err != nil {
		return kp, fmt.Errorf("failed to unmarshal private key for device: %w", err)
	}

	return core.KeyPairFromLibp2p(pk)
}
