// Package documents implements Documents API v3.
package documents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"seed/backend/api/documents/v3alpha/docmodel"
	telemetry "seed/backend/api/telemetry/v1alpha"
	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/core"
	documents "seed/backend/genproto/documents/v3alpha"
	"seed/backend/hmnet/syncing"
	"seed/backend/keyline"
	"seed/backend/storage"
	"seed/backend/util/apiutil"
	"seed/backend/util/attrkey"
	"seed/backend/util/cclock"
	"seed/backend/util/colx"
	"seed/backend/util/dqb"
	"seed/backend/util/errutil"
	"seed/backend/util/maybe"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/invopop/validation"
	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
	"go.uber.org/zap"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
	"google.golang.org/protobuf/types/known/timestamppb"
)

const (
	defaultPageSize           = 100
	maxPageSize               = 2000 // Hard cap on client-requested page sizes; clients wanting more must follow next_page_token.
	maxPageAllocBuffer        = 400  // Arbitrary limit to prevent allocating too much memory when client requested huge page size.
	maxQueryDocumentsPageSize = 1000
	maxQueryDocumentSorts     = 16
	maxRedirectHops           = 5 // Matches MAX_REDIRECT_HOPS in frontend/packages/shared/src/redirects.ts.
	indexedAttributeString    = "s"
	indexedAttributeBool      = "b"
	indexedAttributeInt       = "i"
)

// serverModeListVisibilityFilter keeps documents everyone may read.
var serverModeListVisibilityFilter = `NOT ` + blob.SQLDocumentClosed("dg.resource")

var authenticatedListVisibilityFilter = `(
	NOT ` + blob.SQLDocumentClosed("dg.resource") + `
	OR ` + blob.SQLCanWriteRootByOwnerID("r.owner") + `
)`

// Server implements Documents API v3.
type Server struct {
	cfg       config.Base
	keys      core.KeyStore
	idx       *blob.Index
	db        *sqlitex.Pool
	log       *zap.Logger
	sync      *syncing.Service
	telemetry *telemetry.Server
	hydrated  *hydrateCache
}

// NewServer creates a new Documents API v3 server.
// sync pushes resources to peers, and may be nil when nothing pushes.
func NewServer(cfg config.Base, keys core.KeyStore, idx *blob.Index, db *sqlitex.Pool, log *zap.Logger, sync *syncing.Service) *Server {
	srv := &Server{
		cfg:      cfg,
		keys:     keys,
		idx:      idx,
		db:       db,
		log:      log,
		sync:     sync,
		hydrated: newHydrateCache(),
	}

	// Let the indexer derive the document-level fields at index time, reusing
	// the real docmodel so the results match what the read path renders. This is
	// how the derived cover and collection fields get populated. The daemon also
	// wires this earlier (before the backfill reindex task starts); this keeps
	// embedders and tests that construct the server directly working.
	idx.SetDeriveDocFields(DeriveDocFields)

	return srv
}

// clampPageSize applies the default page size when the client didn't set one,
// and caps huge page sizes: clients wanting more data must follow next_page_token.
// The proto contract explicitly allows the server to ignore the requested size.
func (srv *Server) clampPageSize(rpc string, pageSize *int32, defaultSize int32) {
	if *pageSize <= 0 {
		*pageSize = defaultSize
		return
	}
	if *pageSize > maxPageSize {
		srv.log.Warn("PageSizeClamped", zap.String("rpc", rpc), zap.Int32("requestedPageSize", *pageSize))
		*pageSize = maxPageSize
	}
}

// DeriveDocFields rebuilds a document in memory from the given changes and
// returns the fields the indexer derives from a document's full history: the
// link of the first image block in reading order, and whether the document is a
// collection. It's injected into the indexer (SetDeriveDocFields) to populate
// DocumentInfo.first_image_in_content and DocumentInfo.is_collection, letting
// directory cards render a fallback cover and the file browser mark collections
// from fast metadata instead of fetching each child's full document. It's a
// pure function so the daemon can wire it before the migration-triggered
// backfill reindex starts, long before this server exists.
//
// All fields come out of one replay on purpose: rebuilding the model is the
// entire cost, and each field is then a walk over a tree that already exists.
//
// The changes are supplied by the indexer (already loaded on its transaction's
// connection), so this does no database I/O and is safe to call mid-indexing.
// It mirrors loadDocument's in-memory build but never touches the pool.
func DeriveDocFields(iri blob.IRI, changes []blob.ChangeRecord) (fields blob.DerivedDocFields, err error) {
	// The docmodel panics on changes it considers impossible, but such changes
	// exist in the wild: a single move op with ~5.8k+ blocks overflows the op ID
	// index (the apply loop advances idx quadratically), which panics ApplyChange.
	// The indexer calls this for every document Ref — including the boot-time
	// backfill reindex — so an unrecovered panic crash-loops the whole daemon on
	// one bad blob. Turn panics into errors: the caller logs them and records the
	// zero value, which clients handle by falling back to a content fetch.
	defer func() {
		if r := recover(); r != nil {
			fields = blob.DerivedDocFields{}
			err = fmt.Errorf("panic while deriving document fields for %s: %v", iri, r)
		}
	}()

	if len(changes) == 0 {
		return blob.DerivedDocFields{}, nil
	}

	doc, err := docmodel.New(iri, cclock.New())
	if err != nil {
		return blob.DerivedDocFields{}, err
	}

	for _, ch := range changes {
		doc.SetVisibility(ch.Visibility)
		if !doc.Generation.IsSet() {
			doc.Generation = maybe.New(ch.Generation)
		}
		if err := doc.ApplyChange(ch.CID, ch.Data); err != nil {
			return blob.DerivedDocFields{}, err
		}
	}

	return blob.DerivedDocFields{
		FirstImage:      doc.FirstContentImage(),
		IsCollection:    doc.IsCollection(),
		NavigationCards: doc.NavigationCards(),
	}, nil
}

// SetTelemetry wires the journeys profiler. Optional; when nil, all
// telemetry emitters are no-ops.
func (srv *Server) SetTelemetry(t *telemetry.Server) {
	srv.telemetry = t
}

// QueryDocuments queries current document attributes.
func (srv *Server) QueryDocuments(ctx context.Context, in *documents.QueryDocumentsRequest) (out *documents.QueryDocumentsResponse, err error) {
	if in.PageSize <= 0 {
		in.PageSize = defaultPageSize
	}
	if in.PageSize > maxQueryDocumentsPageSize {
		return nil, status.Errorf(codes.InvalidArgument, "page_size must not exceed %d", maxQueryDocumentsPageSize)
	}

	cursor := struct {
		Offset int `json:"o"`
	}{}
	if in.PageToken != "" {
		if err := apiutil.DecodePageToken(in.PageToken, &cursor, nil); err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "%v", err)
		}
	}

	args := colx.Slice[any]{}
	qb := baseDocumentsQuery()
	qb.Where("r.iri GLOB 'hm://*'")
	whereFilters, havingFilter := splitDocumentLocationFilters(in.GetFilter())
	for _, locationFilter := range whereFilters {
		where, err := documentFilterSQL(locationFilter, &args, 0)
		if err != nil {
			return nil, err
		}
		qb.Where(where)
	}
	srv.applyListVisibilityFilter(ctx, qb, &args)
	filterArgs := colx.Slice[any]{}
	filter, err := documentFilterSQL(havingFilter, &filterArgs, 0)
	if err != nil {
		return nil, err
	}
	qb.Having(filter)
	args.Append(filterArgs...)

	order, err := documentSortSQL(in.GetSort(), &args)
	if err != nil {
		return nil, err
	}
	qb.OrderBy(order).Limit("? OFFSET ?")
	args.Append(in.PageSize+1, cursor.Offset)

	out = &documents.QueryDocumentsResponse{
		Documents: make([]*documents.DocumentInfo, 0, min(in.PageSize, maxPageAllocBuffer)),
	}
	conn, release, err := srv.db.ReadConn(ctx)
	if err != nil {
		return nil, err
	}
	defer release()
	defer sqlitex.Save(conn)(&err)

	lookup := blob.NewLookupCache(conn)
	err = sqlitex.ExecTransient(conn, qb.StringTransient(), func(row *sqlite.Stmt) error {
		if len(out.Documents) == int(in.PageSize) {
			out.NextPageToken = apiutil.EncodePageToken(struct {
				Offset int `json:"o"`
			}{Offset: cursor.Offset + len(out.Documents)}, nil)
			return nil
		}
		item, _, err := listedDocumentInfoFromRow(conn, lookup, row)
		if err != nil {
			return err
		}
		out.Documents = append(out.Documents, item)
		return nil
	}, args...)
	if err != nil {
		return nil, err
	}
	return out, nil
}

// splitDocumentLocationFilters moves top-level location predicates into WHERE,
// where SQLite can use the resources indexes before grouping generations. Other
// predicates remain in HAVING because attribute filters inspect the grouped
// current document projection. Location predicates nested under OR stay intact.
func splitDocumentLocationFilters(filter *documents.DocumentFilter) (where []*documents.DocumentFilter, having *documents.DocumentFilter) {
	if isDocumentLocationFilter(filter) {
		return []*documents.DocumentFilter{filter}, nil
	}
	and, ok := filter.GetFilter().(*documents.DocumentFilter_And_)
	if !ok || and.And == nil {
		return nil, filter
	}

	rest := make([]*documents.DocumentFilter, 0, len(and.And.Filters))
	for _, child := range and.And.Filters {
		if isDocumentLocationFilter(child) {
			where = append(where, child)
		} else {
			rest = append(rest, child)
		}
	}
	switch len(rest) {
	case 0:
		return where, nil
	case 1:
		return where, rest[0]
	default:
		return where, &documents.DocumentFilter{Filter: &documents.DocumentFilter_And_{And: &documents.DocumentFilter_And{Filters: rest}}}
	}
}

func isDocumentLocationFilter(filter *documents.DocumentFilter) bool {
	if filter == nil {
		return false
	}
	switch value := filter.Filter.(type) {
	case *documents.DocumentFilter_SpaceMatch_, *documents.DocumentFilter_PathMatch_, *documents.DocumentFilter_UrlMatch:
		return true
	case *documents.DocumentFilter_Not_:
		return value.Not != nil && isDocumentLocationFilter(value.Not.Filter)
	default:
		return false
	}
}

func autocompletePage(inSize int32, token string) (size, offset int, err error) {
	if inSize <= 0 {
		inSize = defaultPageSize
	}
	if inSize > 1000 {
		return 0, 0, status.Error(codes.InvalidArgument, "page_size must not exceed 1000")
	}
	cursor := struct {
		Offset int `json:"o"`
	}{}
	if token != "" {
		if err := apiutil.DecodePageToken(token, &cursor, nil); err != nil {
			return 0, 0, status.Errorf(codes.InvalidArgument, "%v", err)
		}
	}
	if cursor.Offset < 0 {
		return 0, 0, status.Error(codes.InvalidArgument, "invalid page token offset")
	}
	return int(inSize), cursor.Offset, nil
}

func validateAttributePath(path []string, required bool) error {
	if required && len(path) == 0 {
		return status.Error(codes.InvalidArgument, "attribute path is required")
	}
	for _, segment := range path {
		if segment == "" || strings.Contains(segment, ".") {
			return status.Error(codes.InvalidArgument, "attribute path segments must be non-empty and must not contain dots")
		}
	}
	for _, segment := range path {
		if strings.HasPrefix(segment, "$") {
			return status.Error(codes.InvalidArgument, "internal attributes are not available")
		}
	}
	return nil
}

func autocompleteAccount(account string) (core.Principal, error) {
	if account == "" {
		return nil, nil
	}
	principal, err := core.DecodePrincipal(account)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "invalid account: %v", err)
	}
	return principal, nil
}

type attributeAutocompleteQueries struct {
	all           dqb.LazyQuery
	serverMode    dqb.LazyQuery
	authenticated dqb.LazyQuery
}

const attributeAutocompleteEligibleDocuments = `
	WITH requested_space AS (
		SELECT id FROM public_keys WHERE principal = ?
	), eligible_documents AS (
		SELECT dg.resource, r.owner AS space
		FROM document_generations dg, resources r
		WHERE r.id = dg.resource
		GROUP BY dg.resource
		HAVING dg.generation = MAX(dg.generation) AND dg.is_deleted = 0%s
	)
`

func newAttributeAutocompleteQueries(body string) attributeAutocompleteQueries {
	return attributeAutocompleteQueries{
		all:           dqb.Str(fmt.Sprintf(attributeAutocompleteEligibleDocuments, "") + body),
		serverMode:    dqb.Str(fmt.Sprintf(attributeAutocompleteEligibleDocuments, " AND "+serverModeListVisibilityFilter) + body),
		authenticated: dqb.Str(fmt.Sprintf(attributeAutocompleteEligibleDocuments, " AND "+authenticatedListVisibilityFilter) + body),
	}
}

func (srv *Server) attributeAutocompleteQuery(ctx context.Context, queries attributeAutocompleteQueries, account core.Principal) (dqb.LazyQuery, []any) {
	args := []any{[]byte(account)}
	if !srv.cfg.ServerMode {
		return queries.all, args
	}
	if caller, ok := blob.GetAuthenticatedCaller(ctx); ok {
		return queries.authenticated, append(args, []byte(caller))
	}
	return queries.serverMode, args
}

var attributeAutocompleteNameQueries = newAttributeAutocompleteQueries(`
	, matching_keys AS MATERIALIZED (
		SELECT id, key, search_key
		FROM document_attribute_keys
		WHERE key NOT GLOB '$*'
			AND key NOT GLOB '*.$*'
			AND search_key >= ?
			AND search_key < ? || X'FFFF'
			AND (? = '' OR substr(key, 1, length(?) + 1) = ? || '.')
	)
	, direct_children AS (
		SELECT DISTINCT da.resource,
			CASE WHEN ? THEN mk.key ELSE attribute_path_segment(mk.key, ?) END AS name,
			CASE
				WHEN ? OR attribute_path_segment(mk.key, ?) IS NULL THEN CASE da.kind
					WHEN 's' THEN 2
					WHEN 'b' THEN 4
					WHEN 'i' THEN 3
				END
				ELSE 1
			END AS kind,
			CASE WHEN ed.space = (SELECT id FROM requested_space) THEN 0 ELSE 1 END AS scope_rank
		FROM matching_keys mk
		JOIN document_attributes da ON da.key = mk.id
		JOIN eligible_documents ed ON ed.resource = da.resource
		WHERE da.value IS NOT NULL
			AND da.kind IN ('s', 'b', 'i')
	), ranked_names AS (
		SELECT name, MIN(scope_rank) AS scope_rank
		FROM direct_children
		GROUP BY name
	), name_kinds AS (
		SELECT dc.name, dc.kind
		FROM direct_children dc
		JOIN ranked_names rn ON rn.name = dc.name AND rn.scope_rank = dc.scope_rank
		GROUP BY dc.name, dc.kind
	)
	SELECT rn.name,
		(
			SELECT json_group_array(kind)
			FROM (
				SELECT kind
				FROM name_kinds
				WHERE name = rn.name
				ORDER BY kind
			)
		) AS kinds
	FROM ranked_names rn
	ORDER BY rn.scope_rank, attribute_search_key(rn.name), rn.name
	LIMIT ? OFFSET ?
`)

func newAttributeAutocompleteValueQueries(display string) attributeAutocompleteQueries {
	return newAttributeAutocompleteQueries(fmt.Sprintf(`
		, matching_values AS (
			SELECT DISTINCT da.value,
				%s AS display
			FROM document_attributes da
			JOIN document_attribute_keys dak ON dak.id = da.key
			JOIN eligible_documents ed ON ed.resource = da.resource
			WHERE da.value IS NOT NULL
				AND dak.key = ?
				AND (NOT EXISTS (SELECT 1 FROM requested_space) OR ed.space = (SELECT id FROM requested_space))
				AND da.kind = ?
				AND substr(attribute_search_key(%s), 1, length(?)) = ?
		)
		SELECT value
		FROM matching_values
		ORDER BY attribute_search_key(display), display
		LIMIT ? OFFSET ?
	`, display, display))
}

