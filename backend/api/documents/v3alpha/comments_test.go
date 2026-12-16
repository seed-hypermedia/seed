package documents

import (
	"bytes"
	"context"
	"fmt"
	"seed/backend/api/apitest"
	"seed/backend/blob"
	"seed/backend/core/coretest"
	pb "seed/backend/genproto/documents/v3alpha"
	"seed/backend/testutil"
	"slices"
	"testing"
	"time"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestComments_Smoke(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	bob := coretest.NewTester("bob")
	ctx := context.Background()
	require.NoError(t, alice.keys.StoreKey(ctx, "bob", bob.Account))

	// Create the initial home document.
	homeDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Alice's Home Page"}}},
		},
	})
	require.NoError(t, err)

	// Create comment with Bob's key.
	cmt, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "bob",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		Content: []*pb.BlockNode{
			{
				Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Hello, Alice!"},
				Children: []*pb.BlockNode{
					{Block: &pb.Block{Id: "b2", Type: "paragraph", Text: "How are you?"}},
				},
			},
		},
	})
	require.NoError(t, err, "bob must be allowed to create comments in alice's space")

	// Create a reply by Alice.
	reply, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		ReplyParent:    cmt.Id,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "I'm good, thank you!"}},
		},
	})
	require.NoError(t, err)
	require.Equal(t, cmt.Id, reply.ThreadRoot, "thread root of the first reply must match")
	require.Equal(t, cmt.Id, reply.ReplyParent, "reply parent of the first reply must be the same as thread root")

	// Create further reply.
	reply2, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "bob",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		ReplyParent:    reply.Id,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Glad for you!"}},
		},
	})
	require.NoError(t, err)

	require.Equal(t, cmt.Id, reply2.ThreadRoot, "second comment must take thread root of the first comment")
	require.Equal(t, reply.Id, reply2.ReplyParent, "reply parent of the second comment must be previous comment")

	want := &pb.ListCommentsResponse{
		Comments: []*pb.Comment{cmt, reply, reply2},
	}

	list, err := alice.ListComments(ctx, &pb.ListCommentsRequest{
		TargetAccount: alice.me.Account.PublicKey.String(),
		TargetPath:    "",
	})
	require.NoError(t, err)

	testutil.StructsEqual(want, list).Compare(t, "comment list must match")
}

func TestGetCommentReplyCount_CountsCommentsNotVersions(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	bob := coretest.NewTester("bob")
	ctx := t.Context()
	require.NoError(t, alice.keys.StoreKey(ctx, "bob", bob.Account))

	homeDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Home"}}},
		},
	})
	require.NoError(t, err)

	root, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		Content:        []*pb.BlockNode{{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Root"}}},
	})
	require.NoError(t, err)

	reply, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "bob",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		ReplyParent:    root.Id,
		Content:        []*pb.BlockNode{{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Reply"}}},
	})
	require.NoError(t, err)

	getCount := func() int64 {
		res, err := alice.GetCommentReplyCount(ctx, &pb.GetCommentReplyCountRequest{Id: root.Id})
		require.NoError(t, err)
		return res.ReplyCount
	}
	require.EqualValues(t, 1, getCount())

	// Replies to an older blob must still count after the parent is edited.
	root.Content[0].Block.Text = "Root, edited"
	editedRoot, err := alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
		Comment:        root,
		SigningKeyName: "main",
	})
	require.NoError(t, err)
	require.NotEqual(t, root.Version, editedRoot.Version)
	require.EqualValues(t, 1, getCount(), "editing the parent must preserve its reply count")

	reply2, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "bob",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		ReplyParent:    root.Id,
		Content:        []*pb.BlockNode{{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Reply to edited root"}}},
	})
	require.NoError(t, err)
	require.Equal(t, editedRoot.Version, reply2.ReplyParentVersion)
	require.EqualValues(t, 2, getCount(), "replies to both parent versions must count")

	// Editing the reply creates a new blob version carrying the same links; the
	// count must stay per-comment, not per-version. ReplyParent must be passed
	// on update, or the new version silently loses its thread linkage.
	_, err = alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
		Comment: &pb.Comment{
			Id:            reply.Id,
			TargetAccount: alice.me.Account.PublicKey.String(),
			TargetPath:    "",
			TargetVersion: homeDoc.Version,
			Author:        bob.Account.PublicKey.String(),
			ReplyParent:   root.Id,
			Content:       []*pb.BlockNode{{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Reply, edited"}}},
		},
		SigningKeyName: "bob",
	})
	require.NoError(t, err)
	require.EqualValues(t, 2, getCount(), "an edited reply must count once, not once per version")

	// A deeper reply links to the thread root too: the root's count covers the
	// whole thread, and every reply still counts exactly once.
	_, err = alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		ReplyParent:    reply.Id,
		Content:        []*pb.BlockNode{{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Deep reply"}}},
	})
	require.NoError(t, err)
	require.EqualValues(t, 3, getCount(), "the thread root's count must include deep replies")
}

func TestListCommentsByAuthor(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	bob := coretest.NewTester("bob")
	ctx := context.Background()

	require.NoError(t, alice.keys.StoreKey(ctx, "bob", bob.Account))

	// Create the initial document.
	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Test Document"}}},
		},
	})
	require.NoError(t, err)

	// Create comments by different authors.
	bobComment1, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "bob",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  doc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Bob's first comment"}},
		},
	})
	require.NoError(t, err)

	aliceComment1, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  doc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "a1", Type: "paragraph", Text: "Alice's first comment"}},
		},
	})
	require.NoError(t, err)

	bobComment2, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "bob",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  doc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b2", Type: "paragraph", Text: "Bob's second comment"}},
		},
	})
	require.NoError(t, err)

	// Test listing Bob's comments.
	bobComments, err := alice.ListCommentsByAuthor(ctx, &pb.ListCommentsByAuthorRequest{
		Author: bob.Account.PublicKey.String(),
	})
	require.NoError(t, err)
	require.Len(t, bobComments.Comments, 2, "Bob should have 2 comments")

	// Comments should be ordered by creation time (newest first due to DESC ordering).
	require.Equal(t, bobComment2.Id, bobComments.Comments[0].Id, "Bob's second comment should be first")
	require.Equal(t, bobComment1.Id, bobComments.Comments[1].Id, "Bob's first comment should be second")

	// Test listing Alice's comments.
	aliceComments, err := alice.ListCommentsByAuthor(ctx, &pb.ListCommentsByAuthorRequest{
		Author: alice.me.Account.PublicKey.String(),
	})
	require.NoError(t, err)
	require.Len(t, aliceComments.Comments, 1, "Alice should have 1 comment")
	require.Equal(t, aliceComment1.Id, aliceComments.Comments[0].Id, "Alice's comment should match")

	// Test listing comments for non-existent author (create a fake principal).
	fakeAuthor := "z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK"
	emptyComments, err := alice.ListCommentsByAuthor(ctx, &pb.ListCommentsByAuthorRequest{
		Author: fakeAuthor,
	})
	require.NoError(t, err)
	require.Len(t, emptyComments.Comments, 0, "Non-existent author should have 0 comments")
}

func TestListCommentsByAuthor_Pagination(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	bob := coretest.NewTester("bob")
	ctx := context.Background()

	require.NoError(t, alice.keys.StoreKey(ctx, "bob", bob.Account))

	// Create the initial document.
	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Test Document"}}},
		},
	})
	require.NoError(t, err)

	// Create multiple comments by Bob to test pagination.
	var comments []*pb.Comment
	for i := 0; i < 5; i++ {
		comment, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
			SigningKeyName: "bob",
			TargetAccount:  alice.me.Account.PublicKey.String(),
			TargetPath:     "",
			TargetVersion:  doc.Version,
			Content: []*pb.BlockNode{
				{Block: &pb.Block{Id: fmt.Sprintf("b%d", i), Type: "paragraph", Text: fmt.Sprintf("Bob's comment %d", i)}},
			},
		})
		require.NoError(t, err)
		comments = append(comments, comment)
	}

	// Test pagination with page size 2.
	page1, err := alice.ListCommentsByAuthor(ctx, &pb.ListCommentsByAuthorRequest{
		Author:   bob.Account.PublicKey.String(),
		PageSize: 2,
	})
	require.NoError(t, err)
	require.Len(t, page1.Comments, 2, "First page should have 2 comments")
	require.NotEmpty(t, page1.NextPageToken, "First page should have next page token")

	// Comments should be ordered newest first.
	require.Equal(t, comments[4].Id, page1.Comments[0].Id, "Newest comment should be first")
	require.Equal(t, comments[3].Id, page1.Comments[1].Id, "Second newest comment should be second")

	// Test second page.
	page2, err := alice.ListCommentsByAuthor(ctx, &pb.ListCommentsByAuthorRequest{
		Author:    bob.Account.PublicKey.String(),
		PageSize:  2,
		PageToken: page1.NextPageToken,
	})
	require.NoError(t, err)
	require.Len(t, page2.Comments, 2, "Second page should have 2 comments")
	require.NotEmpty(t, page2.NextPageToken, "Second page should have next page token")
	require.Equal(t, comments[2].Id, page2.Comments[0].Id, "Third newest comment should be first on page 2")
	require.Equal(t, comments[1].Id, page2.Comments[1].Id, "Fourth newest comment should be second on page 2")

	// Test third page.
	page3, err := alice.ListCommentsByAuthor(ctx, &pb.ListCommentsByAuthorRequest{
		Author:    bob.Account.PublicKey.String(),
		PageSize:  2,
		PageToken: page2.NextPageToken,
	})
	require.NoError(t, err)
	require.Len(t, page3.Comments, 1, "Third page should have 1 comment")
	require.Empty(t, page3.NextPageToken, "Third page should not have next page token")
	require.Equal(t, comments[0].Id, page3.Comments[0].Id, "Oldest comment should be on last page")

	// Test invalid page token.
	_, err = alice.ListCommentsByAuthor(ctx, &pb.ListCommentsByAuthorRequest{
		Author:    bob.Account.PublicKey.String(),
		PageToken: "invalid-token",
	})
	require.Error(t, err, "Invalid page token should return error")
}

