package documents

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/core"
	"seed/backend/core/coretest"
	pb "seed/backend/genproto/documents/v3alpha"

	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"
)

// These tests pin how a document citation is attributed to its source document.
// A link lives on a Change blob, and the document that published it is the one
// whose Ref lists that Change as a head (or, when no Ref heads the Change locally,
// the nearest headed descendant). Attributing by genesis instead let every
// document sharing a genesis (republish, takeover, or the older agent releases
// that put whole import batches on the account's home genesis) claim the link,
// so a document's own internal anchors surfaced as citations from unrelated
// documents.

// citDoc is a document built from raw Change and Ref blobs, so tests control
// genesis, deps and generations exactly.
type citDoc struct {
	idx        *blob.Index
	kp         *core.KeyPair
	path       string
	genesis    cid.Cid
	head       cid.Cid
	ref        cid.Cid
	depth      int
	generation int64
}

// citClock hands out strictly increasing timestamps at the blob clock precision.
type citClock struct{ now time.Time }

func newCitClock() *citClock {
	return &citClock{now: time.Now().UTC().Add(-time.Hour).Round(blob.ClockPrecision)}
}

func (c *citClock) next() time.Time {
	c.now = c.now.Add(time.Second)
	return c.now
}

func citTitleOp(t *testing.T, title string) blob.OpMap {
	t.Helper()
	op, err := blob.NewOpSetKey("title", title)
	require.NoError(t, err)
	return op
}

func citBlockOps(id, text string) []blob.OpMap {
	return []blob.OpMap{
		blob.NewOpMoveBlocks("", []string{id}, nil),
		blob.NewOpReplaceBlock(blob.Block{ID_Good: id, Type: "paragraph", Text: text}),
	}
}

// citLinkOps creates a paragraph whose block-level link points at another document.
// The indexer records it as a doc/paragraph resource link anchored at the block.
func citLinkOps(id, text, link string) []blob.OpMap {
	return []blob.OpMap{
		blob.NewOpMoveBlocks("", []string{id}, nil),
		blob.NewOpReplaceBlock(blob.Block{ID_Good: id, Type: "paragraph", Text: text, Link: link}),
	}
}

func citIRI(kp *core.KeyPair, path string) string {
	return "hm://" + kp.Principal().String() + path
}

// createCitDoc publishes a new document whose first Change is its own genesis.
func createCitDoc(t *testing.T, idx *blob.Index, kp *core.KeyPair, path string, generation int64, clock *citClock, ops ...blob.OpMap) *citDoc {
	t.Helper()
	return createCitDocOnGenesis(t, idx, kp, path, generation, cid.Undef, clock, ops...)
}

// createCitDocOnGenesis publishes a new document whose first Change builds on an
// existing genesis, the shape the pre-#1126 agents API produced for every
// document it created (all of them on the account's home genesis).
func createCitDocOnGenesis(t *testing.T, idx *blob.Index, kp *core.KeyPair, path string, generation int64, genesis cid.Cid, clock *citClock, ops ...blob.OpMap) *citDoc {
	t.Helper()
	ctx := context.Background()

	var deps []cid.Cid
	depth := 0
	if genesis.Defined() {
		deps = []cid.Cid{genesis}
		depth = 1
	}
	ch, err := blob.NewChange(kp, genesis, deps, depth, blob.ChangeBody{OpCount: len(ops), Ops: ops}, clock.next())
	require.NoError(t, err)
	require.NoError(t, idx.Put(ctx, ch))

	if !genesis.Defined() {
		genesis = ch.CID
	}

	d := &citDoc{idx: idx, kp: kp, path: path, genesis: genesis, head: ch.CID, depth: depth, generation: generation}
	d.publishRef(t, clock)
	return d
}

func (d *citDoc) publishRef(t *testing.T, clock *citClock) {
	t.Helper()
	ref, err := blob.NewRef(d.kp, d.generation, d.genesis, d.kp.Principal(), d.path, []cid.Cid{d.head}, clock.next(), blob.VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, d.idx.Put(context.Background(), ref))
	d.ref = ref.CID
}

// tombstone publishes a Ref with no heads for the current generation.
func (d *citDoc) tombstone(t *testing.T, clock *citClock) {
	t.Helper()
	ref, err := blob.NewRef(d.kp, d.generation, d.genesis, d.kp.Principal(), d.path, nil, clock.next(), blob.VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, d.idx.Put(context.Background(), ref))
}

// edit publishes a new version on top of the current head.
func (d *citDoc) edit(t *testing.T, clock *citClock, ops ...blob.OpMap) {
	t.Helper()
	ch, err := blob.NewChange(d.kp, d.genesis, []cid.Cid{d.head}, d.depth+1, blob.ChangeBody{OpCount: len(ops), Ops: ops}, clock.next())
	require.NoError(t, err)
	require.NoError(t, d.idx.Put(context.Background(), ch))
	d.head = ch.CID
	d.depth++
	d.publishRef(t, clock)
}

// moveTo publishes the current head at a new path and turns the old path into a redirect.
func (d *citDoc) moveTo(t *testing.T, clock *citClock, newPath string) {
	t.Helper()
	ctx := context.Background()
	ref, err := blob.NewRef(d.kp, d.generation, d.genesis, d.kp.Principal(), newPath, []cid.Cid{d.head}, clock.next(), blob.VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, d.idx.Put(ctx, ref))

	redirect, err := blob.NewRefRedirect(d.kp, d.generation, d.genesis, d.kp.Principal(), d.path, blob.RedirectTarget{Space: d.kp.Principal(), Path: newPath}, clock.next(), blob.VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, d.idx.Put(ctx, redirect))

	d.path = newPath
	d.ref = ref.CID
}

func (d *citDoc) iri() string {
	return citIRI(d.kp, d.path)
}

func listCitationsAll(t *testing.T, srv testServer, iri string) []*pb.Citation {
	t.Helper()
	res, err := srv.ListCitations(context.Background(), &pb.ListCitationsRequest{Iri: iri, PageSize: 50})
	require.NoError(t, err)
	return res.Citations
}

func refCitations(cs []*pb.Citation) []*pb.Citation {
	var out []*pb.Citation
	for _, c := range cs {
		if c.SourceType == "Ref" {
			out = append(out, c)
		}
	}
	return out
}

