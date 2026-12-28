package documents

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"seed/backend/blob"
	"seed/backend/core"
	documents "seed/backend/genproto/documents/v3alpha"
	"seed/backend/hlc"
	"seed/backend/hmnet/netutil"
	"seed/backend/hmnet/syncing"
	"seed/backend/storage/sqlaccess"
	"seed/backend/util/dqb"
	"seed/backend/util/errutil"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"slices"
	"strings"

	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/timestamppb"
)

// HmRe is the regular expression to parse IRIS with versions and latest flag.
var HmRe = regexp.MustCompile(
	`^hm://` +
		`(?P<account>[A-Za-z0-9]+)` + // account (required)
		`(?P<path>/[^?#]+)?` + // path (optional, starts with /)
		`(?:\?v=(?P<version>[A-Za-z0-9-_@/]+))?` + // version (optional)
		`(?P<latest>&l)?$`, // latest flag (optional)
)

// ListCitations implements the corresponding gRPC method.
func (srv *Server) ListCitations(ctx context.Context, in *documents.ListCitationsRequest) (*documents.ListCitationsResponse, error) {
	if in.Iri == "" {
		return nil, errutil.MissingArgument("iri")
	}

	targetURL, err := url.Parse(in.Iri)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to parse IRI '%s': %v", in.Iri, err)
	}
	if targetURL.Scheme != "hm" || targetURL.Host == "" {
		return nil, status.Errorf(codes.InvalidArgument, "expected hm:// resource IRI, got '%s'", in.Iri)
	}

	targetAccount, err := core.DecodePrincipal(targetURL.Host)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to parse account '%s': %v", targetURL.Host, err)
	}

	// A paragraph scope selects its block ID across all target revisions. Look
	// up the underlying resource, not the full versioned or fragment IRI.
	blockID := blockIDFromCitationFragment(targetURL.Fragment)
	if targetURL.Fragment != "" && blockID == "" {
		return nil, status.Error(codes.InvalidArgument, "citation fragment must name a block")
	}

	targetIRI, err := blob.NewIRI(targetAccount, targetURL.Path)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "invalid citation target path: %v", err)
	}

	var cursor citationsCursor
	if in.PageToken != "" {
		if err := cursor.FromString(in.PageToken); err != nil || cursor.BlobID <= 0 || cursor.LinkID <= 0 {
			return nil, status.Error(codes.InvalidArgument, "invalid citations page token")
		}
	}

	if in.ReverseOrder && in.PageToken == "" {
		cursor.BlobID = math.MaxInt64
		cursor.LinkID = math.MaxInt64
	}

	srv.clampPageSize("ListCitations", &in.PageSize, 10)

	resp := &documents.ListCitationsResponse{}
	if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		readable, err := blob.ReadableAreas(ctx, conn, srv.cfg.ServerMode)
		if err != nil {
			return err
		}

		var eid int64
		if err := sqlitex.Exec(conn, qResourceLookupID(), func(stmt *sqlite.Stmt) error {
			eid = stmt.ColumnInt64(0)
			return nil
		}, targetIRI.String()); err != nil {
			return err
		}

		commentExists, err := citationCommentExists(conn, targetIRI.String())
		if err != nil {
			return err
		}

		if eid == 0 && !commentExists {
			return status.Errorf(codes.NotFound, "resource '%s' is not found", in.Iri)
		}

		var lastCursor citationsCursor
		var count int32
		if err := sqlitex.Exec(conn, qListCitations(in.ReverseOrder), func(stmt *sqlite.Stmt) error {
			if count == in.PageSize {
				resp.NextPageToken = lastCursor.String()
				return nil
			}

			count++

			var (
				sourceVersion string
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
				citationType  = stmt.ColumnText(13)
				target        = stmt.ColumnText(14)
			)
			lastCursor.BlobID = stmt.ColumnInt64(10)
			lastCursor.LinkID = stmt.ColumnInt64(11)

			if source == "" && blobType != "Comment" {
				return fmt.Errorf("BUG: missing source for citation of type '%s'", blobType)
			}

			if blobType == "Comment" {
				ts = tsid.Timestamp()
				sourceDoc = source
				source = "hm://" + author + "/" + tsid.String()
			} else {
				// The owning Ref may head a later Change. Only the Change
				// that contains this link guarantees the reader can see it.
				sourceVersion = cid.NewCidV1(uint64(stmt.ColumnInt64(15)), stmt.ColumnBytesUnsafe(16)).String()
			}

			resp.Citations = append(resp.Citations, &documents.Citation{
				Source:        source,
				SourceType:    blobType,
				SourceContext: anchor,
				SourceVersion: sourceVersion,
				SourceBlob: &documents.Citation_BlobInfo{
					Cid:        sourceBlob,
					Author:     author,
					CreateTime: timestamppb.New(ts),
				},
				SourceDocument: sourceDoc,
				Target:         target,
				TargetVersion:  targetVersion,
				IsExactVersion: isPinned,
				TargetFragment: fragment,
				CitationType:   citationType,
			})

			return nil
		}, map[string]any{
			":target": eid, ":readable_areas": readable, ":target_block": blockID,
			":blob_id": cursor.BlobID, ":link_id": cursor.LinkID, ":page_size": in.PageSize,
		}); err != nil {
			return err
		}

		return nil
	}); err != nil {
		return nil, err
	}

	if err := srv.addTargetBlockRevisions(ctx, targetIRI.String(), targetAccount, targetURL.Path, resp.Citations); err != nil {
		return nil, err
	}

	return resp, nil
}

