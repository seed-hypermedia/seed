package documents

import (
	"context"
	"fmt"
	"seed/backend/api/apitest"
	"seed/backend/api/documents/v3alpha/docmodel"
	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/core/coretest"
	documents "seed/backend/genproto/documents/v3alpha"
	"seed/backend/util/cclock"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

// TestPrivateDocSecurityAudit contains security tests that attempt to bypass
// the private document access controls. Each subtest targets a specific
// potential vulnerability in the ServerMode gate.

func TestPrivateDocSecurity_ServerModeRequiresRootCapabilityForPrivateRead(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	alice := newTestDocsAPIWithConfig(t, "alice", config.Base{ServerMode: true})
	bob := coretest.NewTester("bob")
	carol := coretest.NewTester("carol")
	account := alice.me.Account.PublicKey.String()

	privateDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/secret",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Secret Document"},
			}},
		},
	})
	require.NoError(t, err)

	_, err = alice.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: account,
		Path:    "/secret",
	})
	require.Error(t, err)
	st, ok := status.FromError(err)
	require.True(t, ok)
	require.Equal(t, codes.PermissionDenied, st.Code())

	_, err = alice.CreateCapability(ctx, &documents.CreateCapabilityRequest{
		SigningKeyName: "main",
		Delegate:       bob.Account.PublicKey.String(),
		Account:        account,
		Path:           "/secret",
		Role:           documents.Role_WRITER,
	})
	require.NoError(t, err)

	pathScopedCtx := blob.WithAuthenticatedCaller(ctx, bob.Account.Principal())

	_, err = alice.GetDocument(pathScopedCtx, &documents.GetDocumentRequest{
		Account: account,
		Path:    "/secret",
	})
	require.Error(t, err)
	st, ok = status.FromError(err)
	require.True(t, ok)
	require.Equal(t, codes.PermissionDenied, st.Code())

	_, err = alice.CreateCapability(ctx, &documents.CreateCapabilityRequest{
		SigningKeyName: "main",
		Delegate:       carol.Account.PublicKey.String(),
		Account:        account,
		Role:           documents.Role_WRITER,
	})
	require.NoError(t, err)

	rootScopedCtx := blob.WithAuthenticatedCaller(ctx, carol.Account.Principal())

	got, err := alice.GetDocument(rootScopedCtx, &documents.GetDocumentRequest{
		Account: account,
		Path:    "/secret",
	})
	require.NoError(t, err)
	require.Equal(t, privateDoc.Version, got.Version)

	agent, err := blob.NewCapability(carol.Account, carol.Device.Principal(), carol.Account.Principal(), "", blob.RoleAgent, "", cclock.New().MustNow())
	require.NoError(t, err)
	require.NoError(t, alice.idx.PlaceLocal(ctx, agent))

	for _, tc := range []struct {
		name string
		ctx  context.Context
		code codes.Code
	}{
		{name: "anonymous", ctx: ctx, code: codes.PermissionDenied},
		{name: "root writer's agent", ctx: blob.WithAuthenticatedCaller(ctx, carol.Device.Principal()), code: codes.PermissionDenied},
		{name: "path-scoped writer", ctx: pathScopedCtx, code: codes.PermissionDenied},
		{name: "root writer", ctx: rootScopedCtx, code: codes.OK},
		{name: "owner", ctx: blob.WithAuthenticatedCaller(ctx, alice.me.Account.Principal()), code: codes.OK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := alice.GetDocument(tc.ctx, &documents.GetDocumentRequest{
				Account: account,
				Path:    "/secret",
				Version: privateDoc.Version,
			})
			require.Equal(t, tc.code, status.Code(err))

			prepared, err := alice.PrepareChange(tc.ctx, &documents.PrepareChangeRequest{
				Account:     account,
				Path:        "/secret",
				BaseVersion: privateDoc.Version,
				Changes: []*documents.DocumentChange{{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Updated Secret"},
				}}},
			})
			require.Equal(t, tc.code, status.Code(err))

			if tc.code == codes.OK {
				require.NotEmpty(t, prepared.UnsignedChange)
			} else {
				require.Nil(t, prepared)
			}
		})
	}

	// A later public Ref doesn't make the document public: once a document is
	// private, it stays private, and neither version opens to strangers.
	publicDoc, err := docmodel.New(blob.IRI("hm://"+account+"/secret"), cclock.New())
	require.NoError(t, err)
	require.NoError(t, publicDoc.SetMetadata("title", "Public replacement"))
	publicChange, err := publicDoc.SignChange(alice.me.Account)
	require.NoError(t, err)
	publicRef, err := publicDoc.Ref(alice.me.Account, blob.VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, alice.idx.Put(ctx, publicChange))
	require.NoError(t, alice.idx.Put(ctx, publicRef))
	_, err = alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: account, Path: "/secret"})
	require.Equal(t, codes.PermissionDenied, status.Code(err))

	for _, version := range []string{privateDoc.Version, publicChange.CID.String()} {
		_, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: account, Path: "/secret", Version: version})
		require.Equal(t, codes.PermissionDenied, status.Code(err))
		_, err = alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
			Account: account, Path: "/secret", BaseVersion: version,
			Changes: appendBlockChange("update", "Update", ""),
		})
		require.Equal(t, codes.PermissionDenied, status.Code(err), "%v", err)
	}
}

