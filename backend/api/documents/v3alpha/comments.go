package documents

import (
	"context"
	"fmt"
	"math"
	"seed/backend/api/documents/v3alpha/docmodel"
	"seed/backend/blob"
	"seed/backend/core"
	documents "seed/backend/genproto/documents/v3alpha"
	"seed/backend/ipfs"
	"seed/backend/storage/sqlaccess"
	"seed/backend/util/apiutil"
	"seed/backend/util/cclock"
	"seed/backend/util/dqb"
	"seed/backend/util/errutil"
	"seed/backend/util/must"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/timestamppb"
)

// CreateComment implements Comments API.
func (srv *Server) CreateComment(ctx context.Context, in *documents.CreateCommentRequest) (out *documents.Comment, err error) {
	if in.SigningKeyName == "" {
		return nil, errutil.MissingArgument("signing_key")
	}

	if in.Capability != "" {
		return nil, status.Errorf(codes.Unimplemented, "TODO: comments with capabilities are not supported yet")
	}

	if in.TargetVersion == "" {
		return nil, errutil.MissingArgument("target_version")
	}

	versionHeads, err := blob.Version(in.TargetVersion).Parse()
	if err != nil {
		return nil, err
	}

	kp, err := srv.keys.GetKey(ctx, in.SigningKeyName)
	if err != nil {
		return nil, err
	}

	space, err := core.DecodePrincipal(in.TargetAccount)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to parse target account: %v", err)
	}

	clock := cclock.New()

	var (
		threadRoot  cid.Cid
		replyParent cid.Cid
	)
	if in.ReplyParent != "" {
		if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
			rpComment, err := srv.getComment(conn, in.ReplyParent)
			if err != nil {
				return fmt.Errorf("reply parent not found: %w", err)
			}

			replyParent = rpComment.CID
			threadRoot = rpComment.Comment.ThreadRoot
			if !threadRoot.Defined() {
				threadRoot = replyParent
			}

			if err := clock.Track(rpComment.Comment.Ts); err != nil {
				return err
			}
			return nil
		}); err != nil {
			return nil, err
		}
	}

	// Comments inherit visibility from their target document.
	visibility, err := srv.idx.GetDocumentVisibility(ctx, space, in.TargetPath)
	if err != nil {
		// If we can't get the visibility, default to public for backwards compatibility.
		visibility = blob.VisibilityDefault
	}

	if err := srv.checkCommentTarget(ctx, versionHeads); err != nil {
		return nil, err
	}

	eb, err := blob.NewComment(kp, "", kp.Principal(), space, in.TargetPath, versionHeads, threadRoot, replyParent, commentContentFromProto(in.Content), visibility, clock.MustNow())
	if err != nil {
		return nil, err
	}

	if err := srv.publishClaim(ctx, eb); err != nil {
		return nil, err
	}

	return sqlitex.Read(ctx, srv.db, func(conn *sqlite.Conn) (*documents.Comment, error) {
		lookup := blob.NewLookupCache(conn)
		return commentToProto(lookup, eb.CID, eb.Decoded, eb.TSID())
	})
}

// checkCommentTarget rejects a comment target version that the index can't
// settle yet: every head must be an indexed Change, and all of them must belong
// to one document. Indexing doesn't fail on such a comment, it stashes it until
// the changes arrive, so storing a local comment first and checking afterwards
// would report a failure for a comment that still publishes later.
func (srv *Server) checkCommentTarget(ctx context.Context, heads []cid.Cid) error {
	return srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		var genesis int64

		for _, h := range heads {
			codec, hash := ipfs.DecodeCID(h)
			var g int64

			if err := sqlitex.Exec(conn, qChangeGenesis(), func(stmt *sqlite.Stmt) error {
				g = stmt.ColumnInt64(0)
				return nil
			}, codec, hash); err != nil {
				return err
			}

			if g == 0 {
				return status.Errorf(codes.FailedPrecondition, "comment target change %s is not available", h)
			}

			if genesis != 0 && g != genesis {
				return status.Errorf(codes.InvalidArgument, "comment target version %s names changes of different documents", blob.NewVersion(heads...))
			}

			genesis = g
		}

		return nil
	})
}