// A metadata value that names an account or a document is a citation of it, attributed to the
// document that set the attribute like any block link, typed metadata/Link and anchored at the
// key. This is what lets "set me as owner" show up in the account's citations and count as a
// mention of it.
func TestListCitations_MetadataReference(t *testing.T) {
	t.Parallel()

	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	bob := coretest.NewTester("bob").Account
	clock := newCitClock()

	bobIRI := citIRI(bob, "")
	owned := createCitDoc(t, srv.idx, kp, "/owned", 1, clock,
		citTitleOp(t, "Owned"),
		blob.NewOpSetAttributes("", []blob.KeyValue{{Key: []string{"owner"}, Value: bobIRI}}),
	)

	got := refCitations(listCitationsAll(t, srv, bobIRI))
	require.Len(t, got, 1, "the owner attribute is one citation of the account")
	require.Equal(t, owned.iri(), got[0].Source)
	require.Equal(t, owned.ref.String(), got[0].SourceBlob.Cid)
	require.Equal(t, blob.MetadataLinkType, got[0].CitationType)
	require.Equal(t, "owner", got[0].SourceContext, "the anchor of a metadata citation is the attribute key")
	require.Equal(t, bobIRI, got[0].Target)
	require.Empty(t, got[0].TargetFragment)
}

func TestListCitations_SharedGenesisSelfLink(t *testing.T) {
	t.Parallel()

	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()

	aIRI := citIRI(kp, "/a")
	a := createCitDoc(t, srv.idx, kp, "/a", 1, clock,
		append([]blob.OpMap{citTitleOp(t, "A")}, citLinkOps("F6", "see discussion", aIRI+"#PB")...)...)
	b := createCitDocOnGenesis(t, srv.idx, kp, "/b", 1, a.genesis, clock, citTitleOp(t, "B"))

	got := refCitations(listCitationsAll(t, srv, a.iri()))
	require.Len(t, got, 1, "a document's internal link is one citation from itself")
	require.Equal(t, a.iri(), got[0].Source)
	require.Equal(t, "F6", got[0].SourceContext)
	require.Equal(t, "PB", got[0].TargetFragment)
	require.Equal(t, a.ref.String(), got[0].SourceBlob.Cid)

	require.Empty(t, refCitations(listCitationsAll(t, srv, b.iri())), "nothing links to B")

	t.Run("HomeGenesisBatch", func(t *testing.T) {
		// The pre-#1126 agents API created every document on the account's
		// home genesis. The home document and the batch siblings must not be
		// reported as sources of A's internal link.
		srv := newTestDocsAPI(t, "carol")
		kp := srv.me.Account
		ctx := context.Background()
		clock := newCitClock()

		home, err := blob.NewChange(kp, cid.Undef, nil, 0, blob.ChangeBody{}, blob.ZeroUnixTime())
		require.NoError(t, err)
		require.NoError(t, srv.idx.Put(ctx, home))
		homeRef, err := blob.NewRef(kp, 0, home.CID, kp.Principal(), "", []cid.Cid{home.CID}, blob.ZeroUnixTime(), blob.VisibilityDefault)
		require.NoError(t, err)
		require.NoError(t, srv.idx.Put(ctx, homeRef))

		aIRI := citIRI(kp, "/a")
		a := createCitDocOnGenesis(t, srv.idx, kp, "/a", 1, home.CID, clock,
			append([]blob.OpMap{citTitleOp(t, "A")}, citLinkOps("F6", "see discussion", aIRI+"#PB")...)...)
		createCitDocOnGenesis(t, srv.idx, kp, "/b", 1, home.CID, clock, citTitleOp(t, "B"))
		createCitDocOnGenesis(t, srv.idx, kp, "/c", 1, home.CID, clock, citTitleOp(t, "C"))

		got := refCitations(listCitationsAll(t, srv, a.iri()))
		require.Len(t, got, 1)
		require.Equal(t, a.iri(), got[0].Source)
	})
}

func TestListCitations_SharedGenesisSiblingLink(t *testing.T) {
	t.Parallel()

	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()

	a := createCitDoc(t, srv.idx, kp, "/a", 1, clock, append([]blob.OpMap{citTitleOp(t, "A")}, citBlockOps("b1", "target block")...)...)
	b := createCitDocOnGenesis(t, srv.idx, kp, "/b", 1, a.genesis, clock, citLinkOps("L1", "to A", a.iri()+"#b1")...)

	got := refCitations(listCitationsAll(t, srv, a.iri()))
	require.Len(t, got, 1)
	require.Equal(t, b.iri(), got[0].Source, "the link belongs to B, not to A which merely shares the genesis")
	require.Equal(t, b.ref.String(), got[0].SourceBlob.Cid)

	// Later versions of B head later Changes; the citation stays attributed once.
	b.edit(t, clock, citBlockOps("x", "unrelated")...)
	b.edit(t, clock, citBlockOps("y", "unrelated too")...)
	got = refCitations(listCitationsAll(t, srv, a.iri()))
	require.Len(t, got, 1)
	require.Equal(t, b.iri(), got[0].Source)
}

func TestListCitations_RepublishIsNeverASource(t *testing.T) {
	t.Parallel()

	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	bob := coretest.NewTester("bob").Account
	ctx := context.Background()
	clock := newCitClock()

	aIRI := citIRI(kp, "/a")
	a := createCitDoc(t, srv.idx, kp, "/a", 1, clock,
		append([]blob.OpMap{citTitleOp(t, "A")}, citLinkOps("F6", "see discussion", aIRI+"#PB")...)...)

	// A republish carries the target's genesis but has no heads.
	mirror, err := blob.NewRefRedirect(bob, 1, a.genesis, bob.Principal(), "/mirror", blob.RedirectTarget{Space: kp.Principal(), Path: "/a", Republish: true}, clock.next(), blob.VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, srv.idx.Put(ctx, mirror))
	mirror2, err := blob.NewRefRedirect(kp, 1, a.genesis, kp.Principal(), "/mirror2", blob.RedirectTarget{Space: kp.Principal(), Path: "/a", Republish: true}, clock.next(), blob.VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, srv.idx.Put(ctx, mirror2))

	got := refCitations(listCitationsAll(t, srv, a.iri()))
	require.Len(t, got, 1)
	require.Equal(t, a.iri(), got[0].Source)
}

func TestListCitations_SourceMovedReportsNewPath(t *testing.T) {
	t.Parallel()

	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()

	a := createCitDoc(t, srv.idx, kp, "/a", 1, clock, append([]blob.OpMap{citTitleOp(t, "A")}, citBlockOps("b1", "target block")...)...)
	s := createCitDoc(t, srv.idx, kp, "/s", 1, clock, citLinkOps("L1", "to A", a.iri()+"#b1")...)

	s.moveTo(t, clock, "/s2")
	got := refCitations(listCitationsAll(t, srv, a.iri()))
	require.Len(t, got, 1, "the old-path and new-path Refs head the same Change and collapse into one row")
	require.Equal(t, citIRI(kp, "/s2"), got[0].Source)

	s.moveTo(t, clock, "/s3")
	got = refCitations(listCitationsAll(t, srv, a.iri()))
	require.Len(t, got, 1)
	require.Equal(t, citIRI(kp, "/s3"), got[0].Source, "multi-hop moves resolve to the final address")
}