func TestPrivateDocumentCreationIsDisabled(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	alice := newTestDocsAPI(t, "alice")

	_, err := alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
		Account:    alice.me.Account.PublicKey.String(),
		Path:       "/secret",
		Visibility: documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes: []*documents.DocumentChange{{
			Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Secret"},
			},
		}},
	})
	require.Equal(t, codes.FailedPrecondition, status.Code(err))
	require.ErrorContains(t, err, "private document creation is disabled")
}

// VULN-1: GetResource with snapshot (TSID) path bypasses ServerMode check.
// When GetResource receives a path that looks like a TSID, it enters the
// snapshot code path (getSnapshotResource) which returns comments/contacts
// without checking ServerMode. A private comment on a private document
// can be fetched through this path on a gateway.
func TestPrivateDocSecurity_GetResourceSnapshotBypassesServerMode(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	// Create server with ServerMode=true (simulating a gateway).
	// ServerMode blocks anonymous private reads but not writes, so we can set up data directly.
	alice := newTestDocsAPIWithConfig(t, "alice", config.Base{ServerMode: true})
	account := alice.me.Account.PublicKey.String()

	// Create a private document.
	privateDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/secret",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Secret Document"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Top secret content",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Create a comment on the private document (inherits visibility).
	comment, err := alice.CreateComment(ctx, &documents.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  account,
		TargetPath:     "/secret",
		TargetVersion:  privateDoc.Version,
		Content: []*documents.BlockNode{
			{Block: &documents.Block{
				Id:   "c1",
				Type: "paragraph",
				Text: "This is a secret comment that should not leak",
			}},
		},
	})
	require.NoError(t, err)

	// Try to access the comment via GetResource using its record ID (which is a TSID path).
	// Format: hm://<author>/<tsid> — this enters the snapshot code path in GetResource.
	resourceIRI := "hm://" + comment.Id
	_, err = alice.GetResource(ctx, &documents.GetResourceRequest{
		Iri: resourceIRI,
	})

	// This SHOULD return PermissionDenied because the comment is private and we are in server mode.
	// If this test fails (no error), the snapshot path is leaking private comments.
	require.Error(t, err, "GetResource via snapshot TSID path must deny access to private comments in server mode")
	st, ok := status.FromError(err)
	require.True(t, ok)
	require.Equal(t, codes.PermissionDenied, st.Code(), "error must be PermissionDenied, got %s: %s", st.Code(), st.Message())

	_, err = alice.ListCommentVersions(ctx, &documents.ListCommentVersionsRequest{Id: comment.Id})
	require.Error(t, err, "comment history must not expose private comment bodies on a PublicOnly server")
	require.Equal(t, codes.PermissionDenied, status.Code(err))
}

// VULN-2: ListDocumentChanges does not check ServerMode.
// The ListDocumentChanges RPC loads a private document and returns its change
// history (author, timestamp, CIDs) without any ServerMode gate. This leaks
// metadata about private documents on gateway nodes.
func TestPrivateDocSecurity_ListDocumentChangesLeaksMetadata(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	alice := newTestDocsAPIWithConfig(t, "alice", config.Base{ServerMode: true})
	account := alice.me.Account.PublicKey.String()

	privateDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/secret",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Secret Document"},
			}},
		},
	})
	require.NoError(t, err)

	// Try to list changes of the private document.
	_, err = alice.ListDocumentChanges(ctx, &documents.ListDocumentChangesRequest{
		Account: account,
		Path:    "/secret",
		Version: privateDoc.Version,
	})

	// This SHOULD return PermissionDenied or NotFound when ServerMode is set.
	require.Error(t, err, "ListDocumentChanges must deny access to private document history in server mode")
	st, ok := status.FromError(err)
	require.True(t, ok)
	require.Contains(t, []codes.Code{codes.PermissionDenied, codes.NotFound}, st.Code(),
		"error must be PermissionDenied or NotFound, got %s: %s", st.Code(), st.Message())
}

// VULN-3: GetDocumentChange does not check ServerMode.
// If an attacker knows a change CID (which could be learned via other leaks),
// they can fetch the full change blob directly. The method bypasses ServerMode
// entirely and returns change metadata (author, deps, timestamp).
func TestPrivateDocSecurity_GetDocumentChangeLeaksBlob(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	alice := newTestDocsAPIWithConfig(t, "alice", config.Base{ServerMode: true})
	account := alice.me.Account.PublicKey.String()

	privateDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/secret",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Secret Document"},
			}},
		},
	})
	require.NoError(t, err)

	// Try to fetch the change blob directly by its CID.
	_, err = alice.GetDocumentChange(ctx, &documents.GetDocumentChangeRequest{
		Id: privateDoc.Version,
	})

	// This SHOULD return PermissionDenied when ServerMode is set.
	require.Error(t, err, "GetDocumentChange must deny access to private document change blobs in server mode")
	st, ok := status.FromError(err)
	require.True(t, ok)
	require.Contains(t, []codes.Code{codes.PermissionDenied, codes.NotFound}, st.Code(),
		"error must be PermissionDenied or NotFound, got %s: %s", st.Code(), st.Message())
}

