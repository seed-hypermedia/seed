// Package entities implements the Entities API.
package entities

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"seed/backend/api/documents/v3alpha/docmodel"
	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/core"
	entpb "seed/backend/genproto/entities/v1alpha"
	"seed/backend/hlc"
	"seed/backend/hmnet/syncing"
	"seed/backend/llm"
	"seed/backend/storage/sqlaccess"
	"seed/backend/util/apiutil"
	"seed/backend/util/dqb"
	"seed/backend/util/errutil"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/ipfs/go-cid"

	"github.com/sahilm/fuzzy"
	"google.golang.org/grpc/codes"
	status "google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/timestamppb"

	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"go.uber.org/zap"
	"google.golang.org/grpc"
)

// Discoverer is an interface for discovering objects.
type Discoverer interface {
	// TouchHotTask returns or creates a discovery task for the given parameters.
	// The task is ephemeral (evicts when not called) unless a subscription exists for the same IRI.
	// Refresh discards a stale result or restarts an in-flight search.
	TouchHotTask(key syncing.DiscoveryKey, refresh bool) syncing.TaskInfo
}

// Server implements Entities API.
type Server struct {
	entpb.UnimplementedEntitiesServer

	cfg      config.Base
	db       *sqlitex.Pool
	disc     Discoverer
	embedder llm.LightEmbedder
	log      *zap.Logger
}

// NewServer creates a new entities server.
func NewServer(cfg config.Base, db *sqlitex.Pool, disc Discoverer, embedder llm.LightEmbedder, log *zap.Logger) *Server {
	return &Server{
		cfg:      cfg,
		db:       db,
		disc:     disc,
		embedder: embedder,
		log:      log,
	}
}

// RegisterServer registers the server with the gRPC server.
func (srv *Server) RegisterServer(rpc grpc.ServiceRegistrar) {
	entpb.RegisterEntitiesServer(rpc, srv)
}

// validIriFilterRe validates iri_filter to prevent GLOB injection.
var validIriFilterRe = regexp.MustCompile(`^hm://[a-zA-Z0-9_\-./\*\?\[\]]*$`)

func isValidIriFilter(s string) bool {
	return validIriFilterRe.MatchString(s)
}

// readableAreas returns what the caller may see, to bind for blob.SQLBlobReadable.
func (srv *Server) readableAreas(ctx context.Context) (areas any, err error) {
	if !srv.cfg.ServerMode {
		return nil, nil
	}

	err = srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		areas, err = blob.ReadableAreas(ctx, conn, true)
		return err
	})

	return areas, err
}

const (
	lastResultTTL = time.Second * 20 // we cache the previous discovery result for this long
	taskTTL       = time.Second * 40 // if the frontend didn't request discovery for this long we discard the task
)

// DiscoverEntity implements the Entities server.
func (srv *Server) DiscoverEntity(_ context.Context, in *entpb.DiscoverEntityRequest) (*entpb.DiscoverEntityResponse, error) {
	if srv.disc == nil {
		return nil, status.Errorf(codes.FailedPrecondition, "discovery is not enabled")
	}

	var (
		iri       blob.IRI
		recursive bool
		depthOne  bool
		blobTypes []string
	)

	if in.Id != "" {
		if in.Account != "" || in.Path != "" || in.Recursive {
			return nil, status.Error(codes.InvalidArgument, "id is mutually exclusive with account, path, and recursive")
		}
		t, err := parseDiscoveryURL(in.Id)
		if err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "bad id: %v", err)
		}
		iri = t.IRI
		recursive = t.Recursive
		depthOne = t.DepthOne
		blobTypes = t.BlobTypes
	} else {
		if in.Account == "" {
			return nil, errutil.MissingArgument("account")
		}

		in.Account = strings.TrimPrefix(in.Account, "hm://")
		in.Path = strings.TrimSuffix(in.Path, "/")

		acc, err := core.DecodePrincipal(in.Account)
		if err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "bad account: %v", err)
		}

		iri, err = blob.NewIRI(acc, in.Path)
		if err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "bad IRI: %v", err)
		}

		recursive = in.Recursive
	}

	if _, err := blob.Version(in.Version).Parse(); err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "invalid version %q: %v", in.Version, err)
	}

	// Delegate to syncing service for task management.
	info := srv.disc.TouchHotTask(syncing.DiscoveryKey{
		IRI: iri, Version: blob.Version(in.Version), Recursive: recursive,
		DepthOne: depthOne, BlobTypes: syncing.BlobTypesString(blobTypes),
	}, in.Refresh)

	resp := &entpb.DiscoverEntityResponse{
		Version:  info.Result.String(),
		State:    stateToProto(info.State),
		Progress: progressToProto(info.Progress),
	}

	if info.LastErr != nil {
		resp.LastError = info.LastErr.Error()
	}

	if !info.LastResultTime.IsZero() {
		resp.LastResultTime = timestamppb.New(info.LastResultTime)
		resp.ResultExpireTime = timestamppb.New(info.LastResultTime.Add(lastResultTTL))
	}

	return resp, nil
}

func stateToProto(state syncing.TaskState) entpb.DiscoveryTaskState {
	switch state {
	case syncing.TaskStateIdle:
		return entpb.DiscoveryTaskState_DISCOVERY_TASK_STARTED
	case syncing.TaskStateInProgress:
		return entpb.DiscoveryTaskState_DISCOVERY_TASK_IN_PROGRESS
	case syncing.TaskStateCompleted:
		return entpb.DiscoveryTaskState_DISCOVERY_TASK_COMPLETED
	default:
		return entpb.DiscoveryTaskState_DISCOVERY_TASK_STARTED
	}
}

func progressToProto(prog *syncing.Progress) *entpb.DiscoveryProgress {
	if prog == nil {
		return &entpb.DiscoveryProgress{}
	}
	return &entpb.DiscoveryProgress{
		PeersFound:      prog.PeersFound.Load(),
		PeersSyncedOk:   prog.PeersSyncedOK.Load(),
		PeersFailed:     prog.PeersFailed.Load(),
		BlobsDiscovered: prog.BlobsDiscovered.Load(),
		BlobsDownloaded: prog.BlobsDownloaded.Load(),
		BlobsFailed:     prog.BlobsFailed.Load(),
	}
}

// The three queries below answer the version upgrade heuristic of SearchEntities
// (see the comment there) without reading a genesis' whole history per hit.
// genesis_blob is not one document: documents that share a genesis share its
// rows, and one such genesis on a desktop database holds 391k of them. The
// heuristic used to walk every row newer than the hit, once per hit, which
// made a body search take 13 s; these read a handful of rows instead.

// qHasLaterBlockChange tells whether the block of a hit was written again at
// or after the hit's timestamp. It is driven by the block ID, which is
// selective (a block has as many rows as it has edits), instead of by the
// genesis. Hits without a block ID use qGetNewestBlocklessChanges: the empty
// block ID is shared by every title and metadata row of the database.
var qHasLaterBlockChange = dqb.Str(`
SELECT 1
  FROM fts_index INDEXED BY fts_index_by_block
  WHERE block_id = :blockID
  AND genesis_blob = :genesisBlobID
  AND type = :type
  AND ts >= :Ts
  AND rowid != :rowID
  LIMIT 1
`)

// qGetNewestBlocklessChanges returns the two newest rows of one type that have
// no block ID (titles) under a genesis. Two rows are enough to tell whether
// any row other than a given one is at or after a timestamp, so the result is
// read once per search and reused for every hit of that genesis and type.
var qGetNewestBlocklessChanges = dqb.Str(`
SELECT
  rowid,
  ts
  FROM fts_index INDEXED BY fts_index_by_genesis_blob
  WHERE genesis_blob = :genesisBlobID
  AND type = :type
  AND block_id = ''
  ORDER BY ts DESC
  LIMIT 2
`)

// qGetNewestGenesisChanges returns the two newest rows under a genesis: the
// change a hit is upgraded to when its own block was not written again. Two
// rows so a hit that is itself the newest row can be skipped. Read once per
// search and genesis.
var qGetNewestGenesisChanges = dqb.Str(`
SELECT
  fts_index.rowid,
  fts_index.ts,
  fts_index.blob_id,
  fts_index.version,
  b.codec,
  b.multihash
  FROM fts_index INDEXED BY fts_index_by_genesis_blob
  JOIN blobs b ON b.id = fts_index.blob_id
  WHERE fts_index.genesis_blob = :genesisBlobID
  AND fts_index.type IN ('title', 'document', 'meta')
  ORDER BY fts_index.ts DESC
  LIMIT 2
`)

// genesisChange is one row of qGetNewestGenesisChanges or
// qGetNewestBlocklessChanges (which fills rowID and tsMillis only).
type genesisChange struct {
	rowID    int64
	tsMillis int64
	blobID   int64
	blobCID  string
	version  string
}

// blocklessKey identifies the rows qGetNewestBlocklessChanges reads.
type blocklessKey struct {
	genesisBlobID int64
	contentType   string
}

// versionUpgrades resolves the version upgrade heuristic for the hits of one
// search, reading each genesis at most once.
type versionUpgrades struct {
	newest    map[int64][]genesisChange
	blockless map[blocklessKey][]genesisChange
}

func newVersionUpgrades() *versionUpgrades {
	return &versionUpgrades{
		newest:    make(map[int64][]genesisChange),
		blockless: make(map[blocklessKey][]genesisChange),
	}
}

// blockChangedSince reports whether the hit's block (or its title, when the hit
// has no block ID) was written again at or after tsMillis by a row other than
// the hit's own.
func (u *versionUpgrades) blockChangedSince(conn *sqlite.Conn, hit fullDataSearchResult, tsMillis int64) (bool, error) {
	// Only these row types are document changes; a contact hit has a version
	// too, but nothing rewrites it.
	if hit.contentType != "title" && hit.contentType != "document" && hit.contentType != "meta" {
		return false, nil
	}

	if hit.blockID != "" {
		var found bool

		err := sqlitex.Exec(conn, qHasLaterBlockChange(), func(*sqlite.Stmt) error {
			found = true
			return nil
		}, hit.blockID, hit.genesisBlobID, hit.contentType, tsMillis, hit.rowID)
		return found, err
	}

	key := blocklessKey{genesisBlobID: hit.genesisBlobID, contentType: hit.contentType}

	rows, ok := u.blockless[key]
	if !ok {
		if err := sqlitex.Exec(conn, qGetNewestBlocklessChanges(), func(stmt *sqlite.Stmt) error {
			rows = append(rows, genesisChange{rowID: stmt.ColumnInt64(0), tsMillis: stmt.ColumnInt64(1)})
			return nil
		}, hit.genesisBlobID, hit.contentType); err != nil {
			return false, err
		}

		u.blockless[key] = rows
	}

	for _, row := range rows {
		if row.rowID != hit.rowID && row.tsMillis >= tsMillis {
			return true, nil
		}
	}

	return false, nil
}

// newestChangeSince returns the newest change under the hit's genesis written at
// or after tsMillis by a row other than the hit's own, if there is one.
func (u *versionUpgrades) newestChangeSince(conn *sqlite.Conn, hit fullDataSearchResult, tsMillis int64) (genesisChange, bool, error) {
	rows, ok := u.newest[hit.genesisBlobID]
	if !ok {
		if err := sqlitex.Exec(conn, qGetNewestGenesisChanges(), func(stmt *sqlite.Stmt) error {
			rows = append(rows, genesisChange{
				rowID:    stmt.ColumnInt64(0),
				tsMillis: stmt.ColumnInt64(1),
				blobID:   stmt.ColumnInt64(2),
				version:  stmt.ColumnText(3),
				blobCID:  cid.NewCidV1(uint64(stmt.ColumnInt64(4)), stmt.ColumnBytesUnsafe(5)).String(),
			})
			return nil
		}, hit.genesisBlobID); err != nil {
			return genesisChange{}, false, err
		}

		u.newest[hit.genesisBlobID] = rows
	}

	for _, row := range rows {
		if row.rowID != hit.rowID && row.tsMillis >= tsMillis {
			return row, true, nil
		}
	}

	return genesisChange{}, false, nil
}

// QGetMovedBlocks resolves, for a page of events, the documents sharing their
// genesis that were moved elsewhere: the redirect target, the old address and
// whether the target is deleted. The CROSS JOIN drives the query from the
// (small, deduped) list of genesis blobs, and the pinned partial index holds
// only redirecting Refs, so the lookup never walks the thousands of blobs an
// account's documents can share through the home genesis.
var QGetMovedBlocks = dqb.Str(`
SELECT
  sb.extra_attrs->>'redirect' AS redirect,
  r.iri,
  dg.is_deleted
  FROM (SELECT DISTINCT value FROM json_each(:genesisBlobJson)) AS g
  CROSS JOIN structural_blobs sb INDEXED BY structural_blobs_by_redirect ON sb.genesis_blob = g.value
  JOIN resources r ON r.id = sb.resource
  JOIN document_generations dg ON dg.resource = (SELECT id FROM resources WHERE iri = sb.extra_attrs->>'redirect')
  WHERE sb.type = 'Ref'
  AND sb.extra_attrs->>'redirect' != '';
`)