var (
	attributeAutocompleteStringValueQueries = newAttributeAutocompleteValueQueries("da.value")
	attributeAutocompleteIntValueQueries    = newAttributeAutocompleteValueQueries("CAST(da.value AS TEXT)")
	attributeAutocompleteBoolValueQueries   = newAttributeAutocompleteValueQueries("CASE da.value WHEN 0 THEN 'false' ELSE 'true' END")
)

// ListDocumentAttributeNames lists user-defined document attribute names for autocomplete.
func (srv *Server) ListDocumentAttributeNames(ctx context.Context, in *documents.ListDocumentAttributeNamesRequest) (out *documents.ListDocumentAttributeNamesResponse, err error) {
	if err := validateAttributePath(in.GetParentPath(), false); err != nil {
		return nil, err
	}
	account, err := autocompleteAccount(in.GetAccount())
	if err != nil {
		return nil, err
	}
	pageSize, offset, err := autocompletePage(in.GetPageSize(), in.GetPageToken())
	if err != nil {
		return nil, err
	}
	out = &documents.ListDocumentAttributeNamesResponse{}
	searchPath := attrkey.SearchPath(in.GetParentPath())
	fullPrefix := strings.Join(append(searchPath, attrkey.SearchKey(in.GetPrefix())), ".")
	exactParent := strings.Join(in.GetParentPath(), ".")
	depth := len(in.GetParentPath())
	query, args := srv.attributeAutocompleteQuery(ctx, attributeAutocompleteNameQueries, account)
	args = append(args, fullPrefix, fullPrefix, exactParent, exactParent, exactParent, in.GetRecursive(), depth, in.GetRecursive(), depth+1, pageSize+1, offset)

	conn, release, err := srv.db.ReadConn(ctx)
	if err != nil {
		return nil, err
	}
	defer release()
	defer sqlitex.Save(conn)(&err)
	err = sqlitex.ExecTransient(conn, query(), func(row *sqlite.Stmt) error {
		if len(out.Names) == pageSize {
			out.NextPageToken = apiutil.EncodePageToken(struct {
				Offset int `json:"o"`
			}{Offset: offset + pageSize}, nil)
			return nil
		}
		var kinds []documents.DocumentAttributeKind
		if err := json.Unmarshal([]byte(row.ColumnText(1)), &kinds); err != nil {
			return err
		}
		item := &documents.DocumentAttributeName{
			Name:  row.ColumnText(0),
			Kinds: make([]*documents.DocumentAttributeKindUsage, 0, len(kinds)),
		}
		for _, kind := range kinds {
			item.Kinds = append(item.Kinds, &documents.DocumentAttributeKindUsage{Kind: kind})
		}
		out.Names = append(out.Names, item)
		return nil
	}, args...)
	if err != nil {
		return nil, err
	}
	return out, nil
}

// ListDocumentAttributeValues lists known values for a user-defined document attribute.
func (srv *Server) ListDocumentAttributeValues(ctx context.Context, in *documents.ListDocumentAttributeValuesRequest) (out *documents.ListDocumentAttributeValuesResponse, err error) {
	if err := validateAttributePath(in.GetPath(), true); err != nil {
		return nil, err
	}
	if in.GetKind() != documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_STRING &&
		in.GetKind() != documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_INT &&
		in.GetKind() != documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_BOOL {
		return nil, status.Error(codes.InvalidArgument, "kind must be a scalar attribute kind")
	}
	account, err := autocompleteAccount(in.GetAccount())
	if err != nil {
		return nil, err
	}
	pageSize, offset, err := autocompletePage(in.GetPageSize(), in.GetPageToken())
	if err != nil {
		return nil, err
	}
	wantKey := strings.Join(in.GetPath(), ".")
	out = &documents.ListDocumentAttributeValuesResponse{}
	var queries attributeAutocompleteQueries
	var indexedKind string
	switch in.GetKind() {
	case documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_STRING:
		queries = attributeAutocompleteStringValueQueries
		indexedKind = indexedAttributeString
	case documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_INT:
		queries = attributeAutocompleteIntValueQueries
		indexedKind = indexedAttributeInt
	case documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_BOOL:
		queries = attributeAutocompleteBoolValueQueries
		indexedKind = indexedAttributeBool
	}
	query, args := srv.attributeAutocompleteQuery(ctx, queries, account)
	prefix := attrkey.SearchKey(in.GetPrefix())
	args = append(args, wantKey, indexedKind, prefix, prefix, pageSize+1, offset)

	conn, release, err := srv.db.ReadConn(ctx)
	if err != nil {
		return nil, err
	}
	defer release()
	defer sqlitex.Save(conn)(&err)
	err = sqlitex.ExecTransient(conn, query(), func(row *sqlite.Stmt) error {
		if len(out.Values) == pageSize {
			out.NextPageToken = apiutil.EncodePageToken(struct {
				Offset int `json:"o"`
			}{Offset: offset + pageSize}, nil)
			return nil
		}
		value := &documents.AttributeValue{}
		switch in.GetKind() {
		case documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_STRING:
			value.Value = &documents.AttributeValue_StringValue{StringValue: row.ColumnText(0)}
		case documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_INT:
			value.Value = &documents.AttributeValue_IntValue{IntValue: row.ColumnInt64(0)}
		case documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_BOOL:
			value.Value = &documents.AttributeValue_BoolValue{BoolValue: row.ColumnInt64(0) != 0}
		}
		out.Values = append(out.Values, &documents.DocumentAttributeValue{
			Value: value,
		})
		return nil
	}, args...)
	if err != nil {
		return nil, err
	}
	return out, nil
}

// The metadata keys that bind a document to a schema (see hypermedia/schema/typed-documents.md).
const (
	attributesSchemaKey      = "attributesSchema"
	childAttributesSchemaKey = "childAttributesSchema"
)

// parentIRISQL is the IRI of the document's parent, computed from the resource IRI r.iri:
// everything before the last slash. rtrim(X, Y) strips trailing characters that occur in Y,
// and Y here is every non-slash character of the IRI, so the first rtrim stops at the last
// slash and the second removes it. A space home (hm://<uid>) yields "hm:", which names nothing.
const parentIRISQL = "rtrim(rtrim(r.iri, replace(r.iri, '/', '')), '/')"

func documentFilterSQL(filter *documents.DocumentFilter, args *colx.Slice[any], depth int) (string, error) {
	if filter == nil {
		return "1", nil
	}
	if depth == 32 {
		return "", status.Error(codes.InvalidArgument, "content filter is too deeply nested")
	}

	attribute := func(key string, condition string, conditionArgs ...any) (string, error) {
		if key == "" {
			return "", status.Error(codes.InvalidArgument, "attribute key is required")
		}
		args.Append(key)
		args.Append(conditionArgs...)
		own := "EXISTS (SELECT 1 FROM document_attributes da WHERE da.resource = dg.resource AND da.key = (SELECT id FROM document_attribute_keys WHERE key = ?) AND " + condition + ")"
		if key != attributesSchemaKey {
			return own, nil
		}
		// A document's EFFECTIVE attributes schema is its own attributesSchema or, when it has
		// none, its parent's childAttributesSchema (a folder types its direct children). A filter
		// on attributesSchema must find folder-typed children too, so it matches either binding.
		args.Append(childAttributesSchemaKey)
		args.Append(conditionArgs...)
		inherited := "EXISTS (SELECT 1 FROM document_attributes da WHERE da.resource = (SELECT id FROM resources WHERE iri = " + parentIRISQL + ") AND da.key = (SELECT id FROM document_attribute_keys WHERE key = ?) AND " + condition + ")"
		return "(" + own + " OR " + inherited + ")", nil
	}
	join := func(filters []*documents.DocumentFilter, operator, empty string) (string, error) {
		if len(filters) == 0 {
			return empty, nil
		}
		parts := make([]string, 0, len(filters))
		for _, child := range filters {
			part, err := documentFilterSQL(child, args, depth+1)
			if err != nil {
				return "", err
			}
			parts = append(parts, "("+part+")")
		}
		return strings.Join(parts, " "+operator+" "), nil
	}

	switch value := filter.Filter.(type) {
	case *documents.DocumentFilter_And_:
		if value.And == nil {
			return "", status.Error(codes.InvalidArgument, "and filter is required")
		}
		return join(value.And.Filters, "AND", "1")
	case *documents.DocumentFilter_Or_:
		if value.Or == nil {
			return "", status.Error(codes.InvalidArgument, "or filter is required")
		}
		return join(value.Or.Filters, "OR", "0")
	case *documents.DocumentFilter_Not_:
		if value.Not == nil || value.Not.Filter == nil {
			return "", status.Error(codes.InvalidArgument, "not filter requires a filter")
		}
		child, err := documentFilterSQL(value.Not.Filter, args, depth+1)
		return "NOT (" + child + ")", err
	case *documents.DocumentFilter_Exists:
		if value.Exists == nil {
			return "", status.Error(codes.InvalidArgument, "exists filter is required")
		}
		return attribute(value.Exists.Key, "value IS NOT NULL")
	case *documents.DocumentFilter_Missing:
		if value.Missing == nil || value.Missing.Key == "" {
			return "", status.Error(codes.InvalidArgument, "attribute key is required")
		}
		present, err := attribute(value.Missing.Key, "da.value IS NOT NULL")
		return "NOT " + present, err
	case *documents.DocumentFilter_StringMatch_:
		if value.StringMatch == nil {
			return "", status.Error(codes.InvalidArgument, "string_match filter is required")
		}
		match := value.StringMatch
		condition := "kind = 's' AND "
		if match.Prefix {
			if match.CaseSensitive {
				condition += "substr(value, 1, length(?)) = ?"
				return attribute(match.Key, condition, match.Value, match.Value)
			}
			searchValue := attrkey.SearchKey(match.Value)
			condition += "substr(attribute_search_key(value), 1, length(?)) = ?"
			return attribute(match.Key, condition, searchValue, searchValue)
		} else if match.CaseSensitive {
			condition += "instr(value, ?) > 0"
			return attribute(match.Key, condition, match.Value)
		}
		condition += "instr(attribute_search_key(value), ?) > 0"
		return attribute(match.Key, condition, attrkey.SearchKey(match.Value))
	case *documents.DocumentFilter_UrlMatch:
		if value.UrlMatch == nil {
			return "", status.Error(codes.InvalidArgument, "url_match filter is required")
		}
		match := value.UrlMatch
		account, path, err := blob.IRI(match.Url).SpacePath()
		if err != nil {
			return "", status.Errorf(codes.InvalidArgument, "invalid URL: %v", err)
		}
		canonical, err := blob.NewIRI(account, path)
		if err != nil || canonical.String() != match.Url {
			return "", status.Error(codes.InvalidArgument, "URL must be a canonical hm:// document URL")
		}
		args.Append(match.Url)
		if !match.Prefix {
			return "r.iri = ?", nil
		}
		args.Append(match.Url, match.Url)
		return "(r.iri = ? OR substr(r.iri, 1, length(?) + 1) = ? || '/')", nil
	case *documents.DocumentFilter_SpaceMatch_:
		if value.SpaceMatch == nil {
			return "", status.Error(codes.InvalidArgument, "space_match filter is required")
		}
		space, err := core.DecodePrincipal(value.SpaceMatch.Space)
		if err != nil {
			return "", status.Errorf(codes.InvalidArgument, "invalid space: %v", err)
		}
		args.Append([]byte(space))
		return "r.owner = (SELECT id FROM public_keys WHERE principal = ?)", nil
	case *documents.DocumentFilter_PathMatch_:
		if value.PathMatch == nil {
			return "", status.Error(codes.InvalidArgument, "path_match filter is required")
		}
		match := value.PathMatch
		if match.Path != "" && (!strings.HasPrefix(match.Path, "/") || strings.HasSuffix(match.Path, "/")) {
			return "", status.Error(codes.InvalidArgument, "path must be empty or start with a slash and not end with one")
		}
		if match.Prefix && match.Path == "" {
			return "1", nil
		}
		const pathSQL = "(CASE WHEN instr(substr(r.iri, 6), '/') = 0 THEN '' ELSE substr(r.iri, 5 + instr(substr(r.iri, 6), '/')) END)"
		args.Append(match.Path)
		if !match.Prefix {
			return pathSQL + " = ?", nil
		}
		args.Append(match.Path, match.Path)
		return "(" + pathSQL + " = ? OR substr(" + pathSQL + ", 1, length(?) + 1) = ? || '/')", nil
	case *documents.DocumentFilter_Comparison_:
		if value.Comparison == nil || value.Comparison.Value == nil {
			return "", status.Error(codes.InvalidArgument, "comparison requires a value")
		}
		comparison := value.Comparison
		operator := map[documents.DocumentFilter_Comparison_Operator]string{
			documents.DocumentFilter_Comparison_EQUAL:                 "=",
			documents.DocumentFilter_Comparison_NOT_EQUAL:             "!=",
			documents.DocumentFilter_Comparison_LESS_THAN:             "<",
			documents.DocumentFilter_Comparison_LESS_THAN_OR_EQUAL:    "<=",
			documents.DocumentFilter_Comparison_GREATER_THAN:          ">",
			documents.DocumentFilter_Comparison_GREATER_THAN_OR_EQUAL: ">=",
		}[comparison.Operator]
		if operator == "" {
			return "", status.Error(codes.InvalidArgument, "comparison operator is required")
		}
		var kind string
		var operand any
		switch attr := comparison.Value.Value.(type) {
		case *documents.AttributeValue_NullValue:
			kind = "n"
		case *documents.AttributeValue_StringValue:
			kind, operand = "s", attr.StringValue
		case *documents.AttributeValue_IntValue:
			kind, operand = "i", attr.IntValue
		case *documents.AttributeValue_BoolValue:
			kind, operand = "b", attr.BoolValue
		default:
			return "", status.Error(codes.InvalidArgument, "comparison value is required")
		}
		if kind == "n" {
			if comparison.Operator != documents.DocumentFilter_Comparison_EQUAL && comparison.Operator != documents.DocumentFilter_Comparison_NOT_EQUAL {
				return "", status.Error(codes.InvalidArgument, "null only supports equality comparisons")
			}
			condition := "kind = 'n'"
			if comparison.Operator == documents.DocumentFilter_Comparison_NOT_EQUAL {
				condition = "kind != 'n' AND value IS NOT NULL"
			}
			return attribute(comparison.Key, condition)
		}
		if kind == "b" && comparison.Operator != documents.DocumentFilter_Comparison_EQUAL && comparison.Operator != documents.DocumentFilter_Comparison_NOT_EQUAL {
			return "", status.Error(codes.InvalidArgument, "boolean only supports equality comparisons")
		}
		return attribute(comparison.Key, "kind = ? AND value "+operator+" ?", kind, operand)
	case *documents.DocumentFilter_AuthorMatch_:
		if value.AuthorMatch == nil {
			return "", status.Error(codes.InvalidArgument, "author_match filter is required")
		}
		author, err := core.DecodePrincipal(value.AuthorMatch.Author)
		if err != nil {
			return "", status.Errorf(codes.InvalidArgument, "invalid author: %v", err)
		}
		args.Append([]byte(author))
		// dg.authors is the JSON array of public key IDs that contributed to the current generation,
		// so a co-author matches as well as whoever created the document.
		return "EXISTS (SELECT 1 FROM json_each(dg.authors) WHERE json_each.value = (SELECT id FROM public_keys WHERE principal = ?))", nil
	case *documents.DocumentFilter_TimeRange_:
		if value.TimeRange == nil {
			return "", status.Error(codes.InvalidArgument, "time_range filter is required")
		}
		span := value.TimeRange
		column := map[documents.DocumentFilter_TimeRange_Field]string{
			documents.DocumentFilter_TimeRange_CREATE_TIME: "dg.genesis_change_time",
			documents.DocumentFilter_TimeRange_UPDATE_TIME: "dg.last_change_time",
		}[span.Field]
		if column == "" {
			return "", status.Error(codes.InvalidArgument, "time_range field is required")
		}
		for _, bound := range []*timestamppb.Timestamp{span.Start, span.End} {
			if bound != nil {
				if err := bound.CheckValid(); err != nil {
					return "", status.Errorf(codes.InvalidArgument, "invalid time_range bound: %v", err)
				}
			}
		}
		if span.Start != nil && span.End != nil && span.Start.AsTime().After(span.End.AsTime()) {
			return "", status.Error(codes.InvalidArgument, "time_range start must not be after end")
		}
		// Both columns hold Unix milliseconds, the same values reported as create_time and update_time.
		// Ceiling both bounds preserves >= start and < end on millisecond timestamps.
		// Adding just under a millisecond before UnixMilli leaves aligned bounds unchanged.
		conditions := make([]string, 0, 2)
		if span.Start != nil {
			conditions = append(conditions, column+" >= ?")
			args.Append(span.Start.AsTime().Add(time.Millisecond - time.Nanosecond).UnixMilli())
		}
		if span.End != nil {
			conditions = append(conditions, column+" < ?")
			args.Append(span.End.AsTime().Add(time.Millisecond - time.Nanosecond).UnixMilli())
		}
		if len(conditions) == 0 {
			return "1", nil
		}
		return strings.Join(conditions, " AND "), nil
	default:
		return "", status.Error(codes.InvalidArgument, "content filter is required")
	}
}

