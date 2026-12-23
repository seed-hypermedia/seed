-- After changing the schema here make sure to run:
-- `./dev gen //backend/...` from the repository root.
-- Ensure every table is assigned a kind in `schema_table_specs.go` file.

-- Stores arbitrary key/value data that didn't deserve its own table.
CREATE TABLE kv (
    key TEXT PRIMARY KEY,
    value TEXT
) WITHOUT ROWID;

-- Keyline's authority graph (backend/blob/keylinesqlite), derived from
-- Capability blobs. Every blob_id references the blob that defines the row, so
-- a blob Keyline cites cannot be deleted until a reindex drops the row.
-- Implied delegations, which follow from how nodes are named rather than from
-- a blob, have a NULL blob_id.

-- Interned authority graph identities with earliest-mention provenance.
-- ts is the signed Unix millisecond timestamp; blob_key is the canonical CID
-- used to break timestamp ties independently of local blob IDs.
-- Reference-only identities have all three provenance columns NULL.
CREATE TABLE keyline_nodes (
    id INTEGER PRIMARY KEY,
    name TEXT UNIQUE NOT NULL CHECK (name != ''),
    blob_id INTEGER REFERENCES blobs (id) ON UPDATE CASCADE CHECK (blob_id > 0),
    ts INTEGER,
    blob_key TEXT CHECK (blob_key != ''),
    CHECK ((blob_id IS NULL AND ts IS NULL AND blob_key IS NULL) OR (blob_id IS NOT NULL AND ts IS NOT NULL AND blob_key IS NOT NULL))
) STRICT;

CREATE INDEX keyline_nodes_by_blob ON keyline_nodes (blob_id) WHERE blob_id IS NOT NULL;

-- Delegations and revocations are rowid tables: their IDs are long text, and
-- each secondary index entry would otherwise repeat it.
--
-- Powers are stored as keyline.Power numbers, which order them:
-- 1 Sync, 2 Read, 3 Write, 4 Admin.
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

-- Evaluated Keyline edges: the strongest power live delegations about subject
-- convey to audience, as a keyline.Power number (1 Sync, 2 Read, 3 Write,
-- 4 Admin). keylinesqlite maintains them as facts arrive and answers
-- authority checks by reachability over them.
CREATE TABLE keyline_edges (
    subject INTEGER NOT NULL REFERENCES keyline_nodes (id),
    audience INTEGER NOT NULL REFERENCES keyline_nodes (id),
    power INTEGER NOT NULL CHECK (power BETWEEN 1 AND 4),
    PRIMARY KEY (subject, audience)
) STRICT, WITHOUT ROWID;

CREATE INDEX keyline_edges_by_audience ON keyline_edges (audience, subject);

-- Stores the public keys that we know about.
-- The public key is stored in a principal encoding,
-- which is `<pub-key-type-multicodec><pub-key-bytes>`.
CREATE TABLE public_keys (
    id INTEGER PRIMARY KEY,
    principal BLOB UNIQUE NOT NULL
);

-- Stores the content of IPFS blobs.
CREATE TABLE blobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    -- The multihash of the IPFS blob.
    -- We don't store CIDs, which is what most blockstore implementations do.
    -- We don't use multihash as a primary key to reduce the database size when using foreign keys.
    multihash BLOB UNIQUE NOT NULL,
    -- Multicodec describing the data stored in the blob.
    codec INTEGER NOT NULL,
    -- Byte size of the original uncompressed data.
    -- Size 0 indicates that data is stored inline in the multihash.
    -- Size -1 indicates that we somehow know about this hash, but don't have the data yet.
    size INTEGER DEFAULT (-1) NOT NULL,
    -- Subjective (locally perceived) time when this blob was inserted.
    insert_time INTEGER DEFAULT (strftime('%s', 'now')) NOT NULL,
    -- Actual content of the block. Compressed with zstd.
    -- Stored at the end to make sure other columns don't go to the overflow pages in SQLite.
    data BLOB
);