// hiddenFromSearch is an SQL expression that is true when the document whose
// resource ID the SQL expression resource holds asks to be left out of search
// results, with the boolean attribute hideFromSearch.
//
// It reads the attribute the document has now, so a document that sets it takes
// its older versions out too. The attribute is each document's own: nothing is
// inherited from the documents above it. It only affects search. Listings,
// attribute queries and links still find the document.
//
// It costs one primary-key probe per row it is asked about, and nothing while no
// document has the attribute, because the key then has no ID to look for.
func hiddenFromSearch(resource string) string {
	return `EXISTS (
		SELECT 1
		FROM document_attributes hidden
		WHERE hidden.resource = ` + resource + `
		AND hidden.key = (SELECT id FROM document_attribute_keys WHERE key = 'hideFromSearch')
		AND hidden.kind = 'b'
		AND hidden.value = 1
	)`
}

// qGetFTSByIDs resolves the FTS rows the search stage picked (by rowid) to the
// resource they belong to, plus the metadata and heads the response needs.
//
// A title/body row lives on a Change blob, and a Change carries no resource of
// its own, so the row is attributed to the document whose Ref lists that Change
// as a head (the same ref/head edge the keyword stage resolved), following move
// redirects to the address that currently serves the document. Resolving by
// genesis instead would let any two documents that share a genesis (a republish
// carries its target's genesis; a takeover keeps it; older agent releases put
// whole batches of documents on the account's home genesis) claim each other's
// hits, and would also cost a fan-out over every same-genesis resource per row.
var qGetFTSByIDs = dqb.Str(`
WITH RECURSIVE
fts_data AS MATERIALIZED (
  SELECT
    fts.raw_content,
    fi.type,
    fi.block_id,
    fi.version,
    fi.blob_id,
    structural_blobs.genesis_blob,
    structural_blobs.resource,
    structural_blobs.extra_attrs->>'tsid' AS tsid,
    fi.id AS rowid
  FROM fts_index fi
    JOIN fts
      ON fts.rowid = fi.text
    JOIN structural_blobs
      ON structural_blobs.id = fi.blob_id
    JOIN blobs INDEXED BY blobs_metadata
      ON blobs.id = structural_blobs.id
    JOIN public_keys
      ON public_keys.id = COALESCE(structural_blobs.extra_attrs->>'account', structural_blobs.author)
    LEFT JOIN resources
      ON resources.id = structural_blobs.resource
  WHERE fi.id IN (SELECT value FROM json_each(?))
	AND blobs.size > 0
),
-- Where each hit was published. A comment carries its resource on the blob.
-- A title/body row lives on a Change, which has no resource of its own: the
-- Ref that lists that Change as a head is the document that published it.
-- This is the same ref/head edge the keyword stage already resolved, so two
-- documents that happen to share a genesis (republish, takeover, the old
-- home-genesis bug) can no longer claim each other's hits.
-- Contacts and profiles resolve through structural_blobs below, unchanged.
-- The CROSS JOINs keep the picked rows as the outer loop: left to itself the
-- planner scans every blob link in the database and probes the picked rows.
seed_resources (rowid, kind, resource, generation) AS (
  SELECT f.rowid, 'c', f.resource, NULL
  FROM fts_data f
  WHERE f.type = 'comment' AND f.resource IS NOT NULL

  UNION ALL

  SELECT f.rowid, 'd', sb_ref.resource, sb_ref.extra_attrs->>'generation'
  FROM fts_data f
  CROSS JOIN blob_links bl INDEXED BY blob_backlinks ON bl.target = f.blob_id AND bl.type = 'ref/head'
  CROSS JOIN structural_blobs sb_ref ON sb_ref.id = bl.source
  WHERE f.type IN ('title', 'document') AND sb_ref.resource IS NOT NULL
),
-- Follow move redirects to the address that currently serves the document.
-- Every hop is a primary-key probe on document_attributes and a unique-index
-- probe on resources.iri, so a hit that was never moved costs one lookup.
resource_chain (rowid, kind, resource, generation, depth) AS (
  SELECT rowid, kind, resource, generation, 0 FROM seed_resources

  UNION ALL

  SELECT c.rowid, c.kind, target.id, NULL, c.depth + 1
  FROM resource_chain c
  CROSS JOIN document_attributes da
    ON da.resource = c.resource
    AND da.key = (SELECT id FROM document_attribute_keys WHERE key = '$db.redirect')
    AND da.kind = 's'
  CROSS JOIN resources target ON target.iri = da.value
  WHERE target.id != c.resource
    AND c.depth < 16
),
-- One resource per hit: the end of the redirect chain. A document hit must
-- land on a live address that is not itself a redirect, and the generation
-- its Ref published into must not be tombstoned, so the content of a deleted
-- document does not surface under the one re-created at the same path.
-- (Generation numbers are not compared: clients pick wall-clock values, so a
-- long-lived document spans many of them.) A comment keeps the deepest
-- address it reached, as before. When two Refs from different addresses head
-- the same Change (a takeover), the most recently alive wins.
resolved AS (
  SELECT rowid, resource, heads, is_deleted
  FROM (
    SELECT
      c.rowid,
      c.resource,
      dg.heads,
      dg.is_deleted,
      ROW_NUMBER() OVER (
        PARTITION BY c.rowid
        ORDER BY c.depth DESC, dg.last_alive_ref_time DESC, c.resource DESC
      ) AS rn
    FROM resource_chain c
    CROSS JOIN document_generations dg
      ON dg.resource = c.resource
      AND dg.generation = (SELECT MAX(g2.generation) FROM document_generations g2 WHERE g2.resource = c.resource)
    WHERE c.kind = 'c'
      OR (
        dg.is_deleted = False
        AND (c.generation IS NULL OR EXISTS (
          SELECT 1 FROM document_generations g
          WHERE g.resource = c.resource
            AND g.generation = c.generation
            AND g.is_deleted = False
        ))
        AND NOT EXISTS (
          SELECT 1 FROM document_attributes da
          WHERE da.resource = c.resource
            AND da.key = (SELECT id FROM document_attribute_keys WHERE key = '$db.redirect')
            AND da.kind = 's'
        )
      )
  )
  WHERE rn = 1
)

SELECT
  f.raw_content,
  f.type,
  f.block_id,
  f.version,
  f.blob_id,
  f.tsid,
  resources.iri,
  public_keys.principal AS author,
  pk_subject.principal AS contact_subject,
  blobs.codec,
  blobs.multihash,
  COALESCE((SELECT json_group_object(dak.key, json_object('key', dak.key, 'v', da.value, 't', da.timestamp, 'o', da.operation, 'a', da.actor, 'k', da.kind)) FROM document_attributes da JOIN document_attribute_keys dak ON dak.id = da.key WHERE da.resource = resources.id), structural_blobs.extra_attrs, '{}'),
  (SELECT json_group_object(dak.key, json_object('key', dak.key, 'v', da.value, 't', da.timestamp, 'o', da.operation, 'a', da.actor, 'k', da.kind)) FROM document_attributes da JOIN document_attribute_keys dak ON dak.id = da.key WHERE da.resource = dg_subject.resource) AS subject_metadata,
  COALESCE((
    SELECT json_group_array(
             json_object(
               'codec',    b2.codec,
               'multihash', hex(b2.multihash)
             )
           )
    FROM json_each(COALESCE(resolved.heads, document_generations.heads, '[]')) AS a
      JOIN blobs AS b2
        ON b2.id = a.value
  ), '[]') AS heads,
  structural_blobs.ts,
  structural_blobs.genesis_blob,
  f.rowid,
  public_keys.id AS author_id,
  structural_blobs.extra_attrs,
  ` + isFormerNameSQL("f.type", "f.blob_id") + ` AS is_former_name
FROM fts_data AS f
  JOIN structural_blobs
    ON structural_blobs.id = f.blob_id

  JOIN blobs INDEXED BY blobs_metadata
    ON blobs.id = f.blob_id

  JOIN public_keys
    ON public_keys.id = COALESCE(structural_blobs.extra_attrs->>'account', structural_blobs.author)

  LEFT JOIN resolved
    ON resolved.rowid = f.rowid

  LEFT JOIN resources
    ON resources.id = COALESCE(
      resolved.resource,
      CASE WHEN f.type NOT IN ('comment', 'title', 'document') THEN
      (SELECT resource from structural_blobs WHERE
	     (f.blob_id       = structural_blobs.genesis_blob
           AND structural_blobs.type = 'Ref')
      OR (f.genesis_blob = structural_blobs.genesis_blob
           AND structural_blobs.type = 'Ref')
      OR (f.blob_id       = structural_blobs.id
           AND structural_blobs.type = 'Comment')
	  OR (f.blob_id       = structural_blobs.id
           AND structural_blobs.type = 'Contact'
           AND structural_blobs.author = ?)
      OR (f.blob_id       = structural_blobs.id
           AND structural_blobs.type = 'Profile')
     limit 1)
      END)

  LEFT JOIN document_generations
    ON document_generations.resource = resources.id
    AND f.type NOT IN ('comment', 'title', 'document')

  LEFT JOIN document_generations dg_subject
	ON dg_subject.resource = (select id from resources where owner in (select extra_attrs->>'subject' from structural_blobs where id = f.blob_id) order by id limit 1)

  LEFT JOIN public_keys pk_subject
    ON pk_subject.id = structural_blobs.extra_attrs->>'subject'

WHERE (f.type = 'profile' OR COALESCE(resolved.is_deleted, document_generations.is_deleted) = False)
  -- Every kind of search ends here, with moves already followed, so this is what
  -- keeps hidden documents out. Accounts and contacts have no resolved row: they
  -- are found by name even when the home document is hidden.
  AND NOT ` + hiddenFromSearch("resolved.resource") + `
`)

// qKeywordSearchRankedTexts is the first step of a keyword search: the texts
// that match the query, best first, ranked by FTS5 from its own index.
//
// The search used to join every matched text to its occurrences and their blobs
// and only then keep the best ones, which reads about two pages per matched
// text. A prefix or a common word matches tens of thousands of texts, so a
// search read tens of megabytes: on a 9 GB desktop database with the file out
// of the OS cache, "ju"* (11,580 texts) took 5.7 s and "the"* 10.8 s. Ranking
// here first and looking up only the texts it returns reads what the best
// matches need, whatever the query matches: 1.3 s and 2.7 s for those two, and
// 115 ms -> 36 ms and 590 ms -> 194 ms with the file cached. A query that
// matches fewer texts than are looked up returns the same rows in the same
// order as before.
//
// bm25(fts) is what the rank column holds. Ordering by the column makes FTS5
// sort every match, while ordering by the function lets SQLite keep only the
// best ones as it goes, which is a quarter faster on queries that match most
// of the table ("a"*: 360 ms against 300 ms).
//
// Args: query, how many texts.
var qKeywordSearchRankedTexts = dqb.Str(`
SELECT rowid
FROM fts
WHERE raw_content MATCH ?
ORDER BY bm25(fts)
LIMIT ?
`)

// qKeywordSearchNewestTexts is qKeywordSearchRankedTexts by age: the texts that
// match the query, newest first, which FTS5 returns without reading them all.
//
// Args: query, how many texts.
var qKeywordSearchNewestTexts = dqb.Str(`
SELECT rowid
FROM fts
WHERE raw_content MATCH ?
ORDER BY rowid DESC
LIMIT ?
`)

// isFormerNameSQL compares a Profile hit with the latest owner-signed Profile
// selected by GetAccount. CASE avoids this account lookup for other hit types.
func isFormerNameSQL(typeCol, blobIDCol string) string {
	return `CASE WHEN ` + typeCol + ` = 'profile' THEN COALESCE((
      SELECT COALESCE(CAST(latest.extra_attrs->>'alias' AS INTEGER), 0) > 0
        OR COALESCE(mine.extra_attrs->>'name', '') != COALESCE(latest.extra_attrs->>'name', '')
      FROM structural_blobs mine
      CROSS JOIN resources account ON account.id = mine.resource
      CROSS JOIN structural_blobs latest INDEXED BY structural_blobs_by_resource
        ON latest.resource = account.id AND latest.type = 'Profile'
      WHERE mine.id = ` + blobIDCol + `
        AND latest.author = account.owner
        AND latest.extra_attrs IS NOT NULL
      ORDER BY latest.ts DESC, latest.id DESC
      LIMIT 1
    ), 0) ELSE 0 END`
}

