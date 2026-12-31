package documents

import (
	"context"
	"testing"

	"seed/backend/api/apitest"
	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/core/coretest"
	documents "seed/backend/genproto/documents/v3alpha"
	"seed/backend/keyline"
	"seed/backend/util/cclock"

	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// A service deployed beside a site's daemon, such as notify, reads what the
// node reads as the site server of a space: the documents and comments of a
// private space whose siteUrl names it, and nothing of a space that names
// another server.
func TestSiteServiceReadsAsSiteServer(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	alice := newTestDocsAPIWithConfig(t, "alice", config.Base{ServerMode: true})
	account := alice.me.Account.PublicKey.String()
	owner := blob.WithAuthenticatedCaller(ctx, alice.me.Account.Principal())

	profile, err := blob.NewProfile(alice.me.Account, "Alice", "", "", blob.ProfileSettings{Private: true, SiteURL: "https://alice.example.org/"}, cclock.New().MustNow())
	require.NoError(t, err)
	require.NoError(t, alice.idx.PlaceLocal(ctx, profile))

	publish := func(path string) *documents.Document {
		doc, err := alice.PublishDocumentChangeForTest(owner, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        account,
			Path:           path,
			Changes: []*documents.DocumentChange{{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Notes"},
			}}},
		})
		require.NoError(t, err)
		return doc
	}
	publish("")
	doc := publish("/notes")

	comment, err := alice.CreateComment(owner, &documents.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  account,
		TargetPath:     "/notes",
		TargetVersion:  doc.Version,
		Content: []*documents.BlockNode{{Block: &documents.Block{
			Id: "c1", Type: "paragraph", Text: "Only members read this",
		}}},
	})
	require.NoError(t, err)

	own := blob.WithSiteServerCaller(ctx, []keyline.Node{blob.DomainNode("alice.example.org")})
	other := blob.WithSiteServerCaller(ctx, []keyline.Node{blob.DomainNode("other.example.org")})
	none := blob.WithSiteServerCaller(ctx, nil)

	t.Run("the space's own server reads its documents and comments", func(t *testing.T) {
		got, err := alice.GetDocument(own, &documents.GetDocumentRequest{Account: account, Path: "/notes"})
		require.NoError(t, err)
		require.Equal(t, doc.Version, got.Version)

		gotComment, err := alice.GetComment(own, &documents.GetCommentRequest{Id: comment.Id})
		require.NoError(t, err)
		require.Equal(t, comment.Id, gotComment.Id)

		acc, err := alice.GetAccount(own, &documents.GetAccountRequest{Id: account})
		require.NoError(t, err)
		require.NotNil(t, acc.HomeDocumentInfo)
	})

	for name, caller := range map[string]context.Context{"another server": other, "a server of no space": none, "anonymous": ctx} {
		t.Run(name+" reads nothing of it", func(t *testing.T) {
			_, err := alice.GetDocument(caller, &documents.GetDocumentRequest{Account: account, Path: "/notes"})
			require.Equal(t, codes.PermissionDenied, status.Code(err))

			acc, err := alice.GetAccount(caller, &documents.GetAccountRequest{Id: account})
			require.NoError(t, err)
			require.Nil(t, acc.HomeDocumentInfo)
		})
	}

	t.Run("only those who read the private area are told they do", func(t *testing.T) {
		stranger := blob.WithAuthenticatedCaller(ctx, coretest.NewTester("bob").Account.Principal())

		for name, tc := range map[string]struct {
			caller context.Context
			want   bool
		}{
			"the space's own server": {own, true},
			"a member":               {owner, true},
			"another server":         {other, false},
			"a server of no space":   {none, false},
			"a stranger":             {stranger, false},
			"anonymous":              {ctx, false},
		} {
			resp, err := alice.CheckPrivateAccess(tc.caller, &documents.CheckPrivateAccessRequest{Account: account})
			require.NoError(t, err, name)
			require.Equal(t, tc.want, resp.Allowed, name)
		}

		// A space this node has never heard of is covered by nobody.
		unknown := coretest.NewTester("carol").Account.PublicKey.String()
		resp, err := alice.CheckPrivateAccess(own, &documents.CheckPrivateAccessRequest{Account: unknown})
		require.NoError(t, err)
		require.False(t, resp.Allowed)
	})

	t.Run("readers of a closed blob", func(t *testing.T) {
		bob := coretest.NewTester("bob").Account.PublicKey.String()

		resp, err := alice.CheckBlobReaders(own, &documents.CheckBlobReadersRequest{Cid: comment.Version, Accounts: []string{bob, account}})
		require.NoError(t, err)
		require.False(t, resp.Open)
		require.Equal(t, []string{account}, resp.Readers, "the owner is a private member, bob isn't")

		resp, err = alice.CheckBlobReaders(owner, &documents.CheckBlobReadersRequest{Cid: comment.Version, Accounts: []string{bob}})
		require.NoError(t, err, "a member may ask too")
		require.Empty(t, resp.Readers)

		for name, caller := range map[string]context.Context{"another server": other, "anonymous": ctx} {
			_, err := alice.CheckBlobReaders(caller, &documents.CheckBlobReadersRequest{Cid: comment.Version, Accounts: []string{account}})
			require.Equal(t, codes.NotFound, status.Code(err), "%s must not learn who the members are", name)
		}
	})

	t.Run("everyone reads an open blob", func(t *testing.T) {
		bob := newTestDocsAPIWithConfig(t, "bob", config.Base{ServerMode: true})
		bobAccount := bob.me.Account.PublicKey.String()

		pub, err := bob.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        bobAccount,
			Path:           "/hello",
			Changes: []*documents.DocumentChange{{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Hello"},
			}}},
		})
		require.NoError(t, err)

		openComment, err := bob.CreateComment(ctx, &documents.CreateCommentRequest{
			SigningKeyName: "main",
			TargetAccount:  bobAccount,
			TargetPath:     "/hello",
			TargetVersion:  pub.Version,
			Content:        []*documents.BlockNode{{Block: &documents.Block{Id: "c1", Type: "paragraph", Text: "Hi"}}},
		})
		require.NoError(t, err)

		resp, err := bob.CheckBlobReaders(ctx, &documents.CheckBlobReadersRequest{Cid: openComment.Version, Accounts: []string{account}})
		require.NoError(t, err)
		require.True(t, resp.Open)
		require.Equal(t, []string{account}, resp.Readers)
	})
}