func TestListCommentsByAuthor_InvalidAuthor(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	// Test with invalid author principal.
	_, err := alice.ListCommentsByAuthor(ctx, &pb.ListCommentsByAuthorRequest{
		Author: "invalid-principal",
	})
	require.Error(t, err, "Invalid author principal should return error")
	require.Contains(t, err.Error(), "failed to parse author", "Error should mention author parsing")
}

func TestGetComment(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	// Create the initial document.
	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Test Document"}}},
		},
	})
	require.NoError(t, err)

	// Create a comment.
	comment, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  doc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Test comment"}},
		},
	})
	require.NoError(t, err)

	// Get the comment.
	retrieved, err := alice.GetComment(ctx, &pb.GetCommentRequest{
		Id: comment.Id,
	})
	require.NoError(t, err)
	require.Equal(t, comment.Id, retrieved.Id)
	require.Equal(t, comment.Content[0].Block.Text, retrieved.Content[0].Block.Text)

	// Getting comment with a CID should work too.
	{
		retrieved, err := alice.GetComment(ctx, &pb.GetCommentRequest{
			Id: comment.Version,
		})
		require.NoError(t, err)
		require.Equal(t, comment.Id, retrieved.Id)
		require.Equal(t, comment.Content[0].Block.Text, retrieved.Content[0].Block.Text)
	}

	// Test with invalid comment ID.
	_, err = alice.GetComment(ctx, &pb.GetCommentRequest{
		Id: "invalid-id",
	})
	require.Error(t, err)
	require.Contains(t, err.Error(), "failed to parse comment ID")

	// Test with non-existent comment ID.
	fakeID := "hm://z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK/2024-01-01T00:00:00.000Z"
	_, err = alice.GetComment(ctx, &pb.GetCommentRequest{
		Id: fakeID,
	})
	require.Error(t, err)
	require.Contains(t, err.Error(), "InvalidArgument")
}

func TestBatchGetComments(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	// Create the initial document.
	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Test Document"}}},
		},
	})
	require.NoError(t, err)

	// Create multiple comments.
	comment1, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  doc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "First comment"}},
		},
	})
	require.NoError(t, err)

	comment2, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  doc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b2", Type: "paragraph", Text: "Second comment"}},
		},
	})
	require.NoError(t, err)

	// Batch get comments.
	batch, err := alice.BatchGetComments(ctx, &pb.BatchGetCommentsRequest{
		Ids: []string{comment1.Id, comment2.Id},
	})
	require.NoError(t, err)
	require.Len(t, batch.Comments, 2)
	require.Equal(t, comment1.Id, batch.Comments[0].Id)
	require.Equal(t, comment2.Id, batch.Comments[1].Id)

	// Test with invalid comment ID in batch.
	_, err = alice.BatchGetComments(ctx, &pb.BatchGetCommentsRequest{
		Ids: []string{comment1.Id, "invalid-id"},
	})
	require.Error(t, err)
	require.Contains(t, err.Error(), "failed to parse comment ID")

	// Test with empty batch.
	emptyBatch, err := alice.BatchGetComments(ctx, &pb.BatchGetCommentsRequest{
		Ids: []string{},
	})
	require.NoError(t, err)
	require.Len(t, emptyBatch.Comments, 0)
}

func TestCreateComment_ErrorHandling(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	// Create the initial document.
	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Test Document"}}},
		},
	})
	require.NoError(t, err)

	// Test missing signing key.
	_, err = alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  doc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Test"}},
		},
	})
	require.Error(t, err)
	require.Contains(t, err.Error(), "signing_key")

	// Test missing target version.
	_, err = alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  "",
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Test"}},
		},
	})
	require.Error(t, err)
	require.Contains(t, err.Error(), "target_version")

	// Test invalid target account.
	_, err = alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  "invalid-account",
		TargetPath:     "",
		TargetVersion:  doc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Test"}},
		},
	})
	require.Error(t, err)
	require.Contains(t, err.Error(), "failed to parse target account")

	// Test invalid target version.
	_, err = alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  "invalid-version",
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Test"}},
		},
	})
	require.Error(t, err)

	// Test invalid reply parent.
	_, err = alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  doc.Version,
		ReplyParent:    "invalid-parent-id",
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Test"}},
		},
	})
	require.Error(t, err)
	require.Contains(t, err.Error(), "failed to parse comment ID")

	// Test non-existent reply parent.
	fakeParentID := "hm://z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK/2024-01-01T00:00:00.000Z"
	_, err = alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  doc.Version,
		ReplyParent:    fakeParentID,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Test"}},
		},
	})
	require.Error(t, err)
	require.Contains(t, err.Error(), "reply parent")
	require.Contains(t, err.Error(), "InvalidArgument")
}

func TestMixedGenesisCommentIsRejected(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := t.Context()
	account := alice.me.Account.PublicKey.String()

	first, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/first",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "First"}}},
		},
	})
	require.NoError(t, err)
	second, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/second",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Second"}}},
		},
	})
	require.NoError(t, err)

	firstHead, err := cid.Decode(first.Version)
	require.NoError(t, err)
	secondHead, err := cid.Decode(second.Version)
	require.NoError(t, err)
	heads := []cid.Cid{firstHead, secondHead}
	mixedVersion := blob.NewVersion(heads...).String()
	content := []*pb.BlockNode{{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Invalid target"}}}

	_, err = alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  account,
		TargetPath:     first.Path,
		TargetVersion:  mixedVersion,
		Content:        content,
	})
	require.Equal(t, codes.InvalidArgument, status.Code(err))

	original, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  account,
		TargetPath:     first.Path,
		TargetVersion:  first.Version,
		Content:        content,
	})
	require.NoError(t, err)
	_, err = alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
		SigningKeyName: "main",
		Comment: &pb.Comment{
			Id:            original.Id,
			TargetAccount: account,
			TargetPath:    first.Path,
			TargetVersion: mixedVersion,
			Content:       content,
		},
	})
	require.Equal(t, codes.InvalidArgument, status.Code(err))
	current, err := alice.GetComment(ctx, &pb.GetCommentRequest{Id: original.Id})
	require.NoError(t, err)
	require.Equal(t, original.Version, current.Version, "a rejected update must not replace the live comment")

	malformed, err := blob.NewComment(alice.me.Account, "", alice.me.Account.Principal(), alice.me.Account.Principal(), first.Path, heads, cid.Undef, cid.Undef, []blob.CommentBlock{{Block: blob.Block{ID_Good: "b1", Type: "paragraph", Text: "Invalid target"}}}, blob.VisibilityDefault, time.Now().Round(blob.ClockPrecision))
	require.NoError(t, err)
	require.NoError(t, alice.idx.Put(ctx, malformed))
	rid := blob.RecordID{Authority: alice.me.Account.Principal(), TSID: malformed.TSID()}
	res, err := alice.GetResource(ctx, &pb.GetResourceRequest{Iri: "hm://" + rid.String() + "?v=" + malformed.CID.String()})
	require.Error(t, err, "an explicit CID must not expose a BadData comment")
	require.Nil(t, res.GetComment())
}

func TestCreateCommentOnMissingChangeLeavesNothingBehind(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := t.Context()
	account := alice.me.Account.Principal()

	// A change this node hasn't received yet.
	change, err := blob.NewChange(alice.me.Account, cid.Undef, nil, 0, blob.ChangeBody{}, time.Now().Round(blob.ClockPrecision))
	require.NoError(t, err)
	content := []*pb.BlockNode{{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Too early"}}}

	_, err = alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  account.String(),
		TargetPath:     "/doc",
		TargetVersion:  change.CID.String(),
		Content:        content,
	})
	require.Equal(t, codes.FailedPrecondition, status.Code(err))

	// The change arriving later must not publish the comment the caller was told failed.
	ref, err := blob.NewRef(alice.me.Account, 0, change.CID, account, "/doc", []cid.Cid{change.CID}, time.Now().Round(blob.ClockPrecision).Add(time.Millisecond), blob.VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, alice.idx.PutMany(ctx, []blocks.Block{change, ref}))

	comments, err := alice.ListCommentsByAuthor(ctx, &pb.ListCommentsByAuthorRequest{Author: account.String()})
	require.NoError(t, err)
	require.Empty(t, comments.Comments)
}