// A genesis change has no genesis_blob: it is its own genesis.
var qChangeGenesis = dqb.Str(`
	SELECT COALESCE(sb.genesis_blob, sb.id)
	FROM blobs b
	JOIN structural_blobs sb ON sb.id = b.id
	WHERE (b.codec, b.multihash) = (?1, ?2)
	AND sb.type = 'Change'
`)

// GetComment implements Comments API.
func (srv *Server) GetComment(ctx context.Context, in *documents.GetCommentRequest) (*documents.Comment, error) {
	resp, err := srv.BatchGetComments(ctx, &documents.BatchGetCommentsRequest{
		Ids: []string{in.Id},
	})
	if err != nil {
		return nil, err
	}

	return resp.Comments[0], nil
}

// Check the winning version's actual placement. An unmarked comment in a
// private space is closed, too. Filtering before picking the winner could
// bring an older version back.
func checkCommentRead(conn *sqlite.Conn, id int64, areas any) error {
	if areas == nil {
		return nil
	}

	ok, err := sqlitex.QueryOne[int](conn, qCommentReadable(), areas, id)
	if err != nil {
		return err
	}

	if ok == 0 {
		return status.Error(codes.PermissionDenied, "access to private comments is not allowed")
	}

	return nil
}

var qCommentReadable = dqb.Str(`SELECT ` + sqlaccess.BlobReadable("?2", "?1"))

// BatchGetComments implements Comments API.
func (srv *Server) BatchGetComments(ctx context.Context, in *documents.BatchGetCommentsRequest) (*documents.BatchGetCommentsResponse, error) {
	return sqlitex.Read(ctx, srv.db, func(conn *sqlite.Conn) (resp *documents.BatchGetCommentsResponse, err error) {
		areas, err := blob.ReadableAreas(ctx, conn, srv.cfg.ServerMode)
		if err != nil {
			return nil, err
		}

		resp = &documents.BatchGetCommentsResponse{
			Comments: make([]*documents.Comment, len(in.Ids)),
		}
		lookup := blob.NewLookupCache(conn)
		for i, id := range in.Ids {
			icmt, err := srv.getComment(conn, id)
			if err != nil {
				return nil, err
			}

			if err := checkCommentRead(conn, icmt.DBID, areas); err != nil {
				return nil, err
			}

			pb, err := commentToProto(lookup, icmt.CID, icmt.Comment, icmt.TSID)
			if err != nil {
				return nil, err
			}

			resp.Comments[i] = pb
		}
		return resp, nil
	})
}

// ListComments implements Comments API.
func (srv *Server) ListComments(ctx context.Context, in *documents.ListCommentsRequest) (*documents.ListCommentsResponse, error) {
	acc, err := core.DecodePrincipal(in.TargetAccount)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to parse target account '%s': %v", in.TargetAccount, err)
	}

	iri, err := blob.NewIRI(acc, in.TargetPath)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to parse target path '%s': %v", in.TargetPath, err)
	}

	return sqlitex.Read(ctx, srv.db, func(conn *sqlite.Conn) (resp *documents.ListCommentsResponse, err error) {
		resp = &documents.ListCommentsResponse{}
		lookup := blob.NewLookupCache(conn)

		areas, err := blob.ReadableAreas(ctx, conn, srv.cfg.ServerMode)
		if err != nil {
			return nil, err
		}
		comments, discard, check := sqlitex.QueryType(conn, srv.commentDBMapper(), qIterComments(), iri, areas).All()
		defer discard(&err)
		for comment := range comments {
			pb, err := commentToProto(lookup, comment.CID, comment.Comment, comment.TSID)
			if err != nil {
				return nil, err
			}
			pb.TargetAccount = acc.String()
			pb.TargetPath = in.TargetPath

			resp.Comments = append(resp.Comments, pb)
		}
		return resp, check()
	})
}

