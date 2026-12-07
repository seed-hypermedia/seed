package documents

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/url"
	"regexp"
	"seed/backend/blob"
	"seed/backend/core"
	documents "seed/backend/genproto/documents/v3alpha"
	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/hlc"
	"seed/backend/hmnet/netutil"
	"seed/backend/hmnet/syncing"
	"seed/backend/util/dqb"
	"seed/backend/util/errutil"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"slices"
	"strings"

	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
	"github.com/libp2p/go-libp2p/core/peer"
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

	var cursor citationsCursor
	if in.PageToken != "" {
		if err := cursor.FromString(in.PageToken); err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "failed to decode page token: %v", err)
		}
	}

	if in.ReverseOrder && in.PageToken == "" {
		cursor.BlobID = math.MaxInt64
		cursor.LinkID = math.MaxInt64
	}

	srv.clampPageSize("ListCitations", &in.PageSize, 10)

	filterPrivate, err := srv.shouldFilterPrivate(ctx, targetAccount, targetURL.Path)
	if err != nil {
		return nil, err
	}

	resp := &documents.ListCitationsResponse{}
	var deletedList []string
	if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		var eid int64
		if err := sqlitex.Exec(conn, qResourceLookupID(), func(stmt *sqlite.Stmt) error {
			eid = stmt.ColumnInt64(0)
			return nil
		}, in.Iri); err != nil {
			return err
		}

		commentExists, err := citationCommentExists(conn, in.Iri)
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
				isDeleted     = stmt.ColumnText(14) == "1"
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
			}
			// Only Comment tombstones set extra_attrs.deleted (see blob_comment.go); a Ref
			// tombstone is recorded as `tombstone` and document deletions are handled in
			// SQL through document_generations.is_deleted instead.
			if isDeleted && blobType == "Comment" {
				deletedList = append(deletedList, source)
			}

			resp.Citations = append(resp.Citations, &documents.Citation{
				Source:        source,
				SourceType:    blobType,
				SourceContext: anchor,
				SourceBlob: &documents.Citation_BlobInfo{
					Cid:        sourceBlob,
					Author:     author,
					CreateTime: timestamppb.New(ts),
				},
				SourceDocument: sourceDoc,
				Target:         in.Iri,
				TargetVersion:  targetVersion,
				IsExactVersion: isPinned,
				TargetFragment: fragment,
				CitationType:   citationType,
			})

			return nil
		}, eid, filterPrivate, cursor.BlobID, cursor.LinkID, in.PageSize); err != nil {
			return err
		}

		return nil
	}); err != nil {
		return nil, err
	}

	// One citation per citing block. The query emits a row per link, and a block
	// edited in later Changes carries its link again under a Ref of the same
	// document, so rows that share the source, the citing block and the target
	// collapse. The citing block has to stay in the key: a document that links one
	// target block from many blocks (a paper citing its bibliography) is one
	// citation per paragraph, not one per document.
	seenCitations := make(map[string]bool)
	uniqueCitations := make([]*documents.Citation, 0, len(resp.Citations))
	for _, citation := range resp.Citations {
		key := fmt.Sprintf("%s|%s|%s|%s|%s|%t", citation.Source, citation.SourceType, citation.SourceContext, citation.TargetVersion, citation.TargetFragment, citation.IsExactVersion)
		if !seenCitations[key] && !slices.Contains(deletedList, citation.Source) {
			seenCitations[key] = true
			uniqueCitations = append(uniqueCitations, citation)
		}
	}
	resp.Citations = uniqueCitations
	if err := srv.addTargetBlockRevisions(ctx, in.Iri, targetAccount, targetURL.Path, resp.Citations); err != nil {
		return nil, err
	}

	return resp, nil
}

// relatedResources adds to the resources the ones a reader of them needs
// along: the home documents of their spaces and of the accounts that wrote
// in them, the documents they link to, and the documents that link to them.
// It goes one step out, not further.
func (srv *Server) relatedResources(ctx context.Context, resources []string) ([]string, error) {
	in, err := json.Marshal(resources)
	if err != nil {
		return nil, err
	}

	out := slices.Clone(resources)

	if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		return sqlitex.Exec(conn, qRelatedResources(), func(stmt *sqlite.Stmt) error {
			out = append(out, stmt.ColumnText(0))
			return nil
		}, string(in))
	}); err != nil {
		return nil, err
	}

	slices.Sort(out)
	return slices.Compact(out), nil
}