// relatedResources adds to the resources the ones a reader of them needs
// along: the home documents of their spaces and of the accounts that wrote
// in them, the documents they link to, and the documents that link to them.
// It goes one step out, not further.
func (srv *Server) relatedResources(ctx context.Context, resources []string) ([]string, error) {
	type named struct {
		Space string   `json:"space"`
		Keys  []string `json:"keys"`
	}

	in := make([]named, 0, len(resources))
	for _, res := range resources {
		space, path, err := blob.IRI(res).SpacePath()
		if err != nil || strings.IndexByte(path, 0) >= 0 {
			continue
		}

		in = append(in, named{
			Space: hex.EncodeToString(space),
			Keys: []string{
				hex.EncodeToString(blob.SyncIndexKey(blob.IndexDoc, path)),
				hex.EncodeToString(blob.SyncIndexKey(blob.IndexComment, path)),
			},
		})
	}

	inJSON, err := json.Marshal(in)
	if err != nil {
		return nil, err
	}

	iris, err := json.Marshal(resources)
	if err != nil {
		return nil, err
	}

	out := slices.Clone(resources)

	if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		return sqlitex.Exec(conn, qRelatedResources(), func(stmt *sqlite.Stmt) error {
			out = append(out, stmt.ColumnText(0))
			return nil
		}, string(inJSON), string(iris))
	}); err != nil {
		return nil, err
	}

	slices.Sort(out)
	return slices.Compact(out), nil
}

// ?1 is a JSON list of the named documents' spaces, as hex principals, and
// the keys of their doc.1 and comment.1 indexes, as hex. ?2 is a JSON list
// of their IRIs. A document's IRI is rebuilt from its doc.1 or comment.1 key:
// the path sits between the name's 00 and the final 00.
var qRelatedResources = dqb.Str(`
	WITH named_items (blob) AS (
		SELECT si.blob
		FROM json_each(?1) n
		JOIN public_keys pk ON pk.principal = unhex(n.value->>'space')
		JOIN areas a ON a.space = pk.id
		JOIN sync_indexes ix ON ix.area = a.id
			AND ix.key IN (SELECT unhex(k.value) FROM json_each(n.value->'keys') k)
		JOIN sync_items si ON si.idx = ix.id
	),
	named (id, owner) AS (
		SELECT r.id, r.owner FROM resources r WHERE r.iri IN (SELECT value FROM json_each(?2))
	),
	accounts (id) AS (
		SELECT owner FROM named
		UNION
		SELECT sb.author
		FROM named_items ni
		JOIN structural_blobs sb ON sb.id = ni.blob
	)
	SELECT home.iri
	FROM resources home
	WHERE home.owner IN (SELECT id FROM accounts)
	AND instr(substr(home.iri, 6), '/') = 0
	UNION
	SELECT target.iri
	FROM resource_links rl
	JOIN resources target ON target.id = rl.target
	WHERE rl.source IN (SELECT blob FROM named_items)
	UNION
	SELECT 'hm://z' || base58btc_encode(pk.principal) || CAST(substr(ix.key, 7, length(ix.key) - 7) AS TEXT)
	FROM resource_links rl
	JOIN sync_items si ON si.blob = rl.source
	JOIN sync_indexes ix ON ix.id = si.idx AND substr(ix.key, 1, 6) = x'646F632E3100'
	JOIN areas a ON a.id = ix.area
	JOIN public_keys pk ON pk.id = a.space
	WHERE rl.target IN (SELECT id FROM named)
`)