-- Index for better data locality when we need to iterate over blobs without their data.
-- Without the index loading the entire list of blobs into memory takes forever,
-- because SQLite has to read way too many pages skipping the actual blob data.
CREATE INDEX blobs_metadata ON blobs (id, multihash, codec, size, insert_time);
CREATE INDEX blobs_metadata_by_hash ON blobs (multihash, codec, size, insert_time);

-- Areas of spaces. Every space has three: public, default and members.
-- A blob sits in an area only through a send, recorded in blob_placements.
-- Each area is also the Keyline node named in node, area:<space>/<kind>,
-- and Keyline answers who reads it.
CREATE TABLE areas (
    id INTEGER PRIMARY KEY,
    node TEXT UNIQUE NOT NULL CHECK (node != ''),
    space INTEGER REFERENCES public_keys (id) NOT NULL,
    kind TEXT NOT NULL CHECK (kind != ''),
    UNIQUE (space, kind)
);

-- Which blobs this node holds in which area. Primary data, like the blobs:
-- only a send adds a row, and a reindex never removes one.
CREATE TABLE blob_placements (
    blob INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
    area INTEGER REFERENCES areas (id) NOT NULL,
    -- Whether this node gives the blob out from the area. Derived from the
    -- placements, claims and links, and rebuilt by a reindex.
    live INTEGER NOT NULL DEFAULT 0,
    -- How the blob arrived: local, received, fetched or legacy. For debugging only.
    origin TEXT NOT NULL,
    -- The peer that sent the blob, if it came from one.
    peer TEXT,
    -- Unix milliseconds when the placement was made.
    ts INTEGER NOT NULL,
    PRIMARY KEY (blob, area)
) WITHOUT ROWID;

CREATE INDEX blob_placements_by_area ON blob_placements (area, live, blob);

-- Placements of blobs live in an area everyone reads: what a node gives to
-- anyone who asks. Use it with EXISTS, since a blob can sit in several areas.
CREATE VIEW open_placements (blob, area) AS
SELECT p.blob, p.area
FROM blob_placements p
JOIN areas a ON a.id = p.area
JOIN keyline_nodes kn ON kn.name = a.node
JOIN keyline_edges e ON e.subject = kn.id
WHERE p.live
AND e.audience = (SELECT id FROM keyline_nodes WHERE name = 'anyone')
AND e.power >= 2;

-- The sync indexes of each area: what peers reconcile. Within an area, every
-- synced write has a key, index ‖ ts ‖ cid, where the index's key is its name
-- and version, 00, a parameter such as a document's path, and 00. One row per
-- index of an area, such as one document's doc.1, with the sum of its items'
-- hashes, so a whole index summarizes from one row.
CREATE TABLE sync_indexes (
    id INTEGER PRIMARY KEY,
    area INTEGER REFERENCES areas (id) NOT NULL,
    -- name ‖ 00 ‖ param ‖ 00. Names and parameters never contain 00, so no
    -- index key is a prefix of another.
    key BLOB NOT NULL,
    -- The 256-bit little-endian sum of the items' hashes, mod 2^256.
    sum BLOB NOT NULL,
    -- How many items the index holds.
    count INTEGER NOT NULL,
    UNIQUE (area, key)
);

-- The items of the sync indexes: one per write filed in an index. An item's
-- key is its index's key followed by tail.
CREATE TABLE sync_items (
    idx INTEGER REFERENCES sync_indexes (id) ON DELETE CASCADE NOT NULL,
    -- The write's timestamp in milliseconds as 8 bytes big-endian (0 for
    -- unsigned blobs), then its CID in binary.
    tail BLOB NOT NULL,
    blob INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
    -- SHA-256 of the item's key.
    hash BLOB NOT NULL,
    PRIMARY KEY (idx, tail)
) WITHOUT ROWID;