// ListCommentsByAuthor implements Comments API.
func (srv *Server) ListCommentsByAuthor(ctx context.Context, in *documents.ListCommentsByAuthorRequest) (*documents.ListCommentsResponse, error) {
	author, err := core.DecodePrincipal(in.Author)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to parse author '%s': %v", in.Author, err)
	}

	if in.PageSize == 0 {
		in.PageSize = defaultPageSize
	}

	var cursor struct {
		CommentID int64 `json:"c_id"`
	}

	cursor.CommentID = math.MaxInt64

	if in.PageToken != "" {
		if err := apiutil.DecodePageToken(in.PageToken, &cursor, nil); err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "%v", err)
		}
	}

	return sqlitex.Read(ctx, srv.db, func(conn *sqlite.Conn) (resp *documents.ListCommentsResponse, err error) {
		resp = &documents.ListCommentsResponse{
			Comments: make([]*documents.Comment, 0, min(in.PageSize, maxPageAllocBuffer)),
		}

		lookup := blob.NewLookupCache(conn)

		q := qIterCommentsByAuthor()
		args := []any{author, cursor.CommentID, in.PageSize + 1}

		if srv.cfg.ServerMode {
			q = qIterCommentsByAuthorServerMode()
			if caller, ok := blob.GetAuthenticatedCaller(ctx); ok {
				q = qIterCommentsByAuthorAuthenticated()
				args = []any{author, []byte(caller), cursor.CommentID, in.PageSize + 1}
			}
		}
		comments, discard, check := sqlitex.QueryType(conn, srv.commentDBMapper(), q, args...).All()
		defer discard(&err)

		for result := range comments {
			if len(resp.Comments) == int(in.PageSize) {
				resp.NextPageToken = apiutil.EncodePageToken(cursor, nil)
				break
			}

			pb, err := commentToProto(lookup, result.CID, result.Comment, result.TSID)
			if err != nil {
				return nil, err
			}

			resp.Comments = append(resp.Comments, pb)
			cursor.CommentID = result.DBID
		}

		return resp, check()
	})
}

type indexedComment struct {
	DBID    int64
	CID     cid.Cid
	TSID    blob.TSID
	Comment *blob.Comment
}

func (srv *Server) commentDBMapper() sqlitex.MapperFunc[indexedComment] {
	buf := make([]byte, 0, 1024*1024) // Preallocate 1 MiB scratch buffer for decoding.
	return func(stmt *sqlite.Stmt) (ic indexedComment, err error) {
		seq := sqlite.NewIncrementor(0)
		var (
			id    = stmt.ColumnInt64(seq())
			codec = stmt.ColumnInt64(seq())
			hash  = stmt.ColumnBytesUnsafe(seq())
			data  = stmt.ColumnBytesUnsafe(seq())
			tsid  = stmt.ColumnText(seq())
		)

		// Reset the buffer before decoding.
		buf = buf[:0]

		buf, err = srv.idx.Decompress(data, buf)
		if err != nil {
			return ic, err
		}

		c := cid.NewCidV1(uint64(codec), hash)
		cmt := &blob.Comment{}
		if err := cbornode.DecodeInto(buf, cmt); err != nil {
			return ic, err
		}

		return indexedComment{
			DBID:    id,
			CID:     c,
			TSID:    blob.TSID(tsid),
			Comment: cmt,
		}, nil
	}
}

// targetGenesisCTE resolves :iri to the genesis of the document that currently
// lives there -- its identity rather than its location.
//
// This replaces a recursive walk that collected every path transitively redirecting
// to :iri. That walk had no way to tell a move from a redirect between two
// unrelated documents, so it merged their comments: on a 6.2 GB production database
// it credited 293 comments written against /tech-talks onto /tech, which has a
// different genesis. Matching on genesis keeps a moved document's comments (the
// genesis doesn't change when the path does) and drops the ones that never belonged.
//
// Querying by a path the document has moved away from still works, because that
// path's own latest generation carries the same genesis.
const targetGenesisCTE = `
	WITH target_genesis AS (
		SELECT dg.genesis AS genesis
		FROM resources r
		JOIN document_generations dg ON dg.resource = r.id
		WHERE r.iri = :iri
		GROUP BY dg.resource
		HAVING dg.generation = MAX(dg.generation)
	)
`