// VULN-4: DAG JSON blob endpoint (/ipfs/{cid}.dagjson) -- FIXED.
// The HTTP server-mode middleware sets blob.WithServerMode on the request context
// before the DAG JSON handler calls blockstore.Get().
// See TestMakeBlobDAGJSONHandler_ServerMode in backend/daemon/http_test.go.

// VULN-5: CreateRef used to sign every Ref as public. A Ref for a path that holds a private
// document made the document public and exposed its history.
func TestPrivateDocSecurity_CreateRefKeepsPrivateDocumentsPrivate(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	alice := newTestDocsAPI(t, "alice")
	account := alice.me.Account.PublicKey.String()

	privateDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/secret",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Secret Document"},
			}},
		},
	})
	require.NoError(t, err)

	isPrivate := func() bool {
		vis, err := alice.idx.GetDocumentVisibility(ctx, alice.me.Account.Principal(), "/secret")
		require.NoError(t, err)
		return vis == blob.VisibilityPrivate
	}

	// A version Ref for the private document comes out private.
	_, err = alice.CreateRef(ctx, &documents.CreateRefRequest{
		Account:        account,
		Path:           "/secret",
		SigningKeyName: "main",
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Version_{
				Version: &documents.RefTarget_Version{
					Version: privateDoc.Version,
					Genesis: privateDoc.Genesis,
				},
			},
		},
	})
	require.NoError(t, err)
	require.True(t, isPrivate())

	// Private documents don't move, so a redirect from one is refused.
	_, err = alice.CreateRef(ctx, &documents.CreateRefRequest{
		Account:        account,
		Path:           "/secret",
		SigningKeyName: "main",
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Redirect_{
				Redirect: &documents.RefTarget_Redirect{Path: "/elsewhere"},
			},
		},
	})
	require.Equal(t, codes.FailedPrecondition, status.Code(err), "%v", err)
	require.True(t, isPrivate())
}

// VULN-6a: GetCommentReplyCount leaks reply count for private comments.
// An attacker can confirm a private comment exists and has N replies.
func TestPrivateDocSecurity_GetCommentReplyCountLeaksMetadata(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	alice := newTestDocsAPIWithConfig(t, "alice", config.Base{ServerMode: true})
	account := alice.me.Account.PublicKey.String()

	// Create a private document.
	privateDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/secret",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Secret Document"},
			}},
		},
	})
	require.NoError(t, err)

	// Create a comment on the private document.
	comment, err := alice.CreateComment(ctx, &documents.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  account,
		TargetPath:     "/secret",
		TargetVersion:  privateDoc.Version,
		Content: []*documents.BlockNode{
			{Block: &documents.Block{
				Id:   "c1",
				Type: "paragraph",
				Text: "Secret comment",
			}},
		},
	})
	require.NoError(t, err)

	// Try to get the reply count for the private comment.
	_, err = alice.GetCommentReplyCount(ctx, &documents.GetCommentReplyCountRequest{
		Id: comment.Id,
	})

	require.Error(t, err, "GetCommentReplyCount must deny access to private comment metadata in server mode")
	st, ok := status.FromError(err)
	require.True(t, ok)
	require.Equal(t, codes.PermissionDenied, st.Code(), "error must be PermissionDenied, got %s: %s", st.Code(), st.Message())
}

// VULN-6b: GetRef does not check ServerMode.
// If an attacker knows a Ref CID, they can fetch it and learn head CIDs and genesis,
// enabling DAG walking to reconstruct private document content.
func TestPrivateDocSecurity_GetRefLeaksPrivateRefData(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	alice := newTestDocsAPIWithConfig(t, "alice", config.Base{ServerMode: true})
	account := alice.me.Account.PublicKey.String()

	// Create a private document.
	_, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/secret",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Secret Document"},
			}},
		},
	})
	require.NoError(t, err)

	// List refs without ServerMode to find the ref CID.
	// We need a default-mode view to get the ref.
	aliceNoFilter := newTestDocsAPI(t, "alice")
	_ = aliceNoFilter

	// Since we can't easily get the ref CID from the ServerMode server,
	// we test that ListRefs on the ServerMode server returns nothing for the private doc.
	refs, err := alice.ListRefs(ctx, &documents.ListRefsRequest{
		Account: account,
		Path:    "/secret",
	})
	require.NoError(t, err)
	require.Empty(t, refs.Refs, "ListRefs must not return refs for private documents in server mode")
}