// documentNameSortSQL sorts by the document's "name" attribute, matching the
// ListDirectory NAME ordering.
const documentNameSortSQL = "COALESCE((SELECT value FROM document_attributes da WHERE da.resource = dg.resource AND da.key = (SELECT id FROM document_attribute_keys WHERE key = 'name') AND da.kind = 's'), '')"

func documentSortSQL(sort []*documents.DocumentSort, args *colx.Slice[any]) (string, error) {
	if len(sort) == 0 {
		return "r.iri ASC", nil
	}
	if len(sort) > maxQueryDocumentSorts {
		return "", status.Errorf(codes.InvalidArgument, "at most %d sort attributes are supported", maxQueryDocumentSorts)
	}
	parts := make([]string, 0, len(sort)+1)
	for _, item := range sort {
		if item == nil {
			return "", status.Error(codes.InvalidArgument, "sort attribute is required")
		}
		expr, err := documentSortExprSQL(item, args)
		if err != nil {
			return "", err
		}
		direction := "ASC"
		if item.Descending {
			direction = "DESC"
		}
		parts = append(parts, expr+" "+direction)
	}
	return strings.Join(append(parts, "r.iri ASC"), ", "), nil
}

// documentSortExprSQL returns the SQL expression a single DocumentSort orders
// by. Built-in fields take precedence over the user-defined attribute key.
func documentSortExprSQL(item *documents.DocumentSort, args *colx.Slice[any]) (string, error) {
	switch item.Attribute {
	case documents.BuiltinSortAttribute_BUILTIN_SORT_ATTRIBUTE_UNSPECIFIED:
		if item.Key == "" {
			return "", status.Error(codes.InvalidArgument, "sort attribute key is required")
		}
		args.Append(item.Key)
		return "(SELECT value FROM document_attributes da WHERE da.resource = dg.resource AND da.key = (SELECT id FROM document_attribute_keys WHERE key = ?))", nil
	case documents.BuiltinSortAttribute_BUILTIN_SORT_ATTRIBUTE_NAME:
		return documentNameSortSQL, nil
	case documents.BuiltinSortAttribute_BUILTIN_SORT_ATTRIBUTE_PATH:
		return "r.iri", nil
	case documents.BuiltinSortAttribute_BUILTIN_SORT_ATTRIBUTE_CREATE_TIME:
		return "dg.genesis_change_time", nil
	case documents.BuiltinSortAttribute_BUILTIN_SORT_ATTRIBUTE_UPDATE_TIME:
		return "dg.last_change_time", nil
	case documents.BuiltinSortAttribute_BUILTIN_SORT_ATTRIBUTE_ACTIVITY_TIME:
		return "activity_time", nil
	case documents.BuiltinSortAttribute_BUILTIN_SORT_ATTRIBUTE_COMMENT_COUNT:
		return "comment_count", nil
	default:
		return "", status.Errorf(codes.InvalidArgument, "unsupported sort attribute %v", item.Attribute)
	}
}

// emitTelemetry records a single checkpoint for the given hm:// URL.
// No-op when telemetry is disabled or the key is empty.
func (srv *Server) emitTelemetry(key, stage string) {
	if srv.telemetry == nil || key == "" {
		return
	}
	srv.telemetry.RecordCheckpoint(key, stage, time.Time{})
}

// documentTelemetryKey builds the canonical hm:// URL with a version pin for
// a GetDocument call. Returns "" when we don't have enough info to key.
func documentTelemetryKey(account, path, version string) string {
	if account == "" {
		return ""
	}
	base := "hm://" + account
	if path != "" {
		if !strings.HasPrefix(path, "/") {
			base += "/"
		}
		base += path
	}
	if version != "" {
		base += "?v=" + version
	}
	return base
}

// accountTelemetryKey is the canonical key for a GetAccount call.
func accountTelemetryKey(uid string) string {
	if uid == "" {
		return ""
	}
	return "hm://" + uid
}

// RegisterServer registers the server with the gRPC server.
func (srv *Server) RegisterServer(rpc grpc.ServiceRegistrar) {
	documents.RegisterDocumentsServer(rpc, srv)
	documents.RegisterAccessControlServer(rpc, srv)
	documents.RegisterCommentsServer(rpc, srv)
	documents.RegisterResourcesServer(rpc, srv)
}

// GetDocument implements Documents API v3.
func (srv *Server) GetDocument(ctx context.Context, in *documents.GetDocumentRequest) (*documents.Document, error) {
	{
		if in.Account == "" {
			return nil, errutil.MissingArgument("account")
		}
	}

	key := documentTelemetryKey(in.Account, in.Path, in.Version)
	srv.emitTelemetry(key, telemetry.StageGetDocumentRequestReceived)
	defer srv.emitTelemetry(key, telemetry.StageGetDocumentResponseSent)

	ns, err := core.DecodePrincipal(in.Account)
	if err != nil {
		return nil, err
	}

	heads, err := docmodel.Version(in.Version).Parse()
	if err != nil {
		return nil, err
	}

	iri, err := makeIRI(ns, in.Path)
	if err != nil {
		return nil, err
	}

	// Try to answer from the hydration cache before doing any real work.
	cached, ok, err := srv.cachedDocument(ctx, iri, ns, in.Path, heads)
	if err != nil {
		return nil, err
	}
	if ok {
		return cached, nil
	}

	doc, err := srv.loadDocument(ctx, ns, in.Path, heads, false)
	if err != nil {
		return nil, srv.redirectOrError(ctx, iri, heads, err)
	}

	if doc.Closed() {
		if err := srv.denyPrivateDocument(ctx, ns, in.Path); err != nil {
			return nil, err
		}
	}

	return srv.hydrated.get(ctx, string(iri), doc)
}

// redirectOrError turns the not-found a version-pinned load reports at a redirect path into the
// redirect error the unpinned load would have reported.
//
// A path holding a redirect Ref has no change DAG of its own, so replaying an explicit version
// there finds nothing: the version-pinned load never consults the redirect, and a link like
// hm://republish-site/doc?v=<target version> (which is exactly what the web page for a republish
// advertises, and what a version-pinned embed of it stores) resolved as not-found while the
// unpinned link resolved as a redirect. Reporting the redirect lets clients follow it, carrying
// the version to the target it belongs to. Every other error, and every unpinned load, is left
// untouched.
func (srv *Server) redirectOrError(ctx context.Context, iri blob.IRI, heads []cid.Cid, err error) error {
	if len(heads) == 0 || status.Code(err) != codes.NotFound {
		return err
	}

	if _, rerr := srv.idx.ResolveLatest(ctx, iri); rerr != nil && redirectDetails(rerr) != nil {
		return rerr
	}

	return err
}

// cachedDocument tries to answer a document read straight from the hydration
// cache, without replaying the document's change log.
//
// The cache is keyed by the document's content-addressed version. For the
// current version (no heads) that version is one indexed read away. For an
// explicit version the request itself carries it, and those requests are most
// of the read load: embeds, citations and links all pin a version. In both
// cases replaying every change only to look up a key we already had is what the
// production profiles showed as ~20% of all daemon CPU.
//
// Access is decided here on every call, from the index, and never from the
// cached document: visibility is a per-generation attribute, so it is read from
// the generation the full load would have replayed. ResolveLatest and
// ResolveVersion share that selection with IterChanges.
//
// A miss is always safe: the caller falls through to the full load. A hit can't
// be stale either, because the resolution reads the very document_generations
// row that IterChanges derives its replay set from -- if that row were behind,
// the full load would compute the same version anyway.
func (srv *Server) cachedDocument(ctx context.Context, iri blob.IRI, ns core.Principal, path string, heads []cid.Cid) (*documents.Document, bool, error) {
	var (
		state blob.DocumentState
		err   error
	)
	if len(heads) == 0 {
		state, err = srv.idx.ResolveLatest(ctx, iri)
	} else {
		state, err = srv.idx.ResolveVersion(ctx, iri, heads)
	}
	if err != nil {
		// Any failure here just means no shortcut. We deliberately swallow it
		// and fall through so the regular load stays responsible for every
		// error message, redirect detail and tombstone.
		return nil, false, nil //nolint:nilerr // Intentional: fall back to the slow path.
	}

	if state.Closed {
		if err := srv.denyPrivateDocument(ctx, ns, path); err != nil {
			return nil, false, err
		}
	}

	cached, ok := srv.hydrated.peek(hydrateCacheKey(string(iri), docmodel.NewVersion(state.Heads...).String()))

	return cached, ok, nil
}

// GetDocumentInfo implements Documents API v3.
func (srv *Server) GetDocumentInfo(ctx context.Context, in *documents.GetDocumentInfoRequest) (*documents.DocumentInfo, error) {
	ns, err := core.DecodePrincipal(in.Account)
	if err != nil {
		return nil, err
	}

	info, err := sqlitex.Read(ctx, srv.db, func(conn *sqlite.Conn) (*documents.DocumentInfo, error) {
		lookup := blob.NewLookupCache(conn)
		iri, err := blob.NewIRI(ns, in.Path)
		if err != nil {
			return nil, err
		}
		return getDocumentOrMoveInfo(conn, lookup, iri)
	})
	if err != nil {
		return nil, err
	}

	closed, err := sqlitex.QueryOnePool[int](ctx, srv.db, qDocumentInfoClosed(), info.Account, info.Path)
	if err != nil {
		return nil, err
	}

	if closed == 1 {
		if err := srv.denyPrivateDocument(ctx, ns, in.Path); err != nil {
			return nil, err
		}
	}

	return info, nil
}

// BatchGetDocumentInfo implements Documents API v3.
func (srv *Server) BatchGetDocumentInfo(ctx context.Context, in *documents.BatchGetDocumentInfoRequest) (*documents.BatchGetDocumentInfoResponse, error) {
	if len(in.Requests) == 0 {
		return &documents.BatchGetDocumentInfoResponse{}, nil
	}

	visited := make(map[blob.IRI]struct{}, len(in.Requests))
	iris := make([]blob.IRI, len(in.Requests))
	{
		for i, req := range in.Requests {
			if req == nil {
				return nil, status.Errorf(codes.InvalidArgument, "missing document info request at index %d", i)
			}

			ns, err := core.DecodePrincipal(req.Account)
			if err != nil {
				return nil, status.Errorf(codes.InvalidArgument, "failed to decode account %s: %v", req.Account, err)
			}

			iri, err := blob.NewIRI(ns, req.Path)
			if err != nil {
				return nil, status.Errorf(codes.InvalidArgument, "failed to create IRI for account %s and path %s: %v", req.Account, req.Path, err)
			}
			if _, ok := visited[iri]; ok {
				return nil, status.Errorf(codes.InvalidArgument, "duplicate request for account %s and path %s", req.Account, req.Path)
			}
			visited[iri] = struct{}{}
			iris[i] = iri
		}
	}

	out := &documents.BatchGetDocumentInfoResponse{
		Documents: make([]*documents.DocumentInfo, 0, len(in.Requests)),
	}
	if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		lookup := blob.NewLookupCache(conn)
		for i, iri := range iris {
			info, err := getDocumentOrMoveInfo(conn, lookup, iri)
			if err != nil {
				if in.SkipUnavailable && status.Code(err) == codes.NotFound {
					deleted, err := isPlainDeletedDocument(conn, iri)
					if err != nil {
						return err
					}

					if deleted {
						out.Tombstones = append(out.Tombstones, in.Requests[i])
					}

					continue
				}

				return fmt.Errorf("failed to get document info for %s: %w", iri, err)
			}

			closed, err := sqlitex.QueryOne[int](conn, qDocumentInfoClosed(), info.Account, info.Path)
			if err != nil {
				return err
			}

			if closed == 1 {
				acc, _, err := iri.SpacePath()
				if err != nil {
					return err
				}

				if err := srv.denyPrivateDocumentConn(ctx, conn, acc); err != nil {
					if in.SkipUnavailable && status.Code(err) == codes.PermissionDenied {
						continue
					}

					return err
				}
			}
			out.Documents = append(out.Documents, info)
		}
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

// PrepareChange prepares unsigned Change and Ref blobs for client-side signing.
func (srv *Server) PrepareChange(ctx context.Context, in *documents.PrepareChangeRequest) (*documents.PrepareChangeResponse, error) {
	doc, err := srv.handleDocumentChangeRequest(ctx, documentChangeParams{
		Account:     in.Account,
		Path:        in.Path,
		BaseVersion: in.BaseVersion,
		Changes:     in.Changes,
		Capability:  in.Capability,
		Visibility:  in.Visibility,
	})
	if err != nil {
		return nil, err
	}

	// Use NopSigner to create the Change without actually signing it.
	// The client will sign it themselves.
	change, err := doc.SignChange(blob.NewNopSigner(nil), blob.WithMessage(in.Message))
	if err != nil {
		return nil, err
	}

	return &documents.PrepareChangeResponse{
		UnsignedChange: change.Data,
	}, nil
}

// privateCreationEnabledForTests re-enables private document creation process-wide. Only tests
// set it (via EnablePrivateDocumentCreationForTests): production keeps refusing new private
// documents, while the private-document access-control and sync tests can still create the
// private documents they exercise.
var privateCreationEnabledForTests atomic.Bool

// EnablePrivateDocumentCreationForTests lifts the private document creation gate for the rest of
// the process. It exists for end-to-end tests in other packages; never call it from production code.
func EnablePrivateDocumentCreationForTests() {
	privateCreationEnabledForTests.Store(true)
}

// documentChangeParams holds the common parameters for PrepareChange.
type documentChangeParams struct {
	Account                     string
	Path                        string
	BaseVersion                 string
	Changes                     []*documents.DocumentChange
	Capability                  string
	Visibility                  documents.ResourceVisibility
	allowPrivateCreationForTest bool
}

// redirectDetails extracts the redirect target from the FailedPrecondition error the index reports
// for a path holding a redirect Ref. It returns nil for every other error, including the tombstone
// that carries no redirect.
func redirectDetails(err error) *documents.RedirectErrorDetails {
	st, ok := status.FromError(err)
	if !ok {
		return nil
	}

	for _, d := range st.Details() {
		if rd, ok := d.(*documents.RedirectErrorDetails); ok {
			return rd
		}
	}

	return nil
}

// loadDocumentForChange loads the document that a change must build on, following redirect Refs.
//
// A path holding a redirect Ref (a republished or moved document) has no change DAG of its own, so
// editing it is a takeover: the Change has to build on the redirect target's DAG, and the fresh-
// generation Version Ref published at this path then supersedes the redirect. Without this,
// PrepareChange mints a brand-new genesis, the client signs its Ref against the target's genesis,
// and indexing rejects the Ref with a genesis mismatch (crossLinkRefMaybe in blob/blob_ref.go).
//
// The returned document keeps the requested path as its identity, because that is where the Ref
// belongs. Only the change history comes from the target. Redirects are resolved through
// Index.ResolveLatest, which reports republish and move redirects through the same error, so both
// kinds are taken over the same way, and which costs one indexed row read per hop.
//
// The chain is bounded by maxRedirectHops, the limit the readers use, so the daemon never accepts a
// takeover that every client would then fail to resolve. (The 16 in the redirect_ancestors CTEs is a
// SQL recursion depth, not a reader limit.) Cycles are refused outright: minting an empty document
// instead would produce exactly the disagreeing genesis this resolution exists to prevent.
func (srv *Server) loadDocumentForChange(ctx context.Context, identity blob.IRI, heads []cid.Cid) (*docmodel.Document, error) {
	source := identity
	visited := map[blob.IRI]struct{}{identity: {}}

	// Generation of the redirect Ref being taken over, or -1 when this is an ordinary edit. The Ref
	// this change produces has to outrank it, or the publish succeeds and the path keeps redirecting.
	redirectGeneration := int64(-1)

	for hop := 0; ; hop++ {
		state, err := srv.idx.ResolveLatest(ctx, source)
		if err == nil {
			break // Found the source; authorize the loaded base below.
		}

		if status.Code(err) == codes.NotFound {
			break // Nothing indexed here: the change starts a new document.
		}

		redirect := redirectDetails(err)
		if redirect == nil {
			// A tombstone, with no redirect to follow. There is no history to build on, so the
			// change starts a new document at the requested path.
			source = identity
			break
		}

		if hop >= maxRedirectHops {
			return nil, status.Errorf(codes.FailedPrecondition, "cannot edit %s: its redirect chain is longer than %d hops", identity, maxRedirectHops)
		}

		targetNS, err := core.DecodePrincipal(redirect.TargetAccount)
		if err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "invalid redirect target account %q: %v", redirect.TargetAccount, err)
		}

		target, err := makeIRI(targetNS, redirect.TargetPath)
		if err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "invalid redirect target %s%s: %v", redirect.TargetAccount, redirect.TargetPath, err)
		}

		if _, seen := visited[target]; seen {
			return nil, status.Errorf(codes.FailedPrecondition, "cannot edit %s: its redirect chain is a cycle through %s", identity, target)
		}
		visited[target] = struct{}{}

		// Only the first hop matters for the generation: that is the redirect Ref sitting at the
		// path this change is written to.
		if redirectGeneration < 0 {
			redirectGeneration = state.Generation
		}

		source = target
	}

	doc, err := srv.loadDocumentFrom(ctx, identity, source, heads, true)
	if err != nil {
		return nil, err
	}

	// Preparation exposes the base's genesis and dependencies. Check the loaded generation's
	// visibility, just as GetDocument does, including pinned bases and redirect targets.
	if doc.Closed() {
		sourceNS, sourcePath, err := source.SpacePath()
		if err != nil {
			return nil, err
		}

		if err := srv.denyPrivateDocument(ctx, sourceNS, sourcePath); err != nil {
			return nil, err
		}
	}

	if redirectGeneration >= 0 {
		// Outrank the redirect this change takes over. Clients compute their own generation for the
		// Ref they sign; a server-signed publish (Document.Ref) has no other source for it, and
		// would otherwise inherit the target's generation, which says nothing about this path.
		doc.Generation = maybe.New(redirectGeneration + 1)
	}

	return doc, nil
}