// The live-version dedup that used to be a ROW_NUMBER() window here is already
// settled in comments_live, so this just reads it. comments_live_by_genesis
// holds the blob IDs, so the listing never reads comments_live rows.
var qIterComments = dqb.Str(targetGenesisCTE + `
	SELECT
		sb.id,
		b.codec,
		b.multihash,
		b.data,
		sb.extra_attrs->>'tsid' AS tsid
	FROM comments_live l
	JOIN structural_blobs sb ON sb.id = l.blob_id
	JOIN blobs b ON b.id = l.blob_id
	WHERE l.genesis IN (SELECT genesis FROM target_genesis)
	AND ` + sqlaccess.BlobReadable("sb.id", ":readable_areas") + `
	ORDER BY l.ts, l.hash
`)

var qIterCommentsByAuthor = dqb.Str(`
	SELECT
		sb.id,
		b.codec,
		b.multihash,
		b.data,
		sb.extra_attrs->>'tsid' AS tsid
	FROM (
		SELECT
			sb.*,
			ROW_NUMBER() OVER (PARTITION BY sb.extra_attrs->>'tsid' ORDER BY sb.ts DESC, sb.extra_attrs->>'hash' DESC) rn
		FROM structural_blobs sb
		WHERE sb.type = 'Comment'
		AND COALESCE(sb.extra_attrs->>'account', sb.author) = (SELECT +id FROM public_keys WHERE principal = :author)
	) sb
	JOIN blobs b ON b.id = sb.id
	WHERE sb.rn = 1
	AND sb.extra_attrs->>'deleted' IS NULL
	AND sb.id < :afterID
	ORDER BY sb.id DESC
	LIMIT :limit
`)

var qIterCommentsByAuthorServerMode = dqb.Str(`
	SELECT
		sb.id,
		b.codec,
		b.multihash,
		b.data,
		sb.extra_attrs->>'tsid' AS tsid
	FROM (
		SELECT
			sb.*,
			ROW_NUMBER() OVER (PARTITION BY sb.extra_attrs->>'tsid' ORDER BY sb.ts DESC, sb.extra_attrs->>'hash' DESC) rn
		FROM structural_blobs sb
		WHERE sb.type = 'Comment'
		AND COALESCE(sb.extra_attrs->>'account', sb.author) = (SELECT +id FROM public_keys WHERE principal = :author)
	) sb
	JOIN blobs b ON b.id = sb.id
	WHERE sb.rn = 1
	AND sb.extra_attrs->>'deleted' IS NULL
	AND EXISTS (SELECT 1 FROM open_placements op WHERE op.blob = sb.id)
	AND sb.id < :afterID
	ORDER BY sb.id DESC
	LIMIT :limit
`)

var qIterCommentsByAuthorAuthenticated = dqb.Str(`
	SELECT
		sb.id,
		b.codec,
		b.multihash,
		b.data,
		sb.extra_attrs->>'tsid' AS tsid
	FROM (
		SELECT
			sb.*,
			ROW_NUMBER() OVER (PARTITION BY sb.extra_attrs->>'tsid' ORDER BY sb.ts DESC, sb.extra_attrs->>'hash' DESC) rn
		FROM structural_blobs sb
		WHERE sb.type = 'Comment'
		AND COALESCE(sb.extra_attrs->>'account', sb.author) = (SELECT +id FROM public_keys WHERE principal = :author)
	) sb
	JOIN blobs b ON b.id = sb.id
	JOIN resources r ON r.id = sb.resource
	WHERE sb.rn = 1
	AND sb.extra_attrs->>'deleted' IS NULL
	AND (
		EXISTS (SELECT 1 FROM open_placements op WHERE op.blob = sb.id)
		OR ` + blob.SQLCanReadPrivateByOwnerID("r.owner") + `
	)
	AND sb.id < :afterID
	ORDER BY sb.id DESC
	LIMIT :limit
`)