// VULN-7: Pagination leak when ServerMode skips private docs.
// When ListDirectory/ListDocuments/ListRootDocuments skip private docs in
// server mode, they do it in application code AFTER the SQL LIMIT is applied.
// This means a page may return fewer results than pageSize even when more
// public documents exist, because the LIMIT was consumed by private docs
// that were then filtered out. This is an information leak: the number of
// "missing" results reveals how many private documents exist.
func TestPrivateDocSecurity_PaginationLeaksPrivateDocCount(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	alice := newTestDocsAPIWithConfig(t, "alice", config.Base{ServerMode: true})
	account := alice.me.Account.PublicKey.String()

	// Interleave private and public documents so that the SQL LIMIT will
	// include a mix of both. This is the worst case for the pagination issue.
	// Create: public, private, private, private, private, private, public, public.
	_, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/public-a",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Public A"},
			}},
		},
	})
	require.NoError(t, err)

	for i := 0; i < 5; i++ {
		_, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        account,
			Path:           "/private-" + string(rune('a'+i)),
			Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Private Doc"},
				}},
			},
		})
		require.NoError(t, err)
	}

	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/public-b",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Public B"},
			}},
		},
	})
	require.NoError(t, err)

	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/public-c",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Public C"},
			}},
		},
	})
	require.NoError(t, err)

	// Request with page size 3 — there are 3 public docs total.
	// The SQL LIMIT is (pageSize+1) = 4.
	// Ordered by activity_time DESC, the 4 most recent are:
	// public-c, public-b, private-e, private-d — only 2 public docs survive filtering.
	// This means we get fewer results than pageSize even though 3 public docs exist.
	resp, err := alice.ListDocuments(ctx, &documents.ListDocumentsRequest{
		Account:  account,
		PageSize: 3,
	})
	require.NoError(t, err)

	// We must get all 3 public docs in a single page of size 3.
	// If we get fewer, private docs consumed LIMIT slots.
	require.Equal(t, 3, len(resp.Documents),
		"ListDocuments must return all available public documents within the page size; "+
			"private docs should not consume LIMIT slots (got %d, want 3)", len(resp.Documents))
}

func TestPrivateDocSecurity_ServerModeListingsExcludePrivateDocs(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	alice := newTestDocsAPIWithConfig(t, "alice", config.Base{ServerMode: true})
	account := alice.me.Account.PublicKey.String()

	for _, tc := range []struct {
		path       string
		visibility documents.ResourceVisibility
		title      string
	}{
		{path: "/public-a", visibility: documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT, title: "Public A"},
		{path: "/private-a", visibility: documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE, title: "Private A"},
		{path: "/public-b", visibility: documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT, title: "Public B"},
		{path: "/private-b", visibility: documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE, title: "Private B"},
	} {
		_, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        account,
			Path:           tc.path,
			Visibility:     tc.visibility,
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: tc.title},
				}},
			},
		})
		require.NoError(t, err)
	}

	collectPaths := func(docs []*documents.DocumentInfo) []string {
		paths := make([]string, 0, len(docs))
		for _, doc := range docs {
			require.NotEqual(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE, doc.Visibility)
			paths = append(paths, doc.Path)
		}
		return paths
	}

	listDocs, err := alice.ListDocuments(ctx, &documents.ListDocumentsRequest{
		Account:  account,
		PageSize: 100,
	})
	require.NoError(t, err)
	require.ElementsMatch(t, []string{"/public-a", "/public-b"}, collectPaths(listDocs.Documents))

	directory, err := alice.ListDirectory(ctx, &documents.ListDirectoryRequest{
		Account:       account,
		DirectoryPath: "",
		Recursive:     true,
		PageSize:      100,
	})
	require.NoError(t, err)
	require.ElementsMatch(t, []string{"/public-a", "/public-b"}, collectPaths(directory.Documents))

	query, err := alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{
		Filter: &documents.DocumentFilter{Filter: &documents.DocumentFilter_UrlMatch{UrlMatch: &documents.DocumentFilter_URLMatch{
			Url:    "hm://" + account,
			Prefix: true,
		}}},
		PageSize: 100,
	})
	require.NoError(t, err)
	require.ElementsMatch(t, []string{"/public-a", "/public-b"}, collectPaths(query.Documents))
}