CREATE INDEX sync_items_by_blob ON sync_items (blob);

-- Stores the blob link patterns along which a claim makes the blobs it reaches live.
-- A blob is live in an area when a live blob there links to it by one of
-- these patterns, and the blob is placed in that same area.
CREATE TABLE blob_visibility_rules (
    source_type TEXT NOT NULL,
    link_type TEXT NOT NULL,
    target_type TEXT NOT NULL,
    PRIMARY KEY (source_type, link_type, target_type)
) WITHOUT ROWID;

-- The rules for making blobs live along links.
INSERT INTO blob_visibility_rules VALUES
-- Changes inherit visibility from the changes they depend on.
('Change', 'change/dep', 'Change'),
-- Refs propagate their visibility to the head Changes they point to.
('Ref', 'ref/head', 'Change'),
-- Any blob that has a link of a any type to a DagPB blob propagates its visibility downstream.
-- DagPB blobs can be linked in Changes, Profiles, and other DagPB blobs.
('*', '*', 'DagPB'),
-- Any blob that has a link of any type to a Raw blob propagates its visibility downstream.
-- Raw blobs can be linked in Changes, Profiles, and DagPB blobs.
('*', '*', 'Raw'),
-- Any blob that has a link of any type to an Object propagates its visibility downstream.
-- An Object is unsigned DAG-CBOR data, such as a schema a document names in its attributes.
('*', '*', 'Object');

-- Stores some relevant attributes for structural blobs,
-- which are those blobs that we can understand more deeply than just an opaque blob.
CREATE TABLE structural_blobs (
    id INTEGER PRIMARY KEY REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
    -- Type of the structural blob.
    type TEXT NOT NULL,
    -- For structural blobs that have timestamps,
    -- this is the timestamp in milliseconds.
    ts INTEGER,
    -- For structural blobs that have a clear author,
    -- this is the public key of the author.
    author INTEGER REFERENCES public_keys (id),
    -- For blobs that mutate a resource, this is a reference to the genesis blob.
    genesis_blob INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE,
    -- Some blobs are associated with a single resource.
    resource INTEGER REFERENCES resources (id),
    -- Additional attributes extracted from the blob's content.
    extra_attrs JSONB
) WITHOUT ROWID;

CREATE INDEX structural_blobs_by_resource ON structural_blobs (resource, type);
CREATE INDEX structural_blobs_by_genesis_blob ON structural_blobs (genesis_blob);
CREATE INDEX structural_blobs_by_author ON structural_blobs (author);
CREATE INDEX structural_blobs_by_type ON structural_blobs (type, ts, resource, author);

-- Feed ordering index. The activity feed sorts by claimed time (`ts DESC`) with a
-- LIMIT, and no other index can serve that: structural_blobs_by_type leads with
-- `type`, so a `type != 'Change'` filter can't range-scan it, and the planner had
-- to materialize every surviving row into a temp b-tree before applying the LIMIT.
-- Measured on a 6.2 GB production database: the main ListEvents query went from
-- 175ms to 0.05ms, and listMentionsCore (which this index also lets drive from
-- structural_blobs instead of scanning all of resource_links) from 250ms to 0.06ms.
CREATE INDEX structural_blobs_by_ts ON structural_blobs (ts, id);

-- Index for tsid. Records are looked up by (tsid, account-or-author), and the
-- latest version is ordered by (ts, hash). Compare the account-or-author expression
-- against a value without affinity, such as `(SELECT +id FROM public_keys ...)`:
-- an INTEGER-affinity operand makes SQLite skip the expression's index column.
CREATE INDEX structural_blobs_by_tsid ON structural_blobs (extra_attrs->>'tsid', COALESCE(extra_attrs->>'account', author), ts DESC, extra_attrs->>'hash' DESC) WHERE extra_attrs->>'tsid' IS NOT NULL;
-- Account index. Blobs an agent key signed on behalf of an account belong to
-- that account, so author-filtered reads (the activity feed, discovery) key on
-- the account-or-author expression. The same affinity caveat as
-- structural_blobs_by_tsid applies to the operand.
CREATE INDEX structural_blobs_by_account ON structural_blobs (COALESCE(extra_attrs->>'account', author), ts);
-- Comments by account, without walking every other blob the account signed.
CREATE INDEX comments_by_account ON structural_blobs (COALESCE(extra_attrs->>'account', author)) WHERE type = 'Comment';