// PushResourcesToPeer implements the corresponding gRPC method.
// It pushes the resources and the identity of their spaces with
// syncing.Service.PushToPeer: every peer gets what everyone reads, and only
// the space's server gets the areas only private members read.
// It also pushes the resources related to the ones named, see relatedResources.
// Children are pushed only when req.Recursive is set.
func (srv *Server) PushResourcesToPeer(req *documents.PushResourcesToPeerRequest, stream grpc.ServerStreamingServer[documents.PushResourcesProgress]) error {
	ctx := stream.Context()

	if srv.sync == nil {
		return status.Errorf(codes.Unavailable, "syncing is not available")
	}

	resources, err := srv.relatedResources(ctx, req.Resources)
	if err != nil {
		return err
	}

	var spaces []syncing.SpacePaths

	index := make(map[core.PrincipalUnsafeString]int)
	for _, res := range resources {
		u, err := url.Parse(res)
		if err != nil {
			return fmt.Errorf("failed to parse resource URL: %w", err)
		}

		if u.Scheme != "hm" {
			return fmt.Errorf("unsupported resource scheme: %s", u.Scheme)
		}

		space, err := core.DecodePrincipal(u.Host)
		if err != nil {
			return fmt.Errorf("failed to decode principal: %w", err)
		}

		i, ok := index[space.UnsafeString()]
		if !ok {
			i = len(spaces)
			index[space.UnsafeString()] = i
			spaces = append(spaces, syncing.SpacePaths{Space: space})
		}

		spaces[i].Paths = append(spaces[i].Paths, strings.TrimSuffix(u.Path, "/"))
	}

	// We want to support connecting to plain peer IDs, so we need to convert it into multiaddr.
	if len(req.Addrs) == 1 {
		addr := req.Addrs[0]
		if !strings.Contains(addr, "/") {
			req.Addrs[0] = "/p2p/" + addr
		}
	}

	info, err := netutil.AddrInfoFromStrings(req.Addrs...)
	if err != nil {
		return fmt.Errorf("failed to parse multiaddr: %w", err)
	}

	return srv.sync.PushToPeer(ctx, info, spaces, req.Recursive, func(p syncing.PushProgress) error {
		return stream.Send(&documents.PushResourcesProgress{
			BlobsAnnounced: int32(p.Announced), //nolint:gosec
			BlobsKnown:     int32(p.Known),     //nolint:gosec
			BlobsWanted:    int32(p.Wanted),    //nolint:gosec
			BlobsProcessed: int32(p.Processed), //nolint:gosec
			BlobsFailed:    int32(p.Failed),    //nolint:gosec
		})
	})
}

// GetResource implements the corresponding gRPC method.
func (srv *Server) GetResource(ctx context.Context, in *documents.GetResourceRequest) (*documents.Resource, error) {
	u, err := url.Parse(in.Iri)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to parse IRI '%s': %v", in.Iri, err)
	}

	supportedSchemes := []string{"hm", "http", "https"}
	if !slices.Contains(supportedSchemes, u.Scheme) {
		return nil, status.Errorf(codes.InvalidArgument, "only %v schemes are supported: got '%s'", supportedSchemes, u.Scheme)
	}

	// Resolve web URLs to account IDs.
	if u.Scheme == "http" || u.Scheme == "https" {
		// Check if the path starts with /hm/<account-id> - if so, extract directly.
		if strings.HasPrefix(u.Path, "/hm/") {
			rest := u.Path[4:] // Remove "/hm/" prefix.
			// The account ID is the first path component after /hm/.
			slashIdx := strings.Index(rest, "/")
			var accountID, remainingPath string
			if slashIdx == -1 {
				accountID = rest
				remainingPath = ""
			} else {
				accountID = rest[:slashIdx]
				remainingPath = rest[slashIdx:]
			}
			u.Scheme = "hm"
			u.Host = accountID
			u.Path = remainingPath
		} else {
			// Resolve account ID via site config endpoint.
			siteURL := u.Scheme + "://" + u.Host
			siteConfig, err := srv.idx.ResolveSiteConfig(ctx, siteURL)
			if err != nil {
				return nil, status.Errorf(codes.NotFound, "failed to resolve site config for '%s': %v", siteURL, err)
			}
			if siteConfig.RegisteredAccountUID == "" {
				return nil, status.Errorf(codes.NotFound, "site '%s' has no registered account", siteURL)
			}
			u.Scheme = "hm"
			u.Host = siteConfig.RegisteredAccountUID
		}
	}

	acc, err := core.DecodePrincipal(u.Host)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to parse account '%s': %v", u.Host, err)
	}

	uq := u.Query()
	versionRaw := blob.Version(uq.Get("v"))
	if versionRaw != "" && uq.Has("l") {
		// When `l` query parameter is present we want the latest version,
		// and at least the one specified by `v`. But currently we don't have a way
		// to express that in the backend, so we simply get the latest version we know about.
		versionRaw = ""
	}

	heads, err := versionRaw.Parse()
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to parse version '%s': %v", versionRaw, err)
	}

	if u.Path != "" {
		tsid := blob.TSID(u.Path[1:])

		// Notice that we don't care about the error here.
		// If the path is a not a TSID we will just treat it as a document path.
		if _, _, err := tsid.Parse(); err == nil {
			blb, err := srv.getSnapshotResource(ctx, acc, tsid, heads)
			if err != nil {
				if !errors.Is(err, errNotSnapshotResource) {
					return nil, err
				}

				// The path parses as a TSID, but whatever lives there is not a snapshot blob
				// (e.g. a document whose path happens to look like a TSID, pinned to a Change version).
				// Fall through and treat it as a document path.
				blb = &snapshotBlob{}
			}

			switch v := blb.Blob.(type) {
			case *blob.Comment:
				var cmt *documents.Comment
				if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
					lc := blob.NewLookupCache(conn)
					v, err := commentToProto(lc, blb.CID, v, tsid)
					cmt = v
					return err
				}); err != nil {
					return nil, err
				}

				return &documents.Resource{
					Kind: &documents.Resource_Comment{
						Comment: cmt,
					},
					Version: cmt.Version,
				}, nil
			case *blob.Contact:
				pb := contactToProto(tsid, v)
				return &documents.Resource{
					Kind: &documents.Resource_Contact{
						Contact: pb,
					},
				}, nil
			}
		}
	}

	// If we reach here, we assume the path is a document path.

	iri, err := makeIRI(acc, u.Path)
	if err != nil {
		return nil, err
	}

	docpb, ok, err := srv.cachedDocument(ctx, iri, acc, u.Path, heads)
	if err != nil {
		return nil, err
	}
	if !ok {
		doc, err := srv.loadDocument(ctx, acc, u.Path, heads, false)
		if err != nil {
			return nil, srv.redirectOrError(ctx, iri, heads, err)
		}

		if doc.Closed() {
			if err := srv.denyPrivateDocument(ctx, acc, u.Path); err != nil {
				return nil, err
			}
		}

		docpb, err = srv.hydrated.get(ctx, string(iri), doc)
		if err != nil {
			return nil, err
		}
	}

	return &documents.Resource{
		Kind: &documents.Resource_Document{
			Document: docpb,
		},
		Version: docpb.Version,
	}, nil
}