var qRelatedResources = dqb.Str(`
	WITH named (id, owner) AS (
		SELECT r.id, r.owner FROM resources r WHERE r.iri IN (SELECT value FROM json_each(?1))
	),
	accounts (id) AS (
		SELECT owner FROM named
		UNION
		SELECT sb.author
		FROM resource_blobs rb
		JOIN structural_blobs sb ON sb.id = rb.blob
		WHERE rb.resource IN (SELECT id FROM named)
	)
	SELECT home.iri
	FROM resources home
	WHERE home.owner IN (SELECT id FROM accounts)
	AND instr(substr(home.iri, 6), '/') = 0
	UNION
	SELECT target.iri
	FROM resource_links rl
	JOIN resource_blobs rb ON rb.blob = rl.source
	JOIN resources target ON target.id = rl.target
	WHERE rb.resource IN (SELECT id FROM named)
	UNION
	SELECT source.iri
	FROM resource_links rl
	JOIN resource_blobs rb ON rb.blob = rl.source
	JOIN resources source ON source.id = rb.resource
	WHERE rl.target IN (SELECT id FROM named)
`)

// PushResourcesToPeer implements the corresponding gRPC method.
// It pushes the resources area by area. Every peer gets what everyone reads.
// Areas only private members read go only to the space's server, after this node
// authenticates with the private members' keys it holds.
// It also pushes the resources related to the ones named, see relatedResources.
func (srv *Server) PushResourcesToPeer(req *documents.PushResourcesToPeerRequest, stream grpc.ServerStreamingServer[p2p.PushBlobsProgress]) error {
	ctx := stream.Context()

	type spaceFilters struct {
		space   core.Principal
		filters []*p2p.Filter
	}

	resources, err := srv.relatedResources(ctx, req.Resources)
	if err != nil {
		return err
	}

	spaces := make(map[core.PrincipalUnsafeString]*spaceFilters)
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

		iri, err := blob.NewIRI(space, u.Path)
		if err != nil {
			return fmt.Errorf("failed to create IRI: %w", err)
		}

		sf := spaces[space.UnsafeString()]
		if sf == nil {
			sf = &spaceFilters{space: space}
			spaces[space.UnsafeString()] = sf
		}

		sf.filters = append(sf.filters, &p2p.Filter{Resource: string(iri)})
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

	syncClient, err := srv.p2p.SyncingClient(ctx, info.ID, info.Addrs...)
	if err != nil {
		return fmt.Errorf("could not get p2p client: %w", err)
	}

	for _, sf := range spaces {
		authenticated := false
		for _, kind := range []blob.AreaKind{blob.AreaPublic, blob.AreaDefault, blob.AreaPrivate} {
			a := blob.Area{Space: sf.space, Kind: kind}

			open, err := srv.idx.IsOpen(ctx, a)
			if err != nil {
				return err
			}

			if !open {
				if !srv.isSpaceServer(ctx, sf.space, info.ID) {
					continue
				}

				if !authenticated {
					if err := srv.authenticatePrivateMembers(ctx, sf.space, info); err != nil {
						return err
					}

					authenticated = true
				}
			}

			var cids []cid.Cid

			if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) (err error) {
				cids, err = syncing.ListAreaBlobs(conn, a, sf.filters)
				return err
			}); err != nil {
				return err
			}

			if len(cids) == 0 {
				continue
			}

			request := &p2p.PushBlobsRequest{
				Area: &p2p.Area{Space: a.Space.String(), Name: string(a.Kind)},
				Cids: make([]string, len(cids)),
			}
			for i, c := range cids {
				request.Cids[i] = c.String()
			}

			streamRx, err := syncClient.PushBlobs(ctx, request)
			if err != nil {
				return fmt.Errorf("failed to start PushBlobs RPC: %w", err)
			}

			for {
				progIn, err := streamRx.Recv()
				if errors.Is(err, io.EOF) {
					break
				}

				if err != nil {
					return err
				}

				if err := stream.Send(progIn); err != nil {
					return err
				}
			}
		}
	}

	return nil
}

// isSpaceServer reports whether the peer is the server the space's siteUrl names.
func (srv *Server) isSpaceServer(ctx context.Context, space core.Principal, pid peer.ID) bool {
	siteURL, err := srv.idx.GetSiteURL(ctx, space)
	if err != nil || siteURL == "" {
		return false
	}

	resolved, err := srv.idx.ResolveSiteURL(ctx, siteURL)
	if err != nil {
		return false
	}

	return resolved.ID == pid
}