-- Index for querying capabilities by delegate.
CREATE INDEX capabilities_by_delegate ON structural_blobs (extra_attrs->>'del', resource, author) WHERE type = 'Capability';

-- Index for querying profiles by alias.
CREATE INDEX profiles_by_alias ON structural_blobs (extra_attrs->>'alias', author) WHERE type = 'Profile' AND extra_attrs->>'alias' IS NOT NULL;

-- Index for querying profiles by subject.
CREATE INDEX contacts_by_subject ON structural_blobs (extra_attrs->>'subject', ts, author) WHERE type = 'Contact';

-- Refs that redirect a document to a new address, by genesis. The activity
-- feed and the mentions API resolve moved documents for every page they serve,
-- keyed by the genesis of each event. The plain genesis index would walk every
-- blob sharing that genesis (thousands, for accounts whose documents share the
-- home genesis) and parse the redirect out of each row; this one holds only
-- the redirecting Refs and covers the moved-blocks query.
CREATE INDEX structural_blobs_by_redirect ON structural_blobs (genesis_blob, extra_attrs->>'redirect', resource) WHERE type = 'Ref' AND extra_attrs->>'redirect' != '';

-- Stores blobs that we have failed to index for some reason.
-- Sometimes we still keep the blob, even if we have failed to index it,
-- because we might be able to index it later, e.g. when some other related blobs arrive out of order.
CREATE TABLE stashed_blobs (
    -- ID of the blob that we failed to index.
    id INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
    -- Reason why we failed to index the blob.
    reason TEXT NOT NULL,
    -- Some extra information that might be useful depending on the reason.
    -- Application-level concern.
    extra_attrs JSON NOT NULL,
    PRIMARY KEY (id, reason, extra_attrs)
) WITHOUT ROWID;

-- What each stashed blob waits for, so whatever arrives wakes the blobs that
-- wait for it without reading the whole stash: the CID of a blob it misses,
-- a placement (CID@area), or the principal of a signer it lacks authority for.
CREATE TABLE stash_waits (
    key TEXT NOT NULL,
    blob INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
    PRIMARY KEY (key, blob)
) WITHOUT ROWID;

CREATE INDEX stash_waits_by_blob ON stash_waits (blob);

-- Stores hypermedia resources.
-- All resources are identified by an IRI[iri],
-- might have an owner identified by a public key.
--
-- [iri]: https://en.wikipedia.org/wiki/Internationalized_Resource_Identifier
CREATE TABLE resources (
    id INTEGER PRIMARY KEY,
    iri TEXT UNIQUE NOT NULL,
    owner INTEGER REFERENCES public_keys (id),
    genesis_blob INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE,
    -- For resource that we can infer a creation time.
    -- Stored as unix timestamp in *seconds*.
    create_time INTEGER
);

CREATE INDEX resources_by_owner ON resources (owner) WHERE owner IS NOT NULL;
CREATE INDEX resources_by_genesis_blob ON resources (genesis_blob);

-- Stores resources that are unread by the user.
CREATE TABLE unread_resources (
    iri TEXT PRIMARY KEY NOT NULL
) WITHOUT ROWID;