// maxTargetVersionLoads bounds how many distinct target versions
// [Server.addTargetBlockRevisions] fully loads per request. Each distinct
// version is a whole document load + hydration, so an unbounded citation list
// used to trigger an unbounded number of them on a single RPC.
const maxTargetVersionLoads = 16

func (srv *Server) addTargetBlockRevisions(ctx context.Context, target string, account core.Principal, path string, citations []*documents.Citation) error {
	// Pick the same versions for the same page members in either traversal
	// direction. Block revisions are optional; bound full document loads.
	versions := make(map[string]struct{})
	for _, citation := range citations {
		if citation.TargetVersion != "" && blockIDFromCitationFragment(citation.TargetFragment) != "" {
			versions[citation.TargetVersion] = struct{}{}
		}
	}

	ordered := make([]string, 0, len(versions))
	for version := range versions {
		ordered = append(ordered, version)
	}

	slices.Sort(ordered)
	cache := make(map[string]map[string]string, min(len(ordered), maxTargetVersionLoads))
	for _, version := range ordered[:min(len(ordered), maxTargetVersionLoads)] {
		revisions, err := srv.targetBlockRevisionsAtVersion(ctx, account, path, version)
		if err != nil && !isUnresolvableTarget(err) {
			return fmt.Errorf("failed to load target block revisions for %s at %s: %w", target, version, err)
		}

		if err == nil {
			cache[version] = revisions
		}
	}

	for _, citation := range citations {
		if revisions, ok := cache[citation.TargetVersion]; ok {
			citation.TargetBlockRevision = revisions[blockIDFromCitationFragment(citation.TargetFragment)]
		}
	}

	return nil
}

// isUnresolvableTarget reports whether a citation's target version simply can't
// be resolved locally right now: never seen, deleted, or known but not yet
// synced. Block revisions only decorate citations, so any of these means "leave
// the revision blank", not "fail the whole request" — one unsynced target
// should not take down an entire InteractionSummary.
func isUnresolvableTarget(err error) bool {
	switch status.Code(err) {
	case codes.NotFound, codes.FailedPrecondition, codes.Unavailable:
		return true
	}
	return false
}

func blockIDFromCitationFragment(fragment string) string {
	if idx := strings.IndexByte(fragment, '['); idx >= 0 {
		fragment = fragment[:idx]
	}

	return strings.TrimSuffix(fragment, "+")
}

func (srv *Server) targetBlockRevisionsAtVersion(ctx context.Context, account core.Principal, path string, version string) (map[string]string, error) {
	heads, err := blob.Version(version).Parse()
	if err != nil {
		return nil, err
	}

	doc, err := srv.loadDocument(ctx, account, path, heads, false)
	if err != nil {
		return nil, err
	}

	hydrated, err := doc.Hydrate(ctx)
	if err != nil {
		return nil, err
	}

	revisions := make(map[string]string)
	collectCitationBlockRevisions(revisions, hydrated.Content)
	return revisions, nil
}