// keywordSearchHead is the matched_fts CTE of the keyword search: the
// occurrences of the given texts, filtered to the supplied content types and
// optional visibility, sorted and limited *before* the expensive cross-table
// joins, so the post-join work is bounded by the oversample budget. The tails
// below order by the same key, so the inner top-N is the outer top-N modulo the
// few outer-only filters (IRI resolution + GLOB).
//
// The texts are the outer loop, in the order given, and that position is the
// rank. Each text's occurrences are looked up in fts_index_by_text, which holds
// the type, so the type filter reads no table row. The hints are load-bearing:
//
//   - CROSS JOIN keeps the texts as the outer loop.
//   - The unary + on fi.type: without it the index is probed once per requested
//     type instead of once per text.
//   - blobs_metadata holds the size, so the 9 GB of blob data is not touched.
//
// Args: texts (a JSON array of fts rowids, best first), type1, type2, type3,
// type4, type5, readable areas, rootDocumentsOnly, oversample.
var keywordSearchHead = `
WITH RECURSIVE
matched_fts AS MATERIALIZED (
  SELECT
    fi.id AS rowid,
    texts.key AS rank,
    fi.blob_id,
    fi.type,
    ` + isFormerNameSQL("fi.type", "fi.blob_id") + ` AS is_former_name
  FROM json_each(?) texts
  CROSS JOIN fts_index fi INDEXED BY fts_index_by_text ON fi.text = texts.value
  JOIN blobs INDEXED BY blobs_metadata ON blobs.id = fi.blob_id AND blobs.size > 0
  WHERE +fi.type IN (?, ?, ?, ?, ?)
    AND ` + sqlaccess.BlobReadable("fi.blob_id", "?7") + `
    AND (? = 0
         OR EXISTS (
           SELECT 1
           FROM structural_blobs root_sb
           JOIN resources root_r ON root_r.id = root_sb.resource
           WHERE root_sb.id = fi.blob_id
             AND root_r.iri GLOB 'hm://*'
             AND root_r.iri NOT GLOB 'hm://*/*'
         )
         OR EXISTS (
           SELECT 1
           FROM blob_links root_bl
           JOIN structural_blobs root_ref ON root_ref.id = root_bl.source
           JOIN resources root_r ON root_r.id = root_ref.resource
           WHERE root_bl.target = fi.blob_id
             AND root_bl.type = 'ref/head'
             AND root_r.iri GLOB 'hm://*'
             AND root_r.iri NOT GLOB 'hm://*/*'
         ))
    -- Keep historical owner-signed Profiles, never agent-signed ones.
    AND (fi.type != 'profile' OR EXISTS (
      SELECT 1 FROM structural_blobs mine
      JOIN resources account ON account.id = mine.resource
      WHERE mine.id = fi.blob_id AND mine.author = account.owner
    ))
  ORDER BY
    is_former_name ASC,
    (fi.type = 'contact' OR fi.type = 'title' OR fi.type = 'profile') DESC,
    texts.key ASC
  LIMIT ?
),
`

// keywordSearchBody follows move redirects for the comment hits in matched_fts,
// so a comment on a moved document resolves to the address that serves it now.
// Shared by every variant.
const keywordSearchBody = `
-- Where the document of each comment hit lives now, for the documents that
-- moved. A comment on a document that never moved costs one lookup and has no
-- row here: it falls through to r1.iri via the COALESCE in the outer SELECT.
-- Every hop is a primary-key probe on document_attributes and a unique-index
-- probe on resources.iri, as in qGetFTSByIDs, so the cost follows the comment
-- hits and not how many documents have ever moved.
-- The CROSS JOINs keep the comment hits as the outer loop. Left to itself the
-- planner walks every redirected document in the database and looks for a
-- comment hit on each, which a search with no comment hits pays in full.
comment_resource_chain(origin_resource, resource, iri, depth) AS (
  SELECT DISTINCT
    sb.resource,
    sb.resource,
    resources.iri,
    0
  FROM matched_fts mf
  CROSS JOIN structural_blobs sb ON sb.id = mf.blob_id
  CROSS JOIN document_attributes da
    ON da.resource = sb.resource
    AND da.key = (SELECT id FROM document_attribute_keys WHERE key = '$db.redirect')
    AND da.kind = 's'
  CROSS JOIN resources ON resources.id = sb.resource
  WHERE mf.type = 'comment'

  UNION ALL

  SELECT
    cr.origin_resource,
    target.id,
    target.iri,
    cr.depth + 1
  FROM comment_resource_chain cr
  CROSS JOIN document_attributes da
    ON da.resource = cr.resource
    AND da.key = (SELECT id FROM document_attribute_keys WHERE key = '$db.redirect')
    AND da.kind = 's'
  CROSS JOIN resources target ON target.iri = da.value
  WHERE target.id != cr.resource
    AND cr.depth < 16
),
effective_comment_resources AS (
  SELECT origin_resource, resource, iri
  FROM (
    SELECT
      cr.*,
      ROW_NUMBER() OVER (PARTITION BY cr.origin_resource ORDER BY cr.depth DESC) rn
    FROM comment_resource_chain cr
  )
  WHERE rn = 1
)
`

// keywordSearchTail resolves each matched row to the resource that serves it
// and applies the outer-only filters. The blob_links/sb_ref/r2 fallback only
// matters when sb.resource is null and the blob is pointed to by a ref/head
// edge, a path that never applies to comments (comments always have a
// resource); gating the join on mf.type != 'comment' skips the per-row index
// probe entirely for the common comment-heavy path.
//
// Hidden documents are dropped here too, before the limit, so that they do not
// take the places of the results behind them. qGetFTSByIDs has the last word: a
// hit that only reaches a hidden document through a move is dropped there.
//
// Args: rootDocumentsOnly, limit.
var keywordSearchTail = `
SELECT
    mf.rowid,
    mf.rank,
    mf.type,
    mf.is_former_name
FROM matched_fts mf
JOIN structural_blobs sb ON sb.id = mf.blob_id
LEFT JOIN resources r1 ON r1.id = sb.resource
LEFT JOIN blob_links bl ON bl.target = mf.blob_id AND bl.type = 'ref/head' AND mf.type != 'comment'
LEFT JOIN structural_blobs sb_ref ON sb_ref.id = bl.source
LEFT JOIN resources r2 ON r2.id = sb_ref.resource
LEFT JOIN effective_comment_resources ecr ON ecr.origin_resource = sb.resource
WHERE COALESCE(CASE WHEN mf.type = 'comment' THEN ecr.iri END, r1.iri, r2.iri) IS NOT NULL
  AND (? = 0 OR (
    COALESCE(CASE WHEN mf.type = 'comment' THEN ecr.iri END, r1.iri, r2.iri) GLOB 'hm://*'
    AND COALESCE(CASE WHEN mf.type = 'comment' THEN ecr.iri END, r1.iri, r2.iri) NOT GLOB 'hm://*/*'
  ))
  AND (mf.type NOT IN ('comment', 'title', 'document') OR NOT ` + hiddenFromSearch("COALESCE(CASE WHEN mf.type = 'comment' THEN ecr.resource END, r1.id, r2.id)") + `)
ORDER BY
  mf.is_former_name ASC,
  (mf.type = 'contact' OR mf.type = 'title' OR mf.type = 'profile') DESC,
  mf.rank ASC
LIMIT ?
`

// keywordSearchTailGlob is keywordSearchTail with the per-row IRI GLOB.
//
// Args: rootDocumentsOnly, iriGlob, limit.
var keywordSearchTailGlob = `
SELECT
    mf.rowid,
    mf.rank,
    mf.type,
    mf.is_former_name
FROM matched_fts mf
JOIN structural_blobs sb ON sb.id = mf.blob_id
LEFT JOIN resources r1 ON r1.id = sb.resource
LEFT JOIN blob_links bl ON bl.target = mf.blob_id AND bl.type = 'ref/head' AND mf.type != 'comment'
LEFT JOIN structural_blobs sb_ref ON sb_ref.id = bl.source
LEFT JOIN resources r2 ON r2.id = sb_ref.resource
LEFT JOIN effective_comment_resources ecr ON ecr.origin_resource = sb.resource
WHERE COALESCE(CASE WHEN mf.type = 'comment' THEN ecr.iri END, r1.iri, r2.iri) IS NOT NULL
  AND (? = 0 OR (
    COALESCE(CASE WHEN mf.type = 'comment' THEN ecr.iri END, r1.iri, r2.iri) GLOB 'hm://*'
    AND COALESCE(CASE WHEN mf.type = 'comment' THEN ecr.iri END, r1.iri, r2.iri) NOT GLOB 'hm://*/*'
  ))
  AND COALESCE(CASE WHEN mf.type = 'comment' THEN ecr.iri END, r1.iri, r2.iri) GLOB ?
  AND (mf.type NOT IN ('comment', 'title', 'document') OR NOT ` + hiddenFromSearch("COALESCE(CASE WHEN mf.type = 'comment' THEN ecr.resource END, r1.id, r2.id)") + `)
ORDER BY
  mf.is_former_name ASC,
  (mf.type = 'contact' OR mf.type = 'title' OR mf.type = 'profile') DESC,
  mf.rank ASC
LIMIT ?
`

// The keyword search variants: per-row IRI GLOB, or every IRI. The GLOB is
// skipped when the caller passes the catch-all default (`hm://*` or empty):
// every resource in our schema has an `hm://` IRI, and the predicate would
// just be paid for nothing.
var (
	qKeywordSearch        = dqb.Str(keywordSearchHead + keywordSearchBody + keywordSearchTailGlob)
	qKeywordSearchAllIRIs = dqb.Str(keywordSearchHead + keywordSearchBody + keywordSearchTail)
)

// keywordSearchOversampleFactor is how much more we ask the inner FTS+visibility
// CTE for than the caller's final limit. Rows can be dropped by the outer
// IRI-resolution and IRI-GLOB filters, so we over-fetch to keep the post-join
// top-N stable. 5× is far more than typical drop-out (most blobs resolve to a
// resource with an `hm://` IRI), while still bounding the join fan-out.
const keywordSearchOversampleFactor = 5

// keywordSearchMaxOversample caps the inner CTE budget to keep the join work
// bounded even when callers pass very large limits.
const keywordSearchMaxOversample = 5000

// keywordSearchMinOversample is a floor so small `limit` values still leave
// headroom for the outer filters to drop a few rows.
const keywordSearchMinOversample = 200

// keywordSearchMinRankedTexts is the fewest best-ranked texts a search looks
// up. It is more than the oversample because the content types are only known
// after the lookup: a search for names needs enough texts for names to be among
// them. On a 9 GB desktop database 1,000 texts give the same first results as
// ranking every match for ordinary queries, and each text costs about two page
// reads.
const keywordSearchMinRankedTexts = 1000

// keywordSearchNameFill is how many names a search for names returns at least,
// when that many match. A very common prefix or word ("the"*, "e"*) matches so
// many short texts that no name is among the best-ranked ones; the search then
// adds the newest names that match, so that names do not vanish from it.
const keywordSearchNameFill = 40

// keywordSearchNewestTexts is how many of the newest matching texts are looked
// up to find those names. They sit together at the end of fts_index_by_text, so
// they cost few page reads; 10,000 is what it takes to find 40 names for "th"*
// on a 9 GB desktop database.
const keywordSearchNewestTexts = 10000

// keywordHit is an occurrence found by the keyword search.
type keywordHit struct {
	rowID  int64
	name   bool
	former bool
}

func (hit keywordHit) priority() int {
	if hit.former {
		return 2
	}

	if hit.name {
		return 0
	}

	return 1
}