// handleDocumentChangeRequest validates input, loads or creates the document, and applies the requested changes.
func (srv *Server) handleDocumentChangeRequest(ctx context.Context, in documentChangeParams) (*docmodel.Document, error) {
	ns, err := core.DecodePrincipal(in.Account)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to decode account %s: %v", in.Account, err)
	}

	iri, err := makeIRI(ns, in.Path)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to make IRI from account=%s and path=%s: %v", in.Account, in.Path, err)
	}

	{
		if in.Account == "" {
			return nil, errutil.MissingArgument("account")
		}

		if len(in.Changes) == 0 {
			return nil, status.Errorf(codes.InvalidArgument, "at least one change is required")
		}

		if in.Visibility == documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE {
			if in.Path == "" {
				return nil, status.Errorf(codes.InvalidArgument, "root documents cannot be private")
			}

			if strings.Count(in.Path, "/") != 1 {
				return nil, status.Errorf(codes.InvalidArgument, "private documents must have a simple path with only a leading slash (e.g., '/document-name'): got %s", in.Path)
			}
		}

	}

	heads, err := docmodel.Version(in.BaseVersion).Parse()
	if err != nil {
		return nil, err
	}

	// loadDocumentForChange decides on its own when a path has no usable history and the change
	// starts a new document. Errors it does return are refusals — an unresolvable redirect chain, a
	// private target — and must not be turned into a fresh document: minting one is exactly the
	// broken publish this resolution exists to prevent.
	doc, err := srv.loadDocumentForChange(ctx, iri, heads)
	if err != nil {
		return nil, err
	}

	if in.Visibility == documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE && doc.Visibility() != blob.VisibilityPrivate && !in.allowPrivateCreationForTest && !privateCreationEnabledForTests.Load() {
		return nil, status.Error(codes.FailedPrecondition, "private document creation is disabled")
	}

	if in.BaseVersion == "" {
		switch {
		case in.Path == "" && doc.NumChanges() == 1:
		case in.Path != "" && doc.NumChanges() == 0:
		default:
			return nil, status.Errorf(codes.FailedPrecondition, "document with this path already exists, `base_version` is required for updating existing documents")
		}
	}

	if err := applyChanges(doc, in.Changes); err != nil {
		return nil, err
	}

	return doc, nil
}

// ListDirectory implements Documents API v3.
func (srv *Server) ListDirectory(ctx context.Context, in *documents.ListDirectoryRequest) (out *documents.ListDirectoryResponse, err error) {
	{
		if in.Account == "" {
			return nil, errutil.MissingArgument("account")
		}

		if in.SortOptions == nil {
			in.SortOptions = &documents.SortOptions{
				Attribute:  documents.SortAttribute_ACTIVITY_TIME,
				Descending: true,
			}
		}
	}

	var cursor struct {
		ActivityTime int64  `json:"t,omitempty"` // Only used when filtering by activity time.
		NameOrPath   string `json:"n,omitempty"` // Only used when filtering by name or path.
	}

	switch {
	case in.PageToken == "" && in.SortOptions.Descending:
		cursor.ActivityTime = math.MaxInt64
		cursor.NameOrPath = "\uFFFF" // MaxString.
	case in.PageToken != "":
		if err := apiutil.DecodePageToken(in.PageToken, &cursor, nil); err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "%v", err)
		}
	}

	srv.clampPageSize("ListDirectory", &in.PageSize, defaultPageSize)

	var (
		query string
		args  colx.Slice[any]
	)
	{
		ns, err := core.DecodePrincipal(in.Account)
		if err != nil {
			return nil, err
		}

		baseIRI, err := blob.NewIRI(ns, in.DirectoryPath)
		if err != nil {
			return nil, err
		}

		qb := baseDocumentsQuery()

		if filterPrivate, err := srv.shouldFilterPrivate(ctx, ns, in.DirectoryPath); err != nil {
			return nil, err
		} else if filterPrivate {
			qb.Where(serverModeListVisibilityFilter)
		}

		qb.Where("(r.iri = ? OR (r.iri >= ? AND r.iri < ?))")
		args.Append(baseIRI, baseIRI+"/", baseIRI+"0")

		if !in.Recursive {
			qb.Where("r.iri NOT GLOB ?")
			args.Append(baseIRI + "/*/*")
		}

		var (
			order         string
			paginationCmp string
		)
		if in.SortOptions.Descending {
			order = "DESC"
			paginationCmp = "<"
		} else {
			order = "ASC"
			paginationCmp = ">"
		}

		var outerOrder string
		switch in.SortOptions.Attribute {
		case documents.SortAttribute_ACTIVITY_TIME:
			// Apply the cursor after selecting each resource's latest generation.
			// Filtering generations first can bring an older one back on a later page.
			qb.Having("activity_time " + paginationCmp + " ?")
			args.Append(cursor.ActivityTime)

			qb.OrderBy("activity_time " + order)
			outerOrder = "activity_time " + order
		case documents.SortAttribute_NAME:
			qb.Having("COALESCE((SELECT value FROM document_attributes da WHERE da.resource = dg.resource AND da.key = (SELECT id FROM document_attribute_keys WHERE key = 'name') AND da.kind = 's'), '') " + paginationCmp + " ?")
			args.Append(cursor.NameOrPath)
			qb.OrderBy("COALESCE((SELECT value FROM document_attributes da WHERE da.resource = dg.resource AND da.key = (SELECT id FROM document_attribute_keys WHERE key = 'name') AND da.kind = 's'), '') " + order)
			outerOrder = "COALESCE(json_extract(i.metadata, '$.name.v'), '') " + order
		case documents.SortAttribute_PATH:
			qb.Where("r.iri " + paginationCmp + " ?")
			args.Append(cursor.NameOrPath)

			qb.OrderBy("r.iri " + order)
			outerOrder = "i.iri " + order
		default:
			return nil, status.Errorf(codes.InvalidArgument, "unsupported sort attribute %v", in.SortOptions.Attribute)
		}

		args.Append(in.PageSize)
		query = wrapDocumentsQuery(qb, outerOrder)
	}

	out = &documents.ListDirectoryResponse{
		Documents: make([]*documents.DocumentInfo, 0, min(in.PageSize, maxPageAllocBuffer)),
	}

	conn, release, err := srv.db.ReadConn(ctx)
	if err != nil {
		return nil, err
	}
	defer release()
	defer sqlitex.Save(conn)(&err)

	lookup := blob.NewLookupCache(conn)

	var count int32
	rows, discard, check := sqlitex.Query(conn, query, args...).All()
	defer discard(&err)

	for row := range rows {
		if count == in.PageSize {
			out.NextPageToken = apiutil.EncodePageToken(cursor, nil)
			break
		}

		item, activityTime, err := listedDocumentInfoFromRow(conn, lookup, row)
		if err != nil {
			return nil, err
		}

		count++

		cursor.ActivityTime = activityTime
		cursor.NameOrPath = item.Metadata.Fields["name"].GetStringValue()

		out.Documents = append(out.Documents, item)
	}
	if err := check(); err != nil {
		return nil, err
	}

	return out, nil
}

// ListAccounts implements Documents API v3.
func (srv *Server) ListAccounts(ctx context.Context, in *documents.ListAccountsRequest) (out *documents.ListAccountsResponse, err error) {
	var cursor = struct {
		ID           string `json:"i"`
		ActivityTime int64  `json:"t"`
	}{
		ID:           "\uFFFF", // MaxString.
		ActivityTime: math.MaxInt64,
	}

	if in.PageToken != "" {
		if err := apiutil.DecodePageToken(in.PageToken, &cursor, nil); err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "%v", err)
		}
	}

	if in.PageSize <= 0 {
		in.PageSize = defaultPageSize
	}

	if in.SortOptions == nil {
		in.SortOptions = &documents.SortOptions{
			Attribute:  documents.SortAttribute_ACTIVITY_TIME,
			Descending: true,
		}
	}

	out = &documents.ListAccountsResponse{
		Accounts: make([]*documents.Account, 0, min(in.PageSize, maxPageAllocBuffer)),
	}

	var (
		query string
		args  colx.Slice[any]
	)
	{
		qb := srv.baseAccountQuery().
			Limit("? + 1")

		var (
			order         string
			paginationCmp string
		)
		if in.SortOptions.Descending {
			order = "DESC"
			paginationCmp = "<"
		} else {
			order = "ASC"
			paginationCmp = ">"
		}

		switch in.SortOptions.Attribute {
		case documents.SortAttribute_ACTIVITY_TIME:
			qb.Where(
				"last_activity_time "+paginationCmp+" ?",
				"spaces.id "+paginationCmp+" ?",
			)
			args.Append(cursor.ActivityTime, cursor.ID)

			qb.OrderBy("last_activity_time " + order + ", spaces.id " + order)
		case documents.SortAttribute_NAME, documents.SortAttribute_PATH:
			qb.Where("spaces.id " + paginationCmp + " ?")
			args.Append(cursor.ID)

			qb.OrderBy("spaces.id " + order)
		default:
			return nil, status.Errorf(codes.InvalidArgument, "unsupported sort attribute %v", in.SortOptions.Attribute)
		}

		args.Append(in.PageSize)
		query = qb.String()
	}

	conn, release, err := srv.db.ReadConn(ctx)
	if err != nil {
		return nil, err
	}
	defer release()

	defer sqlitex.Save(conn)(&err)

	lookup := blob.NewLookupCache(conn)

	var iris []blob.IRI
	var count int32
	rows, discard, check := sqlitex.Query(conn, query, args...).All()
	defer discard(&err)
	for row := range rows {
		if count == in.PageSize {
			out.NextPageToken = apiutil.EncodePageToken(cursor, nil)
			break
		}
		count++

		item, err := srv.accountFromRow(ctx, conn, row, lookup)
		if err != nil {
			return nil, err
		}

		out.Accounts = append(out.Accounts, item.Proto)
		if !item.profileOnly {
			iris = append(iris, blob.IRI("hm://"+item.SpaceID))
		}

		cursor.ActivityTime = item.LastActivityTime
		cursor.ID = item.SpaceID
	}
	if err := check(); err != nil {
		return nil, err
	}

	// Every account's home document, in one query rather than one per account.
	{
		infos, err := getRootDocumentInfos(conn, lookup, iris)
		if err != nil {
			return nil, fmt.Errorf("failed to load home document info: %w", err)
		}

		// Accounts with no home document simply aren't in the map, which leaves
		// HomeDocumentInfo nil — the same result the per-account lookup produced
		// when it returned NotFound.
		for _, acc := range out.Accounts {
			acc.HomeDocumentInfo = infos[blob.IRI("hm://"+acc.Id)]
		}
	}

	return out, nil
}

// getRootDocumentInfos loads the document info for a set of root (home) document IRIs
// using a single query.
//
// ListAccounts used to call [getDocumentInfo] once per account. That is a full
// single-document query — at the time, a recursive redirect walk and a comment
// aggregation as well as the children_count subquery — re-run N times on one
// connection. Measured against a real
// database it cost 513ms for 321 accounts (mean 1.6ms, p95 4.5ms, slowest 8.8ms) on top
// of a 10ms main query, and it grows linearly with the account count: ~1.6s at 1000
// accounts and ~4.8s at 3000, which is where the desktop app starts reporting the call
// as hung.
//
// One query over the whole set fixes that, and it also makes the home document info
// consistent with what ListRootDocuments reports for the same documents, since both
// derive it the same way.
func getRootDocumentInfos(conn *sqlite.Conn, lookup *blob.LookupCache, iris []blob.IRI) (out map[blob.IRI]*documents.DocumentInfo, err error) {
	if len(iris) == 0 {
		return nil, nil
	}

	qb := baseDocumentsQuery()
	qb.Where("r.iri IN (" + strings.TrimSuffix(strings.Repeat("?,", len(iris)), ",") + ")")

	args := make([]any, 0, len(iris)+1)
	for _, iri := range iris {
		args = append(args, iri)
	}
	// Page size must be the last binding parameter (see baseDocumentsQuery). Each IRI
	// matches at most one row, so the requested set size is the bound.
	args = append(args, len(iris))

	out = make(map[blob.IRI]*documents.DocumentInfo, len(iris))
	rows, discard, check := sqlitex.Query(conn, wrapDocumentsQuery(qb, ""), args...).All()
	defer discard(&err)
	for row := range rows {
		info, _, err := listedDocumentInfoFromRow(conn, lookup, row)
		if err != nil {
			return nil, err
		}
		out[blob.IRI("hm://"+info.Account)] = info
	}
	if err := check(); err != nil {
		return nil, err
	}

	return out, nil
}