func collectCitationBlockRevisions(out map[string]string, nodes []*documents.BlockNode) {
	for _, node := range nodes {
		if node.GetBlock() != nil {
			out[node.Block.Id] = node.Block.Revision
		}
		collectCitationBlockRevisions(out, node.Children)
	}
}

func citationCommentExists(conn *sqlite.Conn, id string) (bool, error) {
	rid, err := blob.DecodeRecordID(strings.TrimPrefix(id, "hm://"))
	if err != nil {
		return false, nil
	}

	var exists bool
	err = sqlitex.Exec(conn, qCitationCommentExists(), func(stmt *sqlite.Stmt) error {
		exists = stmt.ColumnInt(0) > 0
		return nil
	}, rid.Authority, rid.TSID.String())
	if err != nil {
		return false, err
	}

	return exists, nil
}

type citationsCursor struct {
	BlobID int64 `json:"b"`
	LinkID int64 `json:"l"`
}

func (cc *citationsCursor) FromString(s string) error {
	data, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return err
	}

	return json.Unmarshal(data, cc)
}

func (cc citationsCursor) String() string {
	if cc.BlobID == 0 && cc.LinkID == 0 {
		return ""
	}

	data, err := json.Marshal(cc)
	if err != nil {
		panic(err)
	}

	return base64.RawURLEncoding.EncodeToString(data)
}

var qResourceLookupID = dqb.Str(`
	SELECT resources.id
	FROM resources
	WHERE resources.iri = :resource_iri
	LIMIT 1
`)

var qCitationCommentExists = dqb.Str(`
	SELECT 1
	FROM structural_blobs sb
	JOIN public_keys pk ON pk.id = COALESCE(sb.extra_attrs->>'account', sb.author)
	WHERE sb.type = 'Comment'
	AND pk.principal = :authority
	AND sb.extra_attrs->>'tsid' = :tsid
	AND sb.extra_attrs->>'deleted' IS NULL
	LIMIT 1
`)

// Match one block ID, optionally followed by an expanded or range suffix.
// Compare the fragment before paging, not a prefix or a specific target version.
const citationBlockFilter = `(:target_block = '' OR
  rtrim(CASE WHEN instr(resource_links.extra_attrs->>'f', '[') > 0
    THEN substr(resource_links.extra_attrs->>'f', 1, instr(resource_links.extra_attrs->>'f', '[') - 1)
    ELSE resource_links.extra_attrs->>'f' END, '+') = :target_block)`

