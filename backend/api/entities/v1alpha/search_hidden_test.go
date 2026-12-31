package entities

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"seed/backend/blob"
	"seed/backend/core"
	documents "seed/backend/genproto/documents/v3alpha"
	entpb "seed/backend/genproto/entities/v1alpha"
	"seed/backend/llm"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
)

// hideOp sets hideFromSearch the way the apps write attributes.
func hideOp(value any) blob.OpMap {
	return blob.NewOpSetAttributes("", []blob.KeyValue{{Key: []string{"hideFromSearch"}, Value: value}})
}

func commentOn(t *testing.T, svc testServices, kp *core.KeyPair, doc *testDoc, text string, clock *testClock) {
	t.Helper()
	comment, err := blob.NewComment(kp, "", kp.Principal(), doc.kp.Principal(), doc.path, []cid.Cid{doc.head}, cid.Undef, cid.Undef,
		[]blob.CommentBlock{{Block: blob.Block{ID_Good: "b1", Type: "paragraph", Text: text}}}, blob.VisibilityDefault, clock.next())
	require.NoError(t, err)
	require.NoError(t, svc.idx.Put(t.Context(), comment))
}

// moveTo redirects a document to another address of the same space.
func (d *testDoc) moveTo(t *testing.T, path string, clock *testClock) *testDoc {
	t.Helper()
	target := &testDoc{svc: d.svc, kp: d.kp, path: path, genesis: d.genesis, head: d.head, depth: d.depth, generation: d.generation}
	target.publishRef(t, clock)

	redirect, err := blob.NewRefRedirect(d.kp, d.generation, d.genesis, d.kp.Principal(), d.path, blob.RedirectTarget{Path: path}, clock.next(), blob.VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, d.svc.idx.Put(t.Context(), redirect))
	return target
}

func contents(entities []*entpb.Entity) []string {
	out := make([]string, 0, len(entities))
	for _, e := range entities {
		out = append(out, e.Content)
	}

	return out
}

func TestSearchEntitiesHidesDocuments(t *testing.T) {
	t.Parallel()

	svc := newTestServices(t, "alice")
	kp := svc.me.Account
	clock := newTestClock()

	parent := createDoc(t, svc, kp, "/recipes", 1, clock, titleOp(t, "Okapi recipes"))
	doc := createDoc(t, svc, kp, "/recipes/hidden", 1, clock,
		append([]blob.OpMap{titleOp(t, "Okapi first title")}, blockOps("b1", "an okapi in the text")...)...)
	child := createDoc(t, svc, kp, "/recipes/hidden/child", 1, clock, titleOp(t, "Okapi child"))
	doc.edit(t, clock, titleOp(t, "Okapi second title"))
	commentOn(t, svc, kp, doc, "okapi in a comment", clock)
	commentOn(t, svc, kp, parent, "okapi comment elsewhere", clock)

	everything := []string{
		"Okapi recipes", "Okapi first title", "Okapi second title", "Okapi child",
		"an okapi in the text", "okapi in a comment", "okapi comment elsewhere",
	}
	require.ElementsMatch(t, everything, contents(searchAll(t, svc, "okapi")))

	// Hiding takes out the document's titles, text, older versions and comments,
	// and nothing of the documents above and below it.
	doc.edit(t, clock, hideOp(true))
	require.ElementsMatch(t, []string{"Okapi recipes", "Okapi child", "okapi comment elsewhere"}, contents(searchAll(t, svc, "okapi")))
	require.NotEqual(t, child.iri(), doc.iri())

	// The same when the search is limited to a space.
	res, err := svc.entities.SearchEntities(t.Context(), &entpb.SearchEntitiesRequest{Query: "okapi", IncludeBody: true, AccountUid: kp.Principal().String()})
	require.NoError(t, err)
	require.ElementsMatch(t, []string{"Okapi recipes", "Okapi child", "okapi comment elsewhere"}, contents(res.Entities))

	// Only the boolean true hides a document.
	for _, shown := range []any{false, nil, "true", 1} {
		doc.edit(t, clock, hideOp(true))
		require.NotContains(t, contents(searchAll(t, svc, "okapi")), "an okapi in the text")
		doc.edit(t, clock, hideOp(shown))
		require.ElementsMatch(t, everything, contents(searchAll(t, svc, "okapi")), "hideFromSearch = %v", shown)
	}
}