// keywordSearch performs minimal FTS search returning SearchResultMap.
// This is a standalone function (not Server method) used for hybrid search.
//
// Names (titles, contacts, profiles) come before text, and within each the best
// match first. FTS5 ranks the matches, and only the best-ranked texts are looked
// up (see qKeywordSearchRankedTexts), so names that rank below them are found by
// age and not by rank (see keywordSearchNameFill).
func keywordSearch(conn *sqlite.Conn, query string, limit int, contentTypes map[string]bool, iriGlob string, readable any, rootDocumentsOnly bool) (llm.SearchResultMap, error) {
	results := make(llm.SearchResultMap)
	var entityTypeTitle, entityTypeContact, entityTypeDoc, entityTypeComment, entityTypeProfile interface{}
	supportedType := false
	if ok, val := contentTypes["title"]; ok && val {
		entityTypeTitle = "title"
		supportedType = true
	}
	if ok, val := contentTypes["profile"]; ok && val {
		entityTypeProfile = "profile"
		supportedType = true
	}
	if ok, val := contentTypes["contact"]; ok && val {
		entityTypeContact = "contact"
		supportedType = true
	}
	if ok, val := contentTypes["document"]; ok && val {
		entityTypeDoc = "document"
		supportedType = true
	}
	if ok, val := contentTypes["comment"]; ok && val {
		entityTypeComment = "comment"
		supportedType = true
	}
	if !supportedType {
		return nil, fmt.Errorf("invalid content type filter: at least one of title, contact, document, comment, profile must be specified")
	}
	if len(contentTypes) == 0 {
		return nil, errors.New("at least one content type is required. Otherwise there is nothing to search :)")
	}

	// Oversample the inner CTE so the post-join filters (IRI resolution, GLOB)
	// can drop a few rows without shrinking the top-N visible to the caller.
	oversample := limit * keywordSearchOversampleFactor
	if oversample < keywordSearchMinOversample {
		oversample = keywordSearchMinOversample
	}
	if oversample > keywordSearchMaxOversample {
		oversample = keywordSearchMaxOversample
	}

	// texts returns the fts rowids a statement yields, as the JSON the head takes.
	texts := func(q string, count int) (string, int, error) {
		ids := make([]int64, 0, count)
		if err := sqlitex.Exec(conn, q, func(stmt *sqlite.Stmt) error {
			ids = append(ids, stmt.ColumnInt64(0))
			return nil
		}, query, count); err != nil {
			return "", 0, fmt.Errorf("keyword search failed: %w", err)
		}

		out, err := json.Marshal(ids)

		return string(out), len(ids), err
	}

	// hits returns the occurrences of the given texts that the caller asked for
	// and may see, names first and then in the order of the texts.
	hits := func(texts string, title, contact, doc, comment, profile any, limit int) ([]keywordHit, error) {
		var out []keywordHit

		cb := func(stmt *sqlite.Stmt) error {
			out = append(out, keywordHit{rowID: stmt.ColumnInt64(0), name: isNameType(stmt.ColumnText(2)), former: stmt.ColumnInt(3) != 0})
			return nil
		}

		// Skip the per-row IRI GLOB when the caller passes the catch-all default —
		// every resource has an `hm://` IRI, so the predicate would just be evaluated
		// for nothing on every joined row.
		if iriGlob == "" || iriGlob == "hm://*" {
			if err := sqlitex.Exec(conn, qKeywordSearchAllIRIs(), cb,
				texts, title, contact, doc, comment, profile,
				readable, rootDocumentsOnly, oversample, rootDocumentsOnly, limit); err != nil {
				return nil, fmt.Errorf("keyword search failed: %w", err)
			}

			return out, nil
		}

		if err := sqlitex.Exec(conn, qKeywordSearch(), cb,
			texts, title, contact, doc, comment, profile,
			readable, rootDocumentsOnly, oversample, rootDocumentsOnly, iriGlob, limit); err != nil {
			return nil, fmt.Errorf("keyword search failed: %w", err)
		}

		return out, nil
	}

	wanted := max(oversample, keywordSearchMinRankedTexts)

	ranked, count, err := texts(qKeywordSearchRankedTexts(), wanted)
	if err != nil {
		return nil, err
	}

	if count == 0 {
		return results, nil
	}

	found, err := hits(ranked, entityTypeTitle, entityTypeContact, entityTypeDoc, entityTypeComment, entityTypeProfile, limit)
	if err != nil {
		return nil, err
	}

	names := 0
	for names < len(found) && found[names].priority() == 0 {
		names++
	}

	// More texts match than were looked up, and too few of the best ones are
	// names: add the newest names that match.
	fill := min(limit, keywordSearchNameFill)
	wantsNames := entityTypeTitle != nil || entityTypeContact != nil || entityTypeProfile != nil

	if count == wanted && wantsNames && names < fill {
		newest, _, err := texts(qKeywordSearchNewestTexts(), keywordSearchNewestTexts)
		if err != nil {
			return nil, err
		}

		added, err := hits(newest, entityTypeTitle, entityTypeContact, nil, nil, entityTypeProfile, fill)
		if err != nil {
			return nil, err
		}

		seen := make(map[int64]bool, len(found))
		for _, hit := range found {
			seen[hit.rowID] = true
		}

		for _, hit := range added {
			if names == fill {
				break
			}
			if !seen[hit.rowID] {
				found = append(found, hit)
				seen[hit.rowID] = true
				names++
			}
		}
		// A current name from the fallback must precede a former name from
		// the ranked texts. Keep the ranking within each group.
		slices.SortStableFunc(found, func(a, b keywordHit) int { return a.priority() - b.priority() })
		if len(found) > limit {
			found = found[:limit]
		}
	}

	// The order is the result. Scores decrease along it to be consistent with
	// the other search methods.
	score := float32(999999.9)
	for _, hit := range found {
		results[hit.rowID] = score
		score--
	}

	return results, nil
}

// isNameType reports whether a content type names something (a document, an
// account, a contact), as opposed to being text inside a document or comment.
func isNameType(contentType string) bool {
	return contentType == "title" || contentType == "contact" || contentType == "profile"
}

type blendedResult struct {
	result       llm.SearchResult
	semanticRank *int
	keywordRank  *int
}

// blendSearchResults uses RRF (Reciprocal Rank Fusion) to blend semantic and keyword results.
// For single-word queries, keyword results are weighted higher (60%) since semantic embeddings
// are less reliable for short queries. For multi-word queries, equal weights (50/50) are used.
func blendSearchResults(semanticResults, keywordResults llm.SearchResultMap, limit int, query string) llm.SearchResultMap {
	const rrfK = 60

	// Single-word queries: favor keyword (60%) over semantic (40%).
	// Multi-word queries: equal weight (50/50).
	wordCount := len(strings.Fields(query))
	semanticWeight := float32(0.5)
	if wordCount <= 1 {
		semanticWeight = 0.4
	}

	resultMap := make(map[int64]*blendedResult)
	semanticResultsOrdered := semanticResults.ToList(true)
	keywordResultsOrdered := keywordResults.ToList(true)
	// Map semantic results
	for rank, result := range semanticResultsOrdered {
		r := rank + 1
		resultMap[result.RowID] = &blendedResult{
			result:       result,
			semanticRank: &r,
			keywordRank:  nil,
		}
	}

	// Map keyword results
	for rank, result := range keywordResultsOrdered {
		r := rank + 1
		if existing, ok := resultMap[result.RowID]; ok {
			existing.keywordRank = &r
		} else {
			resultMap[result.RowID] = &blendedResult{
				result:       result,
				semanticRank: nil,
				keywordRank:  &r,
			}
		}
	}

	resultList := make([]llm.SearchResult, 0, len(resultMap))
	// Calculate RRF combined scores
	for _, br := range resultMap {
		semanticRRF := float32(0.0)
		keywordRRF := float32(0.0)

		if br.semanticRank != nil {
			semanticRRF = 1.0 / float32(rrfK+*br.semanticRank)
		}
		if br.keywordRank != nil {
			keywordRRF = 1.0 / float32(rrfK+*br.keywordRank)
		}

		combinedScore := semanticWeight*semanticRRF + (1-semanticWeight)*keywordRRF
		resultList = append(resultList, llm.SearchResult{Score: combinedScore, RowID: br.result.RowID})
	}

	// Sort by combined score with RowID as tie-breaker for deterministic ordering.
	slices.SortFunc(resultList, func(a, b llm.SearchResult) int {
		if a.Score < b.Score {
			return 1
		} else if a.Score > b.Score {
			return -1
		}
		// Tie-breaker: sort by RowID for deterministic ordering.
		if a.RowID < b.RowID {
			return -1
		} else if a.RowID > b.RowID {
			return 1
		}
		return 0
	})

	// Take top winners
	winners := resultList[:min(limit, len(resultList))]
	return llm.SearchResultList(winners).ToMap()
}

// Document citation count: how many times each resource is linked to by others.
var qDocAuthority = dqb.Str(`
SELECT r.iri, COUNT(*) AS mention_count
FROM resource_links rl
JOIN resources r ON r.id = rl.target
WHERE r.iri IN (SELECT value FROM json_each(?))
GROUP BY rl.target
`)

// Author external citation count with self-citation filtering.
// Uses CTE to deduplicate authors, then counts external citations per author.
var qAuthorAuthority = dqb.Str(`
WITH doc_authors AS (
	SELECT DISTINCT doc.owner AS author_id
	FROM json_each(?) je
	JOIN resources doc ON doc.iri = je.value
	WHERE doc.owner IS NOT NULL
),
author_scores AS (
	SELECT da.author_id,
		   COUNT(*) AS external_citations
	FROM doc_authors da
	JOIN resources r ON r.owner = da.author_id
	JOIN resource_links rl ON rl.target = r.id
	JOIN structural_blobs sb ON sb.id = rl.source
	WHERE COALESCE(sb.extra_attrs->>'account', sb.author) IS NULL
	   OR COALESCE(sb.extra_attrs->>'account', sb.author) <> da.author_id
	GROUP BY da.author_id
)
SELECT doc.iri AS doc_iri,
	   COALESCE(s.external_citations, 0) AS author_external_citations
FROM json_each(?) je
JOIN resources doc ON doc.iri = je.value
LEFT JOIN author_scores s ON s.author_id = doc.owner
`)

// buildRankMap creates a map from IRI to 1-based rank, sorted by score desc.
func buildRankMap(results []fullDataSearchResult, scoreFn func(fullDataSearchResult) int) map[string]int {
	type entry struct {
		iri   string
		score int
	}
	seen := make(map[string]bool)
	var entries []entry
	for _, r := range results {
		if !seen[r.iri] {
			seen[r.iri] = true
			entries = append(entries, entry{r.iri, scoreFn(r)})
		}
	}
	slices.SortFunc(entries, func(a, b entry) int {
		if a.score > b.score {
			return -1
		}
		if a.score < b.score {
			return 1
		}
		return 0
	})
	ranks := make(map[string]int, len(entries))
	for i, e := range entries {
		ranks[e.iri] = i + 1
	}
	return ranks
}

// applyAuthorityRanking re-scores results using citation-based authority signals.
// The weight parameter controls the balance between text relevance and authority.
func applyAuthorityRanking(ctx context.Context, db *sqlitex.Pool,
	results []fullDataSearchResult, bodyMatches []fuzzy.Match,
	weight float32,
) ([]fullDataSearchResult, []fuzzy.Match, error) {
	if len(results) == 0 {
		return results, bodyMatches, nil
	}

	// Collect unique IRIs.
	iris := make([]string, 0, len(results))
	seen := make(map[string]bool)
	for _, r := range results {
		if !seen[r.iri] {
			seen[r.iri] = true
			iris = append(iris, r.iri)
		}
	}
	irisJSON, err := json.Marshal(iris)
	if err != nil {
		return nil, nil, err
	}

	// Run both authority queries in a single DB connection.
	docCitations := make(map[string]int)
	authorCitations := make(map[string]int)

	if err := db.WithSave(ctx, func(conn *sqlite.Conn) error {
		if err := sqlitex.Exec(conn, qDocAuthority(), func(stmt *sqlite.Stmt) error {
			docCitations[stmt.ColumnText(0)] = stmt.ColumnInt(1)
			return nil
		}, string(irisJSON)); err != nil {
			return err
		}
		return sqlitex.Exec(conn, qAuthorAuthority(), func(stmt *sqlite.Stmt) error {
			authorCitations[stmt.ColumnText(0)] = stmt.ColumnInt(1)
			return nil
		}, string(irisJSON), string(irisJSON))
	}); err != nil {
		return nil, nil, err
	}

	// Build rank maps from citation counts.
	docAuthRanks := buildRankMap(results, func(r fullDataSearchResult) int { return docCitations[r.iri] })
	authorAuthRanks := buildRankMap(results, func(r fullDataSearchResult) int { return authorCitations[r.iri] })

	// Re-score each result.
	const rrfK = 60
	textWeight := 1.0 - weight
	docAuthWeight := 0.7 * weight
	authorAuthWeight := 0.3 * weight

	for i := range results {
		textRank := i + 1 // Current position is the text rank (results are already sorted by score).
		textRRF := 1.0 / float32(rrfK+textRank)

		var docRRF float32
		if r, ok := docAuthRanks[results[i].iri]; ok {
			docRRF = 1.0 / float32(rrfK+r)
		}

		var authRRF float32
		if r, ok := authorAuthRanks[results[i].iri]; ok {
			authRRF = 1.0 / float32(rrfK+r)
		}

		results[i].score = textWeight*textRRF + docAuthWeight*docRRF + authorAuthWeight*authRRF
	}

	// Re-sort results and bodyMatches together by new score.
	// Use rowID as tie-breaker for deterministic ordering when scores are equal.
	indices := make([]int, len(results))
	for i := range indices {
		indices[i] = i
	}
	slices.SortFunc(indices, func(a, b int) int {
		if results[a].score > results[b].score {
			return -1
		}
		if results[a].score < results[b].score {
			return 1
		}
		// Tie-breaker: sort by rowID for deterministic ordering.
		if results[a].rowID < results[b].rowID {
			return -1
		}
		if results[a].rowID > results[b].rowID {
			return 1
		}
		return 0
	})

	sorted := make([]fullDataSearchResult, len(results))
	sortedMatches := make([]fuzzy.Match, len(bodyMatches))
	for newIdx, oldIdx := range indices {
		sorted[newIdx] = results[oldIdx]
		bm := bodyMatches[oldIdx]
		bm.Index = newIdx
		sortedMatches[newIdx] = bm
	}

	return sorted, sortedMatches, nil
}

var qIsDeletedComment = dqb.Str(`
    SELECT
        CASE WHEN sb.extra_attrs->>'deleted' IS NOT NULL THEN 1 ELSE 0 END AS is_deleted
    FROM structural_blobs sb
    WHERE sb.type = 'Comment'
      AND COALESCE(sb.extra_attrs->>'account', sb.author) = :author_id
      AND sb.extra_attrs->>'tsid' = :tsid
    ORDER BY sb.ts DESC, sb.extra_attrs->>'hash' DESC
    LIMIT 1;
`)

// qBatchDeletedComments checks deletion status for a batch of comments in one query.
// The parameter is a JSON array of objects: [{"author_id": N, "tsid": "..."}, ...]
// Returns one row per comment: (author_id INTEGER, tsid TEXT, is_deleted INTEGER).
//
// The batch CTE drives the join so the planner can probe the partial index
// `structural_blobs_by_tsid (TSID, account-or-author, timestamp, hash)`
// once per batch entry — without the INDEXED BY hint the planner falls back
// to `structural_blobs_by_type (type)`, which matches every Comment blob and
// is dramatically slower for small batches against a populated DB. ROW_NUMBER
// over the per-(author,tsid) partition replaces a per-outer-row correlated
// MAX(ts) subquery; the resulting is_deleted comes from the latest blob, same
// semantics as before.
var qBatchDeletedComments = dqb.Str(`
    WITH batch AS (
        SELECT CAST(je.value->>'author_id' AS INTEGER) AS author_id,
               je.value->>'tsid' AS tsid
        FROM json_each(?) je
    ),
    ranked AS (
        SELECT
            b.author_id,
            b.tsid,
            sb.extra_attrs->>'deleted' AS deleted_raw,
            ROW_NUMBER() OVER (
                PARTITION BY b.author_id, b.tsid
                ORDER BY sb.ts DESC, sb.extra_attrs->>'hash' DESC
            ) AS rn
        FROM batch b
        JOIN structural_blobs sb INDEXED BY structural_blobs_by_tsid
          ON sb.extra_attrs->>'tsid' = b.tsid
         AND COALESCE(sb.extra_attrs->>'account', sb.author) = +b.author_id
        WHERE sb.type = 'Comment'
    )
    SELECT
        author_id,
        tsid,
        CASE WHEN deleted_raw IS NOT NULL THEN 1 ELSE 0 END AS is_deleted
    FROM ranked
    WHERE rn = 1;
`)