// GetAccount implements Documents API v3.
func (srv *Server) GetAccount(ctx context.Context, in *documents.GetAccountRequest) (*documents.Account, error) {
	{
		if in.Id == "" {
			return nil, errutil.MissingArgument("account")
		}
	}

	key := accountTelemetryKey(in.Id)
	srv.emitTelemetry(key, telemetry.StageGetAccountRequestReceived)
	defer srv.emitTelemetry(key, telemetry.StageGetAccountResponseSent)

	return sqlitex.Read(ctx, srv.db, func(conn *sqlite.Conn) (*documents.Account, error) {
		lookup := blob.NewLookupCache(conn)
		return srv.getAccountByID(ctx, conn, lookup, in.Id)
	})
}

// BatchGetAccounts implements Documents API v3.
func (srv *Server) BatchGetAccounts(ctx context.Context, in *documents.BatchGetAccountsRequest) (out *documents.BatchGetAccountsResponse, err error) {
	{
		if len(in.Ids) == 0 {
			return &documents.BatchGetAccountsResponse{}, nil
		}
	}

	out = &documents.BatchGetAccountsResponse{
		Accounts: make(map[string]*documents.Account, len(in.Ids)),
	}

	conn, release, err := srv.db.ReadConn(ctx)
	if err != nil {
		return nil, err
	}
	defer release()

	defer sqlitex.Save(conn)(&err)

	lookup := blob.NewLookupCache(conn)

	slices.Sort(in.Ids)
	in.Ids = slices.Compact(in.Ids)

	for _, id := range in.Ids {
		acc, err := srv.getAccountByID(ctx, conn, lookup, id)
		if err != nil {
			if out.Errors == nil {
				out.Errors = make(map[string][]byte, len(in.Ids))
			}

			sterr, ok := status.FromError(err)
			if !ok {
				sterr = status.New(codes.Internal, err.Error())
			}

			data, err := proto.Marshal(sterr.Proto())
			if err != nil {
				return nil, err
			}

			out.Errors[id] = data
		}

		out.Accounts[id] = acc
	}

	return out, nil
}

type dbAccount struct {
	Proto       *documents.Account
	profileOnly bool

	// Data for pagination.
	SpaceID          string
	LastActivityTime int64
}

func (srv *Server) baseAccountQuery() *dqb.SelectQuery {
	return dqb.
		Select(
			"spaces.id",
			"spaces.last_comment",
			"spaces.last_comment_time",
			"spaces.comment_count",
			"spaces.last_change_time",
			"MAX(last_comment_time, last_change_time) AS last_activity_time",
			"subs.id IS NOT NULL AS is_subscribed",
			"(SELECT 1 FROM unread_resources WHERE iri >= 'hm://' || spaces.id AND iri < 'hm://' || spaces.id || X'FFFF') AS is_unread",
			"(SELECT COALESCE(json_group_object(dak.key, json_object('key', dak.key, 'v', da.value, 't', da.timestamp, 'o', da.operation, 'a', da.actor, 'k', da.kind)), '{}') FROM document_attributes da JOIN document_attribute_keys dak ON dak.id = da.key WHERE da.resource = (SELECT resources.id FROM resources WHERE iri = 'hm://' || spaces.id)) AS metadata",
			// Only the account's own key can set its profile, so we read its newest Profile signed by that key.
			// Profiles signed by agent keys for the account are still indexed, but are ignored.
			// The index is pinned: left alone, SQLite reads structural_blobs_by_type to get the Profiles
			// already ordered by time, and so walks the Profiles of every account for each account listed.
			`(
	SELECT json_object(
		'id', sb.id,
		'ts', sb.ts,
		'profile', json(sb.extra_attrs)
	)
	FROM resources r
	CROSS JOIN structural_blobs sb INDEXED BY structural_blobs_by_resource ON sb.resource = r.id AND sb.type = 'Profile'
	WHERE r.iri = 'hm://' || spaces.id
	AND sb.author = r.owner
	AND sb.extra_attrs IS NOT NULL
	ORDER BY sb.ts DESC, sb.id DESC
	LIMIT 1
) AS profile`,
			"spaces.private",
			blob.SiteURLSQL,
		).
		From("spaces").
		LeftJoin("(SELECT DISTINCT substr(iri, 6, 48) AS id FROM subscriptions) subs", "spaces.id = subs.id")
}

func (srv *Server) getAccountByID(ctx context.Context, conn *sqlite.Conn, lookup *blob.LookupCache, id string) (out *documents.Account, err error) {
	acc, err := core.DecodePrincipal(id)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to decode account %s: %v", id, err)
	}

	qb := srv.baseAccountQuery()
	qb = qb.Where("spaces.id = ?")

	rows, discard, check := sqlitex.Query(conn, qb.String(), id).All()
	defer discard(&err)
	for row := range rows {
		item, err := srv.accountFromRow(ctx, conn, row, lookup)
		if err != nil {
			return nil, err
		}
		out = item.Proto
		if item.profileOnly {
			return out, nil
		}
		break
	}
	if err := check(); err != nil {
		return nil, err
	}

	if out == nil {
		return nil, status.Errorf(codes.NotFound, "account %s is not found", id)
	}

	iri, err := blob.NewIRI(acc, "")
	if err != nil {
		return nil, err
	}

	info, err := getDocumentInfo(conn, lookup, iri)
	if err != nil {
		// If the error is not found we handle it gracefully,
		// and simply won't set the home document info.
		if status.Code(err) != codes.NotFound {
			return nil, err
		}
	} else {
		out.HomeDocumentInfo = info
	}

	return out, nil
}

func (srv *Server) accountFromRow(ctx context.Context, conn *sqlite.Conn, row *sqlite.Stmt, lookup *blob.LookupCache) (*dbAccount, error) {
	seq := sqlite.NewIncrementor(0)
	var (
		spaceID          = row.ColumnText(seq())
		lastCommentID    = row.ColumnInt64(seq())
		lastCommentTime  = row.ColumnInt64(seq())
		commentCount     = row.ColumnInt64(seq())
		lastChangeTime   = row.ColumnInt64(seq())
		lastActivityTime = row.ColumnInt64(seq())
		isSubscribed     = row.ColumnInt(seq()) != 0
		isUnread         = row.ColumnInt64(seq()) > 0
		metadataJSON     = row.ColumnBytesUnsafe(seq())
		profileRaw       = row.ColumnBytesUnsafe(seq())
		private          = row.ColumnInt(seq()) != 0
		siteURL          = row.ColumnText(seq())
	)

	// An invitee needs the public Profile and its site, not the private home
	// document or the space's comment activity.
	profileOnly := false
	if private && srv.cfg.ServerMode {
		space, err := core.DecodePrincipal(spaceID)
		if err != nil {
			return nil, err
		}
		allowed, err := srv.canReadPrivateConn(ctx, conn, space)
		if err != nil {
			return nil, err
		}
		profileOnly = !allowed
	}

	var attrs blob.DocIndexedAttrs
	if !profileOnly && len(metadataJSON) > 0 {
		if err := json.Unmarshal(metadataJSON, &attrs); err != nil {
			srv.log.Warn("Unmarshal error", zap.Any("metadataJSON", metadataJSON), zap.Error(err))
		}
	}

	// siteURL comes from blob.SiteURLSQL, which already falls back to the home
	// document's siteUrl where a space may, so that's the only one to report.
	metadata := attrs.PublicMap()
	delete(metadata, "siteUrl")
	if siteURL != "" {
		metadata["siteUrl"] = siteURL
	}

	var (
		latestCommentID   string
		latestCommentTime *timestamppb.Timestamp
	)
	if !profileOnly && lastCommentID != 0 {
		lc, err := lookup.CID(lastCommentID)
		if err != nil {
			return nil, fmt.Errorf("accountFromRow: %w", err)
		}

		rid, err := lookup.RecordID(lc)
		if err != nil {
			return nil, fmt.Errorf("accountFromRow: %w", err)
		}

		latestCommentID = rid.String()
		latestCommentTime = timestamppb.New(time.UnixMilli(lastCommentTime))
	}

	metastruct, err := structpb.NewStruct(metadata)
	if err != nil {
		return nil, fmt.Errorf("failed to collect struct metadata: %w", err)
	}

	item := &documents.Account{
		Id:        spaceID,
		IsPrivate: private,
		Metadata:  metastruct,
		ActivitySummary: &documents.ActivitySummary{
			CommentCount:      int32(commentCount), //nolint:gosec
			LatestCommentId:   latestCommentID,
			LatestCommentTime: latestCommentTime,
			LatestChangeTime:  timestamppb.New(time.UnixMilli(lastChangeTime)),
			IsUnread:          isUnread,
		},
		IsSubscribed: isSubscribed,
	}

	if profileOnly {
		item.ActivitySummary = nil
	}
	if len(profileRaw) > 0 {
		var p dbProfile

		if err := json.Unmarshal(profileRaw, &p); err != nil {
			return nil, fmt.Errorf("failed to unmarshal profile: %w", err)
		}

		// An alias profile redirects to another account and has no other fields.
		if p.Profile.Alias > 0 {
			alias, err := lookup.PublicKey(p.Profile.Alias)
			if err != nil {
				return nil, fmt.Errorf("failed to lookup alias: %w", err)
			}
			item.AliasAccount = alias.String()
		} else {
			c, err := lookup.CID(p.ID)
			if err != nil {
				return nil, fmt.Errorf("failed to lookup profile blob: %w", err)
			}

			item.Profile = &documents.Profile{
				Name:        p.Profile.Name,
				Icon:        p.Profile.Icon,
				Description: p.Profile.Description,
				UpdateTime:  timestamppb.New(time.UnixMilli(p.Ts)),
				Version:     c.String(),
			}
		}
	}

	return &dbAccount{
		Proto:            item,
		profileOnly:      profileOnly,
		SpaceID:          spaceID,
		LastActivityTime: lastActivityTime,
	}, nil
}

type dbProfile struct {
	ID      int64 `json:"id"`
	Ts      int64 `json:"ts"`
	Profile struct {
		Alias       int64  `json:"alias"`
		Name        string `json:"name"`
		Icon        string `json:"icon"`
		Description string `json:"description"`
	}
}

type profileJSON struct {
	Ts      int64          `json:"ts"`
	Profile map[string]any `json:"profile"`
}

// UpdateProfile implements Documents API v3.
func (srv *Server) UpdateProfile(ctx context.Context, in *documents.UpdateProfileRequest) (*documents.Account, error) {
	if err := validation.ValidateStruct(in,
		validation.Field(&in.Account, validation.Required),
		validation.Field(&in.Profile, validation.Required),
		validation.Field(&in.SigningKeyName, validation.Required),
	); err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "%v", err)
	}

	acc, err := core.DecodePrincipal(in.Account)
	if err != nil {
		return nil, err
	}

	kp, err := srv.keys.GetKey(ctx, in.SigningKeyName)
	if err != nil {
		return nil, err
	}

	// Readers ignore profiles that other keys sign for the account, so don't create them.
	if !kp.Principal().Equal(acc) {
		return nil, status.Errorf(codes.PermissionDenied, "only the account's own key can sign its profile: key '%s' is not account '%s'", kp.Principal(), acc)
	}

	sb, err := blob.NewProfile(kp, in.Profile.Name, blob.URI(in.Profile.Icon), in.Profile.Description, blob.ProfileSettings{}, cclock.New().MustNow())
	if err != nil {
		return nil, err
	}

	if err := srv.idx.PlaceLocal(ctx, sb); err != nil {
		return nil, fmt.Errorf("failed to save profile blob: %w", err)
	}

	out, err := srv.GetAccount(ctx, &documents.GetAccountRequest{
		Id: in.Account,
	})
	if err != nil {
		return nil, status.Errorf(codes.Internal, "can't load account after updating the profile: %v", err)
	}

	return out, nil
}

// ListRootDocuments implements Documents API v3.
func (srv *Server) ListRootDocuments(ctx context.Context, in *documents.ListRootDocumentsRequest) (out *documents.ListRootDocumentsResponse, err error) {
	var cursor = struct {
		IRI          string `json:"i"`
		ActivityTime int64  `json:"t"`
	}{
		IRI:          "\uFFFF", // MaxString.
		ActivityTime: math.MaxInt64,
	}

	if in.PageToken != "" {
		if err := apiutil.DecodePageToken(in.PageToken, &cursor, nil); err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "%v", err)
		}
	}

	if in.PageSize <= 0 {
		in.PageSize = 30
	}

	out = &documents.ListRootDocumentsResponse{
		Documents: make([]*documents.DocumentInfo, 0, min(in.PageSize, maxPageAllocBuffer)),
	}

	var (
		query string
		args  colx.Slice[any]
	)
	{
		qb := baseDocumentsQuery().OrderBy("activity_time DESC")

		qb.Where("r.iri GLOB 'hm://*'")
		qb.Where("r.iri NOT GLOB 'hm://*/*'")

		qb.Where("activity_time < ?", "r.iri < ?")
		args.Append(cursor.ActivityTime, cursor.IRI)

		srv.applyListVisibilityFilter(ctx, qb, &args)

		args.Append(in.PageSize)
		query = wrapDocumentsQuery(qb, "activity_time DESC")
	}

	conn, release, err := srv.db.ReadConn(ctx)
	if err != nil {
		return nil, err
	}
	defer release()
	defer sqlitex.Save(conn)(&err)

	lookup := blob.NewLookupCache(conn)

	var count int32
	rows, discard, check := sqlitex.Query(conn, query, args...).All()
	defer discard(&err)

	for row := range rows {
		if count == in.PageSize {
			out.NextPageToken = apiutil.EncodePageToken(cursor, nil)
			break
		}

		item, activityTime, err := listedDocumentInfoFromRow(conn, lookup, row)
		if err != nil {
			return nil, err
		}

		count++

		cursor.ActivityTime = activityTime
		cursor.IRI = "hm://" + item.Account + "/" + item.Path
		cursor.IRI = strings.TrimSuffix(cursor.IRI, "/")

		out.Documents = append(out.Documents, item)
	}

	if err := check(); err != nil {
		return nil, err
	}

	return out, nil
}