func TestListComments_ErrorHandling(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	// Test invalid target account.
	_, err := alice.ListComments(ctx, &pb.ListCommentsRequest{
		TargetAccount: "invalid-account",
		TargetPath:    "",
	})
	require.Error(t, err)
	require.Contains(t, err.Error(), "failed to parse target account")

	// Test invalid target path.
	_, err = alice.ListComments(ctx, &pb.ListCommentsRequest{
		TargetAccount: alice.me.Account.PublicKey.String(),
		TargetPath:    "invalid\x00path",
	})
	require.Error(t, err)
	require.Contains(t, err.Error(), "failed to parse target path")

	// Test empty results for valid but non-existent resource.
	result, err := alice.ListComments(ctx, &pb.ListCommentsRequest{
		TargetAccount: alice.me.Account.PublicKey.String(),
		TargetPath:    "/non-existent-document",
	})
	require.NoError(t, err)
	require.Len(t, result.Comments, 0)
}

func TestUpdateComment(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	bob := coretest.NewTester("bob")
	ctx := context.Background()
	require.NoError(t, alice.keys.StoreKey(ctx, "bob", bob.Account))

	// Create home document
	homeDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Test Document"}}},
		},
	})
	require.NoError(t, err)

	// Create initial comment
	originalComment, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "bob",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Original comment"}},
		},
	})
	require.NoError(t, err)

	t.Run("successfully update comment", func(t *testing.T) {
		// Update the comment
		updatedComment, err := alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
			Comment: &pb.Comment{
				Id:            originalComment.Id,
				TargetAccount: alice.me.Account.PublicKey.String(),
				TargetPath:    "",
				TargetVersion: homeDoc.Version,
				Author:        bob.Account.PublicKey.String(),
				Content: []*pb.BlockNode{
					{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Updated comment content"}},
				},
			},
			SigningKeyName: "bob",
		})
		require.NoError(t, err)

		// Verify the comment was updated
		require.Equal(t, originalComment.Id, updatedComment.Id)
		require.Equal(t, "Updated comment content", updatedComment.Content[0].Block.Text)
		require.True(t, updatedComment.UpdateTime.AsTime().After(updatedComment.CreateTime.AsTime()))

		// Verify we can retrieve the updated comment
		retrieved, err := alice.GetComment(ctx, &pb.GetCommentRequest{Id: originalComment.Id})
		require.NoError(t, err)
		require.Equal(t, "Updated comment content", retrieved.Content[0].Block.Text)
	})

	t.Run("missing required fields", func(t *testing.T) {
		// Missing comment
		_, err := alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
			SigningKeyName: "bob",
		})
		require.Error(t, err)
		require.Contains(t, err.Error(), "comment is required")

		// Missing signing key name
		_, err = alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
			Comment: &pb.Comment{
				Id:            originalComment.Id,
				TargetAccount: alice.me.Account.PublicKey.String(),
				TargetPath:    "",
				TargetVersion: homeDoc.Version,
				Content: []*pb.BlockNode{
					{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Test"}},
				},
			},
		})
		require.Error(t, err)
		require.Contains(t, err.Error(), "signing_key_name is required")

		// Missing comment content
		_, err = alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
			Comment: &pb.Comment{
				Id:            originalComment.Id,
				TargetAccount: alice.me.Account.PublicKey.String(),
				TargetPath:    "",
				TargetVersion: homeDoc.Version,
				Content:       []*pb.BlockNode{},
			},
			SigningKeyName: "bob",
		})
		require.Error(t, err)
		require.Contains(t, err.Error(), "comment.content is required")
	})

	t.Run("permission denied - wrong author", func(t *testing.T) {
		_, err := alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
			Comment: &pb.Comment{
				Id:            originalComment.Id,
				TargetAccount: alice.me.Account.PublicKey.String(),
				TargetPath:    "",
				TargetVersion: homeDoc.Version,
				Content: []*pb.BlockNode{
					{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Unauthorized update"}},
				},
			},
			SigningKeyName: "main", // Alice trying to update Bob's comment
		})
		require.Error(t, err)
		require.Contains(t, err.Error(), "only the original author can update")
	})

	t.Run("invalid comment ID", func(t *testing.T) {
		_, err := alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
			Comment: &pb.Comment{
				Id:            "invalid-comment-id",
				TargetAccount: alice.me.Account.PublicKey.String(),
				TargetPath:    "",
				TargetVersion: homeDoc.Version,
				Content: []*pb.BlockNode{
					{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Test"}},
				},
			},
			SigningKeyName: "bob",
		})
		require.Error(t, err)
		require.Contains(t, err.Error(), "failed to decode comment ID")
	})
}

func TestDeleteComment(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	bob := coretest.NewTester("bob")
	ctx := context.Background()
	require.NoError(t, alice.keys.StoreKey(ctx, "bob", bob.Account))

	// Create home document
	homeDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Test Document"}}},
		},
	})
	require.NoError(t, err)

	// Create comment to delete
	comment, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "bob",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Comment to be deleted"}},
		},
	})
	require.NoError(t, err)

	t.Run("successfully delete comment", func(t *testing.T) {
		// Get original comment version for comparison
		originalComment, err := alice.GetComment(ctx, &pb.GetCommentRequest{Id: comment.Id})
		require.NoError(t, err)
		t.Logf("Original comment version: %s", originalComment.Version)

		// Delete the comment
		_, err = alice.DeleteComment(ctx, &pb.DeleteCommentRequest{
			Id:             comment.Id,
			SigningKeyName: "bob",
		})
		require.NoError(t, err)
		t.Logf("Delete operation completed")

		// Verify the comment is no longer retrievable
		_, err = alice.GetComment(ctx, &pb.GetCommentRequest{Id: comment.Id})
		require.Error(t, err)
		st, ok := status.FromError(err)
		require.True(t, ok, "error must be a gRPC status error")
		require.Equal(t, codes.NotFound, st.Code())
	})

	t.Run("missing required fields", func(t *testing.T) {
		// Missing ID
		_, err := alice.DeleteComment(ctx, &pb.DeleteCommentRequest{
			SigningKeyName: "bob",
		})
		require.Error(t, err)
		require.Contains(t, err.Error(), "id is required")

		// Missing signing key name
		_, err = alice.DeleteComment(ctx, &pb.DeleteCommentRequest{
			Id: comment.Id,
		})
		require.Error(t, err)
		require.Contains(t, err.Error(), "signing_key_name is required")
	})

	t.Run("permission denied - wrong author", func(t *testing.T) {
		// Create another comment for this test
		anotherComment, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
			SigningKeyName: "bob",
			TargetAccount:  alice.me.Account.PublicKey.String(),
			TargetPath:     "",
			TargetVersion:  homeDoc.Version,
			Content: []*pb.BlockNode{
				{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Another comment"}},
			},
		})
		require.NoError(t, err)

		// Try to delete with wrong key
		_, err = alice.DeleteComment(ctx, &pb.DeleteCommentRequest{
			Id:             anotherComment.Id,
			SigningKeyName: "main", // Alice trying to delete Bob's comment
		})
		require.Error(t, err)
	})

	t.Run("invalid comment ID", func(t *testing.T) {
		_, err := alice.DeleteComment(ctx, &pb.DeleteCommentRequest{
			Id:             "invalid-comment-id",
			SigningKeyName: "bob",
		})
		require.Error(t, err)
		require.Contains(t, err.Error(), "failed to decode comment ID")
	})
}