// qGetParentNames returns the IRI and name of every document in the given JSON
// array of IRIs that has an alive generation (a NULL name when the document
// carries no name attribute). SearchEntities asks for the path prefixes of its
// results to build breadcrumbs; it used to scan every alive document under the
// search's IRI glob and aggregate all of its attributes as JSON (16.7k rows and
// 50 ms warm on a desktop database, 15 s on a starved one) for the handful of
// parents a page of results actually has.
//
// Args: iris (JSON array of strings).
var qGetParentNames = dqb.Str(`
SELECT r.iri, da.value
FROM json_each(:iris) j
CROSS JOIN resources r ON r.iri = j.value
LEFT JOIN document_attributes da
  ON da.resource = r.id
 AND da.key = (SELECT id FROM document_attribute_keys WHERE key = 'name')
WHERE EXISTS (SELECT 1 FROM document_generations dg WHERE dg.resource = r.id AND dg.is_deleted = 0);
`)

var qGetAccountID = dqb.Str(`
	SELECT id FROM public_keys WHERE principal = unhex(:principal) LIMIT 1;
`)

type commentIdentifier struct {
	authorID int64
	tsid     string
}

type fullDataSearchResult struct {
	content       string
	rawContent    string
	icon          string
	iri           string
	owner         string
	metadata      string
	blockID       string
	tsid          string
	docID         string
	blobCID       string
	blobID        int64
	genesisBlobID int64
	rowID         int64
	contentType   string
	isFormerName  bool // the matched name (Profile name or title) is no longer current (#1147).
	version       string
	versionTime   *timestamppb.Timestamp
	latestVersion string
	latestBlobCID string // CID of the latest blob (first head), used for version upgrade.
	commentKey    commentIdentifier
	score         float32
	parentTitles  []string
	id            string
}

// MovedResource represents a resource that has been relocated.
type MovedResource struct {
	// NewIri is the IRI of the new location of the resource.
	NewIri string

	// OldIri is the IRI of the old location of the resource.
	OldIri string

	// IsDeleted indicates whether the resource has been deleted.
	IsDeleted bool

	// LatestVersion is the latest version of the moved resource.
	LatestVersion string
}

// sanitizeSearchQuery strips characters from a raw search query that are not
// alphanumeric, underscore, or space, replacing them with spaces to match how
// FTS5's unicode61 tokenizer treats those characters as token separators.
// Multiple consecutive spaces are collapsed into one.
func sanitizeSearchQuery(raw string) string {
	re := regexp.MustCompile(`[^A-Za-z0-9_ ]+`)
	clean := re.ReplaceAllString(raw, " ")
	return strings.Join(strings.Fields(clean), " ")
}

// dedupeContentType is the content type a result is deduplicated under. An
// account's name is indexed twice, as its home document's title and as its
// Profile blob, and both resolve to the same path-less IRI; folding them into
// one group keeps the account from showing up twice with the same name.
func dedupeContentType(res fullDataSearchResult) string {
	if (res.contentType == "title" || res.contentType == "profile") && res.blockID == "" && isAccountIRI(res.iri) {
		return "account"
	}
	return res.contentType
}

// isAccountIRI reports whether the IRI addresses an account itself (no path).
func isAccountIRI(iri string) bool {
	rest, ok := strings.CutPrefix(iri, "hm://")
	return ok && rest != "" && !strings.Contains(rest, "/")
}

// iriPathPrefixes lists the IRI of every document on the path to iri, from the
// account's home document to iri itself: the breadcrumb of a search result.
func iriPathPrefixes(iri string) []string {
	breadcrumb := strings.Split(strings.TrimPrefix(iri, "hm://"), "/")
	prefixes := make([]string, 0, len(breadcrumb))
	for i := range breadcrumb {
		prefixes = append(prefixes, "hm://"+strings.Join(breadcrumb[:i+1], "/"))
	}

	return prefixes
}

func searchEntityKind(result fullDataSearchResult) entpb.EntityKindFilter {
	switch result.contentType {
	case "comment":
		return entpb.EntityKindFilter_ENTITY_KIND_COMMENT
	case "contact":
		return entpb.EntityKindFilter_ENTITY_KIND_CONTACT
	}
	if strings.HasPrefix(result.iri, "hm://") && !strings.Contains(strings.TrimPrefix(result.iri, "hm://"), "/") {
		return entpb.EntityKindFilter_ENTITY_KIND_SPACE
	}
	return entpb.EntityKindFilter_ENTITY_KIND_DOCUMENT
}