// A document that links to A before A moves keeps citing A at its new address: the
// link is indexed against A's old path, and the move leaves a redirect there. Before
// the fix only comments followed the redirect chain, so a project embedding an issue
// disappeared from the issue's connections once the issue was renamed.
func TestListCitations_TargetMovedKeepsCitationsToOldPath(t *testing.T) {
	t.Parallel()

	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()

	a := createCitDoc(t, srv.idx, kp, "/a", 1, clock, append([]blob.OpMap{citTitleOp(t, "A")}, citBlockOps("b1", "target block")...)...)
	oldIRI := a.iri()
	s := createCitDoc(t, srv.idx, kp, "/s", 1, clock, citLinkOps("L1", "to A", oldIRI+"#b1")...)

	a.moveTo(t, clock, "/a2")
	got := refCitations(listCitationsAll(t, srv, a.iri()))
	require.Len(t, got, 1, "the link to the old path is a citation of the moved document")
	require.Equal(t, s.iri(), got[0].Source)
	require.Equal(t, "L1", got[0].SourceContext)
	require.Equal(t, a.iri(), got[0].Target)

	a.moveTo(t, clock, "/a3")
	got = refCitations(listCitationsAll(t, srv, a.iri()))
	require.Len(t, got, 1, "multi-hop moves still collect links to the first address")
	require.Equal(t, s.iri(), got[0].Source)

	require.Len(t, refCitations(listCitationsAll(t, srv, oldIRI)), 1, "the old path keeps reporting its own links")
}

// Once another document is published at the address A moved away from, links to that
// address belong to the new document: the redirect is no longer the latest generation.
func TestListCitations_TargetOldPathReused(t *testing.T) {
	t.Parallel()

	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()

	a := createCitDoc(t, srv.idx, kp, "/a", 1, clock, append([]blob.OpMap{citTitleOp(t, "A")}, citBlockOps("b1", "target block")...)...)
	s := createCitDoc(t, srv.idx, kp, "/s", 1, clock, citLinkOps("L1", "to A", a.iri()+"#b1")...)

	a.moveTo(t, clock, "/a2")
	require.Len(t, refCitations(listCitationsAll(t, srv, a.iri())), 1, "the link follows the move while the old path redirects")

	b := createCitDoc(t, srv.idx, kp, "/a", 2, clock, citTitleOp(t, "B"))
	require.Empty(t, refCitations(listCitationsAll(t, srv, a.iri())), "the moved document must not keep links to a reused path")
	got := refCitations(listCitationsAll(t, srv, b.iri()))
	require.Len(t, got, 1)
	require.Equal(t, s.iri(), got[0].Source)
}

// A republished copy redirects to the original while staying alive, so a link to the copy
// is a citation of the original too, as comments on the copy already are. The copy still
// reports the link made to its own address.
func TestListCitations_LinkToRepublishedCopyCitesOriginal(t *testing.T) {
	t.Parallel()

	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	bob := coretest.NewTester("bob").Account
	clock := newCitClock()

	a := createCitDoc(t, srv.idx, kp, "/a", 1, clock, append([]blob.OpMap{citTitleOp(t, "A")}, citBlockOps("b1", "target block")...)...)
	mirror, err := blob.NewRefRedirect(bob, 1, a.genesis, bob.Principal(), "/mirror", blob.RedirectTarget{Space: kp.Principal(), Path: "/a", Republish: true}, clock.next(), blob.VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, srv.idx.Put(t.Context(), mirror))

	mirrorIRI := citIRI(bob, "/mirror")
	s := createCitDoc(t, srv.idx, kp, "/s", 1, clock, citLinkOps("L1", "to the copy", mirrorIRI+"#b1")...)

	for _, iri := range []string{a.iri(), mirrorIRI} {
		got := refCitations(listCitationsAll(t, srv, iri))
		require.Len(t, got, 1, "citations of %s", iri)
		require.Equal(t, s.iri(), got[0].Source)
	}
}

// A path can redirect to an unrelated document, so a link to it may name a version that is
// not in the target's history. That link is still a citation, with no block revision, and it
// must not fail the request.
func TestListCitations_RedirectFromAnotherDocumentWithVersionedLink(t *testing.T) {
	t.Parallel()

	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()

	a := createCitDoc(t, srv.idx, kp, "/a", 1, clock, append([]blob.OpMap{citTitleOp(t, "A")}, citBlockOps("a1", "block of A")...)...)
	b := createCitDoc(t, srv.idx, kp, "/b", 1, clock, append([]blob.OpMap{citTitleOp(t, "B")}, citBlockOps("b1", "block of B")...)...)
	s := createCitDoc(t, srv.idx, kp, "/s", 1, clock, citLinkOps("L1", "to B", b.iri()+"?v="+b.head.String()+"#b1")...)

	redirect, err := blob.NewRefRedirect(kp, b.generation, b.genesis, kp.Principal(), b.path, blob.RedirectTarget{Space: kp.Principal(), Path: a.path}, clock.next(), blob.VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, srv.idx.Put(t.Context(), redirect))

	got := refCitations(listCitationsAll(t, srv, a.iri()))
	require.Len(t, got, 1)
	require.Equal(t, s.iri(), got[0].Source)
	require.Equal(t, b.head.String(), got[0].TargetVersion)
	require.Empty(t, got[0].TargetBlockRevision, "the version does not belong to the target")
}

func TestListCitations_SourceDeletedAndRecreated(t *testing.T) {
	t.Parallel()

	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()

	a := createCitDoc(t, srv.idx, kp, "/a", 1, clock,
		append([]blob.OpMap{citTitleOp(t, "A")}, append(citBlockOps("b1", "one"), citBlockOps("b2", "two")...)...)...)
	s := createCitDoc(t, srv.idx, kp, "/s", 1, clock, citLinkOps("L1", "to A", a.iri()+"#b1")...)
	require.Len(t, refCitations(listCitationsAll(t, srv, a.iri())), 1)

	s.tombstone(t, clock)
	require.Empty(t, refCitations(listCitationsAll(t, srv, a.iri())), "a deleted document does not cite")

	s2 := createCitDoc(t, srv.idx, kp, "/s", 2, clock, citLinkOps("L2", "to A again", a.iri()+"#b2")...)
	got := refCitations(listCitationsAll(t, srv, a.iri()))
	require.Len(t, got, 1, "only the re-created generation's link counts")
	require.Equal(t, "b2", got[0].TargetFragment)
	require.Equal(t, s2.iri(), got[0].Source)
	require.Equal(t, s2.ref.String(), got[0].SourceBlob.Cid)

	t.Run("Undelete", func(t *testing.T) {
		srv := newTestDocsAPI(t, "bob")
		kp := srv.me.Account
		clock := newCitClock()

		a := createCitDoc(t, srv.idx, kp, "/a", 1, clock, append([]blob.OpMap{citTitleOp(t, "A")}, citBlockOps("b1", "one")...)...)
		s := createCitDoc(t, srv.idx, kp, "/s", 1, clock, citLinkOps("L1", "to A", a.iri()+"#b1")...)

		s.tombstone(t, clock)
		require.Empty(t, refCitations(listCitationsAll(t, srv, a.iri())))

		s.publishRef(t, clock)
		got := refCitations(listCitationsAll(t, srv, a.iri()))
		require.Len(t, got, 1, "an alive Ref after the tombstone restores the citation")
		require.Equal(t, "b1", got[0].TargetFragment)
	})
}