-- Stores spaces and various aggregate information about them.
CREATE TABLE spaces (
    id TEXT PRIMARY KEY CHECK (id != ''),
    last_comment INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE,
    last_comment_time INTEGER NOT NULL DEFAULT (0),
    comment_count INTEGER NOT NULL DEFAULT (0),
    last_change_time INTEGER NOT NULL DEFAULT (0),
    -- Whether any Profile of the space says it's private. Once set, it stays.
    private INTEGER NOT NULL DEFAULT (0),
    -- The siteUrl of the newest Profile that names one, and that Profile's
    -- timestamp and CID, which order Profiles with the same timestamp.
    site_url TEXT,
    site_url_ts INTEGER NOT NULL DEFAULT (0),
    site_url_profile TEXT NOT NULL DEFAULT ('')
) WITHOUT ROWID;

-- Index to fullfill the rule of having an index on all foreign keys.
CREATE INDEX spaces_by_last_comment ON spaces (last_comment) WHERE last_comment IS NOT NULL;

-- Stores document generations, with lots of consolidated information.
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
    -- Sorted JSON array of unique author ID values.
    authors JSON NOT NULL DEFAULT ('[]'),
    -- Roaring bitmap of change blob IDs.
    changes BLOB,
    PRIMARY KEY (resource, generation, genesis)
) WITHOUT ROWID;

-- Document attribute names, interned by their exact global identity.
-- `search_key` is the Unicode case-folded form used only for autocomplete.
CREATE TABLE document_attribute_keys (
    id INTEGER PRIMARY KEY,
    key TEXT NOT NULL,
    search_key TEXT NOT NULL,
    UNIQUE (key)
) STRICT;

CREATE INDEX document_attribute_keys_by_search ON document_attribute_keys (search_key, key);