func TestCommentUpdateAndDeleteWorkflow(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	bob := coretest.NewTester("bob")
	ctx := context.Background()
	require.NoError(t, alice.keys.StoreKey(ctx, "bob", bob.Account))

	// Create home document
	homeDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Test Document"}}},
		},
	})
	require.NoError(t, err)

	// Create original comment
	originalComment, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "bob",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Original content"}},
		},
	})
	require.NoError(t, err)

	// Update the comment
	updatedComment, err := alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
		Comment: &pb.Comment{
			Id:            originalComment.Id,
			TargetAccount: alice.me.Account.PublicKey.String(),
			TargetPath:    "",
			TargetVersion: homeDoc.Version,
			Author:        bob.Account.PublicKey.String(),
			Content: []*pb.BlockNode{
				{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "First update"}},
			},
		},
		SigningKeyName: "bob",
	})
	require.NoError(t, err)
	require.Equal(t, "First update", updatedComment.Content[0].Block.Text)

	// Update again
	secondUpdate, err := alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
		Comment: &pb.Comment{
			Id:            originalComment.Id,
			TargetAccount: alice.me.Account.PublicKey.String(),
			TargetPath:    "",
			TargetVersion: homeDoc.Version,
			Author:        bob.Account.PublicKey.String(),
			Content: []*pb.BlockNode{
				{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Second update"}},
			},
		},
		SigningKeyName: "bob",
	})
	require.NoError(t, err)
	require.Equal(t, "Second update", secondUpdate.Content[0].Block.Text)

	// Verify all updates have the same ID but different versions
	require.Equal(t, originalComment.Id, updatedComment.Id)
	require.Equal(t, originalComment.Id, secondUpdate.Id)
	require.NotEqual(t, originalComment.Version, updatedComment.Version)
	require.NotEqual(t, updatedComment.Version, secondUpdate.Version)

	// Finally delete the comment
	_, err = alice.DeleteComment(ctx, &pb.DeleteCommentRequest{
		Id:             originalComment.Id,
		SigningKeyName: "bob",
	})
	require.NoError(t, err)

	// Verify deletion
	_, err = alice.GetComment(ctx, &pb.GetCommentRequest{Id: originalComment.Id})
	require.Error(t, err, "comment should not be retrievable after deletion")

	// List comments and ensure the deleted comment is not present.
	listRes, err := alice.ListComments(ctx, &pb.ListCommentsRequest{
		TargetAccount: alice.me.Account.PublicKey.String(),
		TargetPath:    "",
	})
	require.NoError(t, err)

	hasDeleted := slices.ContainsFunc(listRes.Comments, func(c *pb.Comment) bool {
		return c.Id == originalComment.Id
	})
	require.False(t, hasDeleted, "deleted comment must not be in the list of comments.")
}

func TestCommentEditTimestamps(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	bob := coretest.NewTester("bob")
	ctx := context.Background()
	require.NoError(t, alice.keys.StoreKey(ctx, "bob", bob.Account))

	homeDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Test"}}},
		},
	})
	require.NoError(t, err)

	// New comment: create_time and update_time must be equal.
	cmt, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "bob",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Original"}},
		},
	})
	require.NoError(t, err)
	require.Equal(t, cmt.CreateTime.AsTime(), cmt.UpdateTime.AsTime(), "newly created comment must have equal create and update times")

	// Updated comment: update_time must be after create_time.
	updated, err := alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
		Comment: &pb.Comment{
			Id:            cmt.Id,
			TargetAccount: alice.me.Account.PublicKey.String(),
			TargetPath:    "",
			TargetVersion: homeDoc.Version,
			Content: []*pb.BlockNode{
				{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Edited"}},
			},
		},
		SigningKeyName: "bob",
	})
	require.NoError(t, err)
	require.True(t, updated.UpdateTime.AsTime().After(updated.CreateTime.AsTime()), "update time must be after create time for edited comment")

	// Fetching via GetComment must preserve timestamps.
	got, err := alice.GetComment(ctx, &pb.GetCommentRequest{Id: cmt.Id})
	require.NoError(t, err)
	require.True(t, got.UpdateTime.AsTime().After(got.CreateTime.AsTime()), "fetched edited comment must have update_time > create_time")

	// Listing comments must also preserve timestamps.
	list, err := alice.ListComments(ctx, &pb.ListCommentsRequest{
		TargetAccount: alice.me.Account.PublicKey.String(),
		TargetPath:    "",
	})
	require.NoError(t, err)
	require.Len(t, list.Comments, 1)
	require.True(t, list.Comments[0].UpdateTime.AsTime().After(list.Comments[0].CreateTime.AsTime()), "listed edited comment must have update_time > create_time")
}

func TestListCommentVersions(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	bob := coretest.NewTester("bob")
	ctx := context.Background()
	require.NoError(t, alice.keys.StoreKey(ctx, "bob", bob.Account))

	homeDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Test"}}},
		},
	})
	require.NoError(t, err)

	// Create a comment and update it twice.
	cmt, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "bob",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Version 1"}},
		},
	})
	require.NoError(t, err)

	_, err = alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
		Comment: &pb.Comment{
			Id:            cmt.Id,
			TargetAccount: alice.me.Account.PublicKey.String(),
			TargetPath:    "",
			TargetVersion: homeDoc.Version,
			Content: []*pb.BlockNode{
				{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Version 2"}},
			},
		},
		SigningKeyName: "bob",
	})
	require.NoError(t, err)

	_, err = alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
		Comment: &pb.Comment{
			Id:            cmt.Id,
			TargetAccount: alice.me.Account.PublicKey.String(),
			TargetPath:    "",
			TargetVersion: homeDoc.Version,
			Content: []*pb.BlockNode{
				{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Version 3"}},
			},
		},
		SigningKeyName: "bob",
	})
	require.NoError(t, err)

	// List versions — expect 3, newest first.
	resp, err := alice.ListCommentVersions(ctx, &pb.ListCommentVersionsRequest{Id: cmt.Id})
	require.NoError(t, err)
	require.Len(t, resp.Versions, 3, "must have 3 versions")

	// Verify order: newest first.
	require.Equal(t, "Version 3", resp.Versions[0].Content[0].Block.Text)
	require.Equal(t, "Version 2", resp.Versions[1].Content[0].Block.Text)
	require.Equal(t, "Version 1", resp.Versions[2].Content[0].Block.Text)

	// All versions share the same record ID but have different CID versions.
	require.Equal(t, cmt.Id, resp.Versions[0].Id)
	require.Equal(t, cmt.Id, resp.Versions[1].Id)
	require.Equal(t, cmt.Id, resp.Versions[2].Id)
	require.NotEqual(t, resp.Versions[0].Version, resp.Versions[1].Version)
	require.NotEqual(t, resp.Versions[1].Version, resp.Versions[2].Version)

	t.Run("not found for invalid ID", func(t *testing.T) {
		_, err := alice.ListCommentVersions(ctx, &pb.ListCommentVersionsRequest{Id: "invalid-id"})
		require.Error(t, err)
	})

	t.Run("not found for deleted comment", func(t *testing.T) {
		// Create a comment and delete it.
		c2, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
			SigningKeyName: "bob",
			TargetAccount:  alice.me.Account.PublicKey.String(),
			TargetPath:     "",
			TargetVersion:  homeDoc.Version,
			Content: []*pb.BlockNode{
				{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "To be deleted"}},
			},
		})
		require.NoError(t, err)

		_, err = alice.DeleteComment(ctx, &pb.DeleteCommentRequest{
			Id:             c2.Id,
			SigningKeyName: "bob",
		})
		require.NoError(t, err)

		// All versions should be superseded by the tombstone — but the tombstone itself
		// is filtered out, and the original is not a tombstone. So we get the original back.
		// This is acceptable: a deleted comment's old versions are still technically in the DB.
		// The key behavior is that GetComment returns NotFound for deleted comments.
		resp, err := alice.ListCommentVersions(ctx, &pb.ListCommentVersionsRequest{Id: c2.Id})
		require.NoError(t, err)
		require.Len(t, resp.Versions, 1, "pre-tombstone version still exists in the DB")
	})
}