// qListCitationsTpl lists the blobs that link to a resource.
//
// Both arms collect links to the target and to every address that redirects to it.
// redirect_ancestors walks those chains backwards, one document_attributes_by_key probe
// per address, so it costs almost nothing for a document nobody redirects to. Loading
// every redirect in the database first cost each call 2.7ms with 4,400 of them.
// A target that itself redirects elsewhere starts no walk: the NOT EXISTS keeps its
// comments with the document it redirects to.
//
// The Ref (document) arm collects links to the target and to every path that redirects
// to it, so a document that was linked before it moved keeps those citations. A
// redirected target still reports the links made to its own path. It attributes each
// citing Change to the document that published it. A Change carries no resource of its
// own, so the row is attributed to the Ref that lists the Change as a head (blob_links
// type ref/head, served by blob_backlinks); when
// no Ref heads the Change locally, the walk follows change/dep back-links to the nearest
// headed descendants, expanding only through unheaded nodes. Attributing by genesis
// instead let every document that shares a genesis (a republish carries its target's
// genesis, a takeover keeps it, older agent releases put whole import batches on the
// account's home genesis) claim the link: a document's own internal anchors showed up
// as citations from unrelated documents, and the fan-out cost a page 200ms on a
// heavily linked target. Redirect, republish and tombstone Refs have no heads, so they
// never become sources.
//
// Sources are resolved and validated once per distinct Ref (change_refs and
// live_sources are small and deliberately MATERIALIZED so the move-redirect walk, the
// tombstone checks and the Ref blob's codec/multihash/author/visibility lookups run per
// source, not per link row) and only then joined back to the per-link rows. `changes`
// is MATERIALIZED on purpose too: it is the plain per-link set without any view join
// (a LEFT JOIN on the old public blobs view inside a materialized CTE made SQLite 3.45
// materialize the whole view and scan it per row), and the visibility filter lives in
// visible_changes. Measured on a 6.5 GB desktop
// database under the vendored SQLite 3.45 with cached prepared statements: 195ms ->
// 2.1ms on the heaviest target, 2.3ms -> 1.9ms on a document with 142 self-links,
// faster on every other target tried.
var qListCitationsTpl = `
WITH RECURSIVE
redirect_ancestors(resource, iri, depth) AS (
  SELECT r.id, r.iri, 0
  FROM resources r
  WHERE r.id = :target
  AND NOT EXISTS (
    SELECT 1 FROM document_attributes da
    WHERE da.resource = r.id
    AND da.key = (SELECT id FROM document_attribute_keys WHERE key = '$db.redirect')
    AND da.kind = 's'
    AND da.value IS NOT NULL
  )

  UNION ALL

  SELECT da.resource, r.iri, ra.depth + 1
  FROM redirect_ancestors ra
  CROSS JOIN document_attributes da INDEXED BY document_attributes_by_key
    ON da.key = (SELECT id FROM document_attribute_keys WHERE key = '$db.redirect')
    AND da.kind = 's'
    AND da.value = ra.iri
  CROSS JOIN resources r ON r.id = da.resource
  WHERE r.iri != ra.iri
  AND ra.depth < 16
),
changes AS MATERIALIZED (
  SELECT
    structural_blobs.ts AS ts,
    resource_links.id AS link_id,
    resource_links.is_pinned AS is_pinned,
    structural_blobs.id AS id,
    resource_links.extra_attrs->>'a' AS anchor,
    resource_links.extra_attrs->>'v' AS target_version,
    resource_links.extra_attrs->>'f' AS target_fragment,
    resource_links.type AS type
  FROM resource_links
  JOIN structural_blobs ON structural_blobs.id = resource_links.source
  WHERE resource_links.target IN (SELECT :target UNION SELECT resource FROM redirect_ancestors)
  AND structural_blobs.type = 'Change'
  AND ` + citationBlockFilter + `
),
visible_changes AS (
  SELECT changes.*
  FROM changes
  WHERE ` + sqlaccess.BlobReadable("changes.id", ":readable_areas") + `
),
owners(change_id, node, depth) AS (
  SELECT DISTINCT id, id, 0 FROM changes

  UNION

  SELECT o.change_id, bl.source, o.depth + 1
  FROM owners o
  CROSS JOIN blob_links bl ON bl.target = o.node AND bl.type = 'change/dep'
  WHERE o.depth < 64
  AND NOT EXISTS (SELECT 1 FROM blob_links h WHERE h.target = o.node AND h.type = 'ref/head')
),
change_refs AS MATERIALIZED (
  SELECT DISTINCT o.change_id, sb.id AS ref_blob, sb.resource AS resource,
         sb.extra_attrs->>'generation' AS generation
  FROM owners o
  CROSS JOIN blob_links h ON h.target = o.node AND h.type = 'ref/head'
  CROSS JOIN structural_blobs sb ON sb.id = h.source
  WHERE sb.type = 'Ref'
  AND sb.resource IS NOT NULL
),
source_redirects AS (
  SELECT resource, value FROM document_attributes
  WHERE key = (SELECT id FROM document_attribute_keys WHERE key = '$db.redirect')
  AND kind = 's'
),
resolved(change_id, ref_blob, resource, depth) AS (
  SELECT sr.change_id, sr.ref_blob, sr.resource, 0
  FROM change_refs sr
  WHERE sr.generation IS NULL OR EXISTS (
    SELECT 1 FROM document_generations g
    WHERE g.resource = sr.resource AND g.generation = sr.generation AND g.is_deleted = 0
  ) OR EXISTS (SELECT 1 FROM source_redirects da WHERE da.resource = sr.resource)

  UNION ALL

  SELECT r.change_id, r.ref_blob, target.id, r.depth + 1
  FROM resolved r
  CROSS JOIN source_redirects da ON da.resource = r.resource
  CROSS JOIN resources target ON target.iri = da.value
  WHERE target.id != r.resource
  AND r.depth < 16
),
live_destinations AS MATERIALIZED (
  SELECT DISTINCT r.change_id, r.ref_blob, r.resource
  FROM resolved r
  WHERE NOT EXISTS (SELECT 1 FROM source_redirects da WHERE da.resource = r.resource)
  AND EXISTS (
    SELECT 1 FROM document_generations dg
    WHERE dg.resource = r.resource
    AND dg.generation = (SELECT MAX(g2.generation) FROM document_generations g2 WHERE g2.resource = r.resource)
    AND dg.is_deleted = 0
    -- A redirect can point at an unrelated document. Only use a destination
    -- that can actually serve the pinned Change, not merely the live address.
    AND (r.depth = 0 OR rb64_and_count(dg.changes, rb64_create(r.change_id)) > 0)
  )
),
source_addresses AS (
  SELECT change_id, ref_blob, resource FROM live_destinations
  UNION ALL
  SELECT cr.change_id, cr.ref_blob, cr.resource
  FROM change_refs cr
  WHERE EXISTS (SELECT 1 FROM source_redirects da WHERE da.resource = cr.resource)
  AND NOT EXISTS (
    SELECT 1 FROM live_destinations d WHERE d.change_id = cr.change_id AND d.ref_blob = cr.ref_blob
  )
),
live_sources AS MATERIALIZED (
  SELECT r.change_id, r.ref_blob, res.iri, blobs.codec, blobs.multihash, public_keys.principal AS author
  FROM source_addresses r
  JOIN resources res ON res.id = r.resource
  JOIN structural_blobs sb ON sb.id = r.ref_blob
  JOIN blobs INDEXED BY blobs_metadata ON blobs.id = r.ref_blob
  JOIN public_keys ON public_keys.id = sb.author
  WHERE ` + sqlaccess.BlobReadable("r.ref_blob", ":readable_areas") + `
),
candidates(source_iri, codec, multihash, author, ts, blob_type, is_pinned, anchor,
    target_version, target_fragment, blob_id, link_id, tsid, link_type, target_iri, change_id) AS (
  SELECT
    -- A Comment's resource is its host document, not the citation target.
    src.iri,
    blobs.codec,
    blobs.multihash,
    public_keys.principal,
    structural_blobs.ts,
    'Comment',
    resource_links.is_pinned,
    resource_links.extra_attrs->>'a',
    resource_links.extra_attrs->>'v',
    resource_links.extra_attrs->>'f',
    blobs.id,
    resource_links.id,
    structural_blobs.extra_attrs->>'tsid',
    resource_links.type,
    ra.iri,
    NULL
  FROM redirect_ancestors ra
  CROSS JOIN resource_links ON resource_links.target = ra.resource
  CROSS JOIN structural_blobs ON structural_blobs.id = resource_links.source
  LEFT JOIN resources src ON src.id = structural_blobs.resource
  JOIN blobs INDEXED BY blobs_metadata ON blobs.id = structural_blobs.id
  JOIN public_keys ON public_keys.id = COALESCE(structural_blobs.extra_attrs->>'account', structural_blobs.author)
  WHERE structural_blobs.type = 'Comment'
  AND ` + citationBlockFilter + `
  AND ` + sqlaccess.BlobReadable("blobs.id", ":readable_areas") + `
  -- Match GetComment's canonical lookup before checking readability. The
  -- settled comments_live index can omit versions GetComment sees.
  AND structural_blobs.id = (
    SELECT latest.id
    FROM structural_blobs latest INDEXED BY structural_blobs_by_tsid
    WHERE latest.type = 'Comment'
    AND latest.extra_attrs->>'tsid' = structural_blobs.extra_attrs->>'tsid'
    AND COALESCE(latest.extra_attrs->>'account', latest.author) = +public_keys.id
    ORDER BY latest.ts DESC, latest.extra_attrs->>'hash' DESC
    LIMIT 1
  )
  AND structural_blobs.extra_attrs->>'deleted' IS NOT TRUE

  UNION ALL
  SELECT
    ls.iri,
    ls.codec,
    ls.multihash,
    ls.author,
    changes.ts,
    'Ref',
    changes.is_pinned,
    changes.anchor,
    changes.target_version,
    changes.target_fragment,
    ls.ref_blob,
    changes.link_id,
    NULL,
    changes.type,
    target.iri,
    changes.id
  FROM visible_changes AS changes
  CROSS JOIN live_sources ls ON ls.change_id = changes.id
  -- Document links match the requested IRI even when it now redirects.
  CROSS JOIN resources target ON target.id = :target
),
ranked AS (
  SELECT candidates.*, ROW_NUMBER() OVER (
    PARTITION BY blob_type, CASE WHEN blob_type = 'Ref' THEN source_iri ELSE '' END,
      CASE WHEN blob_type = 'Comment' THEN author END, tsid, anchor, target_iri, target_version, target_fragment, is_pinned
    -- Keep the same representative in either traversal direction.
    ORDER BY blob_id ASC, link_id ASC
  ) AS occurrence
  FROM candidates
),
page AS MATERIALIZED (
  SELECT *
  FROM ranked
  -- Choose one row per occurrence before applying the cursor. Otherwise an
  -- older Ref or an edit of the same block can reappear on a later page.
  WHERE occurrence = 1
  AND (blob_id %s :blob_id OR (blob_id = :blob_id AND link_id %s :link_id))
  ORDER BY blob_id %s, link_id %s
  LIMIT :page_size + 1
)
SELECT page.source_iri, page.codec, page.multihash, page.author, page.ts,
       page.blob_type, page.is_pinned, page.anchor, page.target_version, page.target_fragment,
       page.blob_id, page.link_id, page.tsid, page.link_type, page.target_iri, b.codec, b.multihash
FROM page
LEFT JOIN blobs b ON b.id = page.change_id
ORDER BY page.blob_id %s, page.link_id %s;
`