func TestListCitations_UnheadedChangeResolvesThroughDescendant(t *testing.T) {
	t.Parallel()

	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	ctx := context.Background()
	clock := newCitClock()

	a := createCitDoc(t, srv.idx, kp, "/a", 1, clock, append([]blob.OpMap{citTitleOp(t, "A")}, citBlockOps("b1", "one")...)...)

	// Change 1 carries the link, Change 2 builds on it, and only Change 2 is
	// ever headed by a Ref (the shape of a peer that synced the latest Ref only).
	ops1 := citLinkOps("L1", "to A", a.iri()+"#b1")
	ch1, err := blob.NewChange(kp, cid.Undef, nil, 0, blob.ChangeBody{OpCount: len(ops1), Ops: ops1}, clock.next())
	require.NoError(t, err)
	require.NoError(t, srv.idx.Put(ctx, ch1))
	ops2 := citBlockOps("L1", "replaced the link")
	ch2, err := blob.NewChange(kp, ch1.CID, []cid.Cid{ch1.CID}, 1, blob.ChangeBody{OpCount: len(ops2), Ops: ops2}, clock.next())
	require.NoError(t, err)
	require.NoError(t, srv.idx.Put(ctx, ch2))
	ref, err := blob.NewRef(kp, 1, ch1.CID, kp.Principal(), "/s", []cid.Cid{ch2.CID}, clock.next(), blob.VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, srv.idx.Put(ctx, ref))

	got := refCitations(listCitationsAll(t, srv, a.iri()))
	require.Len(t, got, 1)
	require.Equal(t, citIRI(kp, "/s"), got[0].Source)
	require.Equal(t, ref.CID.String(), got[0].SourceBlob.Cid, "attributed through the Ref heading the descendant")
	require.Equal(t, ch1.CID.String(), got[0].GetSourceVersion())
	doc, err := srv.GetDocument(ctx, &pb.GetDocumentRequest{Account: kp.Principal().String(), Path: "/s", Version: got[0].GetSourceVersion()})
	require.NoError(t, err)
	require.Len(t, doc.Content, 1)
	require.Equal(t, a.iri()+"#b1", doc.Content[0].Block.Link)

	// A Change that no local document's history contains is not a citation.
	ops3 := citLinkOps("L9", "orphan link", a.iri()+"#b1")
	orphan, err := blob.NewChange(kp, cid.Undef, nil, 0, blob.ChangeBody{OpCount: len(ops3), Ops: ops3}, clock.next())
	require.NoError(t, err)
	require.NoError(t, srv.idx.Put(ctx, orphan))

	got = refCitations(listCitationsAll(t, srv, a.iri()))
	require.Len(t, got, 1)
	require.Equal(t, "L1", got[0].SourceContext)
}

func TestListCitations_PaginatesAttributedRows(t *testing.T) {
	t.Parallel()

	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()

	a := createCitDoc(t, srv.idx, kp, "/a", 1, clock,
		append([]blob.OpMap{citTitleOp(t, "A")}, append(citBlockOps("b1", "one"), append(citBlockOps("b2", "two"), citBlockOps("b3", "three")...)...)...)...)
	var ops []blob.OpMap
	ops = append(ops, citLinkOps("L1", "one", a.iri()+"#b1")...)
	ops = append(ops, citLinkOps("L2", "two", a.iri()+"#b2")...)
	ops = append(ops, citLinkOps("L3", "three", a.iri()+"#b3")...)
	b := createCitDocOnGenesis(t, srv.idx, kp, "/b", 1, a.genesis, clock, ops...)

	seen := map[string]bool{}
	var token string
	for i := 0; i < 10; i++ {
		res, err := srv.ListCitations(context.Background(), &pb.ListCitationsRequest{Iri: a.iri(), PageSize: 1, PageToken: token})
		require.NoError(t, err)
		for _, c := range res.Citations {
			require.Equal(t, b.iri(), c.Source)
			seen[c.TargetFragment] = true
		}
		token = res.NextPageToken
		if token == "" {
			break
		}
	}
	require.Empty(t, token, "pagination must terminate")
	require.Equal(t, map[string]bool{"b1": true, "b2": true, "b3": true}, seen)
}

func TestListCitations_OneCitationPerCitingBlock(t *testing.T) {
	t.Parallel()

	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()

	// A paper cites one bibliography entry from two paragraphs, the second one twice.
	aIRI := citIRI(kp, "/a")
	p2 := blob.Block{ID_Good: "P2", Type: "paragraph", Text: "see [1] and again [1]", Annotations: []blob.Annotation{
		{Type: "Link", Link: aIRI + "#R1", Starts: []int32{4}, Ends: []int32{7}},
		{Type: "Link", Link: aIRI + "#R1", Starts: []int32{18}, Ends: []int32{21}},
	}}
	ops := []blob.OpMap{citTitleOp(t, "A")}
	ops = append(ops, citBlockOps("R1", "[1] An entry")...)
	ops = append(ops, citLinkOps("P1", "see [1]", aIRI+"#R1")...)
	ops = append(ops, blob.NewOpMoveBlocks("", []string{"P2"}, nil), blob.NewOpReplaceBlock(p2))
	a := createCitDoc(t, srv.idx, kp, "/a", 1, clock, ops...)

	got := refCitations(listCitationsAll(t, srv, a.iri()))
	require.Len(t, got, 2, "one citation per citing block: not per link, not per document")
	require.ElementsMatch(t, []string{"P1", "P2"}, []string{got[0].SourceContext, got[1].SourceContext})
	for _, c := range got {
		require.Equal(t, a.iri(), c.Source)
		require.Equal(t, "R1", c.TargetFragment)
	}

	// Editing a citing paragraph republishes its link in a new Change headed by a
	// new Ref of the same document. That is the same citation, not a third one.
	a.edit(t, clock, citLinkOps("P1", "see [1], edited", aIRI+"#R1")...)
	got = refCitations(listCitationsAll(t, srv, a.iri()))
	require.Len(t, got, 2)
	require.ElementsMatch(t, []string{"P1", "P2"}, []string{got[0].SourceContext, got[1].SourceContext})
}

// commentCitations returns only the Comment-typed citations, mirroring refCitations.
func commentCitations(cs []*pb.Citation) []*pb.Citation {
	var out []*pb.Citation

	for _, c := range cs {
		if c.SourceType == "Comment" {
			out = append(out, c)
		}
	}

	return out
}