func (srv *Server) getComment(conn *sqlite.Conn, idRaw string) (out indexedComment, err error) {
	var (
		query string
		args  []any
	)
	{
		rid, err := blob.DecodeRecordID(idRaw)
		if err != nil {
			// We allow to get comment by RecordID or CID.
			c, cerr := cid.Decode(idRaw)
			if cerr != nil {
				return indexedComment{}, status.Errorf(codes.InvalidArgument, "failed to parse comment ID %s: %v: %v", idRaw, err, cerr)
			}
			query = qGetCommentByCID()
			codec, hash := ipfs.DecodeCID(c)
			args = []any{codec, hash}
		} else {
			query = qGetCommentByID()
			args = []any{rid.Authority, rid.TSID.String()}
		}
	}

	comments, discard, check := sqlitex.QueryType(conn, srv.commentDBMapper(), query, args...).All()
	defer discard(&err)

	var icmt indexedComment
	for cmt := range comments {
		// Check if the comment is marked as deleted
		if len(cmt.Comment.Body) == 0 {
			return out, status.Errorf(codes.NotFound, "comment %s has been deleted", idRaw)
		}
		icmt = cmt
		break
	}
	if err := check(); err != nil {
		return out, err
	}

	if icmt.Comment == nil {
		return indexedComment{}, status.Errorf(codes.NotFound, "comment %s not found", idRaw)
	}

	return icmt, nil
}

// qGetCommentByID loads the latest version of a comment.
//
// INDEXED BY is needed because the planner otherwise serves "latest first" from
// the by-type index and walks every comment on the node, newest to oldest, until
// it meets the one we want. Seeking by authority and tsid leaves only the versions
// of this comment to look at, already ordered by timestamp.
//
// Equal timestamps are disambiguated by the version's hash prefix (see
// blob.commentVersionHash) so replicas with different insertion orders still
// select the same current comment.
var qGetCommentByID = dqb.Str(`
	SELECT
		sb.id,
		b.codec,
		b.multihash,
		b.data,
		sb.extra_attrs->>'tsid' AS tsid
	FROM structural_blobs sb INDEXED BY structural_blobs_by_tsid
	JOIN blobs b ON b.id = sb.id
	WHERE sb.type = 'Comment'
	AND COALESCE(sb.extra_attrs->>'account', sb.author) = (SELECT +id FROM public_keys WHERE principal = :authority)
	AND sb.extra_attrs->>'tsid' = :tsid
	ORDER BY sb.ts DESC, sb.extra_attrs->>'hash' DESC
	LIMIT 1
`)

var qGetCommentByCID = dqb.Str(`
	SELECT
		sb.id,
		codec,
		multihash,
		data,
		sb.extra_attrs->>'tsid' AS tsid
	FROM blobs
	JOIN structural_blobs sb ON sb.id = blobs.id
	WHERE (codec, multihash) = (:codec, :multihash)
`)

// qGetReplyCountByID counts canonical live replying comments, not historical
// link-bearing blobs. Match all parent versions because replies retain the blob
// they originally referenced. Select the source winner even when its target
// document is unavailable (and therefore it has no comments_live stats row).
var qGetReplyCountByID = dqb.Str(`
WITH targets AS MATERIALIZED (
   SELECT id
   FROM structural_blobs sb
   WHERE sb.type = 'Comment'
   AND sb.extra_attrs->>'deleted' is not true
   AND COALESCE(sb.extra_attrs->>'account', sb.author) = (SELECT +id FROM public_keys WHERE principal = :authority)
   AND sb.extra_attrs->>'tsid' = :tsid
), matching AS MATERIALIZED (
   SELECT DISTINCT
      src.id,
      COALESCE(src.extra_attrs->>'account', src.author) AS authority,
      src.extra_attrs->>'tsid' AS tsid
   FROM blob_links bl
   JOIN structural_blobs src ON src.id = bl.source
   WHERE bl.target IN (SELECT id FROM targets)
   AND bl.type IN ('comment/reply-parent', 'comment/thread-root')
   AND src.extra_attrs->>'deleted' is not true
   AND ` + sqlaccess.BlobReadable("src.id", ":readable_areas") + `
), replying AS (
   SELECT DISTINCT authority, tsid FROM matching
)
SELECT count(*)
FROM replying r
WHERE (
   SELECT latest.id
   FROM structural_blobs latest INDEXED BY structural_blobs_by_tsid
   WHERE latest.type = 'Comment'
   AND COALESCE(latest.extra_attrs->>'account', latest.author) = +r.authority
   AND latest.extra_attrs->>'tsid' = r.tsid
   ORDER BY latest.ts DESC, latest.extra_attrs->>'hash' DESC
   LIMIT 1
) IN (SELECT id FROM matching)
`)