// The content of a moved document is indexed under its old address, and the
// attribute that counts is the one at the address that serves it now.
func TestSearchEntitiesHidesMovedDocuments(t *testing.T) {
	t.Parallel()

	svc := newTestServices(t, "alice")
	kp := svc.me.Account
	clock := newTestClock()

	doc := createDoc(t, svc, kp, "/old", 1, clock,
		append([]blob.OpMap{titleOp(t, "Tapir title")}, blockOps("b1", "a tapir in the text")...)...)
	commentOn(t, svc, kp, doc, "tapir in a comment", clock)
	moved := doc.moveTo(t, "/middle", clock).moveTo(t, "/new", clock)

	found := searchAll(t, svc, "tapir")
	require.ElementsMatch(t, []string{"Tapir title", "a tapir in the text", "tapir in a comment"}, contents(found))
	for _, e := range found {
		require.Equal(t, moved.iri(), entityDoc(e.DocId), "%s", e.Content)
	}

	moved.edit(t, clock, hideOp(true))
	require.Empty(t, searchAll(t, svc, "tapir"))
}

// A search limited to an address finds the comments of a document that moved
// there, through every move, and no longer at the addresses it left.
func TestSearchEntitiesFindsCommentsWhereTheirDocumentMoved(t *testing.T) {
	t.Parallel()

	svc := newTestServices(t, "alice")
	kp := svc.me.Account
	clock := newTestClock()

	doc := createDoc(t, svc, kp, "/old", 1, clock, titleOp(t, "Document"))
	commentOn(t, svc, kp, doc, "dugong in a comment", clock)
	doc.moveTo(t, "/middle", clock).moveTo(t, "/new", clock)
	commentOn(t, svc, kp, createDoc(t, svc, kp, "/still", 1, clock, titleOp(t, "Document")), "dugong that stayed", clock)

	for path, want := range map[string][]string{
		"/old":    {},
		"/middle": {},
		"/new":    {"dugong in a comment"},
		"/still":  {"dugong that stayed"},
	} {
		res, err := svc.entities.SearchEntities(t.Context(), &entpb.SearchEntitiesRequest{
			Query: "dugong", IncludeBody: true, IriFilter: "hm://" + kp.Principal().String() + path,
		})
		require.NoError(t, err)
		require.Equal(t, want, contents(res.Entities), path)
	}
}

// Hiding a home document does not hide the account: people still find it by name.
func TestSearchEntitiesHiddenHomeKeepsAccount(t *testing.T) {
	t.Parallel()

	svc := newTestServices(t, "alice")
	clock := newTestClock()

	_, err := svc.documents.UpdateProfile(t.Context(), &documents.UpdateProfileRequest{
		Account:        svc.me.Account.PublicKey.String(),
		SigningKeyName: "main",
		Profile:        &documents.Profile{Name: "Quokka person"},
	})
	require.NoError(t, err)
	createDoc(t, svc, svc.me.Account, "", 1, clock, append([]blob.OpMap{titleOp(t, "Quokka home"), hideOp(true)}, blockOps("b1", "a quokka in the text")...)...)

	require.Equal(t, []string{"Quokka person"}, contents(searchAll(t, svc, "quokka")))
}