// TestPrivateChecksReuseTheHeldConnection checks that private-access checks made
// while a request holds a pooled connection run on that connection. Taking a
// second one from the pool lets concurrent requests exhaust the pool and wait on
// each other forever. With one free reader left, every request must still answer.
func TestPrivateChecksReuseTheHeldConnection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	alice := newTestDocsAPIWithConfig(t, "alice", config.Base{ServerMode: true})
	account := alice.me.Account.PublicKey.String()
	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/secret",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Secret"},
			}},
		},
	})
	require.NoError(t, err)
	comment, err := alice.CreateComment(ctx, &documents.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  account,
		TargetPath:     "/secret",
		TargetVersion:  doc.Version,
		Content: []*documents.BlockNode{
			{Block: &documents.Block{Id: "c1", Type: "paragraph", Text: "Secret comment"}},
		},
	})
	require.NoError(t, err)

	// Hold every reader but one.
	var held []func()

	t.Cleanup(func() {
		for _, release := range held {
			release()
		}
	})
	for {
		probe, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
		_, release, err := alice.db.ReadConn(probe)
		cancel()

		if err != nil {
			break
		}

		held = append(held, release)
	}

	require.NotEmpty(t, held)
	held[len(held)-1]()
	held = held[:len(held)-1]

	// A caller that isn't the owner, so the check has to look up its capabilities.
	caller := blob.WithAuthenticatedCaller(ctx, coretest.NewTester("bob").Account.Principal())
	calls := map[string]func(context.Context) error{
		"ListCommentVersions": func(ctx context.Context) error {
			_, err := alice.ListCommentVersions(ctx, &documents.ListCommentVersionsRequest{Id: comment.Id})
			return err
		},
		"BatchGetComments": func(ctx context.Context) error {
			_, err := alice.BatchGetComments(ctx, &documents.BatchGetCommentsRequest{Ids: []string{comment.Id}})
			return err
		},
		"BatchGetDocumentInfo": func(ctx context.Context) error {
			_, err := alice.BatchGetDocumentInfo(ctx, &documents.BatchGetDocumentInfoRequest{
				Requests: []*documents.GetDocumentInfoRequest{{Account: account, Path: "/secret"}},
			})
			return err
		},
		"ListComments": func(ctx context.Context) error {
			_, err := alice.ListComments(ctx, &documents.ListCommentsRequest{TargetAccount: account, TargetPath: "/secret"})
			return err
		},
	}
	for name, call := range calls {
		ctx, cancel := context.WithTimeout(caller, 5*time.Second)
		err := call(ctx)
		cancel()
		require.NotEqual(t, codes.DeadlineExceeded, status.Code(err), "%s waited for a second pooled connection: %v", name, err)
		require.NotErrorIs(t, err, context.DeadlineExceeded, "%s waited for a second pooled connection", name)
	}
}