// qListCommentVersions pins the tsid index for the same reason as qGetCommentByID,
// and uses the same replica-stable tie-break.
var qListCommentVersions = dqb.Str(`
	SELECT
		sb.id,
		b.codec,
		b.multihash,
		b.data,
		sb.extra_attrs->>'tsid' AS tsid
	FROM structural_blobs sb INDEXED BY structural_blobs_by_tsid
	JOIN blobs b ON b.id = sb.id
	WHERE sb.type = 'Comment'
	AND COALESCE(sb.extra_attrs->>'account', sb.author) = (SELECT +id FROM public_keys WHERE principal = :authority)
	AND sb.extra_attrs->>'tsid' = :tsid
	AND sb.extra_attrs->>'deleted' IS NULL
	ORDER BY sb.ts DESC, sb.extra_attrs->>'hash' DESC
`)

func commentToProto(lookup *blob.LookupCache, c cid.Cid, cmt *blob.Comment, tsid blob.TSID) (*documents.Comment, error) {
	var content []*documents.BlockNode
	var err error
	if cmt.Body != nil {
		content, err = commentContentToProto(cmt.Body)
		if err != nil {
			return nil, err
		}
	}

	createTime := tsid.Timestamp()

	pb := &documents.Comment{
		Id:            blob.RecordID{Authority: cmt.Authority(), TSID: tsid}.String(),
		TargetAccount: cmt.Space().String(),
		TargetPath:    cmt.Path,
		TargetVersion: docmodel.NewVersion(cmt.Version...).String(),
		Author:        cmt.Authority().String(),
		Content:       content,
		CreateTime:    timestamppb.New(createTime),
		Version:       c.String(),
		UpdateTime:    timestamppb.New(cmt.Ts),
		Visibility:    docmodel.VisibilityToProto(cmt.Visibility),
	}

	// Handle deleted attribute
	if len(content) == 0 {
		pb.Content = nil
	}

	if cmt.ThreadRoot.Defined() {
		ridRoot, err := lookup.RecordID(cmt.ThreadRoot)
		if err != nil {
			return nil, err
		}

		ridParent, err := lookup.RecordID(cmt.ReplyParent())
		if err != nil {
			return nil, err
		}

		pb.ThreadRoot = ridRoot.String()
		pb.ThreadRootVersion = cmt.ThreadRoot.String()
		pb.ReplyParent = ridParent.String()
		pb.ReplyParentVersion = cmt.ReplyParent().String()

		if pb.ReplyParent == "" {
			panic("BUG: reply parent must not be empty in relies")
		}
	}

	return pb, nil
}

func commentContentToProto(in []blob.CommentBlock) ([]*documents.BlockNode, error) {
	if in == nil {
		return nil, nil
	}

	out := make([]*documents.BlockNode, len(in))
	for i, b := range in {
		blockpb, err := docmodel.BlockToProto(b.Block, cid.Undef)
		if err != nil {
			return nil, err
		}

		children, err := commentContentToProto(b.Children)
		if err != nil {
			return nil, err
		}

		out[i] = &documents.BlockNode{
			Block:    blockpb,
			Children: children,
		}
	}

	return out, nil
}

func commentContentFromProto(in []*documents.BlockNode) []blob.CommentBlock {
	if in == nil {
		return nil
	}

	out := make([]blob.CommentBlock, len(in))

	for i, n := range in {
		out[i] = blob.CommentBlock{
			Block:    must.Do2(docmodel.BlockFromProto(n.Block)),
			Children: commentContentFromProto(n.Children),
		}
	}

	return out
}