// SearchEntities implements the Fuzzy search of entpb.
func (srv *Server) SearchEntities(ctx context.Context, in *entpb.SearchEntitiesRequest) (*entpb.SearchEntitiesResponse, error) {
	type value struct {
		Value string `json:"v"`
	}
	type icon struct {
		Icon value `json:"icon"`
	}
	type head struct {
		Multihash string `json:"multihash"`
		Codec     uint64 `json:"codec"`
	}
	cleanQuery := sanitizeSearchQuery(in.Query)
	if strings.ReplaceAll(cleanQuery, " ", "") == "" {
		return nil, nil
	}
	requestedPageSize := in.PageSize
	if in.PageSize == 0 {
		in.PageSize = 30
	}
	var bodyMatches []fuzzy.Match
	contentTypes := map[string]bool{}
	if len(in.ContentTypeFilter) > 0 {
		for _, ct := range in.ContentTypeFilter {
			switch ct {
			case entpb.ContentTypeFilter_CONTENT_TYPE_TITLE:
				contentTypes["title"] = true
				contentTypes["profile"] = true
			case entpb.ContentTypeFilter_CONTENT_TYPE_DOCUMENT:
				contentTypes["document"] = true
			case entpb.ContentTypeFilter_CONTENT_TYPE_COMMENT:
				contentTypes["comment"] = true
			case entpb.ContentTypeFilter_CONTENT_TYPE_CONTACT:
				contentTypes["contact"] = true
			}
		}
	} else {
		// Legacy fallback.
		contentTypes["title"] = true
		contentTypes["profile"] = true
		contentTypes["contact"] = true
		if in.IncludeBody {
			contentTypes["document"] = true
			contentTypes["comment"] = true
		}
	}
	var loggedAccountID int64 = 0
	if in.LoggedAccountUid != "" {
		ppal, err := core.DecodePrincipal(in.LoggedAccountUid)
		if err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "bad provided logged account UID %s: %v", in.LoggedAccountUid, err)
		}
		ppalHex := hex.EncodeToString(ppal)
		if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
			return sqlitex.Exec(conn, qGetAccountID(), func(stmt *sqlite.Stmt) error {
				loggedAccountID = stmt.ColumnInt64(0)
				return nil
			}, strings.ToUpper(ppalHex))
		}); err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "Problem getting logged account ID %s: %v", in.LoggedAccountUid, err)
		}
		// TODO: Remove auto-include of contacts once frontend uses content_type_filter explicitly.
		contentTypes["contact"] = true
	}
	entityKinds := make(map[entpb.EntityKindFilter]bool, len(in.EntityKindFilter))
	for _, kind := range in.EntityKindFilter {
		switch kind {
		case entpb.EntityKindFilter_ENTITY_KIND_SPACE,
			entpb.EntityKindFilter_ENTITY_KIND_DOCUMENT,
			entpb.EntityKindFilter_ENTITY_KIND_COMMENT,
			entpb.EntityKindFilter_ENTITY_KIND_CONTACT:
			entityKinds[kind] = true
		default:
			return nil, status.Errorf(codes.InvalidArgument, "unsupported entity_kind_filter: %s", kind)
		}
	}
	rootDocumentsOnly := len(entityKinds) == 1 && entityKinds[entpb.EntityKindFilter_ENTITY_KIND_SPACE]
	if rootDocumentsOnly {
		delete(contentTypes, "comment")
		delete(contentTypes, "contact")
		if !contentTypes["title"] && !contentTypes["profile"] && !contentTypes["document"] {
			return &entpb.SearchEntitiesResponse{}, nil
		}
	}
	// Adjust candidate limit based on search type. If the caller requested a
	// page size, keep enough headroom for dedupe/deleted-result filtering but
	// avoid resolving hundreds of FTS rows for small interactive searches.
	resultsLmit := 300
	if in.SearchType == entpb.SearchType_SEARCH_HYBRID || in.SearchType == entpb.SearchType_SEARCH_SEMANTIC {
		resultsLmit = 200
	} else if len(cleanQuery) < 3 {
		resultsLmit = 100
	}
	if requestedPageSize > 0 {
		pageLimit := int(requestedPageSize) * 4
		if pageLimit < 40 {
			pageLimit = 40
		}
		resultsLmit = min(resultsLmit, pageLimit)
	}
	tokens := strings.Fields(cleanQuery)
	for i, t := range tokens {
		tokens[i] = `"` + t + `"`
	}
	ftsStrKeySearch := strings.Join(tokens, " ") + "*"
	if in.ContextSize < 2 {
		in.ContextSize = 48
	}

	var iriGlob string
	if in.IriFilter != "" {
		if !isValidIriFilter(in.IriFilter) {
			return nil, status.Errorf(codes.InvalidArgument, "iri_filter contains invalid characters")
		}
		iriGlob = in.IriFilter
	} else if in.AccountUid != "" {
		iriGlob = "hm://" + in.AccountUid + "*"
	} else {
		iriGlob = "hm://*"
	}

	readable, err := srv.readableAreas(ctx)
	if err != nil {
		return nil, err
	}
	contextBefore := int(math.Ceil(float64(in.ContextSize) / 2.0))
	contextAfter := int(in.ContextSize) - contextBefore
	var numResults int = 0

	// Prepare variables for semantic/hybrid search
	query := cleanQuery

	winners := llm.SearchResultMap{}
	const semanticThreshold = 0.45 // 0.55 Minimum similarity for relevant results with granite-embedding-107m-multilingual model.

	// Check if semantic search is requested but embedder is not available.
	if srv.embedder == nil {
		switch in.SearchType {
		case entpb.SearchType_SEARCH_SEMANTIC:
			return nil, status.Errorf(codes.Unavailable, "semantic search is not available: embedding service is disabled")
		case entpb.SearchType_SEARCH_HYBRID:
			// Degrade to keyword-only when embedding service is not available.
			srv.log.Warn("Embedding service disabled, hybrid search falling back to keyword-only")
			in.SearchType = entpb.SearchType_SEARCH_KEYWORD
		}
	}

	switch in.SearchType {
	case entpb.SearchType_SEARCH_HYBRID:
		// Hybrid search: run semantic + keyword concurrently, blend with RRF
		var semanticResults, keywordResults llm.SearchResultMap
		var semanticErr, keywordErr error
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			semanticResults, semanticErr = srv.embedder.SemanticSearch(ctx, query, resultsLmit*3, contentTypes, iriGlob, semanticThreshold, readable, rootDocumentsOnly)
		}()
		go func() {
			defer wg.Done()
			keywordErr = srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
				var err error
				keywordResults, err = keywordSearch(conn, ftsStrKeySearch, resultsLmit*3, contentTypes, iriGlob, readable, rootDocumentsOnly)
				return err
			})
		}()
		wg.Wait()
		if keywordErr != nil {
			return nil, fmt.Errorf("keyword search failed: %w", keywordErr)
		}

		// On any semantic failure, fall back to keyword-only results instead of
		// failing the entire search. The keyword leg still provides useful results.
		if semanticErr != nil {
			srv.log.Warn("Semantic search failed in hybrid mode, falling back to keyword-only results",
				zap.Error(semanticErr), zap.String("query", query))
			winners = keywordResults
		} else {
			// Blend results with RRF.
			winners = blendSearchResults(semanticResults, keywordResults, resultsLmit*2, query)
		}

	case entpb.SearchType_SEARCH_SEMANTIC:
		// Semantic-only search. Any failure is surfaced to the caller since there
		// is no keyword leg to fall back to.
		var err error

		winners, err = srv.embedder.SemanticSearch(ctx, query, resultsLmit*2, contentTypes, iriGlob, semanticThreshold, readable, rootDocumentsOnly)
		if err != nil {
			return nil, fmt.Errorf("semantic search failed: %w", err)
		}

	default:
		// Keyword only search:
		err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
			var err error
			winners, err = keywordSearch(conn, ftsStrKeySearch, resultsLmit, contentTypes, iriGlob, readable, rootDocumentsOnly)
			return err
		})
		if err != nil {
			return nil, fmt.Errorf("keyword search failed: %w", err)
		}
	}
	// Short-circuit when there are no results to avoid running the expensive
	// entity resolution query with an empty input set.
	if len(winners) == 0 {
		return &entpb.SearchEntitiesResponse{}, nil
	}

	winnerIDsJSON, err := json.Marshal(winners.Keys())
	if err != nil {
		return nil, fmt.Errorf("failed to marshal winner IDs: %w", err)
	}
	searchResults := []fullDataSearchResult{}
	if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		return sqlitex.Exec(conn, qGetFTSByIDs(), func(stmt *sqlite.Stmt) error {
			var res fullDataSearchResult
			var icon icon
			var heads []head
			res.rawContent = stmt.ColumnText(0)

			// Semantic results may not contain the query pattern (fuzzy match).
			// So we find the first occurrence of the query pattern for context extraction.
			firstRuneOffset, _, matchedRunes, _ := indexOfQueryPattern(res.rawContent, cleanQuery)
			fullRunes := []rune(res.rawContent)
			nRunes := len(fullRunes)
			var contextStart, contextEndRune int
			contextEndRune = nRunes
			if firstRuneOffset > contextBefore {
				contextStart = firstRuneOffset - contextBefore
			}
			if firstRuneOffset+matchedRunes < nRunes-contextAfter {
				contextEndRune = firstRuneOffset + matchedRunes + contextAfter
			}
			res.content = string(fullRunes[contextStart:contextEndRune])

			res.blobCID = cid.NewCidV1(uint64(stmt.ColumnInt64(9)), stmt.ColumnBytesUnsafe(10)).String()
			res.contentType = stmt.ColumnText(1)
			res.blockID = stmt.ColumnText(2)
			res.version = stmt.ColumnText(3)
			res.blobID = stmt.ColumnInt64(4)
			res.tsid = stmt.ColumnText(5)
			res.docID = stmt.ColumnText(6)
			res.owner = core.Principal(stmt.ColumnBytes(7)).String()
			subjectID := core.Principal(stmt.ColumnBytes(8)).String()
			res.metadata = stmt.ColumnText(11)
			if err := json.Unmarshal(stmt.ColumnBytes(11), &icon); err != nil {
				icon.Icon.Value = ""
			}
			if headsData := stmt.ColumnBytes(13); len(headsData) > 0 {
				if err := json.Unmarshal(headsData, &heads); err != nil {
					return err
				}
			}

			cids := make([]cid.Cid, len(heads))
			for i, h := range heads {
				mhBinary, err := hex.DecodeString(h.Multihash)
				if err != nil {
					return err
				}
				cids[i] = cid.NewCidV1(h.Codec, mhBinary)
			}
			res.latestVersion = docmodel.NewVersion(cids...).String()
			if len(cids) > 0 {
				res.latestBlobCID = cids[0].String()
			}

			ts := hlc.Timestamp(stmt.ColumnInt64(14) * 1000).Time()
			res.versionTime = timestamppb.New(ts)
			res.genesisBlobID = stmt.ColumnInt64(15)
			if res.genesisBlobID == 0 {
				res.genesisBlobID = res.blobID
			}
			res.rowID = stmt.ColumnInt64(16)
			res.isFormerName = stmt.ColumnInt(19) != 0
			res.score = winners[res.rowID]
			switch res.contentType {
			case "comment":
				res.iri = "hm://" + res.owner + "/" + res.tsid
				res.commentKey = commentIdentifier{
					authorID: stmt.ColumnInt64(17),
					tsid:     res.tsid,
				}
			case "contact":
				res.iri = "hm://" + subjectID + "/" + res.tsid
				if err := json.Unmarshal(stmt.ColumnBytes(12), &icon); err != nil {
					icon.Icon.Value = ""
				}
			case "profile":
				res.iri = res.docID
				// For profiles, the icon is in extra_attrs rather than document_generations metadata.
				if extraAttrs := stmt.ColumnBytes(18); len(extraAttrs) > 0 {
					var attrs struct {
						Icon string `json:"icon"`
					}
					if err := json.Unmarshal(extraAttrs, &attrs); err == nil && attrs.Icon != "" {
						icon.Icon.Value = attrs.Icon
					}
				}
			default:
				res.iri = res.docID
			}
			res.icon = icon.Icon.Value

			// For semantic, no fuzzy matching offsets
			bodyMatches = append(bodyMatches, fuzzy.Match{
				Str:            res.content,
				Index:          numResults,
				Score:          1,
				MatchedIndexes: []int{},
			})
			searchResults = append(searchResults, res)
			numResults++
			return nil
		}, string(winnerIDsJSON), loggedAccountID)
	}); err != nil {
		return nil, err
	}
	if len(entityKinds) > 0 {
		filteredResults := make([]fullDataSearchResult, 0, len(searchResults))
		filteredMatches := make([]fuzzy.Match, 0, len(bodyMatches))
		for i, result := range searchResults {
			if !entityKinds[searchEntityKind(result)] {
				continue
			}
			match := bodyMatches[i]
			match.Index = len(filteredResults)
			filteredResults = append(filteredResults, result)
			filteredMatches = append(filteredMatches, match)
		}
		searchResults = filteredResults
		bodyMatches = filteredMatches
	}
	seen := make(map[string]int)
	var uniqueResults []fullDataSearchResult
	var uniqueBodyMatches []fuzzy.Match
	for i, res := range searchResults {
		key := fmt.Sprintf("%s|%s|%s|%s", res.iri, res.blockID, res.rawContent, dedupeContentType(res))
		if idx, ok := seen[key]; ok {
			// duplicate – prefer a current-name match over a former-name one; with
			// equal freshness, the profile row for an account, otherwise the newer one.
			if res.isFormerName != uniqueResults[idx].isFormerName {
				if res.isFormerName {
					continue
				}

				uniqueResults[idx] = res
				bm := bodyMatches[i]
				bm.Index = idx
				uniqueBodyMatches[idx] = bm

				continue
			}

			if res.contentType == "profile" && uniqueResults[idx].contentType != "profile" {
				uniqueResults[idx] = res
				bm := bodyMatches[i]
				bm.Index = idx
				uniqueBodyMatches[idx] = bm
				continue
			}
			if uniqueResults[idx].contentType == "profile" && res.contentType != "profile" {
				continue
			}
			if res.versionTime.AsTime().After(uniqueResults[idx].versionTime.AsTime()) {
				uniqueResults[idx] = res
				bm := bodyMatches[i]
				bm.Index = idx
				uniqueBodyMatches[idx] = bm
			}
		} else {
			// first time seeing this key
			seen[key] = len(uniqueResults)
			uniqueResults = append(uniqueResults, res)
			bm := bodyMatches[i]
			bm.Index = len(uniqueResults) - 1
			uniqueBodyMatches = append(uniqueBodyMatches, bm)
		}
	}
	bodyMatches = uniqueBodyMatches
	searchResults = uniqueResults
	// Authority-based re-ranking.
	if in.AuthorityWeight > 0 {
		if in.AuthorityWeight > 1 {
			return nil, status.Errorf(codes.InvalidArgument, "authority_weight must be between 0 and 1")
		}

		// Sort results by score before authority ranking.
		// applyAuthorityRanking uses position as textRank, so results must be sorted by
		// text relevance first. Use rowID as tie-breaker for deterministic ordering.
		indices := make([]int, len(searchResults))
		for i := range indices {
			indices[i] = i
		}
		slices.SortFunc(indices, func(a, b int) int {
			if c := compareFormerName(searchResults[a], searchResults[b]); c != 0 {
				return c
			}

			if searchResults[a].score > searchResults[b].score {
				return -1
			}
			if searchResults[a].score < searchResults[b].score {
				return 1
			}
			if searchResults[a].rowID < searchResults[b].rowID {
				return -1
			}
			if searchResults[a].rowID > searchResults[b].rowID {
				return 1
			}
			return 0
		})

		// Reorder searchResults and bodyMatches according to sorted indices.
		sortedResults := make([]fullDataSearchResult, len(searchResults))
		sortedMatches := make([]fuzzy.Match, len(bodyMatches))
		for newIdx, oldIdx := range indices {
			sortedResults[newIdx] = searchResults[oldIdx]
			bm := bodyMatches[oldIdx]
			bm.Index = newIdx
			sortedMatches[newIdx] = bm
		}
		searchResults = sortedResults
		bodyMatches = sortedMatches

		var err error
		searchResults, bodyMatches, err = applyAuthorityRanking(ctx, srv.db, searchResults, bodyMatches, in.AuthorityWeight)
		if err != nil {
			return nil, fmt.Errorf("authority ranking failed: %w", err)
		}
	}

	// Trim results to a reasonable limit before expensive post-processing.
	// The version-upgrade heuristic and comment-deletion checks run per-result,
	// so processing 238 results when the client only needs 50 wastes ~100ms.
	// Co-sort searchResults and bodyMatches by score, then trim.
	if in.PageSize > 0 {
		indices := make([]int, len(searchResults))
		for i := range indices {
			indices[i] = i
		}
		slices.SortFunc(indices, func(a, b int) int {
			return orderBySimilarity(searchResults[a], searchResults[b])
		})

		sorted := make([]fullDataSearchResult, len(searchResults))
		sortedMatches := make([]fuzzy.Match, len(bodyMatches))
		for newIdx, oldIdx := range indices {
			sorted[newIdx] = searchResults[oldIdx]
			bm := bodyMatches[oldIdx]
			bm.Index = newIdx
			sortedMatches[newIdx] = bm
		}
		searchResults = sorted
		bodyMatches = sortedMatches

		// Trim to 2x page size for headroom against deleted/filtered results.
		limit := int(in.PageSize) * 2
		if limit < len(searchResults) {
			searchResults = searchResults[:limit]
			bodyMatches = bodyMatches[:limit]
		}
	}

	matchingEntities := []*entpb.Entity{}
	// Breadcrumbs: the name of every path prefix of every result on the page,
	// fetched in one query for just those prefixes.
	parentTitleMap := make(map[string]string) // iri -> title
	{
		var parentIRIs []string

		seen := make(map[string]struct{})
		for _, res := range searchResults {
			if res.contentType == "contact" {
				continue
			}

			for _, parentIRI := range iriPathPrefixes(res.iri) {
				if _, ok := seen[parentIRI]; ok {
					continue
				}

				seen[parentIRI] = struct{}{}
				parentIRIs = append(parentIRIs, parentIRI)
			}
		}

		if len(parentIRIs) > 0 {
			irisJSON, err := json.Marshal(parentIRIs)
			if err != nil {
				return nil, fmt.Errorf("failed to marshal parent IRIs: %w", err)
			}

			if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
				return sqlitex.Exec(conn, qGetParentNames(), func(stmt *sqlite.Stmt) error {
					parentTitleMap[stmt.ColumnText(0)] = stmt.ColumnText(1)
					return nil
				}, string(irisJSON))
			}); err != nil {
				return nil, err
			}
		}
	}

	getParentsFcn := func(match fuzzy.Match) []string {
		var parentTitles []string
		for _, parentIRI := range iriPathPrefixes(searchResults[match.Index].iri) {
			if t, ok := parentTitleMap[parentIRI]; ok && t != match.Str {
				parentTitles = append(parentTitles, t)
			}
		}

		return parentTitles
	}
	// Batch pre-fetch deletion status for all comments to avoid N+1 queries.
	type commentBatchEntry struct {
		AuthorID int64  `json:"author_id"`
		Tsid     string `json:"tsid"`
	}
	commentDeletedMap := make(map[commentIdentifier]bool)
	{
		var commentBatch []commentBatchEntry
		for _, match := range bodyMatches {
			r := searchResults[match.Index]
			if r.contentType == "comment" && (r.commentKey.authorID != 0 || r.commentKey.tsid != "") {
				commentBatch = append(commentBatch, commentBatchEntry{
					AuthorID: r.commentKey.authorID,
					Tsid:     r.commentKey.tsid,
				})
			}
		}
		if len(commentBatch) > 0 {
			batchJSON, err := json.Marshal(commentBatch)
			if err != nil {
				return nil, fmt.Errorf("failed to marshal comment batch: %w", err)
			}
			if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
				return sqlitex.Exec(conn, qBatchDeletedComments(), func(stmt *sqlite.Stmt) error {
					key := commentIdentifier{
						authorID: stmt.ColumnInt64(0),
						tsid:     stmt.ColumnText(1),
					}
					commentDeletedMap[key] = stmt.ColumnInt(2) == 1
					return nil
				}, string(batchJSON))
			}); err != nil {
				return nil, err
			}
		}
	}

	finalResults := []fullDataSearchResult{}
	upgrades := newVersionUpgrades()
	for _, match := range bodyMatches {
		if searchResults[match.Index].contentType != "contact" {
			searchResults[match.Index].parentTitles = getParentsFcn(match)
		}

		offsets := make([]int64, len(match.MatchedIndexes))
		for j, off := range match.MatchedIndexes {
			offsets[j] = int64(off)
		}
		id := searchResults[match.Index].iri

		// Version Upgrade Heuristic:
		//
		// Search results are indexed at specific versions (when content was added/modified).
		// To provide useful deep links, we upgrade versions to show the "best" version:
		//
		// 1. If the indexed version IS already in the document's latest version, keep it
		//    and mark with "&l" (latest) suffix.
		//
		// 2. If the indexed version is NOT the latest:
		//    a. Ask whether the SAME BLOCK (same type + blockID) was modified at or
		//       after the indexed version (versionUpgrades.blockChangedSince). If so
		//       the content has changed, so keep the original version.
		//    b. Otherwise take the newest change under the same genesis as the
		//       latest "unrelated" change (versionUpgrades.newestChangeSince).
		//    c. If no same-block change was found (relatedFound=false):
		//       - Upgrade to the latest unrelated change's version (content still exists).
		//       - If that's still not the document's latest, upgrade to latest version.
		//    d. If same-block change WAS found (relatedFound=true):
		//       - Keep the original indexed version (content may have changed).
		//
		// Special cases:
		// - Titles have empty blockID, so any title change triggers "same block" detection.
		// - Multi-block commits: Multiple blocks modified in same commit share a version.
		//   We must check for same-block BEFORE updating latestUnrelated to avoid
		//   incorrectly using a sibling block's version from the same commit.
		//
		// Fields updated: version, blobID, blobCID, versionTime.
		// The "&l" suffix is added later if the final version is in latestVersion.
		if searchResults[match.Index].version != "" &&
			searchResults[match.Index].contentType != "comment" &&
			searchResults[match.Index].contentType != "profile" {
			// Change tracks version info during the upgrade heuristic iteration.
			type Change struct {
				blobID  int64
				blobCID string
				version string
				ts      *timestamppb.Timestamp
			}
			latestUnrelated := Change{
				blobID:  searchResults[match.Index].blobID,
				blobCID: searchResults[match.Index].blobCID,
				version: searchResults[match.Index].version,
				ts:      searchResults[match.Index].versionTime,
			}

			if !slices.Contains(strings.Split(searchResults[match.Index].latestVersion, "."), latestUnrelated.version) {
				hit := searchResults[match.Index]
				tsMillis := hit.versionTime.Seconds*1_000 + int64(hit.versionTime.Nanos)/1_000_000
				relatedFound := false

				if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
					var err error

					relatedFound, err = upgrades.blockChangedSince(conn, hit, tsMillis)
					if err != nil || relatedFound {
						return err
					}

					newest, ok, err := upgrades.newestChangeSince(conn, hit, tsMillis)
					if err != nil || !ok {
						return err
					}

					latestUnrelated = Change{
						blobID:  newest.blobID,
						blobCID: newest.blobCID,
						version: newest.version,
						ts:      timestamppb.New(hlc.Timestamp(newest.tsMillis * 1000).Time()),
					}
					return nil
				}); err != nil {
					return nil, err
				}
				// If the latest unrelated change is still not the document's latest version,
				// upgrade to the document's latest version and use the latest blob CID.
				if !relatedFound && !slices.Contains(strings.Split(searchResults[match.Index].latestVersion, "."), latestUnrelated.version) {
					latestUnrelated.version = searchResults[match.Index].latestVersion
					latestUnrelated.blobCID = searchResults[match.Index].latestBlobCID
				}

				// Only update version if no same-block change was detected.
				// When relatedFound is true, the block was modified after the indexed version,
				// so we keep the original version (where the content existed).
				if !relatedFound {
					searchResults[match.Index].version = latestUnrelated.version
					searchResults[match.Index].blobID = latestUnrelated.blobID
					searchResults[match.Index].blobCID = latestUnrelated.blobCID
					searchResults[match.Index].versionTime = latestUnrelated.ts
				}
			}
			if slices.Contains(strings.Split(searchResults[match.Index].latestVersion, "."), searchResults[match.Index].version) {
				searchResults[match.Index].version += "&l"
			} else if searchResults[match.Index].contentType == "title" {
				// A title the heuristic could not carry to the current version was
				// replaced by a later change: the document is not called this any
				// more. Tag it like a superseded Profile name so it sorts after
				// every current-name hit (#1147).
				searchResults[match.Index].isFormerName = true
			}
			if searchResults[match.Index].version != "" {
				id += "?v=" + searchResults[match.Index].version
			}

			if searchResults[match.Index].blockID != "" {
				id += "#" + searchResults[match.Index].blockID
				if len(offsets) > 1 {
					id += "[" + strconv.FormatInt(offsets[0], 10) + ":" + strconv.FormatInt(offsets[len(offsets)-1]+1, 10) + "]"
				}
			}
		} else if searchResults[match.Index].contentType == "comment" {
			isDeleted := commentDeletedMap[searchResults[match.Index].commentKey]
			if isDeleted {
				// If the comment is deleted, we don't return it
				continue
			}
		}
		searchResults[match.Index].id = id
		searchResults[match.Index].content = match.Str
		finalResults = append(finalResults, searchResults[match.Index])
	}
	//after = time.Now()
	//fmt.Printf("getParentsFcn took %.3f s\n", totalGetParentsTime.Seconds())
	slices.SortFunc(finalResults, orderBySimilarity)
	for _, match := range finalResults {
		matchingEntities = append(matchingEntities, &entpb.Entity{
			DocId:        match.docID,
			Id:           match.id,
			BlobId:       match.blobCID,
			Type:         match.contentType,
			VersionTime:  match.versionTime,
			Content:      match.content,
			ParentNames:  match.parentTitles,
			Icon:         match.icon,
			Owner:        match.owner,
			Metadata:     match.metadata,
			IsFormerName: match.isFormerName,
		})
	}

	// Paginate if page_size is set. When 0, return everything (backwards compatible).
	var nextPageToken string
	if in.PageSize > 0 {
		var cursor struct {
			Offset int `json:"o"`
		}
		if in.PageToken != "" {
			if err := apiutil.DecodePageToken(in.PageToken, &cursor, nil); err != nil {
				return nil, status.Errorf(codes.InvalidArgument, "invalid page_token: %v", err)
			}
		}
		if cursor.Offset >= len(matchingEntities) {
			matchingEntities = nil
		} else {
			end := cursor.Offset + int(in.PageSize)
			if end < len(matchingEntities) {
				nextCursor := struct {
					Offset int `json:"o"`
				}{Offset: end}
				nextPageToken = apiutil.EncodePageToken(nextCursor, nil)
				matchingEntities = matchingEntities[cursor.Offset:end]
			} else {
				matchingEntities = matchingEntities[cursor.Offset:]
			}
		}
	}

	return &entpb.SearchEntitiesResponse{
		Entities:      matchingEntities,
		NextPageToken: nextPageToken,
	}, nil
}