// Every document of a private space is closed to non-members, but it isn't a
// private document: it stays in the default area, so the editor lets it have
// public children and comments on it go to the default area too.
func TestPrivateSpaceDocumentsAreClosedButNotPrivate(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	alice := newTestDocsAPIWithConfig(t, "alice", config.Base{ServerMode: true})
	account := alice.me.Account.PublicKey.String()
	owner := blob.WithAuthenticatedCaller(ctx, alice.me.Account.Principal())

	const site = "https://alice.example.org/"
	profile, err := blob.NewProfile(alice.me.Account, "Alice", "", "", blob.ProfileSettings{Private: true, SiteURL: site}, cclock.New().MustNow())
	require.NoError(t, err)
	require.NoError(t, alice.idx.PlaceLocal(ctx, profile))
	public, err := alice.GetAccount(ctx, &documents.GetAccountRequest{Id: account})
	require.NoError(t, err)
	require.True(t, public.IsPrivate)
	require.Equal(t, site, public.Metadata.AsMap()["siteUrl"], "an invitee has only the public Profile")

	for _, path := range []string{"", "/notes"} {
		_, err := alice.PublishDocumentChangeForTest(owner, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        account,
			Path:           path,
			Changes: []*documents.DocumentChange{{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Notes"},
			}}},
		})
		require.NoError(t, err)
	}

	public, err = alice.GetAccount(ctx, &documents.GetAccountRequest{Id: account})
	require.NoError(t, err)
	require.Nil(t, public.HomeDocumentInfo)
	require.Nil(t, public.ActivitySummary)
	require.Equal(t, map[string]any{"siteUrl": site}, public.Metadata.AsMap())
	member, err := alice.GetAccount(owner, &documents.GetAccountRequest{Id: account})
	require.NoError(t, err)
	require.NotNil(t, member.HomeDocumentInfo)

	doc, err := alice.GetDocument(owner, &documents.GetDocumentRequest{Account: account, Path: "/notes"})
	require.NoError(t, err)
	require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT, doc.Visibility, "a document of a private space is in its default area, not private")

	info, err := alice.GetDocumentInfo(owner, &documents.GetDocumentInfoRequest{Account: account, Path: "/notes"})
	require.NoError(t, err)
	require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT, info.Visibility)

	vis, err := alice.idx.GetDocumentVisibility(ctx, alice.me.Account.Principal(), "/notes")
	require.NoError(t, err)
	require.Equal(t, blob.VisibilityDefault, vis, "comments on it go to the default area")

	_, err = alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: account, Path: "/notes"})
	require.Equal(t, codes.PermissionDenied, status.Code(err), "non-members can't read it")

	_, err = alice.GetDocumentInfo(ctx, &documents.GetDocumentInfoRequest{Account: account, Path: "/notes"})
	require.Equal(t, codes.PermissionDenied, status.Code(err))

	list, err := alice.ListDocuments(ctx, &documents.ListDocumentsRequest{Account: account})
	require.NoError(t, err)
	require.Empty(t, list.Documents, "server-mode listings leave it out")

	// Web sign-in links the account and its session key in both directions.
	session := coretest.NewTester("bob").Device
	clock := cclock.New()
	forward, err := blob.NewCapability(alice.me.Account, session.Principal(), alice.me.Account.Principal(), "", blob.RoleAgent, "", clock.MustNow())
	require.NoError(t, err)
	reverse, err := blob.NewCapability(session, alice.me.Account.Principal(), session.Principal(), "", blob.RoleAgent, "", clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, alice.idx.PlaceLocal(ctx, forward, reverse))
	web := blob.WithAuthenticatedCaller(ctx, session.Principal())
	_, err = alice.GetDocument(web, &documents.GetDocumentRequest{Account: account, Path: "/notes"})
	require.Equal(t, codes.PermissionDenied, status.Code(err))
	list, err = alice.ListDocuments(web, &documents.ListDocumentsRequest{Account: account})
	require.NoError(t, err)
	require.Empty(t, list.Documents)
	public, err = alice.GetAccount(web, &documents.GetAccountRequest{Id: account})
	require.NoError(t, err)
	require.Nil(t, public.HomeDocumentInfo)
	require.Equal(t, site, public.Metadata.AsMap()["siteUrl"])

	refs := &documents.ListRefsRequest{Account: account, Path: "/notes"}
	all, err := alice.ListRefs(owner, refs)
	require.NoError(t, err)
	require.Len(t, all.Refs, 1)
	visible, err := alice.ListRefs(web, refs)
	require.NoError(t, err)
	require.Empty(t, visible.Refs)
	_, err = alice.GetRef(web, &documents.GetRefRequest{Id: all.Refs[0].Id})
	require.Equal(t, codes.PermissionDenied, status.Code(err))

	comment, err := alice.CreateComment(owner, &documents.CreateCommentRequest{
		SigningKeyName: "main", TargetAccount: account, TargetPath: "/notes", TargetVersion: doc.Version,
		Content: []*documents.BlockNode{{Block: &documents.Block{Id: "c1", Type: "paragraph", Text: "Private notes"}}},
	})
	require.NoError(t, err)
	for _, tc := range []struct {
		ctx  context.Context
		code codes.Code
	}{{web, codes.PermissionDenied}, {owner, codes.OK}} {
		_, err = alice.GetComment(tc.ctx, &documents.GetCommentRequest{Id: comment.Id})
		require.Equal(t, tc.code, status.Code(err), "GetComment")
		_, err = alice.GetCommentReplyCount(tc.ctx, &documents.GetCommentReplyCountRequest{Id: comment.Id})
		require.Equal(t, tc.code, status.Code(err), "GetCommentReplyCount")
		_, err = alice.ListCommentVersions(tc.ctx, &documents.ListCommentVersionsRequest{Id: comment.Id})
		require.Equal(t, tc.code, status.Code(err), "ListCommentVersions")
		_, err = alice.GetResource(tc.ctx, &documents.GetResourceRequest{Iri: "hm://" + comment.Id})
		require.Equal(t, tc.code, status.Code(err), "GetResource")
	}

	require.NoError(t, alice.keys.StoreKey(ctx, "session", session))
	_, err = alice.CreateComment(web, &documents.CreateCommentRequest{
		SigningKeyName: "session", TargetAccount: account, TargetPath: "/notes", TargetVersion: doc.Version,
		Content: []*documents.BlockNode{{Block: &documents.Block{Id: "c2", Type: "paragraph", Text: "No access"}}},
	})
	require.Equal(t, codes.PermissionDenied, status.Code(err))
	_, err = alice.CreateRef(web, &documents.CreateRefRequest{
		SigningKeyName: "session", Account: account, Path: "/notes",
		Target: &documents.RefTarget{Target: &documents.RefTarget_Tombstone_{Tombstone: &documents.RefTarget_Tombstone{}}},
	})
	require.Equal(t, codes.PermissionDenied, status.Code(err))

	// The same session can redirect explicitly public paths in the private space.
	for _, path := range []string{"/target", "/move", "/mirror"} {
		_, err := alice.PublishDocumentChangeForTest(owner, &apitest.DocumentChangeRequest{
			SigningKeyName: "main", Account: account, Path: path,
			Visibility: documents.ResourceVisibility_RESOURCE_VISIBILITY_PUBLIC,
			Changes:    appendBlockChange("a", path, ""),
		})
		require.NoError(t, err)
	}

	for _, path := range []string{"/move", "/mirror"} {
		t.Run(path[1:], func(t *testing.T) {
			createRedirectRef(web, t, alice, "session", account, path, account, "/target", path == "/mirror")
			refs, err := alice.ListRefs(ctx, &documents.ListRefsRequest{Account: account, Path: path})
			require.NoError(t, err)
			require.Len(t, refs.Refs, 2, "anonymous readers see the original and the redirect")
			require.Equal(t, "/target", refs.Refs[0].Target.GetRedirect().GetPath())
		})
	}
}