// A comment written on document B whose body links to document A must report B as its
// source document, not A. Before the fix, the Comment arm of qListCitationsTpl selected
// the requested target's IRI as source_iri, so every comment citation claimed the target
// as its home (seed-hypermedia/seed#921).
func TestListCitations_CommentSourceDocumentIsCommentTarget(t *testing.T) {
	t.Parallel()

	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()

	a := createCitDoc(t, srv.idx, kp, "/a", 1, clock, append([]blob.OpMap{citTitleOp(t, "A")}, citBlockOps("b1", "target block")...)...)
	b := createCitDoc(t, srv.idx, kp, "/b", 1, clock, citTitleOp(t, "B"))

	// A comment on B whose body links to A. The link is indexed as a resource_link
	// from the comment blob to A, so listing citations of A returns it.
	commentBody := []blob.CommentBlock{
		{Block: blob.Block{ID_Good: "c1", Type: "paragraph", Text: "see A", Link: a.iri() + "#b1"}},
	}
	comment := mustCreateComment(context.Background(), t, srv.idx, &srv.me, "", b.kp.Principal(), "/b", []cid.Cid{b.head}, cid.Undef, cid.Undef, commentBody, clock.next())

	tsid := blob.NewTSID(comment.Decoded.BlobTime(), comment.Data)
	commentID := b.kp.Principal().String() + "/" + tsid.String()

	got := commentCitations(listCitationsAll(t, srv, a.iri()))
	require.Len(t, got, 1, "the comment on B that links to A is one citation of A")
	require.Equal(t, "hm://"+commentID, got[0].Source)
	require.Equal(t, b.iri(), got[0].SourceDocument, "the source document is B, where the comment lives, not A which it links to")
	require.Equal(t, "b1", got[0].TargetFragment)
}

// A comment written directly on document A that links to a block of A reports A as its
// source document. This is the case the e2e test already covers for a moved document; here
// it is asserted without a move so the two cases (comment on B vs comment on A) are
// distinguished by their SourceDocument, which was impossible before the fix.
func TestListCitations_CommentOnSameDocumentReportsItAsSource(t *testing.T) {
	t.Parallel()

	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()

	a := createCitDoc(t, srv.idx, kp, "/a", 1, clock, append([]blob.OpMap{citTitleOp(t, "A")}, citBlockOps("b1", "target block")...)...)

	commentBody := []blob.CommentBlock{
		{Block: blob.Block{ID_Good: "c1", Type: "paragraph", Text: "see A", Link: a.iri() + "#b1"}},
	}
	comment := mustCreateComment(context.Background(), t, srv.idx, &srv.me, "", a.kp.Principal(), "/a", []cid.Cid{a.head}, cid.Undef, cid.Undef, commentBody, clock.next())

	tsid := blob.NewTSID(comment.Decoded.BlobTime(), comment.Data)
	commentID := a.kp.Principal().String() + "/" + tsid.String()

	// A comment on A produces two resource_links to A: comment/target (the comment's own
	// target, no fragment) and comment/paragraph (the body link to A#b1). Both are citations
	// of A, and both must report A as their source document.
	got := commentCitations(listCitationsAll(t, srv, a.iri()))
	require.Len(t, got, 2)
	for _, c := range got {
		require.Equal(t, "hm://"+commentID, c.Source)
		require.Equal(t, a.iri(), c.SourceDocument, "a comment on A reports A as its source document")
	}
}

func TestListCitations_ParagraphScopeAcrossVersions(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()
	target := createCitDoc(t, srv.idx, kp, "/target", 1, clock, citBlockOps("para", "first revision")...)
	old := target.head.String()
	target.edit(t, clock, citBlockOps("para", "second revision")...)
	source := createCitDoc(t, srv.idx, kp, "/source", 1, clock,
		slices.Concat(
			citLinkOps("L1", "document only", target.iri()),
			citLinkOps("L2", "old revision", target.iri()+"?v="+old+"#para[1:2]"),
			citLinkOps("L3", "new revision", target.iri()+"?v="+target.head.String()+"#para+"),
			citLinkOps("L4", "different block", target.iri()+"#paraLong"),
		)...)
	commentBody := []blob.CommentBlock{{Block: blob.Block{ID_Good: "comment", Type: "paragraph", Text: "see paragraph", Link: target.iri() + "#para"}}}
	comment := mustCreateComment(ctx, t, srv.idx, &srv.me, "", kp.Principal(), "/source", []cid.Cid{source.head}, cid.Undef, cid.Undef, commentBody, clock.next())
	commentID := kp.Principal().String() + "/" + blob.NewTSID(comment.Decoded.BlobTime(), comment.Data).String()

	for _, reverse := range []bool{false, true} {
		var token string
		var fragments []string

		for range 3 {
			res, err := srv.ListCitations(ctx, &pb.ListCitationsRequest{
				Iri: target.iri() + "?v=" + old + "#para", PageSize: 1, PageToken: token, ReverseOrder: reverse,
			})
			require.NoError(t, err)
			require.Len(t, res.Citations, 1)
			c := res.Citations[0]
			fragments = append(fragments, c.TargetFragment)

			if c.SourceType == "Comment" {
				require.Equal(t, "hm://"+commentID, c.Source)
				require.Equal(t, source.iri(), c.SourceDocument)
			}

			token = res.NextPageToken
		}

		require.Empty(t, token)
		require.ElementsMatch(t, []string{"para[1:2]", "para+", "para"}, fragments)
	}
}

func TestListCitations_SourceVersionOpensCitingBlock(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()
	target := createCitDoc(t, srv.idx, kp, "/target", 1, clock, citTitleOp(t, "Target"))
	source := createCitDoc(t, srv.idx, kp, "/source", 1, clock, citLinkOps("L1", "the original link", target.iri())...)
	wantVersion := source.head.String()
	source.edit(t, clock, citBlockOps("L1", "replaced the link")...)

	citations := refCitations(listCitationsAll(t, srv, target.iri()))
	require.Len(t, citations, 1)
	c := citations[0]
	require.Equal(t, source.iri(), c.Source)
	require.Equal(t, "L1", c.SourceContext)
	require.Equal(t, wantVersion, c.GetSourceVersion())
	require.NotEqual(t, c.SourceBlob.Cid, c.GetSourceVersion())
	doc, err := srv.GetDocument(ctx, &pb.GetDocumentRequest{
		Account: kp.Principal().String(), Path: "/source", Version: c.GetSourceVersion(),
	})
	require.NoError(t, err)
	require.Len(t, doc.Content, 1)
	require.Equal(t, c.SourceContext, doc.Content[0].Block.Id)
	require.Equal(t, "the original link", doc.Content[0].Block.Text)
}