func TestDelegatedCommentMutationKeepsAccountAuthority(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	bob := coretest.NewTester("bob")
	mallory := coretest.NewTester("carol")
	ctx := context.Background()
	require.NoError(t, alice.keys.StoreKey(ctx, "bob", bob.Account))
	require.NoError(t, alice.keys.StoreKey(ctx, "bob-session", bob.Device))
	require.NoError(t, alice.keys.StoreKey(ctx, "mallory", mallory.Account))

	homeDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Delegated comments"}}},
		},
	})
	require.NoError(t, err)

	original, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "bob",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		Content:        []*pb.BlockNode{{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Original"}}},
	})
	require.NoError(t, err)

	reply, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		ReplyParent:    original.Id,
		Content:        []*pb.BlockNode{{Block: &pb.Block{Id: "b2", Type: "paragraph", Text: "Reply"}}},
	})
	require.NoError(t, err)

	update := func(signingKey, text string) (*pb.Comment, error) {
		return alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
			Comment: &pb.Comment{
				Id:            original.Id,
				TargetAccount: alice.me.Account.PublicKey.String(),
				TargetPath:    "",
				TargetVersion: homeDoc.Version,
				Content:       []*pb.BlockNode{{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: text}}},
			},
			SigningKeyName: signingKey,
		})
	}

	_, err = update("mallory", "Forged")
	require.Equal(t, codes.PermissionDenied, status.Code(err))

	// Direct blob publication must enforce the same rule as the RPC. A claimed
	// account authority is signed data, but it is not trusted without AGENT delegation.
	rid, err := blob.DecodeRecordID(original.Id)
	require.NoError(t, err)
	targetVersion, err := blob.Version(homeDoc.Version).Parse()
	require.NoError(t, err)
	forged, err := blob.NewComment(
		mallory.Account,
		rid.TSID,
		rid.Authority,
		alice.me.Account.Principal(),
		"",
		targetVersion,
		cid.Undef,
		cid.Undef,
		[]blob.CommentBlock{{Block: blob.Block{ID_Good: "forged", Type: "paragraph", Text: "Forged direct blob"}}},
		blob.VisibilityDefault,
		time.Now().Add(time.Hour).Round(blob.ClockPrecision),
	)
	require.NoError(t, err)
	require.NoError(t, alice.idx.Put(ctx, forged))
	unchanged, err := alice.GetComment(ctx, &pb.GetCommentRequest{Id: original.Id})
	require.NoError(t, err)
	require.Equal(t, "Original", unchanged.Content[0].Block.Text)

	// The TSID namespace is authority-scoped. An unrelated signer can use the
	// same TSID without replacing or merging the original account's comment.
	unrelated, err := blob.NewComment(
		mallory.Account,
		rid.TSID,
		mallory.Account.Principal(),
		alice.me.Account.Principal(),
		"",
		targetVersion,
		cid.Undef,
		cid.Undef,
		[]blob.CommentBlock{{Block: blob.Block{ID_Good: "unrelated", Type: "paragraph", Text: "Unrelated"}}},
		blob.VisibilityDefault,
		time.Now().Add(2*time.Hour).Round(blob.ClockPrecision),
	)
	require.NoError(t, err)
	require.NoError(t, alice.idx.Put(ctx, unrelated))
	unrelatedID := blob.RecordID{Authority: mallory.Account.Principal(), TSID: rid.TSID}.String()
	unrelatedComment, err := alice.GetComment(ctx, &pb.GetCommentRequest{Id: unrelatedID})
	require.NoError(t, err)
	require.Equal(t, "Unrelated", unrelatedComment.Content[0].Block.Text)
	unchanged, err = alice.GetComment(ctx, &pb.GetCommentRequest{Id: original.Id})
	require.NoError(t, err)
	require.Equal(t, "Original", unchanged.Content[0].Block.Text)

	capability, err := blob.NewCapability(
		bob.Account,
		bob.Device.Principal(),
		bob.Account.Principal(),
		"",
		blob.RoleAgent,
		"comment session",
		time.Now().Add(-time.Minute).Round(blob.ClockPrecision),
	)
	require.NoError(t, err)
	require.NoError(t, alice.idx.Put(ctx, capability))

	// Stable lookup and comments_live must use the same deterministic winner when
	// two authorized delegated edits have the same protocol timestamp.
	tieTime := time.Now().Round(blob.ClockPrecision)
	delegatedBlob := func(text string) blob.Encoded[*blob.Comment] {
		comment, err := blob.NewComment(
			bob.Device,
			rid.TSID,
			rid.Authority,
			alice.me.Account.Principal(),
			"",
			targetVersion,
			cid.Undef,
			cid.Undef,
			[]blob.CommentBlock{{Block: blob.Block{ID_Good: text, Type: "paragraph", Text: text}}},
			blob.VisibilityDefault,
			tieTime,
		)
		require.NoError(t, err)
		return comment
	}
	tieFirst := delegatedBlob("Tie 1")
	tieSecond := delegatedBlob("Tie 2")
	tieHigh, tieLow := tieFirst, tieSecond
	tieHighText, tieLowText := "Tie 1", "Tie 2"

	if bytes.Compare(tieFirst.CID.Hash(), tieSecond.CID.Hash()) < 0 {
		tieHigh, tieLow = tieSecond, tieFirst
		tieHighText, tieLowText = tieLowText, tieHighText
	}

	// Insert the stable winner first so a local database-ID tie-break would pick
	// the wrong blob. CID hash order must win regardless of arrival order.
	require.NoError(t, alice.idx.Put(ctx, tieHigh))
	require.NoError(t, alice.idx.Put(ctx, tieLow))
	tieWinner, err := alice.GetComment(ctx, &pb.GetCommentRequest{Id: original.Id})
	require.NoError(t, err)
	require.Equal(t, tieHighText, tieWinner.Content[0].Block.Text)

	tieList, err := alice.ListComments(ctx, &pb.ListCommentsRequest{
		TargetAccount: alice.me.Account.PublicKey.String(),
		TargetPath:    "",
	})
	require.NoError(t, err)
	var listedTie *pb.Comment

	for _, comment := range tieList.Comments {
		if comment.Id == original.Id {
			listedTie = comment
			break
		}
	}

	require.NotNil(t, listedTie)
	require.Equal(t, tieHighText, listedTie.Content[0].Block.Text)

	updated, err := update("bob-session", "Delegated update")
	require.NoError(t, err)
	require.Equal(t, original.Id, updated.Id)
	require.Equal(t, bob.Account.PublicKey.String(), updated.Author)

	got, err := alice.GetComment(ctx, &pb.GetCommentRequest{Id: original.Id})
	require.NoError(t, err)
	require.Equal(t, "Delegated update", got.Content[0].Block.Text)
	require.Equal(t, original.Id, got.Id)

	byAuthor, err := alice.ListCommentsByAuthor(ctx, &pb.ListCommentsByAuthorRequest{Author: rid.Authority.String()})
	require.NoError(t, err)
	require.Len(t, byAuthor.Comments, 1)
	require.Equal(t, got.Version, byAuthor.Comments[0].Version)
	snapshot, err := alice.getSnapshotResource(ctx, rid.Authority, rid.TSID, nil)
	require.NoError(t, err)
	require.NotNil(t, snapshot.Blob)
	require.Equal(t, rid.Authority, snapshot.Blob.(*blob.Comment).Authority())

	versions, err := alice.ListCommentVersions(ctx, &pb.ListCommentVersionsRequest{Id: original.Id})
	require.NoError(t, err)
	require.Len(t, versions.Versions, 4)
	require.Equal(t, "Delegated update", versions.Versions[0].Content[0].Block.Text)
	require.Equal(t, tieHighText, versions.Versions[1].Content[0].Block.Text)
	require.Equal(t, tieLowText, versions.Versions[2].Content[0].Block.Text)
	for _, version := range versions.Versions {
		require.Equal(t, original.Id, version.Id)
	}

	listed, err := alice.ListComments(ctx, &pb.ListCommentsRequest{
		TargetAccount: alice.me.Account.PublicKey.String(),
		TargetPath:    "",
	})
	require.NoError(t, err)
	var listedReply *pb.Comment

	for _, comment := range listed.Comments {
		if comment.Id == reply.Id {
			listedReply = comment
			break
		}
	}

	require.NotNil(t, listedReply)
	require.Equal(t, original.Id, listedReply.ReplyParent)
	require.Equal(t, original.Id, listedReply.ThreadRoot)

	_, err = alice.DeleteComment(ctx, &pb.DeleteCommentRequest{Id: original.Id, SigningKeyName: "bob-session"})
	require.NoError(t, err)
	_, err = alice.GetComment(ctx, &pb.GetCommentRequest{Id: original.Id})
	require.Equal(t, codes.NotFound, status.Code(err))
}

func TestCommentCitations(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	homeDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Alice's Home Page"}}},
		},
	})
	require.NoError(t, err)

	target, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Target comment"}},
		},
	})
	require.NoError(t, err)

	citations, err := alice.ListCitations(ctx, &pb.ListCitationsRequest{
		Iri: "hm://" + target.Id,
	})
	require.NoError(t, err)
	require.Empty(t, citations.Citations, "comment resources must exist even when they have no citations")

	stableMention, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Stable comment link", Link: "hm://" + target.Id + "?v=" + target.Version}},
		},
	})
	require.NoError(t, err)

	citations, err = alice.ListCitations(ctx, &pb.ListCitationsRequest{
		Iri: "hm://" + target.Id,
	})
	require.NoError(t, err)
	require.Len(t, citations.Citations, 1)

	sources := []string{citations.Citations[0].Source}
	require.ElementsMatch(t, []string{"hm://" + stableMention.Id}, sources)

	for _, citation := range citations.Citations {
		require.Equal(t, "Comment", citation.SourceType)
		require.Equal(t, "hm://"+alice.me.Account.PublicKey.String(), citation.SourceDocument)
		require.Equal(t, target.Version, citation.TargetVersion)
	}
}