// Hidden documents do not take the places of the results behind them, however
// many there are and however well they match.
func TestSearchEntitiesHiddenDocumentsLeaveNoGaps(t *testing.T) {
	t.Parallel()

	svc := newTestServices(t, "alice")
	kp := svc.me.Account
	clock := newTestClock()

	const page = 5

	// More than the candidates a page of this size resolves (at least 40).
	for i := range 60 {
		createDoc(t, svc, kp, fmt.Sprintf("/hidden-%d", i), 1, clock, titleOp(t, "Numbat"), hideOp(true))
	}

	for i := range page {
		createDoc(t, svc, kp, fmt.Sprintf("/shown-%d", i), 1, clock, titleOp(t, fmt.Sprintf("Numbat with a longer title that matches less well %d", i)))
	}

	for _, req := range []*entpb.SearchEntitiesRequest{
		{Query: "numbat", PageSize: page},
		{Query: "numbat", PageSize: page, IncludeBody: true},
		{Query: "numbat", PageSize: page, AccountUid: kp.Principal().String()},
	} {
		res, err := svc.entities.SearchEntities(t.Context(), req)
		require.NoError(t, err)
		require.Len(t, res.Entities, page)
		for _, e := range res.Entities {
			require.Contains(t, e.Id, "/shown-")
		}
	}
}

// everyText is a semantic search that finds every indexed text.
type everyText struct{ db *sqlitex.Pool }

func (e everyText) SemanticSearch(ctx context.Context, _ string, _ int, _ map[string]bool, _ string, _ float32, _ any, _ bool) (llm.SearchResultMap, error) {
	out := llm.SearchResultMap{}
	err := e.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		return sqlitex.Exec(conn, "SELECT id FROM fts_index WHERE text IS NOT NULL AND type IN ('title', 'document', 'comment')", func(stmt *sqlite.Stmt) error {
			out[stmt.ColumnInt64(0)] = 0.9
			return nil
		})
	})
	return out, err
}

// Semantic search picks its hits without looking at the attribute, so the
// resolution step has to drop them.
func TestSearchEntitiesHidesDocumentsFromSemanticSearch(t *testing.T) {
	t.Parallel()

	svc := newTestServices(t, "alice")
	kp := svc.me.Account
	clock := newTestClock()
	svc.entities.embedder = everyText{db: svc.entities.db}

	createDoc(t, svc, kp, "/shown", 1, clock, titleOp(t, "Bilby shown"))
	hidden := createDoc(t, svc, kp, "/hidden", 1, clock, append([]blob.OpMap{titleOp(t, "Bilby hidden"), hideOp(true)}, blockOps("b1", "bilby text")...)...)
	commentOn(t, svc, kp, hidden, "bilby comment", clock)

	for _, kind := range []entpb.SearchType{entpb.SearchType_SEARCH_SEMANTIC, entpb.SearchType_SEARCH_HYBRID} {
		res, err := svc.entities.SearchEntities(t.Context(), &entpb.SearchEntitiesRequest{Query: "bilby", IncludeBody: true, SearchType: kind})
		require.NoError(t, err)
		require.Equal(t, []string{"Bilby shown"}, contents(res.Entities), "%s", kind)
	}
}

// Checking the attribute and following moves must cost a lookup per hit. A set
// of every hidden or every moved document, built per search, gives the same
// results and grows with the database.
func TestSearchQueriesProbeAttributesPerHit(t *testing.T) {
	t.Parallel()

	svc := newTestServices(t, "alice")

	for name, query := range map[string]string{
		"every IRI":  qKeywordSearchAllIRIs(),
		"IRI glob":   qKeywordSearch(),
		"resolution": qGetFTSByIDs(),
	} {
		t.Run(name, func(t *testing.T) {
			var plan strings.Builder

			require.NoError(t, svc.entities.db.WithSave(t.Context(), func(conn *sqlite.Conn) error {
				return sqlitex.ExecTransient(conn, "EXPLAIN QUERY PLAN "+strings.TrimSpace(query), func(stmt *sqlite.Stmt) error {
					plan.WriteString(stmt.ColumnText(3) + "\n")
					return nil
				})
			}))

			got := plan.String()
			require.Contains(t, got, "SEARCH hidden USING PRIMARY KEY (resource=? AND key=?)", "%s", got)
			require.Contains(t, got, "SEARCH da USING PRIMARY KEY (resource=? AND key=?)", "%s", got)
			require.NotContains(t, got, "document_attributes_by_key", "%s", got)
			require.NotContains(t, got, "SCAN dg", "%s", got)
		})
	}
}