func TestListCitations_ParagraphSkipsDeletedCommentBeforePaging(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()
	target := createCitDoc(t, srv.idx, kp, "/target", 1, clock, citBlockOps("para", "target paragraph")...)
	host := createCitDoc(t, srv.idx, kp, "/host", 1, clock, citTitleOp(t, "Discussion"))
	body := []blob.CommentBlock{{Block: blob.Block{ID_Good: "link", Type: "paragraph", Text: "see paragraph", Link: target.iri() + "#para"}}}
	comment := mustCreateComment(ctx, t, srv.idx, &srv.me, "", kp.Principal(), host.path, []cid.Cid{host.head}, cid.Undef, cid.Undef, body, clock.next())
	req := &pb.ListCitationsRequest{Iri: target.iri() + "#para", PageSize: 1}
	before, err := srv.ListCitations(ctx, req)
	require.NoError(t, err)
	require.Len(t, before.Citations, 1)
	id := blob.NewTSID(comment.Decoded.BlobTime(), comment.Data)
	mustCreateComment(ctx, t, srv.idx, &srv.me, id, kp.Principal(), host.path, []cid.Cid{host.head}, cid.Undef, cid.Undef, nil, clock.next())
	for _, reverse := range []bool{false, true} {
		req.ReverseOrder = reverse
		after, err := srv.ListCitations(ctx, req)
		require.NoError(t, err)
		require.Empty(t, after.Citations)
		require.Empty(t, after.NextPageToken)
	}
}

func TestListCitations_MovedTargetKeepsExactDocumentLinks(t *testing.T) {
	t.Parallel()
	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()
	target := createCitDoc(t, srv.idx, kp, "/target", 1, clock, citBlockOps("para", "target paragraph")...)
	old := target.iri()
	source := createCitDoc(t, srv.idx, kp, "/source", 1, clock, citLinkOps("L1", "the link", old+"#para")...)
	target.moveTo(t, clock, "/moved")
	host := createCitDoc(t, srv.idx, kp, "/host", 1, clock, citTitleOp(t, "Discussion"))
	body := []blob.CommentBlock{{Block: blob.Block{ID_Good: "link", Type: "paragraph", Link: old + "#para", Text: "see target"}}}
	mustCreateComment(t.Context(), t, srv.idx, &srv.me, "", kp.Principal(), host.path, []cid.Cid{host.head}, cid.Undef, cid.Undef, body, clock.next())
	rows := listCitationsAll(t, srv, old+"#para")
	require.Len(t, rows, 1)
	require.Equal(t, "Ref", rows[0].SourceType)
	require.Equal(t, source.iri(), rows[0].Source)
	require.Equal(t, old, rows[0].Target)
	// Both kinds follow the alias when listing the new address. As on main,
	// document citations report the requested address; comments report the
	// address written in the body.
	rows = listCitationsAll(t, srv, target.iri()+"#para")
	require.Len(t, rows, 2)
	refs := refCitations(rows)
	require.Len(t, refs, 1)
	require.Equal(t, source.iri(), refs[0].Source)
	require.Equal(t, target.iri(), refs[0].Target)
	for _, row := range rows {
		require.Equal(t, "para", row.TargetFragment)

		if row.SourceType != "Ref" {
			require.Equal(t, "Comment", row.SourceType)
			require.Equal(t, old, row.Target)
		}
	}
}

func TestListCitations_MovedSourceIsUniqueAcrossPages(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()
	target := createCitDoc(t, srv.idx, kp, "/target", 1, clock, citBlockOps("para", "target paragraph")...)
	source := createCitDoc(t, srv.idx, kp, "/source", 1, clock, citLinkOps("L1", "the link", target.iri()+"#para")...)
	other := createCitDoc(t, srv.idx, kp, "/other", 1, clock, citLinkOps("L1", "another link", target.iri()+"#para")...)
	source.moveTo(t, clock, "/moved")
	source.edit(t, clock, citLinkOps("L1", "edited citation text", target.iri()+"#para")...)
	var asc, desc []*pb.Citation

	for _, reverse := range []bool{false, true} {
		req := &pb.ListCitationsRequest{Iri: target.iri() + "#para", PageSize: 1, ReverseOrder: reverse}
		var sources []string

		for range 2 {
			res, err := srv.ListCitations(ctx, req)
			require.NoError(t, err)
			require.Len(t, res.Citations, 1)
			sources = append(sources, res.Citations[0].Source)

			if reverse {
				desc = append(desc, res.Citations[0])
			} else {
				asc = append(asc, res.Citations[0])
			}

			req.PageToken = res.NextPageToken
		}

		require.Empty(t, req.PageToken)
		require.ElementsMatch(t, []string{source.iri(), other.iri()}, sources)
	}

	for i, row := range asc {
		require.True(t, proto.Equal(row, desc[len(desc)-1-i]), "ascending %v did not match descending %v", asc, desc)
	}
}

func TestListCitations_ParagraphTargetUsesCitationFields(t *testing.T) {
	t.Parallel()
	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()
	target := createCitDoc(t, srv.idx, kp, "/target", 1, clock, citBlockOps("para", "old paragraph")...)
	old := target.head.String()
	target.edit(t, clock, citBlockOps("para", "new paragraph")...)
	latest := target.head.String()
	createCitDoc(t, srv.idx, kp, "/source", 1, clock, citLinkOps("L1", "the link", target.iri()+"?v="+latest+"#para+")...)
	rows := listCitationsAll(t, srv, target.iri()+"?v="+old+"#para")
	require.Len(t, rows, 1)
	require.Equal(t, target.iri(), rows[0].Target)
	require.Equal(t, latest, rows[0].TargetVersion)
	require.Equal(t, "para+", rows[0].TargetFragment)
}

func TestListCitations_EditedCommentUsesCurrentLinks(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()
	oldTarget := createCitDoc(t, srv.idx, kp, "/old", 1, clock, citTitleOp(t, "Old target"))
	newTarget := createCitDoc(t, srv.idx, kp, "/new", 1, clock, citTitleOp(t, "New target"))
	host := createCitDoc(t, srv.idx, kp, "/host", 1, clock, citTitleOp(t, "Discussion"))
	save := func(id blob.TSID, link string) {
		t.Helper()
		body := []blob.CommentBlock{{Block: blob.Block{ID_Good: "link", Type: "paragraph", Text: "see target", Link: link}}}
		mustCreateComment(ctx, t, srv.idx, &srv.me, id, kp.Principal(), host.path, []cid.Cid{host.head}, cid.Undef, cid.Undef, body, clock.next())
	}
	body := []blob.CommentBlock{{Block: blob.Block{ID_Good: "link", Type: "paragraph", Text: "see target", Link: oldTarget.iri()}}}
	original := mustCreateComment(ctx, t, srv.idx, &srv.me, "", kp.Principal(), host.path, []cid.Cid{host.head}, cid.Undef, cid.Undef, body, clock.next())
	list := func(iri string) *pb.ListCitationsResponse {
		t.Helper()
		result, err := srv.ListCitations(ctx, &pb.ListCitationsRequest{Iri: iri, PageSize: 1})
		require.NoError(t, err)
		return result
	}
	require.Len(t, list(oldTarget.iri()).Citations, 1)
	save(blob.NewTSID(original.Decoded.BlobTime(), original.Data), newTarget.iri())
	after := list(oldTarget.iri())
	require.Empty(t, after.Citations, "editing a comment must remove citations from its superseded body")
	require.Empty(t, after.NextPageToken)
	require.Len(t, list(newTarget.iri()).Citations, 1)
}