func orderByTitle(a, b fullDataSearchResult) int {
	// 1) contacts first
	isContactA := a.contentType == "contact"
	isContactB := b.contentType == "contact"
	if isContactA != isContactB {
		if isContactA {
			return -1
		}
		return 1
	}

	// 2) then titles and profiles
	isTitleLikeA := a.contentType == "title" || a.contentType == "profile"
	isTitleLikeB := b.contentType == "title" || b.contentType == "profile"
	if isTitleLikeA != isTitleLikeB {
		if isTitleLikeA {
			return -1
		}
		return 1
	}

	// 3) everything else (including within contacts and titles) by Score descending (higher first)
	if a.score != b.score {
		if a.score > b.score {
			return -1 // a comes first (higher score)
		}
		return 1 // b comes first (higher score)
	}
	return 0
}

// compareFormerName orders a current-name match before a former-name match. It
// leads every comparator so that a historical name, however well it scores,
// never outranks an account that has the name now, and so the comparators
// stay transitive across content types.
func compareFormerName(a, b fullDataSearchResult) int {
	if a.isFormerName == b.isFormerName {
		return 0
	}

	if a.isFormerName {
		return 1
	}

	return -1
}

// orderBySimilarity sorts entities by similarity score descending (higher scores first).
func orderBySimilarity(a, b fullDataSearchResult) int {
	if c := compareFormerName(a, b); c != 0 {
		return c
	}

	// Higher scores first (descending order)
	if a.score > b.score {
		return -1
	} else if a.score < b.score {
		return 1
	}
	// If scores are equal, fall back to title ordering
	return orderByTitle(a, b)
}

// DeleteEntity implements the corresponding gRPC method.
// func (api *Server) DeleteEntity(ctx context.Context, in *entpb.DeleteEntityRequest) (*emptypb.Empty, error) {
// 	var meta string
// 	var qGetResourceMetadata = dqb.Str(`
//   	SELECT meta from meta_view
// 	WHERE iri = :eid
// 	`)

// 	if in.Id == "" {
// 		return nil, status.Errorf(codes.InvalidArgument, "must specify entity ID to delete")
// 	}

// 	eid := hyper.EntityID(in.Id)

// 	err := api.blobs.Query(ctx, func(conn *sqlite.Conn) error {
// 		return sqlitex.Exec(conn, qGetResourceMetadata(), func(stmt *sqlite.Stmt) error {
// 			meta = stmt.ColumnText(0)
// 			return nil
// 		}, in.Id)
// 	})
// 	if err != nil {
// 		return nil, err
// 	}
// 	err = api.blobs.ForEachComment(ctx, eid.String(), func(c cid.Cid, cmt hyper.Comment, conn *sqlite.Conn) error {
// 		referencedDocument := strings.Split(cmt.Target, "?v=")[0]
// 		if referencedDocument == eid.String() {
// 			_, err = hypersql.BlobsDelete(conn, c.Hash())
// 			if err != nil {
// 				if err = hypersql.BlobsEmptyByHash(conn, c.Hash()); err != nil {
// 					return err
// 				}
// 			}
// 			if cmt.RepliedComment.String() != "" {
// 				_, err = hypersql.BlobsDelete(conn, cmt.RepliedComment.Hash())
// 				if err != nil {
// 					if err = hypersql.BlobsEmptyByHash(conn, cmt.RepliedComment.Hash()); err != nil {
// 						return err
// 					}
// 				}
// 			}

// 			return nil
// 		}
// 		return nil
// 	})

// 	err = api.blobs.DeleteEntity(ctx, eid)
// 	if err != nil {
// 		if errors.Is(err, hyper.ErrEntityNotFound) {
// 			return nil, err
// 		}

// 		_, err = &emptypb.Empty{}, api.blobs.Query(ctx, func(conn *sqlite.Conn) error {
// 			return hypersql.BlobsEmptyByEID(conn, in.Id)
// 		})
// 		if err != nil {
// 			return &emptypb.Empty{}, err
// 		}

// 		_, err = &emptypb.Empty{}, api.blobs.Query(ctx, func(conn *sqlite.Conn) error {
// 			return hypersql.BlobsStructuralDelete(conn, in.Id)
// 		})
// 		if err != nil {
// 			return &emptypb.Empty{}, err
// 		}
// 	}
// 	_, err = &emptypb.Empty{}, api.blobs.Query(ctx, func(conn *sqlite.Conn) error {
// 		return sqlitex.WithTx(conn, func() error {
// 			res, err := hypersql.EntitiesInsertRemovedRecord(conn, eid.String(), in.Reason, meta)
// 			if err != nil {
// 				return err
// 			}
// 			if res.ResourceEID != eid.String() {
// 				return fmt.Errorf("%w: %s", hyper.ErrEntityNotFound, eid)
// 			}

// 			return nil
// 		})
// 	})
// 	return &emptypb.Empty{}, err
// }

// // UndeleteEntity implements the corresponding gRPC method.
// func (api *Server) UndeleteEntity(ctx context.Context, in *entpb.UndeleteEntityRequest) (*emptypb.Empty, error) {
// 	if in.Id == "" {
// 		return nil, status.Errorf(codes.InvalidArgument, "must specify entity ID to restore")
// 	}

// 	eid := hyper.EntityID(in.Id)

// 	return &emptypb.Empty{}, api.blobs.Query(ctx, func(conn *sqlite.Conn) error {
// 		return hypersql.EntitiesDeleteRemovedRecord(conn, eid.String())
// 	})
// }

// // ListDeletedEntities implements the corresponding gRPC method.
// func (api *Server) ListDeletedEntities(ctx context.Context, _ *entpb.ListDeletedEntitiesRequest) (*entpb.ListDeletedEntitiesResponse, error) {
// 	resp := &entpb.ListDeletedEntitiesResponse{
// 		DeletedEntities: make([]*entpb.DeletedEntity, 0),
// 	}

// 	err := api.blobs.Query(ctx, func(conn *sqlite.Conn) error {
// 		list, err := hypersql.EntitiesListRemovedRecords(conn)
// 		if err != nil {
// 			return err
// 		}
// 		for _, entity := range list {
// 			resp.DeletedEntities = append(resp.DeletedEntities, &entpb.DeletedEntity{
// 				Id:            entity.DeletedResourcesIRI,
// 				DeleteTime:    &timestamppb.Timestamp{Seconds: entity.DeletedResourcesDeleteTime},
// 				DeletedReason: entity.DeletedResourcesReason,
// 				Metadata:      entity.DeletedResourcesMeta,
// 			})
// 		}
// 		return nil
// 	})

// 	return resp, err
// }