func qListCitations(desc bool) string {
	if desc {
		return qListCitationsDesc()
	}

	return qListCitationsAsc()
}

var qListCitationsAsc = dqb.Q(func() string {
	return fmt.Sprintf(qListCitationsTpl, ">", ">", "ASC", "ASC", "ASC", "ASC")
})

var qListCitationsDesc = dqb.Q(func() string {
	return fmt.Sprintf(qListCitationsTpl, "<", "<", "DESC", "DESC", "DESC", "DESC")
})

type snapshotBlob struct {
	CID cid.Cid

	blob.Blob
}

func (srv *Server) getSnapshotResource(ctx context.Context, authority core.Principal, tsid blob.TSID, version []cid.Cid) (*snapshotBlob, error) {
	if len(version) > 1 {
		return nil, status.Errorf(codes.InvalidArgument, "multiple versions are not supported for state-based resources: got %d versions", len(version))
	}

	query := qGetResource()
	args := []any{authority, tsid}

	if len(version) == 1 {
		query = qGetResourceVersion()
		args = append(args, version[0].Type(), version[0].Hash())
	}

	var (
		out blob.Blob
		c   cid.Cid
	)

	if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) (err error) {
		rows, discard, check := sqlitex.Query(conn, query, args...).All()
		defer discard(&err)
		for row := range rows {
			seq := sqlite.NewIncrementor(0)
			var (
				btype      = blob.Type(row.ColumnText(seq()))
				codec      = uint64(row.ColumnInt64(seq()))
				hash       = row.ColumnBytesUnsafe(seq())
				dataZipped = row.ColumnBytesUnsafe(seq())
				size       = row.ColumnInt64(seq())
			)
			if btype == blob.TypeComment && srv.cfg.ServerMode {
				areas, err := blob.ReadableAreas(ctx, conn, true)
				if err != nil {
					return err
				}

				if err := checkCommentRead(conn, row.ColumnInt64(seq()), areas); err != nil {
					return err
				}
			}

			c = cid.NewCidV1(codec, hash)
			data := make([]byte, 0, size)
			data, err := srv.idx.Decompress(dataZipped, data)
			if err != nil {
				return err
			}

			out, err = decodeSnapshotBlob(btype, data)
			if err != nil {
				return err
			}
		}
		return check()
	}); err != nil {
		return nil, err
	}
	// Nothing at this address may still be a document whose path looks like a TSID.
	if out == nil {
		return nil, fmt.Errorf("snapshot resource %s/%s was not found: %w", authority, tsid, errNotSnapshotResource)
	}

	// Only test deletion after selecting the canonical winner: filtering tombstones
	// in SQL would resurrect an older version. Explicit CID reads remain historical.
	if cmt, ok := out.(*blob.Comment); ok && len(version) == 0 && len(cmt.Body) == 0 {
		return nil, status.Errorf(codes.NotFound, "comment %s/%s has been deleted", authority, tsid)
	}

	return &snapshotBlob{
		CID:  c,
		Blob: out,
	}, nil
}