func TestListCitations_UnreadableCurrentCommentDoesNotRestoreOldLinks(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	srv := newTestDocsAPIWithConfig(t, "alice", config.Base{ServerMode: true})
	kp := srv.me.Account
	owner := kp.Principal()
	clock := newCitClock()
	target := createCitDoc(t, srv.idx, kp, "/target", 1, clock, citTitleOp(t, "Target"))
	host := createCitDoc(t, srv.idx, kp, "/host", 1, clock, citTitleOp(t, "Discussion"))
	body := []blob.CommentBlock{{Block: blob.Block{ID_Good: "link", Type: "paragraph", Link: target.iri(), Text: "see target"}}}
	first := mustCreateComment(ctx, t, srv.idx, &srv.me, "", owner, host.path, []cid.Cid{host.head}, cid.Undef, cid.Undef, body, clock.next())
	require.Len(t, listCitationsAll(t, srv, target.iri()), 1)
	edit, err := blob.NewComment(kp, first.TSID(), owner, owner, host.path, []cid.Cid{host.head}, cid.Undef, cid.Undef, body, blob.VisibilityPrivate, clock.next())
	require.NoError(t, err)
	require.NoError(t, srv.idx.Put(ctx, edit))
	require.Empty(t, listCitationsAll(t, srv, target.iri()))
}

func TestListCitations_PinnedEnrichmentIndependentOfOrder(t *testing.T) {
	t.Parallel()
	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()
	target := createCitDoc(t, srv.idx, kp, "/target", 1, clock, citBlockOps("para", "target paragraph")...)
	var ops []blob.OpMap

	for i := range maxTargetVersionLoads + 1 {
		ops = append(ops, citLinkOps(fmt.Sprintf("link%d", i), "see pinned version", target.iri()+"?v="+target.head.String()+"#para")...)
		target.edit(t, clock, citBlockOps("para", fmt.Sprintf("updated target %d", i))...)
	}

	createCitDoc(t, srv.idx, kp, "/source", 1, clock, ops...)
	asc, err := srv.ListCitations(t.Context(), &pb.ListCitationsRequest{Iri: target.iri() + "#para", PageSize: 50})
	require.NoError(t, err)
	desc, err := srv.ListCitations(t.Context(), &pb.ListCitationsRequest{Iri: target.iri() + "#para", PageSize: 50, ReverseOrder: true})
	require.NoError(t, err)
	require.Len(t, asc.Citations, maxTargetVersionLoads+1)
	require.Len(t, desc.Citations, len(asc.Citations))
	enriched := 0
	for i, row := range asc.Citations {
		require.True(t, proto.Equal(row, desc.Citations[len(desc.Citations)-1-i]), "enrichment differs at %s", row.TargetVersion)

		if row.TargetBlockRevision != "" {
			enriched++
		}
	}

	require.Equal(t, maxTargetVersionLoads, enriched)
}

func TestListCitations_RedirectOnlySourceKeepsReadableRevision(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()
	target := createCitDoc(t, srv.idx, kp, "/target", 1, clock, citTitleOp(t, "Target"))
	source := createCitDoc(t, srv.idx, kp, "/source", 1, clock, citLinkOps("L1", "the link", target.iri())...)
	destination := createCitDoc(t, srv.idx, kp, "/destination", 1, clock, citBlockOps("different", "Unrelated history")...)
	redirect, err := blob.NewRefRedirect(kp, source.generation+1, source.genesis, kp.Principal(), source.path, blob.RedirectTarget{Space: kp.Principal(), Path: destination.path}, clock.next(), blob.VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, srv.idx.Put(ctx, redirect))

	// The original path can serve the pinned change even after the redirect.
	original, err := srv.GetDocument(ctx, &pb.GetDocumentRequest{Account: kp.Principal().String(), Path: source.path, Version: source.head.String()})
	require.NoError(t, err)
	require.Equal(t, "L1", original.Content[0].Block.Id)
	citations := refCitations(listCitationsAll(t, srv, target.iri()))
	require.Len(t, citations, 1)
	c := citations[0]
	path := strings.TrimPrefix(c.Source, citIRI(kp, ""))
	doc, err := srv.GetDocument(ctx, &pb.GetDocumentRequest{Account: kp.Principal().String(), Path: path, Version: c.GetSourceVersion()})
	require.NoError(t, err, "citation should open at its returned address and revision")
	require.Len(t, doc.Content, 1)
	require.Equal(t, c.SourceContext, doc.Content[0].Block.Id)
	require.Equal(t, target.iri(), doc.Content[0].Block.Link)
}

func TestListCitations_SkipsBlockDeletedInCitingEdit(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	srv := newTestDocsAPI(t, "alice")
	kp := srv.me.Account
	clock := newCitClock()
	target := createCitDoc(t, srv.idx, kp, "/target", 1, clock, citTitleOp(t, "Target"))
	source := createCitDoc(t, srv.idx, kp, "/source", 1, clock, citBlockOps("L1", "before")...)
	ops := []blob.OpMap{
		blob.NewOpReplaceBlock(blob.Block{ID_Good: "L1", Type: "paragraph", Text: "deleted link", Link: target.iri()}),
		blob.NewOpDeleteBlocks([]string{"L1"}),
	}
	source.edit(t, clock, append(ops, citLinkOps("L2", "surviving link", target.iri())...)...)
	doc, err := srv.GetDocument(ctx, &pb.GetDocumentRequest{Account: kp.Principal().String(), Path: source.path, Version: source.head.String()})
	require.NoError(t, err)
	require.Len(t, doc.Content, 1)
	require.Equal(t, "L2", doc.Content[0].Block.Id)

	citations := refCitations(listCitationsAll(t, srv, target.iri()))
	require.Len(t, citations, 1)
	require.Equal(t, "L2", citations[0].SourceContext)
}