// ListEntityMentions implements listing mentions of an entity in other resources.
func (srv *Server) ListEntityMentions(ctx context.Context, in *entpb.ListEntityMentionsRequest) (*entpb.ListEntityMentionsResponse, error) {
	if in.Id == "" {
		return nil, errutil.MissingArgument("id")
	}

	var cursor mentionsCursor
	if in.PageToken != "" {
		if err := cursor.FromString(in.PageToken); err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "failed to decode page token: %v", err)
		}
	}

	// Without this querying in reverse order wouldn't ever return any results.
	if in.ReverseOrder && in.PageToken == "" {
		cursor.BlobID = math.MaxInt64
		cursor.LinkID = math.MaxInt64
	}

	// Arbitrary default page size.
	if in.PageSize == 0 {
		in.PageSize = 10
	}

	resp := &entpb.ListEntityMentionsResponse{}
	var genesisBlobIDs []string
	var deletedList []string

	readable, err := srv.readableAreas(ctx)
	if err != nil {
		return nil, err
	}
	if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		var eid int64
		if err := sqlitex.Exec(conn, qEntitiesLookupID(), func(stmt *sqlite.Stmt) error {
			eid = stmt.ColumnInt64(0)
			return nil
		}, in.Id); err != nil {
			return err
		}

		commentExists, err := commentEntityExists(conn, in.Id)
		if err != nil {
			return err
		}

		if eid == 0 && !commentExists {
			return status.Errorf(codes.NotFound, "entity '%s' is not found", in.Id)
		}

		var lastCursor mentionsCursor

		var count int32
		if err := sqlitex.Exec(conn, qListMentions(in.ReverseOrder), func(stmt *sqlite.Stmt) error {
			// We query for pageSize + 1 items to know if there's more items on the next page,
			// because if not we don't need to return the page token in the response.
			if count == in.PageSize {
				resp.NextPageToken = lastCursor.String()
				return nil
			}

			count++

			var (
				sourceDoc     string
				source        = stmt.ColumnText(0)
				sourceBlob    = cid.NewCidV1(uint64(stmt.ColumnInt64(1)), stmt.ColumnBytesUnsafe(2)).String()
				author        = core.Principal(stmt.ColumnBytesUnsafe(3)).String()
				ts            = hlc.Timestamp(stmt.ColumnInt64(4) * 1000).Time()
				blobType      = stmt.ColumnText(5)
				isPinned      = stmt.ColumnInt(6) > 0
				anchor        = stmt.ColumnText(7)
				targetVersion = stmt.ColumnText(8)
				fragment      = stmt.ColumnText(9)
				tsid          = blob.TSID(stmt.ColumnText(12))
				mentionType   = stmt.ColumnText(13)
				isDeleted     = stmt.ColumnText(15) == "1"
			)
			genesisBlobIDs = append(genesisBlobIDs, strconv.FormatInt(stmt.ColumnInt64(14), 10))
			lastCursor.BlobID = stmt.ColumnInt64(10)
			lastCursor.LinkID = stmt.ColumnInt64(11)

			if source == "" && blobType != "Comment" {
				return fmt.Errorf("BUG: missing source for mention of type '%s'", blobType)
			}

			if blobType == "Comment" {
				ts = tsid.Timestamp()
				sourceDoc = source
				source = "hm://" + author + "/" + tsid.String()

			}
			if isDeleted {
				deletedList = append(deletedList, source)
			}

			resp.Mentions = append(resp.Mentions, &entpb.Mention{
				Source:        source,
				SourceType:    blobType,
				SourceContext: anchor,
				SourceBlob: &entpb.Mention_BlobInfo{
					Cid:        sourceBlob,
					Author:     author,
					CreateTime: timestamppb.New(ts),
				},
				SourceDocument: sourceDoc,
				Target:         in.Id,
				TargetVersion:  targetVersion,
				IsExactVersion: isPinned,
				TargetFragment: fragment,
				MentionType:    mentionType,
			})

			return nil
		}, eid, readable, cursor.BlobID, in.PageSize); err != nil {
			return err
		}

		return nil
	}); err != nil {
		return nil, err
	}
	genesisBlobJson := "[" + strings.Join(genesisBlobIDs, ",") + "]"
	var movedResources []MovedResource
	err = srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		return sqlitex.Exec(conn, QGetMovedBlocks(), func(stmt *sqlite.Stmt) error {
			movedResources = append(movedResources, MovedResource{
				NewIri:    stmt.ColumnText(0),
				OldIri:    stmt.ColumnText(1),
				IsDeleted: stmt.ColumnInt(2) == 1,
			})
			return nil
		}, genesisBlobJson)
	})
	if err != nil {
		return nil, err
	}
	for _, movedResource := range movedResources {
		for i, result := range resp.Mentions {
			if result.Source == movedResource.OldIri {
				resp.Mentions[i].Source = movedResource.NewIri
			}
		}
	}

	seenMentions := make(map[string]bool)
	uniqueMentions := make([]*entpb.Mention, 0, len(resp.Mentions))
	for _, m := range resp.Mentions {
		key := fmt.Sprintf("%s|%s|%s|%s|%t", m.Source, m.SourceType, m.TargetVersion, m.TargetFragment, m.IsExactVersion)
		if !seenMentions[key] && !slices.Contains(deletedList, m.Source) {
			seenMentions[key] = true
			uniqueMentions = append(uniqueMentions, m)
		}
	}
	resp.Mentions = uniqueMentions

	return resp, nil
}

var qEntitiesLookupID = dqb.Str(`
	SELECT resources.id
	FROM resources
	WHERE resources.iri = :entities_eid
	LIMIT 1
`)

var qListMentionsTpl = `
WITH RECURSIVE
latest_document_generations AS (
  SELECT
    dg.resource AS resource,
    da.value AS redirect_iri
  FROM document_generations dg
  JOIN document_attributes da ON da.resource = dg.resource AND da.kind = 's'
  JOIN document_attribute_keys dak ON dak.id = da.key AND dak.key = '$db.redirect'
  GROUP BY dg.resource
  HAVING dg.generation = MAX(dg.generation)
),
redirect_ancestors(resource, iri, depth) AS (
  SELECT r.id, r.iri, 0
  FROM resources r
  LEFT JOIN latest_document_generations dg ON dg.resource = r.id
  WHERE r.id = :target
  AND dg.redirect_iri IS NULL

  UNION ALL

  SELECT r.id, r.iri, ra.depth + 1
  FROM redirect_ancestors ra
  JOIN latest_document_generations dg
    ON dg.redirect_iri = ra.iri
  JOIN resources r ON r.id = dg.resource
  WHERE r.iri != ra.iri
  AND ra.depth < 16
),
changes AS (
SELECT
    structural_blobs.genesis_blob,
	structural_blobs.ts,
    resource_links.id AS link_id,
    resource_links.is_pinned,
    blobs.codec,
    blobs.multihash,
	blobs.id,
	public_keys.principal AS author,
    resource_links.extra_attrs->>'a' AS anchor,
	resource_links.extra_attrs->>'v' AS target_version,
	resource_links.extra_attrs->>'f' AS target_fragment,
	structural_blobs.extra_attrs->>'tsid' AS tsid,
	resource_links.type,
	structural_blobs.genesis_blob
FROM resource_links
JOIN structural_blobs ON structural_blobs.id = resource_links.source
JOIN blobs INDEXED BY blobs_metadata ON blobs.id = structural_blobs.id
JOIN public_keys ON public_keys.id = structural_blobs.author
WHERE resource_links.target = :target
AND structural_blobs.type IN ('Change')
AND ` + sqlaccess.BlobReadable("blobs.id", ":readable_areas") + `
)
SELECT
    (SELECT iri FROM redirect_ancestors WHERE depth = 0) AS source_iri,
    blobs.codec,
    blobs.multihash,
	public_keys.principal AS author,
    structural_blobs.ts,
    structural_blobs.type AS blob_type,
    resource_links.is_pinned,
    resource_links.extra_attrs->>'a' AS anchor,
	resource_links.extra_attrs->>'v' AS target_version,
	resource_links.extra_attrs->>'f' AS target_fragment,
    blobs.id AS blob_id,
    resource_links.id AS link_id,
	structural_blobs.extra_attrs->>'tsid' AS tsid,
	resource_links.type AS link_type,
	structural_blobs.genesis_blob,
	structural_blobs.extra_attrs->>'deleted' AS is_deleted
FROM redirect_ancestors ra
CROSS JOIN resource_links ON resource_links.target = ra.resource
CROSS JOIN structural_blobs ON structural_blobs.id = resource_links.source
JOIN blobs INDEXED BY blobs_metadata ON blobs.id = structural_blobs.id
JOIN public_keys ON public_keys.id = COALESCE(structural_blobs.extra_attrs->>'account', structural_blobs.author)
WHERE blobs.id %s :blob_id
AND structural_blobs.type IN ('Comment')
AND ` + sqlaccess.BlobReadable("blobs.id", ":readable_areas") + `
GROUP BY source_iri, link_id, target_version, target_fragment

UNION ALL
SELECT
    resources.iri,
    blobs.codec,
    blobs.multihash,
    public_keys.principal AS author,
    changes.ts,
    'Ref' AS blob_type,
    changes.is_pinned,
    changes.anchor,
	changes.target_version,
	changes.target_fragment,
    blobs.id AS blob_id,
    changes.link_id,
	structural_blobs.extra_attrs->>'tsid' AS tsid,
	changes.type AS link_type,
	changes.genesis_blob,
	structural_blobs.extra_attrs->>'deleted' AS is_deleted
FROM structural_blobs
JOIN blobs INDEXED BY blobs_metadata ON blobs.id = structural_blobs.id
JOIN public_keys ON public_keys.id = COALESCE(structural_blobs.extra_attrs->>'account', structural_blobs.author)
LEFT JOIN resources ON resources.id = structural_blobs.resource
JOIN changes ON (((changes.genesis_blob = structural_blobs.genesis_blob OR changes.id = structural_blobs.genesis_blob) AND structural_blobs.type = 'Ref') OR (changes.id = structural_blobs.id AND structural_blobs.type = 'Comment'))
AND blobs.id %s :blob_id
AND ` + sqlaccess.BlobReadable("blobs.id", ":readable_areas") + `
GROUP BY resources.iri, changes.link_id, target_version, target_fragment
ORDER BY blobs.id %s
LIMIT :page_size + 1;
`

func qListMentions(desc bool) string {
	if desc {
		return qListMentionsDesc()
	}

	return qListMentionsAsc()
}

var qListMentionsAsc = dqb.Q(func() string {
	return fmt.Sprintf(qListMentionsTpl, ">", ">", "ASC")
})

var qListMentionsDesc = dqb.Q(func() string {
	return fmt.Sprintf(qListMentionsTpl, "<", "<", "DESC")
})

func commentEntityExists(conn *sqlite.Conn, id string) (bool, error) {
	rid, err := blob.DecodeRecordID(strings.TrimPrefix(id, "hm://"))
	if err != nil {
		return false, nil
	}

	var exists bool
	err = sqlitex.Exec(conn, qCommentEntityExists(), func(stmt *sqlite.Stmt) error {
		exists = stmt.ColumnInt(0) > 0
		return nil
	}, rid.Authority, rid.TSID.String())
	if err != nil {
		return false, err
	}

	return exists, nil
}

var qCommentEntityExists = dqb.Str(`
	SELECT 1
	FROM structural_blobs sb
	JOIN public_keys pk ON pk.id = COALESCE(sb.extra_attrs->>'account', sb.author)
	WHERE sb.type = 'Comment'
	AND pk.principal = :authority
	AND sb.extra_attrs->>'tsid' = :tsid
	AND sb.extra_attrs->>'deleted' IS NULL
	LIMIT 1
`)

type mentionsCursor struct {
	BlobID int64 `json:"b"`
	LinkID int64 `json:"l"`
}

func (mc *mentionsCursor) FromString(s string) error {
	data, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return err
	}

	return json.Unmarshal(data, mc)
}

func (mc mentionsCursor) String() string {
	if mc.BlobID == 0 && mc.LinkID == 0 {
		return ""
	}

	data, err := json.Marshal(mc)
	if err != nil {
		panic(err)
	}

	return base64.RawURLEncoding.EncodeToString(data)
}

func patternToRegex(pattern string) string {
	// If the user specifies ^ or $ at the beginning or end, we keep them.
	startAnchor := strings.HasPrefix(pattern, "^")
	endAnchor := strings.HasSuffix(pattern, "$")
	// Remove anchors temporarily.
	p := pattern
	if startAnchor {
		p = strings.TrimPrefix(p, "^")
	}
	if endAnchor {
		p = strings.TrimSuffix(p, "$")
	}
	// Escape meta characters.
	quoted := regexp.QuoteMeta(p)
	// Replace escaped wildcard with a pattern matching non-whitespace characters.
	quoted = strings.ReplaceAll(quoted, "\\*", "[^\\s]*")
	if startAnchor {
		quoted = "^" + quoted
	}
	if endAnchor {
		quoted = quoted + "$"
	}
	// Make search case-insensitive.
	return "(?i)" + quoted
}

func indexOfQueryPattern(haystack, pattern string) (startRunes, startChars, matchedRunes, matchedChars int) {
	// Convert the pattern to a regex pattern.
	regexPattern := patternToRegex(pattern)
	re := regexp.MustCompile(regexPattern)
	loc := re.FindStringIndex(haystack)
	if loc == nil {
		return 0, 0, 0, 0
	}
	// The start index in runes.
	startRunes = utf8.RuneCountInString(haystack[:loc[0]])
	// The start index in characters (bytes).
	startChars = loc[0]
	// The matched length in runes.
	matchedRunes = utf8.RuneCountInString(haystack[loc[0]:loc[1]])
	// The matched length in characters (bytes).
	matchedChars = loc[1] - loc[0]
	return
}