-- Resolved, flattened attributes of the current document generation. `kind` is
-- necessary because SQLite represents booleans and int64 values as INTEGER.
-- A NULL value is a CRDT deletion and remains distinct from an absent row.
CREATE TABLE document_attributes (
    resource INTEGER REFERENCES resources (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
    key INTEGER REFERENCES document_attribute_keys (id) ON UPDATE CASCADE ON DELETE RESTRICT NOT NULL,
    -- Value kind:
    --   'n' = null
    --   's' = string
    --   'b' = boolean
    --   'i' = integer
    kind TEXT NOT NULL,
    value,

    -- The following columns are used for CRDT conflict resolution.

    -- The timestamp of the change that created or updated this attribute.
    timestamp INTEGER NOT NULL,
    -- The index of the operation in the change that created or updated this attribute.
    operation INTEGER NOT NULL,
    -- The actor shorthand who authored the change. Only relevant when timestamps are equal.
    actor INTEGER NOT NULL,
    PRIMARY KEY (resource, key)
) WITHOUT ROWID;

CREATE INDEX document_attributes_by_key ON document_attributes (key, kind, value);

-- The live version of each account-scoped comment ID.
--
-- A comment can be edited or deleted, and each version is a separate blob sharing
-- one authority + TSID. The live version is the highest (ts, hash) among them, and it counts only
-- if it isn't a tombstone -- deleted comments have no row here at all.
--
-- Deriving this at query time is what it replaces: the listing queries used to run a
-- ROW_NUMBER() window over every comment blob in the requested scope on every
-- request, which was 37ms of a 60ms ListDirectory call on a 6.2 GB production
-- database. Which blob wins an authority + TSID is a fact about the data, not about the request,
-- so it's settled once, when the blob is indexed (see updateCommentLive).
CREATE TABLE comments_live (
    authority INTEGER REFERENCES public_keys (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
    tsid TEXT NOT NULL,
    -- The winning blob. Also the value listings report as `last_comment`.
    blob_id INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
    -- Genesis CID of the document this comment targets, resolved from the comment's
    -- target version when it's indexed. This is the document's *identity*, so it
    -- survives the document moving, and two documents that merely redirect at each
    -- other never share it.
    genesis TEXT NOT NULL,
    -- The resource the comment targeted: its *location* when it was written. Used
    -- only to attribute the comment to a space, never to a document.
    resource INTEGER REFERENCES resources (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
    ts INTEGER NOT NULL,
    -- The winning blob's hash prefix (extra_attrs->>'hash' on its structural blob),
    -- which breaks timestamp ties when picking the latest comment.
    hash TEXT NOT NULL,
    PRIMARY KEY (authority, tsid)
) WITHOUT ROWID;

CREATE INDEX comments_live_by_genesis ON comments_live (genesis, ts, hash, blob_id);
CREATE INDEX comments_live_by_resource ON comments_live (resource, ts, hash, blob_id);
CREATE INDEX comments_live_by_blob ON comments_live (blob_id);

-- Comment activity per document, keyed by genesis: what the listings read.
--
-- Keyed by genesis and not by resource, because a comment belongs to a *document*,
-- and a document's identity is its genesis, not the path it currently sits at.
-- That makes a moved document keep its comments for free -- the genesis doesn't
-- change when the path does -- and it stops a redirect between two unrelated
-- documents from merging their counts. Measured on a 6.2 GB production database,
-- 6 of 1766 redirect edges pointed at a different genesis, and one of them was
-- crediting 293 comments from /tech-talks onto /tech.
--
-- It replaced per-generation comment counts, which counted only against
-- generations containing the comment's target version and skipped comments
-- whose target changes weren't indexed yet: too low for 1141 of the 1489
-- resources that had comments, 5062 counted against 11964 real ones.
CREATE TABLE document_comment_stats (
    genesis TEXT PRIMARY KEY,
    comment_count INTEGER NOT NULL,
    -- Blob id of the most recent comment, i.e. the one whose ts equals
    -- last_comment_time.
    last_comment INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE,
    last_comment_time INTEGER NOT NULL
) WITHOUT ROWID;

-- Index to fullfill the rule of having an index on all foreign keys.
CREATE INDEX document_comment_stats_by_last_comment ON document_comment_stats (last_comment) WHERE last_comment IS NOT NULL;

-- Stores content-addressable links between blobs.
-- Links are typed (rel) and directed.
CREATE TABLE blob_links (
    source INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
    target INTEGER REFERENCES blobs (id) ON UPDATE CASCADE NOT NULL,
    type TEXT NOT NULL,
    PRIMARY KEY (source, type, target)
) WITHOUT ROWID;

-- Links with the types of their ends, for the visibility rules.
-- A target has a type only once we have its data: the type it was indexed as, or
-- Raw for a stored blob with the raw codec (85), which is never indexed. A target
-- we don't have or haven't indexed matches no rule, so no visibility is assigned
-- to it until it arrives, and then its own visibility check picks up the links.
-- A stored DAG-CBOR blob is typed by its indexer: one of our signed types, or
-- Object when it is unsigned data. One that no indexer took (a signed blob of a
-- type we don't know, or one still waiting for its dependencies) stays untyped,
-- so it never inherits visibility.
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

CREATE UNIQUE INDEX blob_backlinks ON blob_links (target, type, source);

-- Stores links from blobs to resources.
-- Resource links can be open-ended or pinned.
-- Pinned links point to a specific version of the resource.
-- Version is determined by the has of one or multiple blobs.
-- Non-pinned links point to the latest version of the resource we can find.
-- Extra metadata can be stored along with the link, probably in JSON format.
CREATE TABLE resource_links (
    id INTEGER PRIMARY KEY,
    source INTEGER REFERENCES blobs (id) ON UPDATE CASCADE ON DELETE CASCADE NOT NULL,
    target INTEGER REFERENCES resources (id) NOT NULL,
    type TEXT NOT NULL,
    is_pinned INTEGER NOT NULL DEFAULT (0),
    -- Additional attributes to be kept with the link.
    extra_attrs JSONB
);

CREATE INDEX resource_links_by_source ON resource_links (source, is_pinned, target);
CREATE INDEX resource_links_by_target ON resource_links (target, source);

-- Stores subscribed resources. Once we subscribe to a resource,
-- we will sync the latest versions of it periodically.
CREATE TABLE subscriptions (
    id INTEGER PRIMARY KEY,
    -- The resource we are subscribing to.
    iri TEXT UNIQUE NOT NULL CHECK (iri NOT LIKE '%/'),
    -- Whether we subscribe recursively to all documents in the directory or not
    is_recursive BOOLEAN DEFAULT false NOT NULL,
    -- The time when the resource was subscribed.
    insert_time INTEGER DEFAULT (strftime('%s', 'now')) NOT NULL
);

-- Stores seed peers we know about.
CREATE TABLE peers (
    -- Internal index used for pagination
    id INTEGER PRIMARY KEY,
    -- Network unique peer identifier.
    pid TEXT UNIQUE NOT NULL,
    -- List of addresses in multiaddress format (comma separated).
    -- NOT UNIQUE: two peers can legitimately advertise overlapping address
    -- sets (relay-shared, NAT-shared, fresh peer reusing a recently-vacated
    -- address). The previous UNIQUE constraint aborted entire bulk
    -- peer-exchange INSERTs on the first colliding row and dominated the
    -- writer-lock hold time with auto-index maintenance over long
    -- multiaddr strings.
    addresses TEXT NOT NULL,
    -- If we got the peer via direct connection or some other peer shared it with us.
    explicitly_connected BOOLEAN DEFAULT false NOT NULL,
    -- The time when the peer was first stored.
    created_at INTEGER DEFAULT (strftime('%s', 'now')) NOT NULL,
    -- When the peer updated its addresses for the last time.
    updated_at INTEGER DEFAULT (strftime('%s', 'now')) NOT NULL
);

-- Stores Lightning wallets both externals (imported wallets like bluewallet
-- based on lndhub) and internals (based on the LND embedded node).
CREATE TABLE wallets (
    -- Wallet unique ID. Is the connection uri hashed with the account.
    id TEXT PRIMARY KEY,
    -- Account
    account INTEGER REFERENCES public_keys (id) ON DELETE CASCADE NOT NULL,
    -- The type of the wallet.
    type TEXT CHECK( type IN ('lnd','lndhub.go','lndhub') ) NOT NULL DEFAULT 'lndhub.go',
    -- Address of the LND node backing up this wallet. In case lndhub, this will be the
    -- URL to connect via rest api. In case LND wallet, this will be the gRPC address.
    address TEXT NOT NULL,
    -- The login to access the wallet. Login in case lndhub and the macaroon
    -- bytes in case lnd.
    login BLOB NOT NULL,
    -- The password to access the wallet. Passphrase in case of lndhub and the encryption
    -- key to unlock the internal wallet in case of LND.
    password BLOB NOT NULL,
    -- The Authentication token of the wallet. api token in case of lndhub
    token BLOB,
    -- Human readable name to help the user identify each wallet
    name TEXT NOT NULL
);

CREATE INDEX wallets_by_account ON wallets (account);

-- Stores cached site configurations keyed by the full site URL.
-- The daemon periodically polls the /hm/api/config endpoint
-- for each tracked domain, caching the results here for offline use,
-- cross-site link resolution, and notification URL verification.
CREATE TABLE "site_configs" (
    site_url TEXT PRIMARY KEY NOT NULL,
    -- Unix timestamp of the last HTTP request to /hm/api/config.
    last_check INTEGER,
    -- Status of the last check: "success", "unreachable", "error", or "unknown".
    last_status TEXT NOT NULL DEFAULT 'unknown',
    -- Unix timestamp of the last successful config fetch.
    last_success INTEGER,
    -- Full JSON response from /hm/api/config on the last success.
    last_config JSON,
    -- Error details from the last failed check.
    last_error TEXT
) WITHOUT ROWID;

-- Invite links waiting on this node, when it is the server of the space they
-- invite to. The owner stores a row, and redeeming the link returns the row
-- and deletes it, so a link works once. Nothing here is derived from blobs.
CREATE TABLE invites (
    -- ID the link carries, derived from the invite key. A key has one invite.
    id TEXT PRIMARY KEY NOT NULL,
    -- Principal of the space the invite is for.
    space BLOB NOT NULL,
    -- DAG-CBOR of the InviteStatement the space signed.
    statement BLOB NOT NULL,
    -- The invite key's secret, encrypted with a key only the link carries.
    encrypted_key BLOB NOT NULL,
    -- Unix timestamp in seconds from which the invite no longer works.
    expire_time INTEGER NOT NULL
);

-- Counts the invites waiting for a space, to bound them.
CREATE INDEX invites_by_space ON invites (space);

-- Full-text search. Each distinct non-empty text has one row, however many
-- blocks, versions and documents carry it, so a text is tokenized and embedded
-- once. Where a text occurs is recorded in fts_index.
-- https://sqlite.org/fts5.html.
CREATE VIRTUAL TABLE fts USING fts5(
    -- The text content to be indexed.
    raw_content
);

-- The hash of each fts row's text, to find an already indexed text on insert.
CREATE TABLE fts_texts (
    -- The rowid of the fts row.
    id INTEGER PRIMARY KEY,
    -- SHA-256 of the text.
    hash BLOB UNIQUE NOT NULL
);

-- One row per occurrence of a text: a block, title, comment, profile or
-- contact at a version. A block that only moves gets an occurrence pointing at
-- its existing text instead of a copy of the text.
CREATE TABLE fts_index (
    -- The occurrence ID.
    id INTEGER PRIMARY KEY,
    -- The fts rowid of the text, or NULL for empty content, which marks a
    -- deleted block.
    text INTEGER,
    -- The blob ID of the blob that contains the content.
    blob_id INTEGER NOT NULL,
    -- The version of the document that contains the content.
    version TEXT NOT NULL,
    -- The block ID of the block that contains the content.
    block_id TEXT NOT NULL,
    -- The type of the content being indexed.
    type TEXT NOT NULL,
    -- The timestamp of the content being indexed.
    ts INTEGER,
    -- The genesis blob ID of the content being indexed.
    genesis_blob INTEGER
);
CREATE INDEX fts_index_by_text ON fts_index (text, type) WHERE text IS NOT NULL;
-- The newest text of a block within a document, read when the block moves.
CREATE INDEX fts_index_by_genesis_block ON fts_index (genesis_blob, block_id) WHERE text IS NOT NULL;
CREATE INDEX fts_index_by_blob ON fts_index (blob_id);
CREATE INDEX fts_index_by_version ON fts_index (version);
CREATE INDEX fts_index_by_block ON fts_index (block_id);
CREATE INDEX fts_index_by_type ON fts_index (type);
CREATE INDEX fts_index_by_ts ON fts_index (ts);
CREATE INDEX fts_index_by_genesis_blob ON fts_index (genesis_blob);

-- Stores text content to a full text search.
-- https://sqlite.org/fts5.html.

-- Sqlite vector extension tables for different embedding models.
CREATE VIRTUAL TABLE embeddings USING vec0(
    multilingual_minilm_l12_v2 int8[384] distance_metric=cosine,
    fts_id int
);
-- Bookkeeping for the embeddings table: one row per fts entry that has been embedded.
-- The vec0 virtual table can't be indexed on fts_id, so finding not-yet-embedded
-- fts entries would require a full scan of the vector table; this table gives that
-- anti-join an integer primary key to probe instead. Rows are written in the same
-- transaction as the corresponding embeddings inserts.
CREATE TABLE embeddings_index (
    fts_id INTEGER PRIMARY KEY
);