// authenticatePrivateMembers authenticates with the peer as every private member of the
// space whose key this node holds, so the peer takes pushes to areas only
// private members write.
func (srv *Server) authenticatePrivateMembers(ctx context.Context, space core.Principal, info peer.AddrInfo) error {
	keys, err := srv.keys.ListKeyPairs(ctx)
	if err != nil {
		return err
	}

	client, err := srv.p2p.Client(ctx, info.ID, info.Addrs...)
	if err != nil {
		return err
	}

	local := srv.p2p.Libp2p().Host.ID()
	for _, kp := range keys {
		if kp.KeyPair == nil {
			continue
		}

		member, err := srv.idx.IsPrivateMember(ctx, space, kp.Principal())
		if err != nil {
			return err
		}

		if !member {
			continue
		}

		if err := syncing.Authenticate(ctx, client, local, info.ID, kp.KeyPair); err != nil {
			return fmt.Errorf("failed to authenticate as %s: %w", kp.Principal(), err)
		}
	}

	return nil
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
				if v.Visibility == blob.VisibilityPrivate {
					if err := srv.denyPrivateComment(ctx, v.Space(), v.Path); err != nil {
						return nil, err
					}
				}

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
	cache := make(map[string]map[string]string)
	for _, citation := range citations {
		if citation.TargetVersion == "" || citation.TargetFragment == "" {
			continue
		}

		blockID := blockIDFromCitationFragment(citation.TargetFragment)
		if blockID == "" {
			continue
		}

		revisions, ok := cache[citation.TargetVersion]
		if !ok {
			// Block revisions only decorate citations (see [isUnresolvableTarget]),
			// so past the load budget we leave them blank instead of loading
			// yet another version of the document.
			if len(cache) == maxTargetVersionLoads {
				continue
			}

			var err error
			revisions, err = srv.targetBlockRevisionsAtVersion(ctx, account, path, citation.TargetVersion)
			if err != nil {
				if isUnresolvableTarget(err) {
					revisions = map[string]string{}
				} else {
					return fmt.Errorf("failed to load target block revisions for %s at %s: %w", target, citation.TargetVersion, err)
				}
			}
			cache[citation.TargetVersion] = revisions
		}

		citation.TargetBlockRevision = revisions[blockID]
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

// qListCitationsTpl lists the blobs that link to a resource.
//
// The Comment arm walks redirect chains backwards from the target (the redirected CTE
// selects only the flattened current attributes that carry a redirect, served by the
// document_attributes_by_key index, instead of materializing the latest generation of
// every document in the database). MATERIALIZED is required there: without it SQLite
// 3.45 inlines the subquery and re-runs it on every recursion level. A resource whose
// latest generation redirects elsewhere has a row in the CTE, so the seed's NOT IN
// check preserves the "target is not itself redirected" behavior, including for
// resources with no generations at all.
//
// The Ref (document) arm attributes each citing Change to the document that published
// it. A Change carries no resource of its own, so the row is attributed to the Ref that
// lists the Change as a head (blob_links type ref/head, served by blob_backlinks); when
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
// visible_changes so that :filterPrivate keeps its position in the positional bind order
// (:target, :filterPrivate, :blob_id, :link_id, :page_size). Measured on a 6.5 GB desktop
// database under the vendored SQLite 3.45 with cached prepared statements: 195ms ->
// 2.1ms on the heaviest target, 2.3ms -> 1.9ms on a document with 142 self-links,
// faster on every other target tried.
const qListCitationsTpl = `
WITH RECURSIVE
redirected AS MATERIALIZED (
  SELECT
    da.resource AS resource,
    da.value AS redirect_iri
  FROM document_attributes da
  JOIN document_attribute_keys dak ON dak.id = da.key AND dak.key = '$db.redirect'
  WHERE da.kind = 's'
  AND da.value IS NOT NULL
),
redirect_ancestors(resource, iri, depth) AS (
  SELECT r.id, r.iri, 0
  FROM resources r
  WHERE r.id = :target
  AND r.id NOT IN (SELECT resource FROM redirected)

  UNION ALL

  SELECT rd.resource, r.iri, ra.depth + 1
  FROM redirect_ancestors ra
  JOIN redirected rd ON rd.redirect_iri = ra.iri
  JOIN resources r ON r.id = rd.resource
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
  WHERE resource_links.target = :target
  AND structural_blobs.type = 'Change'
),
visible_changes AS (
  SELECT changes.*
  FROM changes
  WHERE (:filterPrivate = 0 OR EXISTS (SELECT 1 FROM open_placements WHERE blob = changes.id))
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
resolved(ref_blob, resource, depth) AS (
  SELECT DISTINCT sr.ref_blob, sr.resource, 0
  FROM change_refs sr
  WHERE sr.generation IS NULL OR EXISTS (
    SELECT 1 FROM document_generations g
    WHERE g.resource = sr.resource AND g.generation = sr.generation AND g.is_deleted = 0
  )

  UNION ALL

  SELECT r.ref_blob, target.id, r.depth + 1
  FROM resolved r
  CROSS JOIN document_attributes da
    ON da.resource = r.resource
    AND da.key = (SELECT id FROM document_attribute_keys WHERE key = '$db.redirect')
    AND da.kind = 's'
  CROSS JOIN resources target ON target.iri = da.value
  WHERE target.id != r.resource
  AND r.depth < 16
),
live_sources AS MATERIALIZED (
  SELECT r.ref_blob, res.iri, blobs.codec, blobs.multihash, public_keys.principal AS author
  FROM resolved r
  JOIN resources res ON res.id = r.resource
  JOIN structural_blobs sb ON sb.id = r.ref_blob
  JOIN blobs INDEXED BY blobs_metadata ON blobs.id = r.ref_blob
  JOIN public_keys ON public_keys.id = sb.author
  CROSS JOIN document_generations dg
    ON dg.resource = r.resource
    AND dg.generation = (SELECT MAX(g2.generation) FROM document_generations g2 WHERE g2.resource = r.resource)
  WHERE dg.is_deleted = 0
  AND (:filterPrivate = 0 OR EXISTS (SELECT 1 FROM open_placements WHERE blob = r.ref_blob))
  AND NOT EXISTS (
    SELECT 1 FROM document_attributes da
    WHERE da.resource = r.resource
    AND da.key = (SELECT id FROM document_attribute_keys WHERE key = '$db.redirect')
    AND da.kind = 's'
  )
)
SELECT
    -- The comment's own target document, not the requested resource. A Comment blob's
    -- structural_blobs.resource is set to its target IRI at index time (blob_comment.go:
    -- iri = NewIRI(v.Space(), v.Path)), so this is the document the comment was written on.
    -- Known limitation: it is the location at write time, so a document that has since
    -- moved reports its old path here; that path still resolves through the document's
    -- redirect, and it is strictly better than the requested IRI the old select returned.
    -- A LEFT JOIN keeps a row whose resource is somehow null as a citation with an empty
    -- source document (the frontend tolerates that via sourceDocument || source).
    src.iri AS source_iri,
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
	structural_blobs.extra_attrs->>'deleted' AS is_deleted
FROM redirect_ancestors ra
CROSS JOIN resource_links ON resource_links.target = ra.resource
CROSS JOIN structural_blobs ON structural_blobs.id = resource_links.source
LEFT JOIN resources src ON src.id = structural_blobs.resource
JOIN blobs INDEXED BY blobs_metadata ON blobs.id = structural_blobs.id
JOIN public_keys ON public_keys.id = COALESCE(structural_blobs.extra_attrs->>'account', structural_blobs.author)
WHERE (blobs.id %s :blob_id OR (blobs.id = :blob_id AND resource_links.id %s :link_id))
AND structural_blobs.type IN ('Comment')
AND (:filterPrivate = 0 OR EXISTS (SELECT 1 FROM open_placements WHERE blob = blobs.id))
GROUP BY source_iri, link_id, target_version, target_fragment

UNION ALL
SELECT
    ls.iri,
    ls.codec,
    ls.multihash,
    ls.author,
    changes.ts,
    'Ref' AS blob_type,
    changes.is_pinned,
    changes.anchor,
    changes.target_version,
    changes.target_fragment,
    ls.ref_blob AS blob_id,
    changes.link_id,
    NULL AS tsid,
    changes.type AS link_type,
    NULL AS is_deleted
FROM visible_changes AS changes
CROSS JOIN change_refs cr ON cr.change_id = changes.id
CROSS JOIN live_sources ls ON ls.ref_blob = cr.ref_blob
WHERE (ls.ref_blob %s :blob_id OR (ls.ref_blob = :blob_id AND changes.link_id %s :link_id))
GROUP BY ls.iri, changes.link_id, target_version, target_fragment
ORDER BY blob_id %s, link_id %s
LIMIT :page_size + 1;
`

func qListCitations(desc bool) string {
	if desc {
		return qListCitationsDesc()
	}

	return qListCitationsAsc()
}

var qListCitationsAsc = dqb.Q(func() string {
	return fmt.Sprintf(qListCitationsTpl, ">", ">", ">", ">", "ASC", "ASC")
})

var qListCitationsDesc = dqb.Q(func() string {
	return fmt.Sprintf(qListCitationsTpl, "<", "<", "<", "<", "DESC", "DESC")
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
		b.size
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
		b.size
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
