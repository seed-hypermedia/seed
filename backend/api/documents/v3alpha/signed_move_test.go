package documents

import (
	"testing"
	"time"

	"seed/backend/api/apitest"
	"seed/backend/blob"
	"seed/backend/core/coretest"
	documents "seed/backend/genproto/documents/v3alpha"

	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestCommitSignedMove(t *testing.T) {
	for _, mode := range []string{"success", "collision", "new child", "edited child", "source-only writer", "scoped writer"} {
		t.Run(mode, func(t *testing.T) {
			ctx := t.Context()
			s := newTestDocsAPI(t, "alice")
			key := s.me.Account
			space := key.Principal()

			signer := key
			if mode == "source-only writer" || mode == "scoped writer" {
				signer = coretest.NewTester("bob").Account

				scopes := []string{"/source"}
				if mode == "scoped writer" {
					scopes = append(scopes, "/dest")
				}

				for _, scope := range scopes {
					grant, err := blob.NewCapability(key, signer.Principal(), space, scope, blob.RoleWriter, "Move test", time.Now().Round(blob.ClockPrecision))
					require.NoError(t, err)
					require.NoError(t, s.idx.Put(ctx, grant))
				}
			}

			publishRedirectTestDoc(ctx, t, s, "main", space.String(), "/dest", "Destination parent")
			root := publishRedirectTestDoc(ctx, t, s, "main", space.String(), "/source", "Root")
			child := publishRedirectTestDoc(ctx, t, s, "main", space.String(), "/source/child", "Child")
			read := func(p string) (*documents.Document, error) {
				return s.GetDocument(ctx, &documents.GetDocumentRequest{Account: space.String(), Path: p})
			}
			var entries []blob.SignedMoveEntry
			var signedCIDs []cid.Cid

			for i, doc := range []*documents.Document{root, child} {
				suffix := []string{"", "/child"}[i]
				genesis, err := cid.Decode(doc.Genesis)
				require.NoError(t, err)
				heads, err := blob.Version(doc.Version).Parse()
				require.NoError(t, err)
				generation := doc.GetGenerationInfo().GetGeneration()
				ts := time.Now().Add(time.Second).Round(blob.ClockPrecision)
				live, err := blob.NewRef(signer, generation, genesis, space, "/dest/moved"+suffix, heads, ts, blob.VisibilityDefault)
				require.NoError(t, err)
				redirect, err := blob.NewRefRedirect(signer, generation+1, genesis, space, "/source"+suffix, blob.RedirectTarget{Space: space, Path: "/dest/moved" + suffix}, ts, blob.VisibilityDefault)
				require.NoError(t, err)
				entries = append(entries, blob.SignedMoveEntry{Live: live.Data, Redirect: redirect.Data})
				signedCIDs = append(signedCIDs, live.CID, redirect.CID)
			}

			var collision *documents.Document

			want := codes.OK
			switch mode {
			case "source-only writer":
				want = codes.PermissionDenied
			case "collision":
				collision = publishRedirectTestDoc(ctx, t, s, "main", space.String(), "/dest/moved/extra", "Collision anywhere under new root")
				want = codes.AlreadyExists
			case "new child":
				publishRedirectTestDoc(ctx, t, s, "main", space.String(), "/source/new", "New child")
				want = codes.FailedPrecondition
			case "edited child":
				previousVersion := child.Version
				var err error

				child, err = s.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
					SigningKeyName: "main", Account: space.String(), Path: "/source/child", BaseVersion: previousVersion,
					Changes: []*documents.DocumentChange{{Op: &documents.DocumentChange_ReplaceBlock{
						ReplaceBlock: &documents.Block{Id: "a", Type: "paragraph", Text: "Edited child"},
					}}},
				})
				require.NoError(t, err)
				require.NotEqual(t, previousVersion, child.Version)
				want = codes.FailedPrecondition
			}

			err := s.idx.CommitSignedMove(ctx, space, signer.Principal(), "/source", "/dest/moved", entries)
			require.Equal(t, want, status.Code(err), "%v", err)
			for i, doc := range []*documents.Document{root, child} {
				suffix := []string{"", "/child"}[i]
				if want != codes.OK {
					old, err := read("/source" + suffix)
					require.NoError(t, err)
					require.Equal(t, doc.Version, old.Version)
					_, err = read("/dest/moved" + suffix)
					require.Equal(t, codes.NotFound, status.Code(err))
					continue
				}

				moved, err := read("/dest/moved" + suffix)
				require.NoError(t, err)
				require.Equal(t, doc.Version, moved.Version)
				require.Equal(t, doc.Genesis, moved.Genesis)
				old, err := s.GetDocumentInfo(ctx, &documents.GetDocumentInfoRequest{Account: space.String(), Path: "/source" + suffix})
				require.NoError(t, err)
				require.Equal(t, "/dest/moved"+suffix, old.GetRedirectInfo().GetPath())
				require.False(t, old.GetRedirectInfo().GetRepublish())
			}

			if collision != nil {
				occupied, err := read("/dest/moved/extra")
				require.NoError(t, err)
				require.Equal(t, collision.Version, occupied.Version)
				require.Equal(t, collision.Genesis, occupied.Genesis)
			}

			for _, c := range signedCIDs {
				has, err := s.idx.Has(ctx, c)
				require.NoError(t, err)
				require.Equal(t, want == codes.OK, has)
			}
		})
	}
}