func TestListCitations_SkipsLinksAbsentFromPinnedRevision(t *testing.T) {
	for _, tc := range []string{"parent-deleted", "replacement-overwritten"} {
		t.Run(tc, func(t *testing.T) {
			ctx := t.Context()
			srv := newTestDocsAPI(t, "alice")
			kp := srv.me.Account
			clock := newCitClock()
			target := createCitDoc(t, srv.idx, kp, "/target", 1, clock, citTitleOp(t, "Target"))
			source := createCitDoc(t, srv.idx, kp, "/source", 1, clock, citBlockOps("ROOT", "root")...)

			id := "ROOT"
			if tc == "parent-deleted" {
				id = "KID"
			}

			put := func(link string) blob.OpMap {
				return blob.NewOpReplaceBlock(blob.Block{ID_Good: id, Type: "paragraph", Text: "updated", Link: link})
			}
			if tc == "parent-deleted" {
				source.edit(t, clock, blob.NewOpMoveBlocks("ROOT", []string{id}, nil), put(target.iri()), blob.NewOpDeleteBlocks([]string{"ROOT"}))
			} else {
				source.edit(t, clock, put(target.iri()), put(""))
			}

			doc, err := srv.GetDocument(ctx, &pb.GetDocumentRequest{Account: kp.Principal().String(), Path: source.path, Version: source.head.String()})
			require.NoError(t, err)

			if tc == "parent-deleted" {
				require.Empty(t, doc.Content)
			} else {
				require.Len(t, doc.Content, 1)
				require.Empty(t, doc.Content[0].Block.Link)
			}

			require.Empty(t, refCitations(listCitationsAll(t, srv, target.iri())), "revision has no visible backlink")
		})
	}
}

func TestListCitations_UsesCanonicalInheritedPlacement(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name       string
		attach     bool
		deleteRoot bool
		tryCycle   bool
		want       bool
	}{
		{name: "ancestor already deleted", attach: true, deleteRoot: true},
		{name: "detached", attach: false},
		{name: "cyclic move cannot restore deleted parent", attach: true, deleteRoot: true, tryCycle: true},
		{name: "reachable by inherited placement", attach: true, want: true},
		{name: "cyclic move preserves reachable placement", attach: true, tryCycle: true, want: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			srv := newTestDocsAPI(t, "alice")
			kp := srv.me.Account
			clock := newCitClock()
			target := createCitDoc(t, srv.idx, kp, "/target", 1, clock, citTitleOp(t, "Target"))

			source := createCitDoc(t, srv.idx, kp, "/source", 1, clock, citBlockOps("ROOT", "root")...)
			if tc.attach {
				source.edit(t, clock, blob.NewOpMoveBlocks("ROOT", []string{"MID"}, nil), blob.NewOpMoveBlocks("MID", []string{"KID"}, nil))
			}

			if tc.deleteRoot {
				source.edit(t, clock, blob.NewOpDeleteBlocks([]string{"ROOT"}))
			}

			ops := []blob.OpMap{blob.NewOpReplaceBlock(blob.Block{ID_Good: "KID", Type: "paragraph", Text: "link", Link: target.iri()})}
			if tc.tryCycle {
				ops = append(ops, blob.NewOpMoveBlocks("KID", []string{"ROOT"}, nil))
			}

			source.edit(t, clock, ops...)
			doc, err := srv.GetDocument(ctx, &pb.GetDocumentRequest{Account: kp.Principal().String(), Path: source.path, Version: source.head.String()})
			require.NoError(t, err)

			citations := refCitations(listCitationsAll(t, srv, target.iri()))
			if tc.want {
				require.Len(t, doc.Content, 1)
				kid := doc.Content[0].Children[0].Children[0].Block
				require.Equal(t, "KID", kid.Id)
				require.Equal(t, target.iri(), kid.Link)
				require.Len(t, citations, 1)
				require.Equal(t, kid.Id, citations[0].SourceContext)
				require.Equal(t, source.head.String(), citations[0].SourceVersion)
			} else {
				for _, root := range doc.Content {
					require.NotEqual(t, "KID", root.Block.Id)
					require.Empty(t, root.Children)
				}

				require.Empty(t, citations)
			}
		})
	}
}

func TestListCitations_MergeReindexParity(t *testing.T) {
	for _, escape := range []bool{false, true} {
		name := "parent stays deleted"
		if escape {
			name = "child moved back to root"
		}

		t.Run(name, func(t *testing.T) {
			ctx := t.Context()
			srv := newTestDocsAPI(t, "alice")
			kp := srv.me.Account
			clock := newCitClock()
			target := createCitDoc(t, srv.idx, kp, "/target", 1, clock, citBlockOps("TARGET", "target")...)
			src := createCitDoc(t, srv.idx, kp, "/source", 1, clock, append(citBlockOps("ROOT", "root"), blob.NewOpMoveBlocks("ROOT", []string{"KID"}, nil))...)
			genesis := src.genesis
			makeChange := func(depth int, deps []cid.Cid, ops ...blob.OpMap) blob.Encoded[*blob.Change] {
				slices.SortFunc(deps, func(a, b cid.Cid) int { return cmp.Compare(a.KeyString(), b.KeyString()) })
				ch, err := blob.NewChange(kp, genesis, deps, depth, blob.ChangeBody{OpCount: len(ops), Ops: ops}, clock.next())
				require.NoError(t, err)
				return ch
			}
			a := makeChange(1, []cid.Cid{genesis}, blob.NewOpDeleteBlocks([]string{"ROOT"}))

			bOps := []blob.OpMap{citTitleOp(t, "branch B")}
			if escape {
				bOps = append(bOps, blob.NewOpMoveBlocks("", []string{"KID"}, nil))
			}

			b := makeChange(1, []cid.Cid{genesis}, bOps...)
			merge := makeChange(2, []cid.Cid{b.CID, a.CID}, blob.NewOpReplaceBlock(blob.Block{ID_Good: "KID", Type: "paragraph", Text: "link", Link: target.iri() + "#TARGET"}))
			// Store in noncausal order to exercise the stash path and a rebuild with the same input order.
			for _, ch := range []blob.Encoded[*blob.Change]{b, merge, a} {
				require.NoError(t, srv.idx.Put(ctx, ch))
			}

			src.head = merge.CID
			src.depth = 2
			src.publishRef(t, clock)
			req := &pb.ListCitationsRequest{Iri: target.iri() + "#TARGET", PageSize: 1}
			before, err := srv.ListCitations(ctx, req)
			require.NoError(t, err)

			expected := 0
			if escape {
				expected = 1
			}

			require.Len(t, before.Citations, expected)
			doc, err := srv.GetDocument(ctx, &pb.GetDocumentRequest{Account: kp.Principal().String(), Path: src.path, Version: merge.CID.String()})
			require.NoError(t, err)
			require.Len(t, doc.Content, expected)

			if escape {
				require.Equal(t, "KID", doc.Content[0].Block.Id)
				require.Equal(t, req.Iri, doc.Content[0].Block.Link)
				require.Equal(t, merge.CID.String(), before.Citations[0].SourceVersion)
				require.Equal(t, "KID", before.Citations[0].SourceContext)
			}

			require.NoError(t, srv.idx.Reindex(ctx))
			after, err := srv.ListCitations(ctx, req)
			require.NoError(t, err)
			require.True(t, proto.Equal(before, after), "before=%v after=%v", before, after)
		})
	}
}