// UpdateComment implements Comments API.
func (srv *Server) UpdateComment(ctx context.Context, in *documents.UpdateCommentRequest) (*documents.Comment, error) {
	if in.Comment == nil {
		return nil, status.Errorf(codes.InvalidArgument, "comment is required")
	}

	if in.SigningKeyName == "" {
		return nil, status.Errorf(codes.InvalidArgument, "signing_key_name is required")
	}

	comment := in.Comment
	if comment.Id == "" {
		return nil, status.Errorf(codes.InvalidArgument, "comment.id is required")
	}

	if comment.TargetAccount == "" {
		return nil, status.Errorf(codes.InvalidArgument, "comment.target_account is required")
	}

	if comment.TargetVersion == "" {
		return nil, status.Errorf(codes.InvalidArgument, "comment.target_version is required")
	}

	if len(comment.Content) == 0 {
		return nil, status.Errorf(codes.InvalidArgument, "comment.content is required")
	}

	rid, err := blob.DecodeRecordID(comment.Id)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to decode comment ID: %v", err)
	}

	kp, err := srv.keys.GetKey(ctx, in.SigningKeyName)
	if err != nil {
		return nil, err
	}

	if !kp.Principal().Equal(rid.Authority) {
		valid, err := srv.idx.IsValidAgent(ctx, rid.Authority, kp.Principal())
		if err != nil {
			return nil, err
		}

		if !valid {
			return nil, status.Errorf(codes.PermissionDenied, "only the original author can update a comment unless the signing key is an authorized agent")
		}
	}

	space, err := core.DecodePrincipal(comment.TargetAccount)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to parse target account: %v", err)
	}

	versionHeads, err := blob.Version(comment.TargetVersion).Parse()
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to parse target version: %v", err)
	}

	clock := cclock.New()
	if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		originalComment, err := srv.getComment(conn, comment.Id)
		if err != nil {
			return err
		}
		return clock.Track(originalComment.Comment.Ts)
	}); err != nil {
		return nil, err
	}

	var (
		threadRoot  cid.Cid
		replyParent cid.Cid
	)

	if comment.ReplyParent != "" {
		if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
			rpComment, err := srv.getComment(conn, comment.ReplyParent)
			if err != nil {
				return fmt.Errorf("reply parent %s not found: %w", comment.ReplyParent, err)
			}

			replyParent = rpComment.CID
			threadRoot = rpComment.Comment.ThreadRoot
			if !threadRoot.Defined() {
				threadRoot = replyParent
			}

			if err := clock.Track(rpComment.Comment.Ts); err != nil {
				return err
			}
			return nil
		}); err != nil {
			return nil, err
		}
	}

	// Comments inherit visibility from their target document.
	visibility, err := srv.idx.GetDocumentVisibility(ctx, space, comment.TargetPath)
	if err != nil {
		// If we can't get the visibility, default to public for backwards compatibility.
		visibility = blob.VisibilityDefault
	}

	if err := srv.checkCommentTarget(ctx, versionHeads); err != nil {
		return nil, err
	}

	eb, err := blob.NewComment(kp, rid.TSID, rid.Authority, space, comment.TargetPath, versionHeads, threadRoot, replyParent, commentContentFromProto(comment.Content), visibility, clock.MustNow())
	if err != nil {
		return nil, err
	}

	if err := srv.publishClaim(ctx, eb); err != nil {
		return nil, err
	}

	return sqlitex.Read(ctx, srv.db, func(conn *sqlite.Conn) (*documents.Comment, error) {
		lookup := blob.NewLookupCache(conn)
		return commentToProto(lookup, eb.CID, eb.Decoded, eb.TSID())
	})
}