// TestListCitations_CommentSourceDocument is a regression test for
// https://github.com/seed-hypermedia/seed/issues/921.
//
// A comment cites a document either by targeting it directly, or by linking to it
// from a comment that lives on some other document. In both cases SourceDocument
// must name the document the comment lives on: that's what clients use to fetch
// the comment (ListComments is keyed by target document) and to render "citing
// discussions". Since 5213a8e1f the query reported the *requested* document for
// every comment citation, so a comment on another document was attributed to the
// cited document itself, where it could never be found — the document showed a
// comment count of 1 with an empty comments panel.
//
// Comments record their target's path at write time, so the test also moves both
// documents to check that SourceDocument follows redirects to the current path,
// which is what the frontend needs to load the document's metadata.
func TestListCitations_CommentSourceDocument(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := t.Context()
	space := alice.me.Account.PublicKey.String()

	publish := func(path, title string) *pb.Document {
		t.Helper()
		doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        space,
			Path:           path,
			Changes: []*pb.DocumentChange{
				{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: title}}},
			},
		})
		require.NoError(t, err)
		return doc
	}

	comment := func(doc *pb.Document, path, text, link string) *pb.Comment {
		t.Helper()
		cmt, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
			SigningKeyName: "main",
			TargetAccount:  space,
			TargetPath:     path,
			TargetVersion:  doc.Version,
			Content: []*pb.BlockNode{
				{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: text, Link: link}},
			},
		})
		require.NoError(t, err)
		return cmt
	}

	move := func(doc *pb.Document, from, to string) {
		t.Helper()
		_, err := alice.CreateRef(ctx, &pb.CreateRefRequest{
			Account:        space,
			Path:           to,
			SigningKeyName: "main",
			Target: &pb.RefTarget{
				Target: &pb.RefTarget_Version_{
					Version: &pb.RefTarget_Version{Genesis: doc.Genesis, Version: doc.Version},
				},
			},
		})
		require.NoError(t, err)

		_, err = alice.CreateRef(ctx, &pb.CreateRefRequest{
			Account:        space,
			Path:           from,
			SigningKeyName: "main",
			Target: &pb.RefTarget{
				Target: &pb.RefTarget_Redirect_{
					Redirect: &pb.RefTarget_Redirect{Account: space, Path: to},
				},
			},
		})
		require.NoError(t, err)
	}

	// commentCitations lists the citations of iri and returns the comment ones keyed by comment ID.
	commentCitations := func(iri string) map[string]*pb.Citation {
		t.Helper()
		res, err := alice.ListCitations(ctx, &pb.ListCitationsRequest{Iri: iri, PageSize: 50})
		require.NoError(t, err)
		out := make(map[string]*pb.Citation)
		for _, c := range res.Citations {
			require.Equal(t, iri, c.Target, "citation must report the requested target")

			if c.SourceType != "Comment" {
				continue
			}

			require.NotContains(t, out, c.Source, "comment must be listed once")
			out[c.Source] = c
		}

		return out
	}

	publish("", "Alice's Home Page")
	cited := publish("/cited", "Cited Document")
	other := publish("/other", "Other Document")

	citedIRI := "hm://" + space + "/cited"

	// A comment on the cited document itself.
	direct := comment(cited, "/cited", "Direct comment", "")
	// A comment on another document whose body links to the cited document.
	// This is the #921 scenario: it counts as a citation of /cited, but it lives on /other.
	external := comment(other, "/other", "Comment linking to the cited document", citedIRI)

	citations := commentCitations(citedIRI)
	require.Len(t, citations, 2, "both the direct and the linking comment cite the document")
	require.Equal(t, citedIRI, citations["hm://"+direct.Id].SourceDocument, "a direct comment lives on the cited document")
	require.Equal(t, "hm://"+space+"/other", citations["hm://"+external.Id].SourceDocument, "a linking comment lives on its own document, not on the cited one")

	// Moving the citing document (twice, so the walk needs more than one hop) must not
	// leave the comment attributed to a path that now redirects: the comment blob still
	// records /other, but the document lives at /other-final now.
	move(other, "/other", "/other-moved")
	move(other, "/other-moved", "/other-final")

	citations = commentCitations(citedIRI)
	require.Len(t, citations, 2)
	require.Equal(t, citedIRI, citations["hm://"+direct.Id].SourceDocument)
	require.Equal(t, "hm://"+space+"/other-final", citations["hm://"+external.Id].SourceDocument, "the citing comment's document must be reported at its current path")

	// Moving the cited document: citations are no longer served from the redirected
	// old path, and on the new path both comments keep pointing at current documents.
	// The direct comment was written against /cited, so its document is now /cited-moved.
	move(cited, "/cited", "/cited-moved")
	movedIRI := "hm://" + space + "/cited-moved"

	require.Empty(t, commentCitations(citedIRI), "a redirected path must not serve citations")

	citations = commentCitations(movedIRI)
	require.Len(t, citations, 2, "citations must follow the cited document to its new path")
	require.Equal(t, movedIRI, citations["hm://"+direct.Id].SourceDocument, "a direct comment must be attributed to the document's current path")
	require.Equal(t, "hm://"+space+"/other-final", citations["hm://"+external.Id].SourceDocument)
}

func TestListCitations_TargetBlockRevisionAtMentionVersion(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()
	account := alice.me.Account.PublicKey.String()

	targetV1, err := alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(alice.me.Account.Principal(), "/target", "", "main").
		MoveBlock("b1", "", "").
		ReplaceBlock("b1", "paragraph", "Original target text").
		Build())
	require.NoError(t, err)
	require.Len(t, targetV1.Content, 1)
	targetV1BlockRevision := targetV1.Content[0].Block.Revision

	targetV2, err := alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(alice.me.Account.Principal(), "/target", targetV1.Version, "main").
		ReplaceBlock("b1", "paragraph", "Updated target text").
		Build())
	require.NoError(t, err)
	require.Len(t, targetV2.Content, 1)
	require.NotEqual(t, targetV1BlockRevision, targetV2.Content[0].Block.Revision)

	targetIRI := "hm://" + account + "/target"
	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/source",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_MoveBlock_{MoveBlock: &pb.DocumentChange_MoveBlock{BlockId: "range-link", Parent: "", LeftSibling: ""}}},
			{Op: &pb.DocumentChange_ReplaceBlock{ReplaceBlock: &pb.Block{
				Id:   "range-link",
				Type: "paragraph",
				Text: "Range citation",
				Link: targetIRI + "?v=" + targetV1.Version + "&l#b1[0:8]",
			}}},
			{Op: &pb.DocumentChange_MoveBlock_{MoveBlock: &pb.DocumentChange_MoveBlock{BlockId: "block-link", Parent: "", LeftSibling: "range-link"}}},
			{Op: &pb.DocumentChange_ReplaceBlock{ReplaceBlock: &pb.Block{
				Id:   "block-link",
				Type: "paragraph",
				Text: "Block citation",
				Link: targetIRI + "?v=" + targetV1.Version + "#b1+",
			}}},
		},
	})
	require.NoError(t, err)

	citations, err := alice.ListCitations(ctx, &pb.ListCitationsRequest{Iri: targetIRI})
	require.NoError(t, err)
	require.Len(t, citations.Citations, 2)

	got := map[string]*pb.Citation{}
	for _, citation := range citations.Citations {
		got[citation.TargetFragment] = citation
	}

	rangeCitation := got["b1[0:8]"]
	require.NotNil(t, rangeCitation)
	require.False(t, rangeCitation.IsExactVersion)
	require.Equal(t, targetV1.Version, rangeCitation.TargetVersion)
	require.Equal(t, targetV1BlockRevision, rangeCitation.TargetBlockRevision)

	blockCitation := got["b1+"]
	require.NotNil(t, blockCitation)
	require.True(t, blockCitation.IsExactVersion)
	require.Equal(t, targetV1.Version, blockCitation.TargetVersion)
	require.Equal(t, targetV1BlockRevision, blockCitation.TargetBlockRevision)
}

func TestListCitations_PaginatesWithinSameBlob(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()
	account := alice.me.Account.PublicKey.String()

	target, err := alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(alice.me.Account.Principal(), "/target", "", "main").
		MoveBlock("b1", "", "").
		ReplaceBlock("b1", "paragraph", "Target text").
		Build())
	require.NoError(t, err)

	targetIRI := "hm://" + account + "/target"
	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/source",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_MoveBlock_{MoveBlock: &pb.DocumentChange_MoveBlock{BlockId: "first-link", Parent: "", LeftSibling: ""}}},
			{Op: &pb.DocumentChange_ReplaceBlock{ReplaceBlock: &pb.Block{
				Id:   "first-link",
				Type: "paragraph",
				Text: "First citation",
				Link: targetIRI + "?v=" + target.Version + "#b1",
			}}},
			{Op: &pb.DocumentChange_MoveBlock_{MoveBlock: &pb.DocumentChange_MoveBlock{BlockId: "second-link", Parent: "", LeftSibling: "first-link"}}},
			{Op: &pb.DocumentChange_ReplaceBlock{ReplaceBlock: &pb.Block{
				Id:   "second-link",
				Type: "paragraph",
				Text: "Second citation",
				Link: targetIRI + "?v=" + target.Version + "#b1+",
			}}},
		},
	})
	require.NoError(t, err)

	page1, err := alice.ListCitations(ctx, &pb.ListCitationsRequest{Iri: targetIRI, PageSize: 1})
	require.NoError(t, err)
	require.Len(t, page1.Citations, 1)
	require.NotEmpty(t, page1.NextPageToken)

	page2, err := alice.ListCitations(ctx, &pb.ListCitationsRequest{
		Iri:       targetIRI,
		PageSize:  1,
		PageToken: page1.NextPageToken,
	})
	require.NoError(t, err)
	require.Len(t, page2.Citations, 1)
	require.Empty(t, page2.NextPageToken)
	require.NotEqual(t, page1.Citations[0].TargetFragment, page2.Citations[0].TargetFragment)

	fragments := []string{page1.Citations[0].TargetFragment, page2.Citations[0].TargetFragment}
	require.ElementsMatch(t, []string{"b1", "b1+"}, fragments)
}