// ListDocuments implements Documents API v3.
func (srv *Server) ListDocuments(ctx context.Context, in *documents.ListDocumentsRequest) (out *documents.ListDocumentsResponse, err error) {
	var cursor = struct {
		IRI          string `json:"i"`
		ActivityTime int64  `json:"t"`
	}{
		IRI:          "\uFFFF", // MaxString.
		ActivityTime: math.MaxInt64,
	}

	if in.PageToken != "" {
		if err := apiutil.DecodePageToken(in.PageToken, &cursor, nil); err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "%v", err)
		}
	}

	if in.PageSize <= 0 {
		in.PageSize = defaultPageSize
	}

	out = &documents.ListDocumentsResponse{
		Documents: make([]*documents.DocumentInfo, 0, min(in.PageSize, maxPageAllocBuffer)),
	}

	var (
		query string
		args  colx.Slice[any]
	)
	{
		var (
			accountIRI    blob.IRI
			filterPrivate bool
		)
		if in.Account != "" {
			ns, err := core.DecodePrincipal(in.Account)
			if err != nil {
				return nil, fmt.Errorf("failed to decode account: %w", err)
			}

			filterPrivate, err = srv.shouldFilterPrivate(ctx, ns, "")
			if err != nil {
				return nil, err
			}

			accountIRI, err = blob.NewIRI(ns, "")
			if err != nil {
				return nil, err
			}
		}

		qb := baseDocumentsQuery().OrderBy("activity_time DESC")

		if in.Account == "" {
			qb.Where("r.iri GLOB 'hm://*'")
		} else {
			if filterPrivate {
				qb.Where(serverModeListVisibilityFilter)
			}

			qb.Where("(r.iri = ? OR (r.iri >= ? AND r.iri < ?))")
			args.Append(accountIRI, accountIRI+"/", accountIRI+"0")
		}

		qb.Where("activity_time < ?", "r.iri < ?")
		args.Append(cursor.ActivityTime, cursor.IRI)
		if in.Account == "" {
			srv.applyListVisibilityFilter(ctx, qb, &args)
		}

		args.Append(in.PageSize)
		query = wrapDocumentsQuery(qb, "activity_time DESC")
	}

	conn, release, err := srv.db.ReadConn(ctx)
	if err != nil {
		return nil, err
	}
	defer release()
	defer sqlitex.Save(conn)(&err)

	lookup := blob.NewLookupCache(conn)

	var count int32
	rows, discard, check := sqlitex.Query(conn, query, args...).All()
	defer discard(&err)
	for row := range rows {
		if count == in.PageSize {
			out.NextPageToken = apiutil.EncodePageToken(cursor, nil)
			break
		}

		item, activityTime, err := listedDocumentInfoFromRow(conn, lookup, row)
		if err != nil {
			return nil, err
		}

		count++

		cursor.ActivityTime = activityTime
		cursor.IRI = "hm://" + item.Account + "/" + item.Path
		cursor.IRI = strings.TrimSuffix(cursor.IRI, "/")

		out.Documents = append(out.Documents, item)
	}

	if err := check(); err != nil {
		return nil, err
	}

	return out, nil
}

func getDocumentInfo(conn *sqlite.Conn, lookup *blob.LookupCache, iri blob.IRI) (*documents.DocumentInfo, error) {
	info, err := getDocumentInfoRaw(conn, lookup, iri)
	if err != nil {
		return nil, err
	}

	if err := fillRepublishDisplayFields(conn, lookup, info); err != nil {
		return nil, err
	}
	return info, nil
}

// getDocumentInfoRaw loads the list row of a single document exactly as stored, without
// following a republish for its display fields. Use [getDocumentInfo] unless you are the code
// doing that following.
func getDocumentInfoRaw(conn *sqlite.Conn, lookup *blob.LookupCache, iri blob.IRI) (info *documents.DocumentInfo, err error) {
	q := wrapDocumentsQuery(baseDocumentsQuery().Where("r.iri = ?"), "")
	// 0 is the page size parameter.
	rows, discard, check := sqlitex.Query(conn, q, iri, 0).All()
	defer discard(&err)

	for row := range rows {
		info, _, err := documentInfoFromRow(lookup, row)
		return info, err
	}

	if err := check(); err != nil {
		return nil, err
	}

	return nil, status.Errorf(codes.NotFound, "document with IRI %s is not found", iri)
}

// getMovedDocumentInfo loads the tombstone row a move leaves behind (a generation with
// is_deleted = 1 carrying a $db.redirect attribute). It returns NotFound for a plain deletion
// (a tombstone with no redirect), so callers can distinguish the two. The decoded RedirectInfo
// is corrected to Republish=false: a move is never a republish, but [documentInfoFromRow] can
// only tell the row carries a redirect, not which kind, so it defaults to true and the caller
// fixes it here.
func getMovedDocumentInfo(conn *sqlite.Conn, lookup *blob.LookupCache, iri blob.IRI) (info *documents.DocumentInfo, err error) {
	q := wrapDocumentsQuery(documentsQuery("dg.is_deleted = 1").Where("r.iri = ?"), "")
	// 0 is the page size parameter.
	rows, discard, check := sqlitex.Query(conn, q, iri, 0).All()
	defer discard(&err)

	for row := range rows {
		moved, _, err := documentInfoFromRow(lookup, row)
		if err != nil {
			return nil, err
		}

		if moved.RedirectInfo == nil {
			// A plain deletion: no redirect to follow, so the path is gone.
			return nil, status.Errorf(codes.NotFound, "document with IRI %s is not found", iri)
		}

		moved.RedirectInfo.Republish = false
		return moved, nil
	}

	if err := check(); err != nil {
		return nil, err
	}

	return nil, status.Errorf(codes.NotFound, "document with IRI %s is not found", iri)
}

// getDocumentOrMoveInfo returns the document at iri, or — only when that path holds a move
// redirect (a tombstone with $db.redirect)—the move redirect info with Republish=false. A plain
// deletion stays NotFound: the fallback returns NotFound too, and the caller sees the original
// NotFound. Use this in the read paths that resolve a Card's target (GetDocumentInfo and
// BatchGetDocumentInfo); listing and republish-following paths keep using [getDocumentInfo],
// which only sees live generations.
func getDocumentOrMoveInfo(conn *sqlite.Conn, lookup *blob.LookupCache, iri blob.IRI) (*documents.DocumentInfo, error) {
	info, err := getDocumentInfo(conn, lookup, iri)
	if err == nil {
		return info, nil
	}

	if status.Code(err) != codes.NotFound {
		return nil, err
	}

	moved, moveErr := getMovedDocumentInfo(conn, lookup, iri)
	if moveErr == nil {
		return moved, nil
	}

	if status.Code(moveErr) == codes.NotFound {
		// The path is neither a live document nor a move redirect; report the original NotFound.
		return nil, err
	}

	return nil, moveErr
}

// isPlainDeletedDocument is called only after both live and move-redirect info
// returned NotFound. Read the latest indexed generation in the same batch DB
// transaction: a confirmed deletion is distinct from an absent Card target.
func isPlainDeletedDocument(conn *sqlite.Conn, iri blob.IRI) (deleted bool, err error) {
	rows, discard, check := sqlitex.Query(conn, `
        SELECT dg.is_deleted FROM resources r
        JOIN document_generations dg ON dg.resource = r.id
        WHERE r.iri = ? ORDER BY dg.generation DESC LIMIT 1`, iri).All()
	defer discard(&err)
	for row := range rows {
		return row.ColumnInt(0) != 0, nil
	}

	if err := check(); err != nil {
		return false, err
	}

	return false, nil
}

// listedDocumentInfoFromRow decodes a list row like [documentInfoFromRow] and then makes a
// republished document present its target's display fields. Every listing must use it: a
// republish Ref has no content of its own, so its bare row carries the redirect target but empty
// metadata, no authors and zero timestamps, and every client labelled a republished document by
// its path segment or "Untitled".
func listedDocumentInfoFromRow(conn *sqlite.Conn, lookup *blob.LookupCache, row *sqlite.Stmt) (*documents.DocumentInfo, int64, error) {
	info, activityTime, err := documentInfoFromRow(lookup, row)
	if err != nil {
		return nil, 0, err
	}
	if err := fillRepublishDisplayFields(conn, lookup, info); err != nil {
		return nil, 0, err
	}
	return info, activityTime, nil
}

// fillRepublishDisplayFields copies the display fields of a republish's target onto the
// republish's own list row, following chained republishes up to maxRedirectHops.
//
// Only presentation moves over: metadata, cover image, collection shape, authors and the
// create/update times. Identity stays the redirect's own — path, genesis, generation and the
// (empty) version — because clients resolve the content by following the redirect from this
// address, and stamping the target's version onto this address is exactly what made republished
// pages resolve as not-found (#1120).
//
// A target the node does not hold yet leaves the row as it is. A private target never leaks
// through a public listing: the row keeps its empty fields, the same as an unsynced target.
func fillRepublishDisplayFields(conn *sqlite.Conn, lookup *blob.LookupCache, info *documents.DocumentInfo) error {
	current := info
	for hop := 0; hop < maxRedirectHops; hop++ {
		redirect := current.RedirectInfo
		if redirect == nil || !redirect.Republish {
			return nil
		}

		targetSpace, err := core.DecodePrincipal(redirect.Account)
		if err != nil {
			return fmt.Errorf("republish %s/%s has an invalid target account %q: %w", info.Account, info.Path, redirect.Account, err)
		}
		targetIRI, err := makeIRI(targetSpace, redirect.Path)
		if err != nil {
			return fmt.Errorf("republish %s/%s has an invalid target path %q: %w", info.Account, info.Path, redirect.Path, err)
		}

		target, err := getDocumentInfoRaw(conn, lookup, targetIRI)
		if err != nil {
			if status.Code(err) == codes.NotFound {
				return nil
			}
			return err
		}

		closed, err := sqlitex.QueryOne[int](conn, qDocumentInfoClosed(), target.Account, target.Path)
		if err != nil {
			return err
		}

		if closed == 1 {
			return nil
		}

		if target.RedirectInfo != nil && target.RedirectInfo.Republish {
			// The target is itself a republish: keep walking to the document that has content.
			current = target
			continue
		}

		info.Metadata = target.Metadata
		info.FirstImageInContent = target.FirstImageInContent
		info.IsCollection = target.IsCollection
		info.Authors = target.Authors
		info.CreateTime = target.CreateTime
		info.UpdateTime = target.UpdateTime
		return nil
	}
	return nil
}

// documentsQuery is the shared SELECT for document listings and lookups. The liveness
// argument selects which generations survive the HAVING clause: "dg.is_deleted = 0" for the
// live documents every listing sees, and "dg.is_deleted = 1" for the move-redirect tombstones
// [getMovedDocumentInfo] reads. Callers that want live documents use [baseDocumentsQuery].
func documentsQuery(liveness string) *dqb.SelectQuery {
	// Page size must be the last binding parameter.
	return dqb.
		Select(
			"r.iri",
			"dg.genesis",
			"dg.generation",
			"COALESCE((SELECT json_group_object(dak.key, json_object('key', dak.key, 'v', da.value, 't', da.timestamp, 'o', da.operation, 'a', da.actor, 'k', da.kind)) FROM document_attributes da JOIN document_attribute_keys dak ON dak.id = da.key WHERE da.resource = dg.resource), '{}') AS metadata",
			"COALESCE(agg.comment_count, 0) AS comment_count",
			"dg.heads",
			"dg.authors",
			"dg.genesis_change_time",
			"agg.last_comment",
			"COALESCE(agg.last_comment_time, 0) AS last_comment_time",
			"dg.last_change_time",
			// Redirect-aware activity timestamp. Sorting and pagination must use this
			// instead of dg.last_activity_time, which misses comments made on the
			// document's previous paths.
			"MAX(COALESCE(agg.last_comment_time, 0), dg.last_alive_ref_time) AS activity_time",
			blob.SQLDocumentVisibility("dg.resource")+" AS visibility",
		).
		// CROSS JOIN forces the join order: seek resources by IRI first, then probe
		// document_generations by its (resource, ...) primary key. Left to itself, the
		// stat-less planner prefers scanning all of document_generations because that
		// satisfies GROUP BY dg.resource without a sort — a whole-database scan on
		// every call, with the caller's IRI filter applied only after the join.
		From(
			"resources r CROSS JOIN document_generations dg",
		).
		// Comment activity is maintained by the indexer (backend/blob/comment_stats.go),
		// so this is a seek on the joined table's primary key. It used to be an inline
		// aggregation that re-derived every listed document's comment stats from the raw
		// Comment blobs on every request — 53ms of a 60ms ListDirectory call on a 6.2 GB
		// production database, and proportional to the comments in scope rather than to
		// the page size.
		//
		// Joined on genesis, not resource: a comment belongs to a document, and a
		// document's identity is its genesis. That's why a moved document keeps its
		// comments without anyone walking a redirect chain here.
		LeftJoin(storage.T_DocumentCommentStats+" agg", "agg.genesis = dg.genesis").
		Where("r.id = dg.resource").
		GroupBy("dg.resource").
		Having("dg.generation = MAX(dg.generation)", liveness).
		Limit("? + 1")
}

// baseDocumentsQuery is the documents query for live documents (is_deleted = 0), which is what
// every listing and the ordinary document-info lookup see. Move-redirect tombstones
// (is_deleted = 1) are read by [getMovedDocumentInfo] through [documentsQuery] instead.
func baseDocumentsQuery() *dqb.SelectQuery {
	return documentsQuery("dg.is_deleted = 0")
}

// qDocumentsOuterColumns are the expensive per-row columns of the documents
// queries, evaluated in the outer layer of [wrapDocumentsQuery], i.e. only for
// the rows that survive the inner query's LIMIT. They reference the inner
// query's alias `i`, and they must stay the LAST columns of the statement,
// in this order, because [documentInfoFromRow] reads columns by position.
const qDocumentsOuterColumns = `    (SELECT 1 FROM unread_resources WHERE iri = i.iri) AS is_unread,
    -- Alive direct children of the document, so listing cards can show
    -- the subdocument count without a per-document interaction-summary
    -- request. The prefix-range comparison (everything between
    -- 'iri/' and 'iri0', '0' being the character after '/') seeks the
    -- resources.iri index instead of scanning; the instr check drops
    -- grandchildren; the innermost subquery keeps only resources whose
    -- latest generation is alive.
    (SELECT count(*)
      FROM resources cr
      WHERE cr.iri > i.iri || '/' AND cr.iri < i.iri || '0'
        AND instr(substr(cr.iri, length(i.iri) + 2), '/') = 0
        AND (SELECT cdg.is_deleted FROM document_generations cdg WHERE cdg.resource = cr.id ORDER BY cdg.generation DESC LIMIT 1) = 0
    ) AS children_count`

// wrapDocumentsQuery wraps a query built by [baseDocumentsQuery] into an outer
// SELECT that appends [qDocumentsOuterColumns]. The inner query keeps all the
// filtering, grouping, ordering and the LIMIT, so SQLite computes the expensive
// per-row subqueries only for the final page instead of for every candidate row
// of the scope (a recursive listing used to pay O(scope × children)
// document_generations probes for children_count alone, of which only
// page_size+1 rows survived the sorter).
//
// orderBy repeats the inner ordering in terms of the inner query's alias `i`
// (the wrapper alone doesn't guarantee preserving the inner order); pass ""
// for single-row lookups.
func wrapDocumentsQuery(qb *dqb.SelectQuery, orderBy string) string {
	var sb strings.Builder
	sb.WriteString("SELECT\n    i.*,\n")
	sb.WriteString(qDocumentsOuterColumns)
	sb.WriteString("\nFROM (\n")
	sb.WriteString(qb.String())
	sb.WriteString("\n) i")
	if orderBy != "" {
		sb.WriteString("\nORDER BY ")
		sb.WriteString(orderBy)
	}
	return sb.String()
}