func TestPrivateSpaceCapabilitiesFollowAreaAccess(t *testing.T) {
	ctx := t.Context()
	alice := newTestDocsAPIWithConfig(t, "alice", config.Base{ServerMode: true})
	key := alice.me.Account
	bob := coretest.NewTester("bob")
	clock := cclock.New()
	profile, err := blob.NewProfile(key, "Alice", "", "", blob.ProfileSettings{Private: true}, clock.MustNow())
	require.NoError(t, err)
	agent, err := blob.NewCapability(key, alice.me.Device.Principal(), key.Principal(), "", blob.RoleAgent, "", clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, alice.idx.PlaceLocal(ctx, profile, agent))
	owner := blob.WithAuthenticatedCaller(ctx, key.Principal())
	grant, err := alice.CreateCapability(owner, &documents.CreateCapabilityRequest{
		Account: key.String(), SigningKeyName: "main", Role: documents.Role_WRITER, Delegate: bob.Account.String(),
	})
	require.NoError(t, err)

	for _, tc := range []struct {
		name string
		ctx  context.Context
		read bool
	}{
		{"anonymous", ctx, false},
		{"owner session", blob.WithAuthenticatedCaller(ctx, alice.me.Device.Principal()), false},
		{"owner", owner, true},
		{"member", blob.WithAuthenticatedCaller(ctx, bob.Account.Principal()), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, path := range []string{"/notes", "*"} {
				list, err := alice.ListCapabilities(tc.ctx, &documents.ListCapabilitiesRequest{Account: key.String(), Path: path})
				require.NoError(t, err)
				ids := make([]string, 0, len(list.Capabilities))
				for _, c := range list.Capabilities {
					ids = append(ids, c.Id)
				}

				require.Contains(t, ids, agent.CID.String(), "the sign-in grant is public")

				if tc.read {
					require.Contains(t, ids, grant.Id, path)
				} else {
					require.NotContains(t, ids, grant.Id, path)
				}
			}

			list, err := alice.ListCapabilitiesForDelegate(tc.ctx, &documents.ListCapabilitiesForDelegateRequest{Delegate: grant.Delegate})
			require.NoError(t, err)

			if tc.read {
				require.Len(t, list.Capabilities, 1)
			} else {
				require.Empty(t, list.Capabilities)
			}

			got, err := alice.GetCapability(tc.ctx, &documents.GetCapabilityRequest{Id: grant.Id})
			if tc.read {
				require.NoError(t, err)
				require.True(t, proto.Equal(grant, got))
			} else {
				require.Equal(t, codes.NotFound, status.Code(err))
				require.Nil(t, got)
			}
		})
	}
}

// The space was private before the write, but the replica sees its Profile last.
func TestLatePrivateProfileClosesExistingDocument(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	alice := newTestDocsAPIWithConfig(t, "alice", config.Base{ServerMode: true})
	key := alice.me.Account
	owner := blob.WithAuthenticatedCaller(ctx, key.Principal())
	profile, err := blob.NewProfile(key, "Alice", "", "", blob.ProfileSettings{Private: true}, cclock.New().MustNow())
	require.NoError(t, err)

	req := &documents.GetDocumentRequest{Account: key.PublicKey.String(), Path: "/notes"}
	doc, err := alice.PublishDocumentChangeForTest(owner, &apitest.DocumentChangeRequest{
		SigningKeyName: "main", Account: req.Account, Path: req.Path,
		Changes: []*documents.DocumentChange{{Op: &documents.DocumentChange_SetMetadata_{
			SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Notes"},
		}}},
	})
	require.NoError(t, err)
	_, err = alice.GetDocument(ctx, req)
	t.Logf("anonymous GetDocument before Profile delivery: %s", status.Code(err))
	require.NoError(t, alice.idx.PlaceLocal(ctx, profile))

	check := func() {
		t.Helper()
		_, err := alice.GetDocument(ctx, req)
		require.Equal(t, codes.PermissionDenied, status.Code(err))
		got, err := alice.GetDocument(owner, req)
		require.NoError(t, err)
		require.Equal(t, doc.Version, got.Version)
	}
	check()
	require.NoError(t, alice.idx.Reindex(ctx))
	check()
}

// The API names the area a document is in: DEFAULT for the default area,
// PUBLIC for the public area. A version Ref the daemon makes keeps the
// document in its area, and a comment on it goes there too.
func TestDocumentVisibilityNamesItsArea(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	alice := newTestDocsAPIWithConfig(t, "alice", config.Base{})
	account := alice.me.Account.PublicKey.String()

	for _, tc := range []struct {
		path       string
		visibility documents.ResourceVisibility
	}{
		{"", documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT},
		{"/default", documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT},
		{"/public", documents.ResourceVisibility_RESOURCE_VISIBILITY_PUBLIC},
	} {
		_, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        account,
			Path:           tc.path,
			Visibility:     tc.visibility,
			Changes: []*documents.DocumentChange{{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: tc.path},
			}}},
		})
		require.NoError(t, err)
	}

	for path, want := range map[string]documents.ResourceVisibility{
		"":         documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT,
		"/default": documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT,
		"/public":  documents.ResourceVisibility_RESOURCE_VISIBILITY_PUBLIC,
	} {
		doc, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: account, Path: path})
		require.NoError(t, err)
		require.Equal(t, want, doc.Visibility, path)

		info, err := alice.GetDocumentInfo(ctx, &documents.GetDocumentInfoRequest{Account: account, Path: path})
		require.NoError(t, err)
		require.Equal(t, want, info.Visibility, path)
	}

	doc, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: account, Path: "/public"})
	require.NoError(t, err)

	_, err = alice.CreateRef(ctx, &documents.CreateRefRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/public",
		Target:         &documents.RefTarget{Target: &documents.RefTarget_Version_{Version: &documents.RefTarget_Version{Genesis: doc.GenerationInfo.Genesis, Version: doc.Version}}},
	})
	require.NoError(t, err)

	doc, err = alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: account, Path: "/public"})
	require.NoError(t, err)
	require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_PUBLIC, doc.Visibility, "a new Ref stays in the public area")

	comment, err := alice.CreateComment(ctx, &documents.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  account,
		TargetPath:     "/public",
		TargetVersion:  doc.Version,
		Content:        []*documents.BlockNode{{Block: &documents.Block{Id: "b1", Type: "paragraph", Text: "hi"}}},
	})
	require.NoError(t, err)
	require.Equal(t, documents.ResourceVisibility_RESOURCE_VISIBILITY_PUBLIC, comment.Visibility)
}