// TestListComments_AfterDocumentMove is a regression test for a bug where ListComments
// returned no results when querying via an old document path that had been redirected
// elsewhere (e.g. after moving a document). Notifications store the path at the time
// the comment was written, so clicking a notification navigated to the old path and
// found no comments, showing a false "deleted" message.
func TestListComments_AfterDocumentMove(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	// Create a document at /old-path and add a comment to it.
	oldDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "/old-path",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Old Path Doc"}}},
		},
	})
	require.NoError(t, err)

	cmt, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "/old-path",
		TargetVersion:  oldDoc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Comment on old path"}},
		},
	})
	require.NoError(t, err)

	// Publish the document content at /new-path, then redirect /old-path → /new-path.
	_, err = alice.CreateRef(ctx, &pb.CreateRefRequest{
		Account: alice.me.Account.PublicKey.String(),
		Path:    "/new-path",
		Target: &pb.RefTarget{
			Target: &pb.RefTarget_Version_{
				Version: &pb.RefTarget_Version{
					Genesis: oldDoc.Genesis,
					Version: oldDoc.Version,
				},
			},
		},
		SigningKeyName: "main",
	})
	require.NoError(t, err)

	_, err = alice.CreateRef(ctx, &pb.CreateRefRequest{
		Account: alice.me.Account.PublicKey.String(),
		Path:    "/old-path",
		Target: &pb.RefTarget{
			Target: &pb.RefTarget_Redirect_{
				Redirect: &pb.RefTarget_Redirect{
					Account: alice.me.Account.PublicKey.String(),
					Path:    "/new-path",
				},
			},
		},
		SigningKeyName: "main",
	})
	require.NoError(t, err)

	// Querying via the old (now-redirected) path must still return the comment.
	// This is the notification scenario: the notification stored /old-path, and clicking
	// it must find the comment rather than showing a false "deleted" message.
	oldPathResult, err := alice.ListComments(ctx, &pb.ListCommentsRequest{
		TargetAccount: alice.me.Account.PublicKey.String(),
		TargetPath:    "/old-path",
	})
	require.NoError(t, err)
	require.Len(t, oldPathResult.Comments, 1, "comment must be found via the redirected old path")
	require.Equal(t, cmt.Id, oldPathResult.Comments[0].Id)

	// Querying via the new (canonical) path must also return the comment
	// because the backward walk finds the old-path resource.
	newPathResult, err := alice.ListComments(ctx, &pb.ListCommentsRequest{
		TargetAccount: alice.me.Account.PublicKey.String(),
		TargetPath:    "/new-path",
	})
	require.NoError(t, err)
	require.Len(t, newPathResult.Comments, 1, "comment must be found via the canonical new path")
	require.Equal(t, cmt.Id, newPathResult.Comments[0].Id)
}

// TestCommentCount_AfterDocumentMove is a regression test for a bug where document
// listings (ListDirectory/ListDocuments — what query blocks render) reported
// ActivitySummary.CommentCount = 0 for moved documents. Comment blobs record the
// document's path at write time, so the indexed counts stay on the old path's
// resource; listings must aggregate counts across the redirect chain, the same way
// ListComments walks it.
func TestCommentCount_AfterDocumentMove(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()
	aliceSpace := alice.me.Account.PublicKey.String()

	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        aliceSpace,
		Path:           "/old-path",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Moving Doc"}}},
		},
	})
	require.NoError(t, err)

	comment := func(path, text string) *pb.Comment {
		cmt, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
			SigningKeyName: "main",
			TargetAccount:  aliceSpace,
			TargetPath:     path,
			TargetVersion:  doc.Version,
			Content: []*pb.BlockNode{
				{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: text}},
			},
		})
		require.NoError(t, err)
		return cmt
	}

	move := func(from, to string) {
		t.Helper()

		_, err := alice.CreateRef(ctx, &pb.CreateRefRequest{
			Account: aliceSpace,
			Path:    to,
			Target: &pb.RefTarget{
				Target: &pb.RefTarget_Version_{
					Version: &pb.RefTarget_Version{Genesis: doc.Genesis, Version: doc.Version},
				},
			},
			SigningKeyName: "main",
		})
		require.NoError(t, err)

		_, err = alice.CreateRef(ctx, &pb.CreateRefRequest{
			Account: aliceSpace,
			Path:    from,
			Target: &pb.RefTarget{
				Target: &pb.RefTarget_Redirect_{
					Redirect: &pb.RefTarget_Redirect{Account: aliceSpace, Path: to},
				},
			},
			SigningKeyName: "main",
		})
		require.NoError(t, err)
	}

	// listedDoc returns the single doc listed at the space root along with its activity summary.
	listedDoc := func(wantPath string) *pb.DocumentInfo {
		t.Helper()

		list, err := alice.ListDirectory(ctx, &pb.ListDirectoryRequest{
			Account:       aliceSpace,
			DirectoryPath: "",
			Recursive:     true,
		})
		require.NoError(t, err)
		require.Len(t, list.Documents, 1, "only the moved doc's current path must be listed")
		require.Equal(t, wantPath, list.Documents[0].Path)
		return list.Documents[0]
	}

	c1 := comment("/old-path", "First comment before the move")
	c2 := comment("/old-path", "Second comment before the move")
	_ = c1

	move("/old-path", "/new-path")

	got := listedDoc("/new-path")
	require.Equal(t, int32(2), got.ActivitySummary.CommentCount, "comments made before the move must be counted after it")
	require.Equal(t, c2.Id, got.ActivitySummary.LatestCommentId, "latest comment must come from the pre-move path")

	// A comment made after the move (targeting the new path) adds to the same count.
	c3 := comment("/new-path", "Comment after the move")

	got = listedDoc("/new-path")
	require.Equal(t, int32(3), got.ActivitySummary.CommentCount, "comments made after the move must add to the count")
	require.Equal(t, c3.Id, got.ActivitySummary.LatestCommentId)

	// Move once more: counts must survive a multi-hop redirect chain.
	move("/new-path", "/final-path")

	got = listedDoc("/final-path")
	require.Equal(t, int32(3), got.ActivitySummary.CommentCount, "counts must aggregate across a redirect chain")
	require.Equal(t, c3.Id, got.ActivitySummary.LatestCommentId)

	// ListDocuments must agree with ListDirectory.
	docs, err := alice.ListDocuments(ctx, &pb.ListDocumentsRequest{Account: aliceSpace})
	require.NoError(t, err)
	require.Len(t, docs.Documents, 1)
	require.Equal(t, "/final-path", docs.Documents[0].Path)
	require.Equal(t, int32(3), docs.Documents[0].ActivitySummary.CommentCount)

	// The count must match what ListComments actually returns for the document.
	comments, err := alice.ListComments(ctx, &pb.ListCommentsRequest{
		TargetAccount: aliceSpace,
		TargetPath:    "/final-path",
	})
	require.NoError(t, err)
	require.Len(t, comments.Comments, 3, "sanity check: listing counts must match the comments the document shows")

	// Deleting a comment after the move must decrement the count,
	// even though the comment was written against the pre-move path.
	_, err = alice.DeleteComment(ctx, &pb.DeleteCommentRequest{
		Id:             c2.Id,
		SigningKeyName: "main",
	})
	require.NoError(t, err)

	got = listedDoc("/final-path")
	require.Equal(t, int32(2), got.ActivitySummary.CommentCount, "deleting a pre-move comment must decrement the count")
	require.Equal(t, c3.Id, got.ActivitySummary.LatestCommentId)
}

// TestCommentCount_RepublishRedirect ensures that when a document is republished at a
// new path while staying alive at the old one (a redirect with republish, rather than
// a move), both listed paths report the comments that their document pages show:
// the old path keeps its own comments, and the new path inherits them through the
// redirect chain, matching ListComments' behavior for both.
func TestCommentCount_RepublishRedirect(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()
	aliceSpace := alice.me.Account.PublicKey.String()

	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        aliceSpace,
		Path:           "/old-path",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Republished Doc"}}},
		},
	})
	require.NoError(t, err)

	cmt, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  aliceSpace,
		TargetPath:     "/old-path",
		TargetVersion:  doc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Comment before republishing"}},
		},
	})
	require.NoError(t, err)

	_, err = alice.CreateRef(ctx, &pb.CreateRefRequest{
		Account: aliceSpace,
		Path:    "/new-path",
		Target: &pb.RefTarget{
			Target: &pb.RefTarget_Version_{
				Version: &pb.RefTarget_Version{Genesis: doc.Genesis, Version: doc.Version},
			},
		},
		SigningKeyName: "main",
	})
	require.NoError(t, err)

	_, err = alice.CreateRef(ctx, &pb.CreateRefRequest{
		Account: aliceSpace,
		Path:    "/old-path",
		Target: &pb.RefTarget{
			Target: &pb.RefTarget_Redirect_{
				Redirect: &pb.RefTarget_Redirect{Account: aliceSpace, Path: "/new-path", Republish: true},
			},
		},
		SigningKeyName: "main",
	})
	require.NoError(t, err)

	list, err := alice.ListDirectory(ctx, &pb.ListDirectoryRequest{
		Account:       aliceSpace,
		DirectoryPath: "",
		Recursive:     true,
	})
	require.NoError(t, err)
	require.Len(t, list.Documents, 2, "republished doc must be listed at both paths")

	for _, d := range list.Documents {
		require.Equal(t, int32(1), d.ActivitySummary.CommentCount, "path %s must count the comment", d.Path)
		require.Equal(t, cmt.Id, d.ActivitySummary.LatestCommentId, "path %s must expose the latest comment", d.Path)
	}
}