// documentInfoFromRow decodes a row of the base documents query.
// Alongside the document info it returns the row's activity timestamp
// (the redirect-aware activity_time column): callers that paginate by
// activity MUST use it for their page cursors, because it's the same
// value the query sorts and filters by.
func documentInfoFromRow(lookup *blob.LookupCache, row *sqlite.Stmt) (*documents.DocumentInfo, int64, error) {
	inc := sqlite.NewIncrementor(0)
	var (
		iriRaw            = row.ColumnText(inc())
		genesis           = row.ColumnText(inc())
		generation        = row.ColumnInt64(inc())
		metadataJSON      = row.ColumnBytesUnsafe(inc())
		commentCount      = row.ColumnInt64(inc())
		headsJSON         = row.ColumnBytesUnsafe(inc())
		authorsJSON       = row.ColumnBytesUnsafe(inc())
		genesisChangeTime = row.ColumnInt64(inc())
		lastCommentID     = row.ColumnInt64(inc())
		lastCommentTime   = row.ColumnInt64(inc())
		lastChangeTime    = row.ColumnInt64(inc())
		activityTime      = row.ColumnInt64(inc())
		visibility        = blob.Visibility(row.ColumnText(inc()))
		isUnread          = row.ColumnInt64(inc()) > 0
		childrenCount     = row.ColumnInt64(inc())
	)

	iri := blob.IRI(iriRaw)
	space, path, err := iri.SpacePath()
	if err != nil {
		return nil, 0, err
	}

	var attrs blob.DocIndexedAttrs
	if err := json.Unmarshal(metadataJSON, &attrs); err != nil {
		return nil, 0, err
	}

	metadata := attrs.PublicMap()

	var redirectInfo *documents.RefTarget_Redirect
	if redirect, ok := attrs["$db.redirect"]; ok {
		space, path, err := blob.IRI(redirect.Value.(string)).SpacePath()
		if err != nil {
			return nil, 0, fmt.Errorf("failed to parse redirect target %v: %w", redirect.Value, err)
		}
		redirectInfo = &documents.RefTarget_Redirect{
			Account: space.String(),
			Path:    path,
			// The row only tells us a redirect is present, not which kind. The listing query
			// keeps only live generations (is_deleted = 0), where every redirect is a republish,
			// so true is the right default for every caller that reaches here through a listing.
			// [getMovedDocumentInfo] decodes move-redirect tombstones (is_deleted = 1) through
			// the same row and corrects Republish to false afterwards.
			Republish: true,
		}
	}

	// Derived fallback cover image, stored under an internal "$db." key (so it
	// never leaks into the user-authored metadata map) and exposed as a typed
	// sibling field. Field presence distinguishes "not derived yet" from
	// "derived: the document has no content image" (empty string).
	var firstImageInContent *string
	if v, ok := attrs[blob.FirstImageInContentAttr]; ok {
		if s, isStr := v.Value.(string); isStr {
			firstImageInContent = &s
		}
	}

	// Whether this document has the structurally derived Collection shape. This is the single source of truth —
	// collections are identified by their shape, not by an authored metadata
	// flag, so the answer stays correct no matter which client wrote the
	// document or how old it is.
	//
	// Indexing derives it for every document; unset only on documents indexed
	// before it existed, which the reindex scheduled with it replaces.
	var isCollection *bool
	for _, key := range []string{blob.IsCollectionAttr, "$db.isFolder"} {
		if v, ok := attrs[key]; ok {
			if b, isBool := indexedAttrBool(v); isBool {
				isCollection = &b
				break
			}
		}
	}

	// Derived navigation Cards, stored as a JSON array because attribute values
	// are scalars. Indexing derives them for every document.
	var navigationCards *documents.NavigationCards

	if v, ok := attrs[blob.NavigationCardsAttr]; ok {
		if s, isStr := v.Value.(string); isStr {
			var targets []string

			if err := json.Unmarshal([]byte(s), &targets); err == nil {
				navigationCards = &documents.NavigationCards{}
				if len(targets) > 0 {
					navigationCards.Targets = targets
				}
			}
		}
	}

	var authorIDs []int64
	if err := json.Unmarshal(authorsJSON, &authorIDs); err != nil {
		return nil, 0, err
	}

	authors := make([]string, len(authorIDs))
	for i, a := range authorIDs {
		aa, err := lookup.PublicKey(a)
		if err != nil {
			return nil, 0, err
		}
		authors[i] = aa.String()
	}

	var headIDs []int64
	if err := json.Unmarshal(headsJSON, &headIDs); err != nil {
		return nil, 0, err
	}

	cids := make([]cid.Cid, len(headIDs))
	for i, h := range headIDs {
		cids[i], err = lookup.CID(h)
		if err != nil {
			return nil, 0, err
		}
	}

	crumbIRIs := iri.Breadcrumbs()
	crumbIRIs = crumbIRIs[:len(crumbIRIs)-1] // Minus 1 to skip the current document.

	var crumbs []*documents.Breadcrumb
	if len(crumbIRIs) > 0 {
		crumbs = make([]*documents.Breadcrumb, len(crumbIRIs))

		for i, iri := range crumbIRIs { // Minus one to skip the current document
			title, found, err := lookup.DocumentTitle(iri)
			if err != nil {
				return nil, 0, err
			}

			_, path, err := iri.SpacePath()
			if err != nil {
				return nil, 0, err
			}

			crumb := &documents.Breadcrumb{
				Name:      title,
				Path:      path,
				IsMissing: !found,
			}

			crumbs[i] = crumb
		}
	}

	var (
		latestComment     string
		latestCommentTime *timestamppb.Timestamp
	)
	if lastCommentID != 0 {
		lc, err := lookup.CID(lastCommentID)
		if err != nil {
			return nil, 0, err
		}

		rid, err := lookup.RecordID(lc)
		if err != nil {
			return nil, 0, err
		}

		latestComment = rid.String()
		latestCommentTime = timestamppb.New(time.UnixMilli(lastCommentTime))
	}

	metastruct, err := structpb.NewStruct(metadata)
	if err != nil {
		return nil, 0, err
	}

	out := &documents.DocumentInfo{
		Account:             space.String(),
		Path:                path,
		Metadata:            metastruct,
		FirstImageInContent: firstImageInContent,
		IsCollection:        isCollection,
		NavigationCards:     navigationCards,
		Authors:             authors,
		CreateTime:          timestamppb.New(time.UnixMilli(genesisChangeTime)),
		UpdateTime:          timestamppb.New(time.UnixMilli(lastChangeTime)),
		Genesis:             genesis,
		Version:             blob.NewVersion(cids...).String(),
		Breadcrumbs:         crumbs,
		ActivitySummary: &documents.ActivitySummary{
			CommentCount:      int32(commentCount), //nolint:gosec
			LatestCommentId:   latestComment,
			LatestCommentTime: latestCommentTime,
			LatestChangeTime:  timestamppb.New(time.UnixMilli(lastChangeTime)),
			IsUnread:          isUnread,
			ChildrenCount:     int32(childrenCount), //nolint:gosec
		},
		GenerationInfo: &documents.GenerationInfo{
			Genesis:    genesis,
			Generation: generation,
		},
		RedirectInfo: redirectInfo,
		Visibility:   docmodel.VisibilityToProto(visibility),
	}

	return out, activityTime, nil
}

// DeleteDocument implements Documents API v3.
func (srv *Server) DeleteDocument(ctx context.Context, in *documents.DeleteDocumentRequest) (*emptypb.Empty, error) {
	return nil, status.Error(codes.Unimplemented, "Deprecated: Use CreateRef")
}

// UpdateDocumentReadStatus implements Documents API v3.
func (srv *Server) UpdateDocumentReadStatus(ctx context.Context, in *documents.UpdateDocumentReadStatusRequest) (*emptypb.Empty, error) {
	{
		if in.Account == "" {
			return nil, errutil.MissingArgument("account")
		}
	}

	ns, err := core.DecodePrincipal(in.Account)
	if err != nil {
		return nil, err
	}

	iri, err := blob.NewIRI(ns, in.Path)
	if err != nil {
		return nil, err
	}

	if err := srv.idx.SetReadStatus(ctx, iri, in.IsRead, in.IsRecursive); err != nil {
		return nil, err
	}

	return &emptypb.Empty{}, nil
}

// CreateRef implements Documents API v3.
func (srv *Server) CreateRef(ctx context.Context, in *documents.CreateRefRequest) (*documents.Ref, error) {
	{
		if in.Account == "" {
			return nil, errutil.MissingArgument("account")
		}

		if in.SigningKeyName == "" {
			return nil, errutil.MissingArgument("signing_key_name")
		}

		if in.Target == nil {
			return nil, errutil.MissingArgument("target")
		}
	}

	ns, err := core.DecodePrincipal(in.Account)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "faield to decode account ID: %v", err)
	}

	kp, err := srv.keys.GetKey(ctx, in.SigningKeyName)
	if err != nil {
		return nil, err
	}

	if err := srv.checkWriteAccess(ctx, ns, in.Path, kp); err != nil {
		return nil, err
	}

	iri, err := blob.NewIRI(ns, in.Path)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "invalid path: %v", err)
	}

	latestRefTime, latestGeneration, err := srv.latestRefAtPath(ctx, iri)
	if err != nil {
		return nil, err
	}

	var ts time.Time
	if in.Timestamp != nil {
		ts = in.Timestamp.AsTime().Round(blob.ClockPrecision)
	} else {
		// A Ref only replaces the Refs it orders after. A fresh clock can return the same
		// millisecond as a Ref signed just before, or an earlier one than a Ref from a device
		// whose clock runs ahead, and then a delete or a move would silently do nothing.
		ts = cclock.New().MustNow()
		if next := latestRefTime.Add(blob.ClockPrecision); ts.Before(next) {
			ts = next
		}
	}

	// A new Ref stays in the document's area. A Ref for a private document must stay
	// private, or it would make the document public, so a Private Ref this node holds
	// but hasn't applied yet counts too.
	private, err := srv.idx.HasPrivateRef(ctx, iri)
	if err != nil {
		return nil, err
	}

	visibility, err := srv.idx.GetDocumentVisibility(ctx, ns, in.Path)
	if err != nil {
		return nil, err
	}

	if private {
		visibility = blob.VisibilityPrivate
	}

	var refBlob blob.Encoded[*blob.Ref]
	switch rt := in.Target.Target.(type) {
	case *documents.RefTarget_Version_:
		heads, err := blob.Version(rt.Version.Version).Parse()
		if err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "failed to parse version: %v", err)
		}

		genesis, err := cid.Decode(rt.Version.Genesis)
		if err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "failed to parse genesis: %v", err)
		}

		doc, err := srv.loadDocumentInfo(ctx, ns, in.Path)
		if err != nil && status.Code(err) != codes.NotFound {
			return nil, err
		}

		if doc != nil && in.Generation == 0 {
			in.Generation = doc.GenerationInfo.Generation
		}

		// If there's an existing document, we want to make sure the genesis of the ref we are creating is the same.
		if doc != nil {
			if doc.Genesis != rt.Version.Genesis && in.Generation <= doc.GenerationInfo.Generation {
				return nil, status.Errorf(codes.FailedPrecondition, "There's already a Ref for this path with a different genesis. Provide an explicit generation number higher than %d to overwrite.", doc.GenerationInfo.Generation)
			}
		}

		refBlob, err = blob.NewRef(kp, in.Generation, genesis, ns, in.Path, heads, ts, visibility)
		if err != nil {
			return nil, err
		}
	case *documents.RefTarget_Tombstone_:
		doc, err := srv.loadDocumentInfo(ctx, ns, in.Path)
		if err != nil {
			return nil, err
		}

		if doc != nil && in.Generation == 0 {
			in.Generation = doc.GenerationInfo.Generation
		}

		genesis, err := cid.Decode(doc.Genesis)
		if err != nil {
			return nil, status.Errorf(codes.InvalidArgument, "failed to parse genesis: %v", err)
		}

		refBlob, err = blob.NewRef(kp, in.Generation, genesis, ns, in.Path, nil, ts, visibility)
		if err != nil {
			return nil, err
		}

	case *documents.RefTarget_Redirect_:
		if visibility == blob.VisibilityPrivate {
			return nil, status.Errorf(codes.FailedPrecondition, "private documents can't be redirected")
		}

		var targetSpace core.Principal
		if rt.Redirect.Account == "" {
			targetSpace = ns
		} else {
			targetSpace, err = core.DecodePrincipal(rt.Redirect.Account)
			if err != nil {
				return nil, status.Errorf(codes.InvalidArgument, "invalid redirect account")
			}
		}

		// A redirect starts a generation of its own, which must be above every generation at the
		// path to become the current one.
		if in.Generation == 0 {
			in.Generation = max(ts.UnixMilli(), latestGeneration+1)
		}

		if _, err := blob.NewIRI(targetSpace, rt.Redirect.Path); err != nil {
			return nil, err
		}

		doc, err := srv.loadDocumentInfo(ctx, targetSpace, rt.Redirect.Path)
		if err != nil {
			return nil, err
		}

		if doc != nil && in.Generation == 0 {
			in.Generation = doc.GenerationInfo.Generation
		}

		genesis, err := cid.Decode(doc.Genesis)
		if err != nil {
			return nil, err
		}

		target := blob.RedirectTarget{
			Space:     targetSpace,
			Path:      rt.Redirect.Path,
			Republish: rt.Redirect.Republish,
		}

		refBlob, err = blob.NewRefRedirect(kp, in.Generation, genesis, ns, in.Path, target, ts)
		if err != nil {
			return nil, err
		}
	default:
		return nil, fmt.Errorf("BUG: unhandled ref target type %T", rt)
	}

	if err := srv.idx.PlaceLocal(ctx, refBlob); err != nil {
		return nil, err
	}

	return refToProto(refBlob.CID, refBlob.Decoded)
}

// latestRefAtPath returns the timestamp of the newest Ref this node has indexed for the resource,
// and the highest generation the resource has. Both are zero for a resource the node doesn't know.
func (srv *Server) latestRefAtPath(ctx context.Context, iri blob.IRI) (ts time.Time, generation int64, err error) {
	conn, release, err := srv.db.ReadConn(ctx)
	if err != nil {
		return ts, 0, err
	}
	defer release()

	var tsMillis int64

	if err := sqlitex.Exec(conn, qLatestRefAtPath(), func(stmt *sqlite.Stmt) error {
		tsMillis = stmt.ColumnInt64(0)
		generation = stmt.ColumnInt64(1)
		return nil
	}, iri); err != nil {
		return ts, 0, err
	}

	return time.UnixMilli(tsMillis), generation, nil
}

var qLatestRefAtPath = dqb.Str(`
	SELECT
		COALESCE((SELECT MAX(sb.ts) FROM structural_blobs sb WHERE sb.resource = r.id AND sb.type = 'Ref'), 0),
		COALESCE((SELECT MAX(dg.generation) FROM document_generations dg WHERE dg.resource = r.id), 0)
	FROM resources r
	WHERE r.iri = :iri
`)

// GetRef implements Documents API v3.
func (srv *Server) GetRef(ctx context.Context, in *documents.GetRefRequest) (*documents.Ref, error) {
	if in.Id == "" {
		return nil, errutil.MissingArgument("id")
	}

	c, err := cid.Decode(in.Id)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to parse Ref ID: %v", err)
	}

	ref, err := srv.getRef(ctx, c)
	if err != nil {
		return nil, err
	}

	if ref.Value.Visibility == blob.VisibilityPrivate {
		if err := srv.denyPrivateDocument(ctx, ref.Value.Space(), ref.Value.Path); err != nil {
			return nil, err
		}
	}

	return refToProto(ref.CID, ref.Value)
}

// ListRefs implements Documents API v3.
func (srv *Server) ListRefs(ctx context.Context, in *documents.ListRefsRequest) (*documents.ListRefsResponse, error) {
	if in.Account == "" {
		return nil, errutil.MissingArgument("account")
	}

	ns, err := core.DecodePrincipal(in.Account)
	if err != nil {
		return nil, err
	}

	iri, err := blob.NewIRI(ns, in.Path)
	if err != nil {
		return nil, err
	}

	var refCIDs []cid.Cid
	if err := srv.db.WithSave(ctx, func(conn *sqlite.Conn) (err error) {
		rows, discard, check := sqlitex.Query(conn, qListRefsForDocument(), iri).All()
		defer discard(&err)

		for row := range rows {
			codec := row.ColumnInt64(0)
			hash := row.ColumnBytes(1)
			refCIDs = append(refCIDs, cid.NewCidV1(uint64(codec), hash))
		}

		if err := check(); err != nil {
			return err
		}

		return nil
	}); err != nil {
		return nil, err
	}

	out := &documents.ListRefsResponse{Refs: make([]*documents.Ref, 0, len(refCIDs))}
	for _, c := range refCIDs {
		ref, err := srv.getRef(ctx, c)
		if err != nil {
			return nil, err
		}

		if ref.Value.Visibility == blob.VisibilityPrivate {
			if err := srv.denyPrivateDocument(ctx, ref.Value.Space(), ref.Value.Path); err != nil {
				continue
			}
		}

		pb, err := refToProto(ref.CID, ref.Value)
		if err != nil {
			return nil, err
		}

		out.Refs = append(out.Refs, pb)
	}

	return out, nil
}