// qGetResource picks the latest version of a snapshot record. Comment versions
// that share a timestamp are ordered by their stored hash prefix, like every other
// comment query; other snapshot types have none and fall back to the multihash.
var qGetResource = dqb.Str(`
	SELECT
		sb.type,
		b.codec,
		b.multihash,
		b.data,
		b.size,
		b.id
	FROM structural_blobs sb
	JOIN blobs b ON b.id = sb.id
	WHERE COALESCE(sb.extra_attrs->>'account', sb.author) = (SELECT +id FROM public_keys WHERE principal = :authority)
	AND sb.extra_attrs->>'tsid' = :tsid
	AND b.size > 0
	ORDER BY sb.ts DESC, sb.extra_attrs->>'hash' DESC, b.multihash DESC
	LIMIT 1
`)

var qGetResourceVersion = dqb.Str(`
	SELECT
		sb.type,
		b.codec,
		b.multihash,
		b.data,
		b.size,
		b.id
	FROM structural_blobs sb
	JOIN blobs b ON b.id = sb.id
	WHERE COALESCE(sb.extra_attrs->>'account', sb.author) = (SELECT +id FROM public_keys WHERE principal = :authority)
	AND sb.extra_attrs->>'tsid' = :tsid
	AND (b.codec, b.multihash) = (:codec, :multihash)
	AND b.size > 0
	LIMIT 1
`)

// errNotSnapshotResource is returned when a TSID lookup resolves to a blob
// that is not a state-based (snapshot) resource, such as a document Change.
var errNotSnapshotResource = errors.New("not a snapshot resource")

func decodeSnapshotBlob(bt blob.Type, data []byte) (blob.Blob, error) {
	var out blob.Blob
	switch bt {
	case blob.TypeComment:
		out = &blob.Comment{}
	case blob.TypeContact:
		out = &blob.Contact{}
	default:
		return nil, fmt.Errorf("getResource: blob type '%s' is not supported: %w", bt, errNotSnapshotResource)
	}

	if err := cbornode.DecodeInto(data, out); err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to decode blob: %v", err)
	}

	return out, nil
}