func TestBatchGetDocumentInfoManyMissingAndTombstone(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	alice := newTestDocsAPIWithConfig(t, "alice", config.Base{ServerMode: true})
	account := alice.me.Account.PublicKey.String()
	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main", Account: account, Path: "/deleted",
		Changes: []*documents.DocumentChange{{Op: &documents.DocumentChange_SetMetadata_{
			SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Deleted"},
		}}},
	})
	require.NoError(t, err)
	_, err = alice.CreateRef(ctx, &documents.CreateRefRequest{
		SigningKeyName: "main", Account: doc.Account, Path: doc.Path,
		Target: &documents.RefTarget{Target: &documents.RefTarget_Tombstone_{
			Tombstone: &documents.RefTarget_Tombstone{},
		}},
	})
	require.NoError(t, err)

	req := &documents.BatchGetDocumentInfoRequest{SkipUnavailable: true}
	for i := 0; i < 46; i++ {
		req.Requests = append(req.Requests, &documents.GetDocumentInfoRequest{Account: account, Path: fmt.Sprintf("/missing-%d", i)})
	}

	req.Requests = append(req.Requests, &documents.GetDocumentInfoRequest{Account: account, Path: "/deleted"})
	got, err := alice.BatchGetDocumentInfo(ctx, req)
	require.NoError(t, err)
	require.Empty(t, got.Documents)
	require.Equal(t, []*documents.GetDocumentInfoRequest{{Account: account, Path: "/deleted"}}, got.Tombstones)
}

func TestBatchGetDocumentInfoSkipUnavailable(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	alice := newTestDocsAPIWithConfig(t, "alice", config.Base{ServerMode: true})
	account := alice.me.Account.PublicKey.String()
	for _, path := range []string{"/z", "/secret", "/a"} {
		visibility := documents.ResourceVisibility_RESOURCE_VISIBILITY_PUBLIC
		if path == "/secret" {
			visibility = documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE
		}

		_, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main", Account: account, Path: path, Visibility: visibility,
			Changes: []*documents.DocumentChange{{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: path},
			}}},
		})
		require.NoError(t, err)
	}

	req := &documents.BatchGetDocumentInfoRequest{SkipUnavailable: true}
	for _, path := range []string{"/z", "/missing", "/secret", "/a"} {
		req.Requests = append(req.Requests, &documents.GetDocumentInfoRequest{Account: account, Path: path})
	}

	for _, tc := range []struct {
		name string
		ctx  context.Context
		want []string
	}{
		{"anonymous", ctx, []string{"/z", "/a"}},
		{"owner", blob.WithAuthenticatedCaller(ctx, alice.me.Account.Principal()), []string{"/z", "/secret", "/a"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := alice.BatchGetDocumentInfo(tc.ctx, req)
			require.NoError(t, err)
			require.Len(t, got.Documents, len(tc.want))
			for i, path := range tc.want {
				want, err := alice.GetDocumentInfo(tc.ctx, &documents.GetDocumentInfoRequest{Account: account, Path: path})
				require.NoError(t, err)
				require.True(t, proto.Equal(want, got.Documents[i]), "entry %d must match %s", i, path)
			}
		})
	}

	for _, tc := range []struct {
		name     string
		requests []*documents.GetDocumentInfoRequest
		skip     bool
		code     codes.Code
	}{
		{"strict missing", req.Requests[:2], false, codes.NotFound},
		{"strict private", req.Requests[2:], false, codes.PermissionDenied},
		{"all unavailable", req.Requests[1:3], true, codes.OK},
		{"duplicate", []*documents.GetDocumentInfoRequest{req.Requests[0], req.Requests[0]}, true, codes.InvalidArgument},
		{"invalid path", []*documents.GetDocumentInfoRequest{{Account: account, Path: "bad"}}, true, codes.InvalidArgument},
		{"invalid account", []*documents.GetDocumentInfoRequest{{Account: "bad"}}, true, codes.InvalidArgument},
		{"nil entry", []*documents.GetDocumentInfoRequest{nil}, true, codes.InvalidArgument},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := alice.BatchGetDocumentInfo(ctx, &documents.BatchGetDocumentInfoRequest{Requests: tc.requests, SkipUnavailable: tc.skip})
			require.Equal(t, tc.code, status.Code(err))

			if tc.code == codes.OK {
				require.NotNil(t, got)
				require.Empty(t, got.Documents)
			} else {
				require.Nil(t, got)
			}
		})
	}
}
