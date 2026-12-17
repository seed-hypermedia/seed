package entities

import (
	"testing"

	"seed/backend/blob"
	documents "seed/backend/genproto/documents/v3alpha"
	entpb "seed/backend/genproto/entities/v1alpha"

	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
)

// Both APIs must resolve each comment's document identity, even when two
// different documents have occupied the same path.
func TestCommentSourceIdentity(t *testing.T) {
	t.Parallel()

	for _, scenario := range []string{"unrelated redirect", "reused source path", "reused intermediate path", "live alias", "deleted destination", "replaced without a live location"} {
		t.Run(scenario, func(t *testing.T) {
			svc := newTestServices(t, "alice")
			ctx := t.Context()
			kp := svc.me.Account
			clock := newTestClock()
			cited := createDoc(t, svc, kp, "/cited", 1, clock, titleOp(t, "Cited"))
			source := createDoc(t, svc, kp, "/source", 1, clock, titleOp(t, "Source"))

			comment := func(doc *testDoc) string {
				t.Helper()
				c, err := svc.documents.CreateComment(ctx, &documents.CreateCommentRequest{
					SigningKeyName: "main", TargetAccount: kp.Principal().String(),
					TargetPath: doc.path, TargetVersion: doc.head.String(),
					Content: []*documents.BlockNode{{Block: &documents.Block{
						Id: "body", Type: "paragraph", Text: "see cited", Link: cited.iri(),
					}}},
				})
				require.NoError(t, err)
				return "hm://" + c.Id
			}
			publishAt := func(path string) {
				t.Helper()
				ref, err := blob.NewRef(kp, 1, source.genesis, kp.Principal(), path, []cid.Cid{source.head}, clock.next(), blob.VisibilityDefault)
				require.NoError(t, err)
				require.NoError(t, svc.idx.Put(ctx, ref))
			}
			redirect := func(from, to string) {
				t.Helper()
				ref, err := blob.NewRefRedirect(kp, 1, source.genesis, kp.Principal(), from, blob.RedirectTarget{Space: kp.Principal(), Path: to}, clock.next())
				require.NoError(t, err)
				require.NoError(t, svc.idx.Put(ctx, ref))
			}

			id := comment(source)
			want := map[string]string{id: source.iri()}
			switch scenario {
			case "unrelated redirect":
				other := createDoc(t, svc, kp, "/unrelated", 1, clock, titleOp(t, "Unrelated"))
				require.NotEqual(t, source.genesis, other.genesis)
				redirect(source.path, other.path)
				listed, err := svc.documents.ListComments(ctx, &documents.ListCommentsRequest{TargetAccount: kp.Principal().String(), TargetPath: other.path})
				require.NoError(t, err)
				require.Empty(t, listed.Comments)
			case "reused source path":
				publishAt("/moved")
				redirect(source.path, "/moved")
				replacement := createDoc(t, svc, kp, source.path, 2, clock, titleOp(t, "Replacement"))
				want[id] = "hm://" + kp.Principal().String() + "/moved"
				want[comment(replacement)] = replacement.iri()
			case "reused intermediate path":
				publishAt("/middle")
				redirect(source.path, "/middle")
				publishAt("/final")
				redirect("/middle", "/final")
				createDoc(t, svc, kp, "/middle", 2, clock, titleOp(t, "Replacement"))
				want[id] = "hm://" + kp.Principal().String() + "/final"
			case "live alias":
				publishAt("/alias")
			case "deleted destination":
				publishAt("/moved")
				redirect(source.path, "/moved")
				ref, err := blob.NewRef(kp, 1, source.genesis, kp.Principal(), "/moved", nil, clock.next(), blob.VisibilityDefault)
				require.NoError(t, err)
				require.NoError(t, svc.idx.Put(ctx, ref))
			case "replaced without a live location":
				createDoc(t, svc, kp, source.path, 2, clock, titleOp(t, "Replacement"))
				want[id] = ""
			}

			for _, reverse := range []bool{false, true} {
				citations, err := svc.documents.ListCitations(ctx, &documents.ListCitationsRequest{Iri: cited.iri(), PageSize: 50, ReverseOrder: reverse})
				require.NoError(t, err)
				got := make(map[string]string)
				for _, c := range citations.Citations {
					if c.SourceType == "Comment" {
						got[c.Source] = c.SourceDocument
					}
				}

				require.Equal(t, want, got, "ListCitations reverse=%t", reverse)

				mentions, err := svc.entities.ListEntityMentions(ctx, &entpb.ListEntityMentionsRequest{Id: cited.iri(), PageSize: 50, ReverseOrder: reverse})
				require.NoError(t, err)
				got = make(map[string]string)
				for _, m := range mentions.Mentions {
					if m.SourceType == "Comment" {
						got[m.Source] = m.SourceDocument
					}
				}

				require.Equal(t, want, got, "ListEntityMentions reverse=%t", reverse)
			}
		})
	}
}