var qListRefsForDocument = dqb.Str(`
	SELECT b.codec, b.multihash
	FROM structural_blobs sb
	JOIN resources r ON r.id = sb.resource
	JOIN blobs b ON b.id = sb.id
	WHERE sb.type = 'Ref'
	AND r.iri = ?
	ORDER BY CAST(COALESCE(sb.extra_attrs->>'generation', '0') AS INTEGER) DESC, sb.ts DESC, sb.id DESC
`)

// CreateAlias implements Documents API v3.
func (srv *Server) CreateAlias(ctx context.Context, in *documents.CreateAliasRequest) (*emptypb.Empty, error) {
	{
		if in.SigningKeyName == "" {
			return nil, errutil.MissingArgument("signing_key_name")
		}

		if in.AliasAccount == "" {
			return nil, errutil.MissingArgument("alias_account")
		}
	}

	kp, err := srv.keys.GetKey(ctx, in.SigningKeyName)
	if err != nil {
		return nil, err
	}

	targetAccount, err := core.DecodePrincipal(in.AliasAccount)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to decode target account: %v", err)
	}

	// Check if the signing key has agent capability for the target account
	valid, err := srv.idx.IsValidAgent(ctx, targetAccount, kp.Principal())
	if err != nil {
		return nil, err
	}

	if !valid {
		return nil, status.Errorf(codes.PermissionDenied, "key '%s' is not allowed to create an alias for account '%s'", kp.Principal(), targetAccount)
	}

	sb, err := blob.NewProfileAlias(kp, targetAccount, cclock.New().MustNow())
	if err != nil {
		return nil, err
	}

	if err := srv.idx.PlaceLocal(ctx, sb); err != nil {
		return nil, err
	}

	return &emptypb.Empty{}, nil
}

func refToProto(c cid.Cid, ref *blob.Ref) (*documents.Ref, error) {
	pb := &documents.Ref{
		Id:        c.String(),
		Account:   ref.Space().String(),
		Path:      ref.Path,
		Signer:    ref.Signer.String(),
		Timestamp: timestamppb.New(ref.Ts),
		GenerationInfo: &documents.GenerationInfo{
			Genesis:    ref.GenesisBlob.String(),
			Generation: ref.Generation,
		},
	}

	switch {
	case ref.Redirect != nil:
		// A redirect Ref has no heads either, so it must be told apart from a tombstone first.
		target := ref.Redirect.Space
		if target == nil {
			target = ref.Space()
		}
		pb.Target = &documents.RefTarget{
			Target: &documents.RefTarget_Redirect_{
				Redirect: &documents.RefTarget_Redirect{
					Account:   target.String(),
					Path:      ref.Redirect.Path,
					Republish: ref.Redirect.Republish,
				},
			},
		}
	case ref.GenesisBlob.Defined() && len(ref.Heads) > 0:
		pb.Target = &documents.RefTarget{
			Target: &documents.RefTarget_Version_{
				Version: &documents.RefTarget_Version{
					Genesis: ref.GenesisBlob.String(),
					Version: string(blob.NewVersion(ref.Heads...)),
				},
			},
		}
	case ref.GenesisBlob.Defined() && len(ref.Heads) == 0:
		pb.Target = &documents.RefTarget{
			Target: &documents.RefTarget_Tombstone_{
				Tombstone: &documents.RefTarget_Tombstone{},
			},
		}
	default:
		return nil, fmt.Errorf("refToProto: invalid original ref %s: %+v", c, ref)
	}

	return pb, nil
}

func (srv *Server) getRef(ctx context.Context, c cid.Cid) (hb blob.WithCID[*blob.Ref], err error) {
	blk, err := srv.idx.Get(ctx, c)
	if err != nil {
		return hb, err
	}

	ref := &blob.Ref{}
	if err := cbornode.DecodeInto(blk.RawData(), ref); err != nil {
		return hb, err
	}

	return blob.WithCID[*blob.Ref]{
		CID:   blk.Cid(),
		Value: ref,
	}, nil
}

func (srv *Server) ensureProfileGenesis(ctx context.Context, kp *core.KeyPair) error {
	ebc, err := blob.NewChange(kp, cid.Undef, nil, 0, blob.ChangeBody{}, blob.ZeroUnixTime())
	if err != nil {
		return err
	}

	iri, err := makeIRI(kp.Principal(), "")
	if err != nil {
		return err
	}

	space, path, err := iri.SpacePath()
	if err != nil {
		return err
	}

	ebr, err := blob.NewRef(kp, 0, ebc.CID, space, path, []cid.Cid{ebc.CID}, blob.ZeroUnixTime(), blob.VisibilityDefault)
	if err != nil {
		return err
	}

	if err := srv.idx.PlaceLocal(ctx, ebc, ebr); err != nil {
		return err
	}

	return nil
}

func makeIRI(account core.Principal, path string) (blob.IRI, error) {
	return blob.NewIRI(account, path)
}

func (srv *Server) loadDocumentInfo(ctx context.Context, account core.Principal, path string) (*documents.DocumentInfo, error) {
	iri, err := blob.NewIRI(account, path)
	if err != nil {
		return nil, err
	}

	return sqlitex.Read(ctx, srv.db, func(conn *sqlite.Conn) (*documents.DocumentInfo, error) {
		lookup := blob.NewLookupCache(conn)
		return getDocumentInfo(conn, lookup, iri)
	})
}

func (srv *Server) loadDocument(ctx context.Context, account core.Principal, path string, heads []cid.Cid, ensurePath bool) (*docmodel.Document, error) {
	iri, err := makeIRI(account, path)
	if err != nil {
		return nil, err
	}

	return srv.loadDocumentFrom(ctx, iri, iri, heads, ensurePath)
}

// loadDocumentFrom replays the changes stored at source, but gives the result the identity of
// identity: that is the address of every Ref derived from it, because Document.Ref reads the space
// and the path from the document's own IRI.
//
// The two differ only for a redirect takeover, where the history lives at the redirect target while
// the Ref belongs at the redirect path. Every other caller passes the same IRI twice.
func (srv *Server) loadDocumentFrom(ctx context.Context, identity, source blob.IRI, heads []cid.Cid, ensurePath bool) (*docmodel.Document, error) {
	clock := cclock.New()
	doc, err := docmodel.New(identity, clock)
	if err != nil {
		return nil, err
	}

	changes, check := srv.idx.IterChanges(ctx, source, heads)
	for ch := range changes {
		doc.SetVisibility(ch.Visibility)
		doc.SetClosed(ch.Closed)
		if doc.Generation.IsSet() {
			if doc.Generation.Value() != ch.Generation {
				err = fmt.Errorf("BUG: IterChanges returned changes with different generations")
				break
			}
		} else {
			doc.Generation = maybe.New(ch.Generation)
		}

		if aerr := doc.ApplyChange(ch.CID, ch.Data); aerr != nil {
			err = errors.Join(err, aerr)
			break
		}
	}
	err = errors.Join(err, check())
	if err != nil && !(status.Code(err) == codes.FailedPrecondition && ensurePath) {
		return nil, err
	}

	if len(doc.Heads()) == 0 {
		if !ensurePath {
			return nil, status.Errorf(codes.NotFound, "document not found: %s", source)
		}

		doc.Generation = maybe.New(cclock.New().MustNow().UnixMilli())
	}

	return doc, nil
}

func applyChanges(doc *docmodel.Document, ops []*documents.DocumentChange) error {
	for _, op := range ops {
		switch o := op.Op.(type) {
		case *documents.DocumentChange_SetMetadata_:
			if err := validateAttributePath([]string{o.SetMetadata.Key}, true); err != nil {
				return err
			}
			if err := doc.SetMetadata(o.SetMetadata.Key, o.SetMetadata.Value); err != nil {
				return err
			}
		case *documents.DocumentChange_MoveBlock_:
			if err := doc.MoveBlock(o.MoveBlock.BlockId, o.MoveBlock.Parent, o.MoveBlock.LeftSibling); err != nil {
				return err
			}
		case *documents.DocumentChange_DeleteBlock:
			if err := doc.DeleteBlock(o.DeleteBlock); err != nil {
				return err
			}
		case *documents.DocumentChange_ReplaceBlock:
			if err := doc.ReplaceBlock(o.ReplaceBlock); err != nil {
				return err
			}
		case *documents.DocumentChange_SetAttribute_:
			if err := validateAttributePath(o.SetAttribute.Key, true); err != nil {
				return err
			}
			if err := doc.SetAttribute(o.SetAttribute.BlockId, o.SetAttribute.Key, getInterfaceValue(o.SetAttribute)); err != nil {
				return err
			}
		default:
			return status.Errorf(codes.Unimplemented, "unknown operation %T", o)
		}
	}

	return nil
}

func getInterfaceValue(op *documents.DocumentChange_SetAttribute) any {
	switch v := op.Value.(type) {
	case *documents.DocumentChange_SetAttribute_StringValue:
		return v.StringValue
	case *documents.DocumentChange_SetAttribute_IntValue:
		return v.IntValue
	case *documents.DocumentChange_SetAttribute_BoolValue:
		return v.BoolValue
	case *documents.DocumentChange_SetAttribute_NullValue:
		return nil
	default:
		panic(fmt.Errorf("TODO: unhandled value type in SetAttribute operation: %T", op.Value))
	}
}

func (srv *Server) checkWriteAccess(ctx context.Context, account core.Principal, path string, kp *core.KeyPair) error {
	valid, err := srv.idx.IsValidWriter(ctx, account, path, kp.Principal())
	if err != nil {
		return err
	}

	if !valid {
		return status.Errorf(codes.PermissionDenied, "key '%s' is not allowed to write to space '%s' in path '%s'", kp.Principal(), account, path)
	}

	return nil
}

func (srv *Server) applyListVisibilityFilter(ctx context.Context, qb *dqb.SelectQuery, args *colx.Slice[any]) {
	if !srv.cfg.ServerMode {
		return
	}
	if caller, ok := blob.GetAuthenticatedCaller(ctx); ok {
		qb.Having(authenticatedListVisibilityFilter)
		args.Append([]byte(caller))
		return
	}
	qb.Having(serverModeListVisibilityFilter)
}

func (srv *Server) canReadPrivate(ctx context.Context, account core.Principal, path string) (bool, error) {
	if !srv.cfg.ServerMode {
		return true, nil
	}

	// A service of this deployment reads the spaces this node is the site server of.
	if domains, ok := blob.GetSiteServerCaller(ctx); ok {
		return srv.idx.CanRead(ctx, blob.Area{Space: account, Kind: blob.AreaPrivate}, domains...)
	}

	caller, ok := blob.GetAuthenticatedCaller(ctx)
	if !ok {
		return false, nil
	}

	return srv.idx.IsValidWriter(ctx, account, "", caller)
}

// canReadPrivateConn is canReadPrivate on a connection the caller already holds.
// Code that holds a pooled connection must use it: taking a second connection
// from the pool while holding one lets concurrent requests exhaust the pool and
// wait on each other forever.
func (srv *Server) canReadPrivateConn(ctx context.Context, conn *sqlite.Conn, account core.Principal) (bool, error) {
	if !srv.cfg.ServerMode {
		return true, nil
	}

	if domains, ok := blob.GetSiteServerCaller(ctx); ok {
		return siteServerReadsSpace(conn, account, domains)
	}

	caller, ok := blob.GetAuthenticatedCaller(ctx)
	if !ok {
		return false, nil
	}

	if account.Equal(caller) {
		return true, nil
	}

	iri, err := blob.NewIRI(account, "")
	if err != nil {
		return false, err
	}

	return blob.IsValidWriterInDB(conn, iri, caller)
}

// siteServerReadsSpace reports whether one of the domains is the space's
// server, which reads its default and private areas.
func siteServerReadsSpace(conn *sqlite.Conn, space core.Principal, domains []keyline.Node) (ok bool, err error) {
	// Keyline reads need a transaction.
	release := sqlitex.Save(conn)
	defer release(&err)

	return blob.CanReadInDB(conn, blob.Area{Space: space, Kind: blob.AreaPrivate}, domains...)
}

func (srv *Server) shouldFilterPrivate(ctx context.Context, account core.Principal, path string) (bool, error) {
	if !srv.cfg.ServerMode {
		return false, nil
	}

	ok, err := srv.canReadPrivate(ctx, account, path)
	return !ok, err
}

// shouldFilterPrivateConn is shouldFilterPrivate on a connection the caller already holds.
func (srv *Server) shouldFilterPrivateConn(ctx context.Context, conn *sqlite.Conn, account core.Principal) (bool, error) {
	ok, err := srv.canReadPrivateConn(ctx, conn, account)
	return !ok, err
}

func (srv *Server) denyPrivateDocument(ctx context.Context, account core.Principal, path string) error {
	filterPrivate, err := srv.shouldFilterPrivate(ctx, account, path)
	if err != nil {
		return err
	}

	if filterPrivate {
		return status.Errorf(codes.PermissionDenied, "access to private documents is not allowed")
	}
	return nil
}

// denyPrivateDocumentConn is denyPrivateDocument on a connection the caller already holds.
func (srv *Server) denyPrivateDocumentConn(ctx context.Context, conn *sqlite.Conn, account core.Principal) error {
	filterPrivate, err := srv.shouldFilterPrivateConn(ctx, conn, account)
	if err != nil {
		return err
	}

	if filterPrivate {
		return status.Errorf(codes.PermissionDenied, "access to private documents is not allowed")
	}

	return nil
}

func (srv *Server) denyPrivateComment(ctx context.Context, account core.Principal, path string) error {
	filterPrivate, err := srv.shouldFilterPrivate(ctx, account, path)
	if err != nil {
		return err
	}

	if filterPrivate {
		return status.Errorf(codes.PermissionDenied, "access to private comments is not allowed")
	}
	return nil
}

// denyPrivateCommentConn rejects reading a private comment in account's space
// unless the caller may read it, on a connection the caller already holds.
func (srv *Server) denyPrivateCommentConn(ctx context.Context, conn *sqlite.Conn, account core.Principal) error {
	filterPrivate, err := srv.shouldFilterPrivateConn(ctx, conn, account)
	if err != nil {
		return err
	}

	if filterPrivate {
		return status.Errorf(codes.PermissionDenied, "access to private comments is not allowed")
	}

	return nil
}

// indexedAttrBool reads a boolean indexed attribute.
//
// It has to tolerate two representations of the same value. In memory an
// attribute of kind "b" holds a real Go bool, but the listing rebuilds its
// attributes by unmarshalling a JSON aggregate assembled in SQL, and SQLite has
// no boolean type — the value makes the round trip as the INTEGER 1 or 0 and
// arrives here as a JSON number.
func indexedAttrBool(v blob.IndexedValue) (bool, bool) {
	switch value := v.Value.(type) {
	case bool:
		return value, true
	case float64:
		return value != 0, true
	case int64:
		return value != 0, true
	default:
		return false, false
	}
}

// DocumentToListItem converts a document to a document list item.
func DocumentToListItem(doc *documents.Document) *documents.DocumentInfo {
	return &documents.DocumentInfo{
		Account:         doc.Account,
		Path:            doc.Path,
		Metadata:        doc.Metadata,
		Authors:         doc.Authors,
		CreateTime:      doc.CreateTime,
		UpdateTime:      doc.UpdateTime,
		Genesis:         doc.Genesis,
		Version:         doc.Version,
		GenerationInfo:  doc.GenerationInfo,
		Visibility:      doc.Visibility,
		NavigationCards: doc.NavigationCards,
	}
}

// qDocumentInfoClosed reports whether not everyone may read the document a
// DocumentInfo describes, by its account and path.
var qDocumentInfoClosed = dqb.Q(func() string {
	return `SELECT ` + blob.SQLDocumentClosed(`(SELECT id FROM resources WHERE iri = 'hm://' || ?1 || ?2)`)
})
