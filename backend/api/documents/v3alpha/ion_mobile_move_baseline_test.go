package documents

import (
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	documents "seed/backend/genproto/documents/v3alpha"
	"strings"
	"testing"
)

func TestIonMobileMoveSignedRefs(t *testing.T) {
	ctx := t.Context()
	s := newTestDocsAPI(t, "alice")
	space := s.me.Account.PublicKey.String()
	publishRedirectTestDoc(ctx, t, s, "main", space, "/dest", "Destination parent")
	read := func(t *testing.T, path string) *documents.Document {
		t.Helper()
		doc, err := s.GetDocument(ctx, &documents.GetDocumentRequest{Account: space, Path: path})
		require.NoError(t, err)
		return doc
	}
	place := func(doc *documents.Document, target string) error {
		_, err := s.CreateRef(ctx, &documents.CreateRefRequest{Account: space, Path: target, SigningKeyName: "main", Target: &documents.RefTarget{Target: &documents.RefTarget_Version_{Version: &documents.RefTarget_Version{Genesis: doc.Genesis, Version: doc.Version}}}})
		return err
	}
	t.Run("signed refs move a document and child when all writes finish", func(t *testing.T) {
		for _, suffix := range []string{"", "/child"} {
			old, dest := "/source"+suffix, "/dest/moved"+suffix
			doc := publishRedirectTestDoc(ctx, t, s, "main", space, old, "Original "+suffix)
			require.NoError(t, place(doc, dest))
			createRedirectRef(ctx, t, s, "main", space, old, space, dest, false)
			require.Equal(t, doc.Genesis, read(t, dest).Genesis)
			require.Equal(t, doc.Version, read(t, dest).Version)
			info, err := s.GetDocumentInfo(ctx, &documents.GetDocumentInfoRequest{Account: space, Path: old})
			require.NoError(t, err)
			require.NotNil(t, info.RedirectInfo)
			require.Equal(t, space, info.RedirectInfo.Account)
			require.Equal(t, dest, info.RedirectInfo.Path)
			require.False(t, info.RedirectInfo.Republish)
		}
	})
	t.Run("separate signed writes cannot reject a later collision atomically", func(t *testing.T) {
		root := publishRedirectTestDoc(ctx, t, s, "main", space, "/source-two", "Root")
		child := publishRedirectTestDoc(ctx, t, s, "main", space, "/source-two/child", "Child")
		require.NoError(t, place(root, "/dest/moved-two"))
		createRedirectRef(ctx, t, s, "main", space, "/source-two", space, "/dest/moved-two", false)
		competing := publishRedirectTestDoc(ctx, t, s, "main", space, "/dest/moved-two/child", "Concurrent destination")
		err := place(child, "/dest/moved-two/child")
		require.Equal(t, codes.FailedPrecondition, status.Code(err))
		require.True(t, strings.Contains(err.Error(), "different genesis"))
		require.Equal(t, child.Genesis, read(t, "/source-two/child").Genesis)
		require.Equal(t, competing.Genesis, read(t, "/dest/moved-two/child").Genesis)
		require.Equal(t, root.Genesis, read(t, "/dest/moved-two").Genesis)
		info, err := s.GetDocumentInfo(ctx, &documents.GetDocumentInfoRequest{Account: space, Path: "/source-two"})
		require.NoError(t, err)
		require.NotNil(t, info.RedirectInfo)
		require.Equal(t, "/dest/moved-two", info.RedirectInfo.Path)
	})
}