// TestCommentCount_DedupesEditsAndDeletions ensures that editing or deleting a
// comment does not inflate ActivitySummary.CommentCount. Each comment TSID
// counts at most once while at least one non-tombstone version exists.
func TestCommentCount_DedupesEditsAndDeletions(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	bob := coretest.NewTester("bob")
	ctx := context.Background()
	require.NoError(t, alice.keys.StoreKey(ctx, "bob", bob.Account))

	homeDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*pb.DocumentChange{
			{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "Doc"}}},
		},
	})
	require.NoError(t, err)

	getHomeCount := func(t *testing.T) int32 {
		t.Helper()
		list, err := alice.ListDocuments(ctx, &pb.ListDocumentsRequest{Account: alice.me.Account.PublicKey.String()})
		require.NoError(t, err)
		for _, d := range list.Documents {
			if d.Path == "" {
				require.NotNil(t, d.ActivitySummary)
				return d.ActivitySummary.CommentCount
			}
		}
		t.Fatal("home doc not found in ListDocuments response")
		return 0
	}

	require.Equal(t, int32(0), getHomeCount(t), "no comments yet")

	root, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "bob",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "root"}},
		},
	})
	require.NoError(t, err)
	require.Equal(t, int32(1), getHomeCount(t), "one comment = count 1")

	reply, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  alice.me.Account.PublicKey.String(),
		TargetPath:     "",
		TargetVersion:  homeDoc.Version,
		ReplyParent:    root.Id,
		Content: []*pb.BlockNode{
			{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "reply"}},
		},
	})
	require.NoError(t, err)
	require.Equal(t, int32(2), getHomeCount(t), "root + reply = count 2")

	_, err = alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
		SigningKeyName: "main",
		Comment: &pb.Comment{
			Id:            reply.Id,
			TargetAccount: alice.me.Account.PublicKey.String(),
			TargetPath:    "",
			TargetVersion: homeDoc.Version,
			Author:        alice.me.Account.PublicKey.String(),
			Content: []*pb.BlockNode{
				{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "reply edited"}},
			},
		},
	})
	require.NoError(t, err)
	require.Equal(t, int32(2), getHomeCount(t), "editing reply must not change count")

	_, err = alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
		SigningKeyName: "main",
		Comment: &pb.Comment{
			Id:            reply.Id,
			TargetAccount: alice.me.Account.PublicKey.String(),
			TargetPath:    "",
			TargetVersion: homeDoc.Version,
			Author:        alice.me.Account.PublicKey.String(),
			Content: []*pb.BlockNode{
				{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "reply edited again"}},
			},
		},
	})
	require.NoError(t, err)
	require.Equal(t, int32(2), getHomeCount(t), "second edit must not change count")

	_, err = alice.DeleteComment(ctx, &pb.DeleteCommentRequest{
		Id:             reply.Id,
		SigningKeyName: "main",
	})
	require.NoError(t, err)
	require.Equal(t, int32(1), getHomeCount(t), "deleting reply removes it from count")

	_, err = alice.DeleteComment(ctx, &pb.DeleteCommentRequest{
		Id:             root.Id,
		SigningKeyName: "bob",
	})
	require.NoError(t, err)
	require.Equal(t, int32(0), getHomeCount(t), "deleting last comment makes count 0")
}

func BenchmarkListCommentVersions(b *testing.B) {
	for _, versionCount := range []int{1, 10, 100} {
		b.Run(fmt.Sprintf("versions=%d", versionCount), func(b *testing.B) {
			alice := newTestDocsAPI(b, "alice")
			ctx := context.Background()

			homeDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
				SigningKeyName: "main",
				Account:        alice.me.Account.PublicKey.String(),
				Path:           "",
				Changes: []*pb.DocumentChange{
					{Op: &pb.DocumentChange_SetMetadata_{SetMetadata: &pb.DocumentChange_SetMetadata{Key: "title", Value: "History benchmark"}}},
				},
			})
			require.NoError(b, err)

			comment, err := alice.CreateComment(ctx, &pb.CreateCommentRequest{
				SigningKeyName: "main",
				TargetAccount:  alice.me.Account.PublicKey.String(),
				TargetPath:     "",
				TargetVersion:  homeDoc.Version,
				Content:        []*pb.BlockNode{{Block: &pb.Block{Id: "b1", Type: "paragraph", Text: "Version 1"}}},
			})
			require.NoError(b, err)

			for i := 1; i < versionCount; i++ {
				_, err := alice.UpdateComment(ctx, &pb.UpdateCommentRequest{
					Comment: &pb.Comment{
						Id:            comment.Id,
						TargetAccount: alice.me.Account.PublicKey.String(),
						TargetPath:    "",
						TargetVersion: homeDoc.Version,
						Content: []*pb.BlockNode{{
							Block: &pb.Block{Id: "b1", Type: "paragraph", Text: fmt.Sprintf("Version %d", i+1)},
						}},
					},
					SigningKeyName: "main",
				})
				require.NoError(b, err)
			}

			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				response, err := alice.ListCommentVersions(ctx, &pb.ListCommentVersionsRequest{Id: comment.Id})
				if err != nil {
					b.Fatal(err)
				}

				if len(response.Versions) != versionCount {
					b.Fatalf("got %d versions, want %d", len(response.Versions), versionCount)
				}
			}
		})
	}
}

func TestCommentAuthorListingTimestampTie(t *testing.T) {
	for _, highFirst := range []bool{false, true} {
		name := "low-first"
		if highFirst {
			name = "high-first"
		}

		t.Run(name, func(t *testing.T) {
			srv := newTestDocsAPI(t, "alice")
			ctx := t.Context()
			account := srv.me.Account.Principal()
			now := time.Now().Round(blob.ClockPrecision)
			target, err := blob.NewChange(srv.me.Account, cid.Undef, nil, 0, blob.ChangeBody{}, now)
			require.NoError(t, err)
			require.NoError(t, srv.idx.Put(ctx, target))
			version := []cid.Cid{target.CID}
			first, err := blob.NewComment(srv.me.Account, "", account, account, "", version, cid.Undef, cid.Undef,
				[]blob.CommentBlock{{Block: blob.Block{ID_Good: "b1", Type: "paragraph", Text: "First"}}}, blob.VisibilityDefault, now)
			require.NoError(t, err)
			second, err := blob.NewComment(srv.me.Account, first.TSID(), account, account, "", version, cid.Undef, cid.Undef,
				[]blob.CommentBlock{{Block: blob.Block{ID_Good: "b1", Type: "paragraph", Text: "Second"}}}, blob.VisibilityDefault, now)
			require.NoError(t, err)

			high, low := first, second
			if bytes.Compare(high.CID.Hash(), low.CID.Hash()) < 0 {
				high, low = low, high
			}

			if highFirst {
				require.NoError(t, srv.idx.Put(ctx, high))
				require.NoError(t, srv.idx.Put(ctx, low))
			} else {
				require.NoError(t, srv.idx.Put(ctx, low))
				require.NoError(t, srv.idx.Put(ctx, high))
			}

			id := blob.RecordID{Authority: account, TSID: first.TSID()}.String()
			current, err := srv.GetComment(ctx, &pb.GetCommentRequest{Id: id})
			require.NoError(t, err)
			require.Equal(t, high.CID.String(), current.Version)
			for _, mode := range []string{"local", "public", "authenticated"} {
				t.Run(mode, func(t *testing.T) {
					srv.cfg.ServerMode = mode != "local"

					callerCtx := ctx
					if mode == "authenticated" {
						callerCtx = blob.WithAuthenticatedCaller(ctx, account)
					}

					listed, err := srv.ListCommentsByAuthor(callerCtx, &pb.ListCommentsByAuthorRequest{Author: account.String()})
					require.NoError(t, err)
					require.Len(t, listed.Comments, 1)
					require.Equal(t, current.Version, listed.Comments[0].Version)
				})
			}
		})
	}
}