// DeleteComment implements Comments API.
func (srv *Server) DeleteComment(ctx context.Context, in *documents.DeleteCommentRequest) (*emptypb.Empty, error) {
	if in.Id == "" {
		return nil, status.Errorf(codes.InvalidArgument, "id is required")
	}

	if in.SigningKeyName == "" {
		return nil, status.Errorf(codes.InvalidArgument, "signing_key_name is required")
	}

	rid, err := blob.DecodeRecordID(in.Id)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to decode comment ID: %v", err)
	}

	kp, err := srv.keys.GetKey(ctx, in.SigningKeyName)
	if err != nil {
		return nil, err
	}

	if !kp.Principal().Equal(rid.Authority) {
		valid, err := srv.idx.IsValidAgent(ctx, rid.Authority, kp.Principal())
		if err != nil {
			return nil, err
		}

		if !valid {
			return nil, status.Errorf(codes.PermissionDenied, "signing key must match the comment author or an authorized agent")
		}
	}

	var originalComment indexedComment
	clock := cclock.New()

	if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		var err error
		originalComment, err = srv.getComment(conn, in.Id)
		if err != nil {
			return err
		}
		return clock.Track(originalComment.Comment.Ts)
	}); err != nil {
		return nil, err
	}

	// Comments inherit visibility from their target document.
	visibility, err := srv.idx.GetDocumentVisibility(ctx, originalComment.Comment.Space(), originalComment.Comment.Path)
	if err != nil {
		// If we can't get the visibility, default to public for backwards compatibility.
		visibility = blob.VisibilityDefault
	}

	eb, err := blob.NewComment(kp, rid.TSID, rid.Authority, originalComment.Comment.Space(), originalComment.Comment.Path, originalComment.Comment.Version, cid.Undef, cid.Undef, nil, visibility, clock.MustNow())
	if err != nil {
		return nil, status.Errorf(codes.Internal, "failed to delete comment: %v", err)
	}

	if err := srv.publishClaim(ctx, eb); err != nil {
		return nil, err
	}

	return &emptypb.Empty{}, nil
}

// GetCommentReplyCount implements Comments API.
func (srv *Server) GetCommentReplyCount(ctx context.Context, in *documents.GetCommentReplyCountRequest) (out *documents.GetCommentReplyCountResponse, err error) {
	resp := &documents.GetCommentReplyCountResponse{}
	rid, err := blob.DecodeRecordID(in.Id)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to decode comment ID: %v", err)
	}
	if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		areas, err := blob.ReadableAreas(ctx, conn, srv.cfg.ServerMode)
		if err != nil {
			return err
		}

		if srv.cfg.ServerMode {
			icmt, err := srv.getComment(conn, in.Id)
			if err != nil {
				return err
			}

			if err := checkCommentRead(conn, icmt.DBID, areas); err != nil {
				return err
			}
		}
		if err := sqlitex.Exec(conn, qGetReplyCountByID(), func(stmt *sqlite.Stmt) error {
			resp.ReplyCount = stmt.ColumnInt64(0)
			return nil
		}, rid.Authority, rid.TSID.String(), areas); err != nil {
			return err
		}
		return nil
	}); err != nil {
		return nil, err
	}

	return resp, nil
}

// ListCommentVersions implements Comments API.
func (srv *Server) ListCommentVersions(ctx context.Context, in *documents.ListCommentVersionsRequest) (*documents.ListCommentVersionsResponse, error) {
	if in.Id == "" {
		return nil, errutil.MissingArgument("id")
	}

	rid, err := blob.DecodeRecordID(in.Id)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to decode comment ID: %v", err)
	}

	return sqlitex.Read(ctx, srv.db, func(conn *sqlite.Conn) (*documents.ListCommentVersionsResponse, error) {
		resp := &documents.ListCommentVersionsResponse{}
		lookup := blob.NewLookupCache(conn)

		areas, err := blob.ReadableAreas(ctx, conn, srv.cfg.ServerMode)
		if err != nil {
			return nil, err
		}

		versions, discard, check := sqlitex.QueryType(conn, srv.commentDBMapper(), qListCommentVersions(), rid.Authority, rid.TSID.String()).All()
		defer discard(&err)

		for v := range versions {
			// Skip tombstones (deleted versions).
			if len(v.Comment.Body) == 0 {
				continue
			}

			if err := checkCommentRead(conn, v.DBID, areas); err != nil {
				return nil, err
			}

			pb, err := commentToProto(lookup, v.CID, v.Comment, v.TSID)
			if err != nil {
				return nil, err
			}
			resp.Versions = append(resp.Versions, pb)
		}

		if err := check(); err != nil {
			return nil, err
		}

		if len(resp.Versions) == 0 {
			return nil, status.Errorf(codes.NotFound, "comment %s not found or has been deleted", in.Id)
		}

		return resp, nil
	})
}
