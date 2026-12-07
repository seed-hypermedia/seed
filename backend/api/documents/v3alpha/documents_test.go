package documents

import (
	"cmp"
	"context"
	"fmt"
	"seed/backend/api/apitest"
	"seed/backend/api/documents/v3alpha/docmodel"
	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/core"
	"seed/backend/core/coretest"
	"seed/backend/core/keystore"
	documents "seed/backend/genproto/documents/v3alpha"
	"seed/backend/ipfs"
	"seed/backend/logging"
	"seed/backend/storage"
	"seed/backend/testutil"
	"seed/backend/util/cclock"
	"seed/backend/util/colx"
	"seed/backend/util/must"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"slices"
	"strings"
	"testing"
	"time"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	cbornode "github.com/ipfs/go-ipld-cbor"
	"github.com/multiformats/go-multicodec"
	"github.com/multiformats/go-multihash"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/structpb"
	"google.golang.org/protobuf/types/known/timestamppb"
)

func TestDocumentSortLimit(t *testing.T) {
	sort := make([]*documents.DocumentSort, maxQueryDocumentSorts)
	for i := range sort {
		sort[i] = &documents.DocumentSort{Key: fmt.Sprintf("sort-%d", i)}
	}

	args := colx.Slice[any]{}
	_, err := documentSortSQL(sort, &args)
	require.NoError(t, err)
	require.Len(t, args, maxQueryDocumentSorts)

	sort = append(sort, &documents.DocumentSort{Key: "one-too-many"})
	_, err = documentSortSQL(sort, &args)
	require.Equal(t, codes.InvalidArgument, status.Code(err))
	require.ErrorContains(t, err, "at most 16 sort attributes are supported")
}

func TestDocumentSortSQLBuiltin(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		sort      *documents.DocumentSort
		wantExpr  string
		wantArgs  int
		wantError codes.Code
	}{
		{
			name:     "name",
			sort:     &documents.DocumentSort{Attribute: documents.BuiltinSortAttribute_BUILTIN_SORT_ATTRIBUTE_NAME},
			wantExpr: documentNameSortSQL,
		},
		{
			name:     "path",
			sort:     &documents.DocumentSort{Attribute: documents.BuiltinSortAttribute_BUILTIN_SORT_ATTRIBUTE_PATH},
			wantExpr: "r.iri",
		},
		{
			name:     "create time",
			sort:     &documents.DocumentSort{Attribute: documents.BuiltinSortAttribute_BUILTIN_SORT_ATTRIBUTE_CREATE_TIME},
			wantExpr: "dg.genesis_change_time",
		},
		{
			name:     "update time",
			sort:     &documents.DocumentSort{Attribute: documents.BuiltinSortAttribute_BUILTIN_SORT_ATTRIBUTE_UPDATE_TIME},
			wantExpr: "dg.last_change_time",
		},
		{
			name:     "activity time",
			sort:     &documents.DocumentSort{Attribute: documents.BuiltinSortAttribute_BUILTIN_SORT_ATTRIBUTE_ACTIVITY_TIME},
			wantExpr: "activity_time",
		},
		{
			name:     "comment count",
			sort:     &documents.DocumentSort{Attribute: documents.BuiltinSortAttribute_BUILTIN_SORT_ATTRIBUTE_COMMENT_COUNT},
			wantExpr: "comment_count",
		},
		{
			name:     "attribute key",
			sort:     &documents.DocumentSort{Key: "priority"},
			wantExpr: "(SELECT value FROM document_attributes da WHERE da.resource = dg.resource AND da.key = (SELECT id FROM document_attribute_keys WHERE key = ?))",
			wantArgs: 1,
		},
		{
			name:      "missing key",
			sort:      &documents.DocumentSort{},
			wantError: codes.InvalidArgument,
		},
		{
			name:      "unknown builtin",
			sort:      &documents.DocumentSort{Attribute: documents.BuiltinSortAttribute(99)},
			wantError: codes.InvalidArgument,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			args := colx.Slice[any]{}
			sql, err := documentSortSQL([]*documents.DocumentSort{tc.sort}, &args)
			if tc.wantError != codes.OK {
				require.Equal(t, tc.wantError, status.Code(err))
				return
			}
			require.NoError(t, err)
			require.Len(t, args, tc.wantArgs)
			require.Contains(t, sql, tc.wantExpr)
			require.Contains(t, sql, "ASC")
		})
	}

	// Descending direction is honored.
	args := colx.Slice[any]{}
	sql, err := documentSortSQL([]*documents.DocumentSort{{Attribute: documents.BuiltinSortAttribute_BUILTIN_SORT_ATTRIBUTE_UPDATE_TIME, Descending: true}}, &args)
	require.NoError(t, err)
	require.Contains(t, sql, "dg.last_change_time DESC")
}

func TestDocumentChangePublishing(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice from the Wonderland"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Hello",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "b1", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b2",
					Type: "paragraph",
					Text: "World!",
				},
			}},
		},
	})
	require.NoError(t, err)

	want := &documents.Document{
		Account: alice.me.Account.PublicKey.String(),
		Path:    "",
		Metadata: must.Do2(structpb.NewStruct(map[string]any{
			"title": "Alice from the Wonderland",
		})),
		Authors: []string{alice.me.Account.PublicKey.String()},
		Content: []*documents.BlockNode{
			{
				Block: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Hello",
				},
				Children: []*documents.BlockNode{
					{
						Block: &documents.Block{
							Id:   "b2",
							Type: "paragraph",
							Text: "World!",
						},
					},
				},
			},
		},
		Visibility: documents.ResourceVisibility_RESOURCE_VISIBILITY_PUBLIC,
	}

	want.NavigationCards = &documents.NavigationCards{} // Hydrate derives it for every document.
	testutil.StructsEqual(want, doc).
		IgnoreFields(documents.Block{}, "Revision").
		IgnoreFields(documents.Document{}, "CreateTime", "UpdateTime", "Version", "Genesis", "GenerationInfo").
		Compare(t, "profile document must match")
}

func TestListRootDocuments(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	// Create root document for Alice.
	profile, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice's profile"},
			}},
		},
	})
	require.NoError(t, err)

	// Create a named doc for Alice to make sure only roots are returned in list requests.
	namedDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "/named/foo",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Named document"},
			}},
		},
	})
	require.NoError(t, err)
	require.NotNil(t, namedDoc)

	// Create root doc for Bob and make sure Alice has it too.
	var bobsRoot *documents.DocumentInfo
	{
		bob := newTestDocsAPI(t, "bob")
		_, err = bob.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        bob.me.Account.PublicKey.String(),
			Path:           "",
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Bob's profile"},
				}},
			},
		})
		require.NoError(t, err)

		roots, err := bob.ListRootDocuments(ctx, &documents.ListRootDocumentsRequest{})
		require.NoError(t, err)
		require.Len(t, roots.Documents, 1)
		bobsRoot = roots.Documents[0]

		cids, err := bob.idx.AllKeysChan(ctx)
		require.NoError(t, err)
		var count int
		for c := range cids {
			count++
			blk, err := bob.idx.Get(ctx, c)
			require.NoError(t, err)
			err = alice.idx.Put(ctx, blk)
			require.NoError(t, err)
		}
		require.Greater(t, count, 0)
	}

	roots, err := alice.ListRootDocuments(ctx, &documents.ListRootDocumentsRequest{})
	require.NoError(t, err)

	require.Len(t, roots.Documents, 2)
	require.Equal(t, "", roots.NextPageToken, "must have no page token for a single item")

	wantAlicesRoot := DocumentToListItem(profile)
	stampDerivedFields(wantAlicesRoot)

	testutil.StructsEqual(bobsRoot, roots.Documents[0]).
		IgnoreFields(documents.DocumentInfo{}, "Breadcrumbs", "ActivitySummary").
		Compare(t, "bobs root document must match and be first")

	testutil.StructsEqual(wantAlicesRoot, roots.Documents[1]).
		IgnoreFields(documents.DocumentInfo{}, "Breadcrumbs", "ActivitySummary").
		Compare(t, "alice's root document must match and be second")
}

// stampDerivedFields sets the index-derived fields on an expected listing item.
// Listings carry first_image_in_content for every document without a
// cover/icon (empty = "derived, no image"), and is_collection and
// navigation_cards for every document, while DocumentToListItem — converting from a raw Document — leaves
// the first two unset and copies the Document's own navigation_cards.
func stampDerivedFields(d *documents.DocumentInfo) *documents.DocumentInfo {
	d.FirstImageInContent = proto.String("")
	d.IsCollection = proto.Bool(false)
	d.NavigationCards = &documents.NavigationCards{}
	return d
}

func TestListAccounts(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	// Create root document for Alice.
	aliceRoot, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice's profile"},
			}},
		},
	})
	require.NoError(t, err)

	list, err := alice.ListDocuments(ctx, &documents.ListDocumentsRequest{})
	require.NoError(t, err)

	rootDocInfo := list.Documents[0]

	aliceAcc := &documents.Account{
		Id:       aliceRoot.Account,
		Metadata: aliceRoot.Metadata,
		ActivitySummary: &documents.ActivitySummary{
			CommentCount:      0,
			LatestChangeTime:  aliceRoot.UpdateTime,
			LatestCommentTime: nil,
		},
		HomeDocumentInfo: rootDocInfo,
	}

	accs, err := alice.ListAccounts(ctx, &documents.ListAccountsRequest{})
	require.NoError(t, err)
	require.Len(t, accs.Accounts, 1)
	testutil.StructsEqual(aliceAcc, accs.Accounts[0]).Compare(t, "alice's account must match")

	bob := newTestDocsAPI(t, "bob")
	bobRoot, err := bob.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        bob.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Bob's profile"},
			}},
		},
	})
	require.NoError(t, err)

	list, err = bob.ListDocuments(ctx, &documents.ListDocumentsRequest{})
	require.NoError(t, err)
	require.Len(t, list.Documents, 1)

	bobRootInfo := list.Documents[0]

	bobAcc := &documents.Account{
		Id:       bobRoot.Account,
		Metadata: bobRoot.Metadata,
		ActivitySummary: &documents.ActivitySummary{
			CommentCount:      0,
			LatestChangeTime:  bobRoot.UpdateTime,
			LatestCommentTime: nil,
		},
		HomeDocumentInfo: bobRootInfo,
	}

	accs, err = bob.ListAccounts(ctx, &documents.ListAccountsRequest{})
	require.NoError(t, err)
	require.Len(t, accs.Accounts, 1)
	testutil.StructsEqual(bobAcc, accs.Accounts[0]).Compare(t, "bob's account must match")

	// Sync bob to alice.
	syncStores(ctx, t, alice.idx, bob.idx)

	accs, err = alice.ListAccounts(ctx, &documents.ListAccountsRequest{})
	require.NoError(t, err)
	require.Len(t, accs.Accounts, 2)

	testutil.StructsEqual(bobAcc, accs.Accounts[0]).
		IgnoreTypes(&documents.Breadcrumb{}, &documents.ActivitySummary{}).
		Compare(t, "bobs root document must match and be first")

	testutil.StructsEqual(aliceAcc, accs.Accounts[1]).
		IgnoreTypes(&documents.Breadcrumb{}, &documents.ActivitySummary{}).
		Compare(t, "alice's root document must match and be second")
}

func TestListDocuments(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	profile, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice's profile"},
			}},
		},
	})
	require.NoError(t, err)
	require.NotNil(t, profile)

	// Create a named doc for Alice to make sure we have things to list.
	namedDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "/named/foo",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Named document"},
			}},
		},
	})
	require.NoError(t, err)
	require.NotNil(t, namedDoc)

	namedDoc2, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "/named/bar",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Named document 2"},
			}},
		},
	})
	require.NoError(t, err)
	require.NotNil(t, namedDoc2)

	list, err := alice.ListDocuments(ctx, &documents.ListDocumentsRequest{Account: alice.me.Account.PublicKey.String()})
	require.NoError(t, err)

	want := []*documents.DocumentInfo{DocumentToListItem(namedDoc2), DocumentToListItem(namedDoc), DocumentToListItem(profile)}
	for _, w := range want {
		stampDerivedFields(w)
	}
	require.Len(t, list.Documents, len(want))

	testutil.StructsEqual(want[0], list.Documents[0]).
		IgnoreFields(documents.DocumentInfo{}, "Breadcrumbs", "ActivitySummary").
		Compare(t, "named2 must be the first doc in the list")

	testutil.StructsEqual(want[1], list.Documents[1]).
		IgnoreFields(documents.DocumentInfo{}, "Breadcrumbs", "ActivitySummary").
		Compare(t, "named must be the second doc in the list")

	testutil.StructsEqual(want[2], list.Documents[2]).
		IgnoreFields(documents.DocumentInfo{}, "Breadcrumbs", "ActivitySummary").
		Compare(t, "profile doc must be the last element in the list")

	list2, err := alice.ListDocuments(ctx, &documents.ListDocumentsRequest{})
	require.NoError(t, err)

	testutil.StructsEqual(list, list2).Compare(t, "list with no account ID must be allowed")
}

func TestGetDocumentWithVersion(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice from the Wonderland"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Hello",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "b1", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b2",
					Type: "paragraph",
					Text: "World!",
				},
			}},
		},
	})
	require.NoError(t, err)

	doc2, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		BaseVersion:    doc.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_DeleteBlock{DeleteBlock: "b2"}},
		},
	})
	require.NoError(t, err)

	doc3, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		BaseVersion:    doc2.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_ReplaceBlock{ReplaceBlock: &documents.Block{
				Id:   "b1",
				Type: "paragraph",
				Text: "Hello, World!",
			}}},
		},
	})
	require.NoError(t, err)

	{
		gotLatest, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: doc.Account, Path: doc.Path})
		require.NoError(t, err)
		testutil.StructsEqual(gotLatest, doc3).Compare(t, "get without version must return latest doc")

		got3, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: doc.Account, Path: doc.Path, Version: doc3.Version})
		require.NoError(t, err)
		testutil.StructsEqual(got3, doc3).Compare(t, "get with version must return the correct doc")

		got2, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: doc.Account, Path: doc.Path, Version: doc2.Version})
		require.NoError(t, err)
		testutil.StructsEqual(got2, doc2).Compare(t, "get with version must return the correct doc")

		got1, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: doc.Account, Path: doc.Path, Version: doc.Version})
		require.NoError(t, err)
		testutil.StructsEqual(got1, doc).Compare(t, "get with version must return the correct doc")
	}
}

func TestConcurrentChanges(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	doc1, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice's profile"},
			}},
		},
	})
	require.NoError(t, err)

	doc21, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		BaseVersion:    doc1.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice from the Wonderland"},
			}},
		},
	})
	require.NoError(t, err)

	doc22, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		BaseVersion:    doc1.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice Pleasance Liddell"},
			}},
		},
	})
	require.NoError(t, err)

	concurrent, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: doc1.Account, Path: doc1.Path})
	require.NoError(t, err)

	wantVersion := blob.NewVersion(
		must.Do2(cid.Decode(doc21.Version)),
		must.Do2(cid.Decode(doc22.Version)),
	)
	require.Equal(t, wantVersion.String(), concurrent.Version, "concurrent version must match")
	require.Contains(t, concurrent.Version, ".", "concurrent version must be a dot-joined compound of multiple heads")

	// Asking for the document at the dot-joined compound version must return the
	// same CRDT-merged state as asking for the latest. This is the silent-merge
	// case the UI must surface: callers see one "version" string but it represents
	// multiple concurrent heads merged on read.
	concurrentExplicit, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: doc1.Account,
		Path:    doc1.Path,
		Version: concurrent.Version,
	})
	require.NoError(t, err)
	require.Equal(t, concurrent.Version, concurrentExplicit.Version, "explicit compound version must round-trip")
	testutil.StructsEqual(concurrent, concurrentExplicit).Compare(t, "compound-version fetch must match latest fetch")

	merged, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		BaseVersion:    concurrent.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice Pleasance Liddell. The one from the Wonderland."},
			}},
		},
	})
	require.NoError(t, err)
	require.False(t, strings.Contains(merged.Version, "."), "merged version must not be composite")
}

func TestDocumentChangePublishingWithTimestamp(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	now := time.Now().Add(24 * time.Hour * -1)

	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice from the Wonderland"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Hello",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "b1", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b2",
					Type: "paragraph",
					Text: "World!",
				},
			}},
		},
		Timestamp: timestamppb.New(now),
	})
	require.NoError(t, err)

	want := &documents.Document{
		Account: alice.me.Account.PublicKey.String(),
		Path:    "",
		Metadata: must.Do2(structpb.NewStruct(map[string]any{
			"title": "Alice from the Wonderland",
		})),
		Authors: []string{alice.me.Account.PublicKey.String()},
		Content: []*documents.BlockNode{
			{
				Block: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Hello",
				},
				Children: []*documents.BlockNode{
					{
						Block: &documents.Block{
							Id:   "b2",
							Type: "paragraph",
							Text: "World!",
						},
					},
				},
			},
		},
		CreateTime: timestamppb.New(time.UnixMilli(0)),
		UpdateTime: timestamppb.New(now.Round(time.Millisecond)),
		Visibility: documents.ResourceVisibility_RESOURCE_VISIBILITY_PUBLIC,
	}

	want.NavigationCards = &documents.NavigationCards{} // Hydrate derives it for every document.
	testutil.StructsEqual(want, doc).
		IgnoreFields(documents.Block{}, "Revision").
		IgnoreFields(documents.Document{}, "Version", "Genesis", "GenerationInfo").
		Compare(t, "profile document must match")

	doc, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		BaseVersion:    doc.Version,
		Path:           "",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Change with older timestamp must fail"},
			}},
		},
		Timestamp: timestamppb.New(now),
	})
	require.Error(t, err, "creating change with old timestamps must fail")
}

func TestTombstoneRef(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	home, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Alice's profile"},
			}},
		},
	})
	require.NoError(t, err)

	// Just in case testing that creating refs for home docs fails.
	{
		ref, err := alice.CreateRef(ctx, &documents.CreateRefRequest{
			Account:        home.Account,
			Path:           home.Path,
			SigningKeyName: "main",
			Target: &documents.RefTarget{
				Target: &documents.RefTarget_Tombstone_{
					Tombstone: &documents.RefTarget_Tombstone{},
				},
			},
		})
		_ = ref
		require.Error(t, err, "creating refs for home docs must fail")
	}

	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "/hello",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Hello World"},
			}},
		},
	})
	require.NoError(t, err)

	// Adding some sleep to make sure tomstone's timestamp is greater.
	time.Sleep(20 * time.Millisecond)

	tombstone, err := alice.CreateRef(ctx, &documents.CreateRefRequest{
		SigningKeyName: "main",
		Account:        doc.Account,
		Path:           doc.Path,
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Tombstone_{
				Tombstone: &documents.RefTarget_Tombstone{},
			},
		},
	})
	require.NoError(t, err)

	want := &documents.Ref{
		Id:      tombstone.Id,
		Account: "z6MkvFrq593SZ3QNsAgXdsHC2CJGrrwUdwxY2EdRGaT4UbYj",
		Path:    "/hello",
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Tombstone_{
				Tombstone: &documents.RefTarget_Tombstone{},
			},
		},
		Signer:     "z6MkvFrq593SZ3QNsAgXdsHC2CJGrrwUdwxY2EdRGaT4UbYj",
		Capability: "",
		Timestamp:  tombstone.Timestamp,
		GenerationInfo: &documents.GenerationInfo{
			Generation: doc.GenerationInfo.Generation,
			Genesis:    doc.GenerationInfo.Genesis,
		},
	}
	testutil.StructsEqual(want, tombstone).Compare(t, "tombstone ref must match")
	require.True(t, tombstone.Timestamp.AsTime().After(time.Now().Add(time.Hour*-1)), "ref timestamp must be set around the current time")

	// Now let's check the document disappears from the Get request.
	{
		got, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: tombstone.Account,
			Path:    tombstone.Path,
		})
		require.Error(t, err, "getting deleted document must fail")
		require.Nil(t, got)
	}

	// Getting previous versions should work though.
	{
		got, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: doc.Account,
			Path:    doc.Path,
			Version: doc.Version,
		})
		require.NoError(t, err)
		testutil.StructsEqual(doc, got).Compare(t, "getting doc with version must succeed even if deleted")
	}

	// We should be able to get the latest version prior to deletion.
	// TODO(burdiyan): implement this case when we've finalized the implementation of the trash can.
	// {
	// 	got, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
	// 		Account:       doc.Account,
	// 		Path:          doc.Path,
	// 		Version:       "",
	// 		IgnoreDeleted: true,
	// 	})
	// 	require.NoError(t, err, "ignore deleted should work in Get")
	// 	testutil.StructsEqual(doc, got).Compare(t, "getting doc with version must succeed even if deleted")
	// }

	// Deleted docs must disappear from the lists.
	{
		list, err := alice.ListDocuments(ctx, &documents.ListDocumentsRequest{
			Account:  alice.me.Account.PublicKey.String(),
			PageSize: 100,
		})
		require.NoError(t, err)
		require.Len(t, list.Documents, 1, "only initial root document must be in the list")

		wantHome := DocumentToListItem(home)
		stampDerivedFields(wantHome)
		testutil.StructsEqual(wantHome, list.Documents[0]).
			IgnoreFields(documents.DocumentInfo{}, "Breadcrumbs", "ActivitySummary").
			Compare(t, "listing must only show home document")
	}

	// But we also want to list the deleted docs.
	// TODO(burdiyan): implement this case when we've finalized the implementation of the trash can.
	// {
	// 	list, err := alice.ListDocuments(ctx, &documents.ListDocumentsRequest{
	// 		Account:     alice.me.Account.Principal().String(),
	// 		PageSize:    100,
	// 		DeletedOnly: true,
	// 	})
	// 	require.NoError(t, err)
	// 	require.Len(t, list.Documents, 1, "only the deleted document must be in the list")
	// 	testutil.StructsEqual(DocumentToListItem(doc), list.Documents[0]).Compare(t, "listing must only show home document")
	// }

	// Now I want to republish some document to the same path.
	republished, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "/hello",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Hello World Republished"},
			}},
		},
	})
	require.NoError(t, err, "publishing after deleting must work")

	// Check latest returns the latest.
	{
		got, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: republished.Account,
			Path:    republished.Path,
		})
		require.NoError(t, err)
		testutil.StructsEqual(republished, got).Compare(t, "getting latest must return the second generation")
	}

	// Check new generation works with latest.
	{
		got, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: republished.Account,
			Path:    republished.Path,
			Version: republished.Version,
		})
		require.NoError(t, err)
		testutil.StructsEqual(republished, got).Compare(t, "getting republished with version must work")
	}

	// Check get with version works for previous generation.
	{
		got, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: doc.Account,
			Path:    doc.Path,
			Version: doc.Version,
		})
		require.NoError(t, err)
		testutil.StructsEqual(doc, got).Compare(t, "getting republished with version must work")
	}

	// Check list contains latest.
	{
		list, err := alice.ListDocuments(ctx, &documents.ListDocumentsRequest{
			Account:  alice.me.Account.PublicKey.String(),
			PageSize: 100,
		})
		require.NoError(t, err)
		require.Len(t, list.Documents, 2, "list must contain the home doc and the second generation of the other doc")

		want := &documents.ListDocumentsResponse{
			Documents: []*documents.DocumentInfo{
				DocumentToListItem(home),
				DocumentToListItem(republished),
			},
		}
		for _, w := range want.Documents {
			stampDerivedFields(w)
		}

		slices.SortFunc(want.Documents, func(a, b *documents.DocumentInfo) int { return cmp.Compare(a.Version, b.Version) })
		slices.SortFunc(list.Documents, func(a, b *documents.DocumentInfo) int { return cmp.Compare(a.Version, b.Version) })

		testutil.StructsEqual(want, list).
			IgnoreFields(documents.DocumentInfo{}, "Breadcrumbs", "ActivitySummary").
			Compare(t, "listing must contain home doc and republished doc")
	}

	// Changes with no base version must fail when there's a live document.
	{
		_, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        alice.me.Account.PublicKey.String(),
			Path:           "/hello",
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Hello World Republished Must Fail"},
				}},
			},
		})
		require.Error(t, err, "changes with no base version must fail")
	}

	// Changes with base version of the old generation must not overwrite the newer generation
	{
		got, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        doc.Account,
			Path:           doc.Path,
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Hello World Revived Old Generation"},
				}},
			},
			BaseVersion: doc.Version,
		})
		require.NoError(t, err)

		gotv, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: got.Account,
			Path:    doc.Path,
			Version: got.Version,
		})
		require.NoError(t, err)
		testutil.StructsEqual(got, gotv).Compare(t, "getting version of the old generation must take into account new changes")

		gotLatest, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: doc.Account,
			Path:    doc.Path,
		})
		require.NoError(t, err)

		testutil.StructsEqual(republished, gotLatest).Compare(t, "changes with base version of the old generation must not overwrite the newer generation")
	}
}

func TestListRefs(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	baseTS := time.UnixMilli(1730000000000).UTC()

	docV1, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "/refs-list",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Refs list v1"},
			}},
		},
		Timestamp: timestamppb.New(baseTS),
	})
	require.NoError(t, err)

	docV2, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "/refs-list",
		BaseVersion:    docV1.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Refs list v2"},
			}},
		},
		Timestamp: timestamppb.New(baseTS.Add(1 * time.Second)),
	})
	require.NoError(t, err)

	tombstone, err := alice.CreateRef(ctx, &documents.CreateRefRequest{
		SigningKeyName: "main",
		Account:        docV2.Account,
		Path:           docV2.Path,
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Tombstone_{
				Tombstone: &documents.RefTarget_Tombstone{},
			},
		},
		Timestamp: timestamppb.New(baseTS.Add(2 * time.Second)),
	})
	require.NoError(t, err)

	highGen, err := alice.CreateRef(ctx, &documents.CreateRefRequest{
		SigningKeyName: "main",
		Account:        docV2.Account,
		Path:           docV2.Path,
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Version_{
				Version: &documents.RefTarget_Version{
					Genesis: docV2.Genesis,
					Version: docV2.Version,
				},
			},
		},
		Generation: docV2.GenerationInfo.Generation + 100,
		Timestamp:  timestamppb.New(baseTS.Add(-1 * time.Second)),
	})
	require.NoError(t, err)

	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        docV2.Account,
		Path:           "/refs-list-moved",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Moved here"},
			}},
		},
		Timestamp: timestamppb.New(baseTS.Add(3 * time.Second)),
	})
	require.NoError(t, err)

	redirect, err := alice.CreateRef(ctx, &documents.CreateRefRequest{
		SigningKeyName: "main",
		Account:        docV2.Account,
		Path:           docV2.Path,
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Redirect_{
				Redirect: &documents.RefTarget_Redirect{
					Account: docV2.Account,
					Path:    "/refs-list-moved",
				},
			},
		},
		Generation: docV2.GenerationInfo.Generation + 200,
		Timestamp:  timestamppb.New(baseTS.Add(4 * time.Second)),
	})
	require.NoError(t, err)
	require.IsType(t, &documents.RefTarget_Redirect_{}, redirect.Target.Target)

	refs, err := alice.ListRefs(ctx, &documents.ListRefsRequest{
		Account:  docV2.Account,
		Path:     docV2.Path,
		PageSize: 1,
	})
	require.NoError(t, err)
	require.Len(t, refs.Refs, 5)

	// A redirect Ref lists as a redirect, not as the tombstone its empty heads resemble.
	require.Equal(t, redirect.Id, refs.Refs[0].Id)
	require.Equal(t, docV2.Account, refs.Refs[0].Target.GetRedirect().Account)
	require.Equal(t, "/refs-list-moved", refs.Refs[0].Target.GetRedirect().Path)
	refs.Refs = refs.Refs[1:]
	require.Empty(t, refs.NextPageToken)

	require.Equal(t, highGen.Id, refs.Refs[0].Id)
	require.IsType(t, &documents.RefTarget_Version_{}, refs.Refs[0].Target.Target)
	require.Equal(t, tombstone.Id, refs.Refs[1].Id)
	require.IsType(t, &documents.RefTarget_Tombstone_{}, refs.Refs[1].Target.Target)

	for i := range refs.Refs {
		require.Equal(t, docV2.Account, refs.Refs[i].Account)
		require.Equal(t, docV2.Path, refs.Refs[i].Path)

		if i > 0 {
			prev := refs.Refs[i-1]
			curr := refs.Refs[i]
			isNewerGeneration := prev.GenerationInfo.Generation > curr.GenerationInfo.Generation
			hasEqualGeneration := prev.GenerationInfo.Generation == curr.GenerationInfo.Generation
			isNewerOrEqualTimestamp := !prev.Timestamp.AsTime().Before(curr.Timestamp.AsTime())

			require.True(t, isNewerGeneration || (hasEqualGeneration && isNewerOrEqualTimestamp))
		}
	}

	require.IsType(t, &documents.RefTarget_Version_{}, refs.Refs[2].Target.Target)
	require.IsType(t, &documents.RefTarget_Version_{}, refs.Refs[3].Target.Target)

	empty, err := alice.ListRefs(ctx, &documents.ListRefsRequest{
		Account: docV2.Account,
		Path:    "/unknown-path",
	})
	require.NoError(t, err)
	require.Empty(t, empty.Refs)
}

func TestListDirectory(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	aliceSpace := alice.me.Account.PublicKey.String()

	_, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        aliceSpace,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "name", Value: "Alice's profile"},
			}},
		},
	})
	require.NoError(t, err)

	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Path:           "/doc-1",
		Account:        aliceSpace,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "name", Value: "Doc1"},
			}},
		},
	})
	require.NoError(t, err)

	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Path:           "/nested/doc-1",
		Account:        aliceSpace,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "name", Value: "Doc1"},
			}},
		},
	})
	require.NoError(t, err)

	require.NoError(t, err)

	doTest := func(dir string, sort *documents.SortOptions, recursive bool, want []string) {
		t.Helper()
		list, err := alice.ListDirectory(ctx, &documents.ListDirectoryRequest{
			Account:       aliceSpace,
			DirectoryPath: dir,
			SortOptions:   sort,
			Recursive:     recursive,
		})
		require.NoError(t, err)

		require.Len(t, list.Documents, len(want), "list must contain all wanted documents")

		for i, w := range list.Documents {
			require.Equal(t, want[i], w.Path, "list item %d doesn't match", i)
		}
	}

	doTest("", nil, false, []string{"/doc-1", ""})
	doTest("", nil, true, []string{"/nested/doc-1", "/doc-1", ""})

	doTest("",
		&documents.SortOptions{
			Attribute: documents.SortAttribute_ACTIVITY_TIME,
		},
		false,
		[]string{"", "/doc-1"},
	)
	doTest("",
		&documents.SortOptions{
			Attribute: documents.SortAttribute_ACTIVITY_TIME,
		},
		true,
		[]string{"", "/doc-1", "/nested/doc-1"},
	)

	doTest("/nested",
		&documents.SortOptions{
			Attribute: documents.SortAttribute_ACTIVITY_TIME,
		},
		false,
		[]string{"/nested/doc-1"},
	)
	doTest("/nested",
		&documents.SortOptions{
			Attribute: documents.SortAttribute_ACTIVITY_TIME,
		},
		true,
		[]string{"/nested/doc-1"},
	)
}

func TestListDirectoryPaginationLatestGeneration(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := t.Context()
	account := alice.me.Account.PublicKey.String()
	baseTime := time.UnixMilli(1730000000000).UTC()

	publish := func(path string, timestamp time.Time) *documents.Document {
		t.Helper()
		doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        account,
			Path:           path,
			Timestamp:      timestamppb.New(timestamp),
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{Key: "name", Value: path},
				}},
			},
		})
		require.NoError(t, err)
		return doc
	}

	republished := publish("/republished", baseTime)
	publish("/between", baseTime.Add(time.Second))
	latest, err := alice.CreateRef(ctx, &documents.CreateRefRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           republished.Path,
		Generation:     republished.GenerationInfo.Generation + 1,
		Timestamp:      timestamppb.New(baseTime.Add(2 * time.Second)),
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Version_{
				Version: &documents.RefTarget_Version{
					Genesis: republished.Genesis,
					Version: republished.Version,
				},
			},
		},
	})
	require.NoError(t, err)

	for _, descending := range []bool{false, true} {
		t.Run(fmt.Sprintf("descending=%v", descending), func(t *testing.T) {
			var paths []string

			pageToken := ""
			for {
				page, err := alice.ListDirectory(t.Context(), &documents.ListDirectoryRequest{
					Account:   account,
					Recursive: true,
					PageSize:  1,
					PageToken: pageToken,
					SortOptions: &documents.SortOptions{
						Attribute:  documents.SortAttribute_ACTIVITY_TIME,
						Descending: descending,
					},
				})
				require.NoError(t, err)
				for _, doc := range page.Documents {
					require.NotContains(t, paths, doc.Path, "a previous generation must not reappear on a later page")

					paths = append(paths, doc.Path)
					if doc.Path == republished.Path {
						require.Equal(t, latest.GenerationInfo.Generation, doc.GenerationInfo.Generation)
					}
				}

				if page.NextPageToken == "" {
					break
				}

				require.NotEqual(t, pageToken, page.NextPageToken)
				pageToken = page.NextPageToken
			}

			want := []string{"/between", "/republished"}
			if descending {
				slices.Reverse(want)
			}

			require.Equal(t, want, paths)
		})
	}
}

func TestListDirectoryChildrenCount(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()
	aliceSpace := alice.me.Account.PublicKey.String()

	publish := func(path, name string) {
		_, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Path:           path,
			Account:        aliceSpace,
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{Key: "name", Value: name},
				}},
			},
		})
		require.NoError(t, err)
	}

	publish("/parent", "Parent")
	publish("/parent/kid-a", "Kid A")
	publish("/parent/kid-b", "Kid B")
	publish("/parent/kid-a/grandkid", "Grandkid")
	publish("/loner", "Loner")

	list, err := alice.ListDirectory(ctx, &documents.ListDirectoryRequest{
		Account:       aliceSpace,
		DirectoryPath: "",
		Recursive:     true,
	})
	require.NoError(t, err)

	children := map[string]int32{}
	for _, d := range list.Documents {
		children[d.Path] = d.ActivitySummary.ChildrenCount
	}

	require.Equal(t, int32(2), children["/parent"], "parent has two direct children; grandchildren don't count")
	require.Equal(t, int32(1), children["/parent/kid-a"], "kid-a has one child")
	require.Equal(t, int32(0), children["/parent/kid-b"])
	require.Equal(t, int32(0), children["/loner"])
}

func TestDocumentInfoNavigationCards(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()
	aliceSpace := alice.me.Account.PublicKey.String()
	card := must.Do2(structpb.NewStruct(map[string]any{"view": "Card"}))
	embed := func(id, left, link string) []*documents.DocumentChange {
		return []*documents.DocumentChange{
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: id, Parent: "", LeftSibling: left},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: id, Type: "Embed", Link: link, Attributes: card},
			}},
		}
	}

	changes := []*documents.DocumentChange{{Op: &documents.DocumentChange_SetMetadata_{
		SetMetadata: &documents.DocumentChange_SetMetadata{Key: "name", Value: "Home"},
	}}}
	changes = append(changes, embed("team", "", "hm://"+aliceSpace+"/team")...)
	changes = append(changes, embed("pinned", "team", "hm://"+aliceSpace+"/old?v=bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi")...)
	changes = append(changes, embed("blog", "pinned", "hm://"+aliceSpace+"/blog?l")...)
	home, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        aliceSpace,
		Changes:        changes,
	})
	require.NoError(t, err)

	cards := func() []string {
		info, err := alice.GetDocumentInfo(ctx, &documents.GetDocumentInfoRequest{Account: aliceSpace})
		require.NoError(t, err)
		require.NotNil(t, info.NavigationCards, "the indexer derives navigation Cards for every document")
		return info.NavigationCards.Targets
	}

	both := []string{"hm://" + aliceSpace + "/team", "hm://" + aliceSpace + "/blog"}
	require.Equal(t, both, cards(), "latest Cards in reading order; a pinned Card is not navigation")
	require.Equal(t, both, home.NavigationCards.GetTargets(), "the published document carries its own Cards")

	edited, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        aliceSpace,
		BaseVersion:    home.Version,
		Changes:        []*documents.DocumentChange{{Op: &documents.DocumentChange_DeleteBlock{DeleteBlock: "team"}}},
	})
	require.NoError(t, err)
	require.Equal(t, []string{"hm://" + aliceSpace + "/blog"}, cards(), "a removed Card leaves navigation")
	require.Equal(t, []string{"hm://" + aliceSpace + "/blog"}, edited.NavigationCards.GetTargets())

	old, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: aliceSpace, Version: home.Version})
	require.NoError(t, err)
	require.Equal(t, both, old.NavigationCards.GetTargets(), "a pinned version reports the Cards it had")
}

// A Ref that arrives late, with an older timestamp than the latest indexed Ref,
// can still change the merged heads. The navigation derived from those heads
// must replace the previous value, not lose a timestamp tie to it.
func TestDocumentInfoNavigationCardsLateOlderRef(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()
	aliceSpace := alice.me.Account.PublicKey.String()
	card := must.Do2(structpb.NewStruct(map[string]any{"view": "Card"}))
	embed := func(id, left, link string) []*documents.DocumentChange {
		return []*documents.DocumentChange{
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: id, Parent: "", LeftSibling: left},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: id, Type: "Embed", Link: link, Attributes: card},
			}},
		}
	}

	t0 := time.Now().Add(-time.Hour).Truncate(time.Millisecond)
	changes := []*documents.DocumentChange{{Op: &documents.DocumentChange_SetMetadata_{
		SetMetadata: &documents.DocumentChange_SetMetadata{Key: "name", Value: "Home"},
	}}}
	changes = append(changes, embed("team", "", "hm://"+aliceSpace+"/team")...)
	changes = append(changes, embed("blog", "team", "hm://"+aliceSpace+"/blog")...)
	home, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        aliceSpace,
		Changes:        changes,
		Timestamp:      timestamppb.New(t0),
	})
	require.NoError(t, err)

	// The newer branch is indexed first and leaves the Cards alone.
	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        aliceSpace,
		BaseVersion:    home.Version,
		Changes: []*documents.DocumentChange{{Op: &documents.DocumentChange_SetMetadata_{
			SetMetadata: &documents.DocumentChange_SetMetadata{Key: "name", Value: "Home renamed"},
		}}},
		Timestamp: timestamppb.New(t0.Add(20 * time.Minute)),
	})
	require.NoError(t, err)

	// The older concurrent branch arrives late and removes a Card.
	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        aliceSpace,
		BaseVersion:    home.Version,
		Changes:        []*documents.DocumentChange{{Op: &documents.DocumentChange_DeleteBlock{DeleteBlock: "team"}}},
		Timestamp:      timestamppb.New(t0.Add(10 * time.Minute)),
	})
	require.NoError(t, err)

	doc, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: aliceSpace})
	require.NoError(t, err)
	require.Contains(t, doc.Version, ".", "both branches must be merged heads")

	info, err := alice.GetDocumentInfo(ctx, &documents.GetDocumentInfoRequest{Account: aliceSpace})
	require.NoError(t, err)
	require.NotNil(t, info.NavigationCards)
	require.Equal(t, []string{"hm://" + aliceSpace + "/blog"}, info.NavigationCards.Targets,
		"navigation must follow the merged heads, including the late older branch")
}

func TestListDirectoryDerivesFallbackCoverImage(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()
	aliceSpace := alice.me.Account.PublicKey.String()

	// A child with an image block in its content but no explicit cover/icon:
	// the indexer should derive _firstImageInContent so directory cards get a
	// fallback cover from fast metadata (no per-child document fetch).
	withImage, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Path:           "/with-image",
		Account:        aliceSpace,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "name", Value: "Has Image"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b1", Type: "Paragraph", Text: "hello"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", Parent: "", LeftSibling: "b1"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b2", Type: "Image", Link: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi"},
			}},
		},
	})
	require.NoError(t, err)

	// A child that carries an explicit cover: derivation must be skipped.
	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Path:           "/with-cover",
		Account:        aliceSpace,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "cover", Value: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "c1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "c1", Type: "Image", Link: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi"},
			}},
		},
	})
	require.NoError(t, err)

	// A child with text only: no image, so no derived key.
	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Path:           "/text-only",
		Account:        aliceSpace,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "name", Value: "Text Only"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "t1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "t1", Type: "Paragraph", Text: "no pictures"},
			}},
		},
	})
	require.NoError(t, err)

	listDir := func() map[string]*documents.DocumentInfo {
		list, err := alice.ListDirectory(ctx, &documents.ListDirectoryRequest{
			Account:       aliceSpace,
			DirectoryPath: "",
			Recursive:     true,
		})
		require.NoError(t, err)
		byPath := map[string]*documents.DocumentInfo{}
		for _, d := range list.Documents {
			byPath[d.Path] = d
		}
		return byPath
	}

	// firstImage returns the derived value and whether the field is set at
	// all: presence with an empty value means "derived, no image" (the client
	// skips its fallback fetch), while absence means derivation never ran.
	// The value must live in the typed sibling field only — never in the
	// user-authored metadata map.
	firstImage := func(d *documents.DocumentInfo) (string, bool) {
		require.NotNil(t, d)
		require.NotNil(t, d.Metadata)
		require.NotContains(t, d.Metadata.Fields, "_firstImageInContent",
			"derived value must not pollute the metadata map")
		if d.FirstImageInContent == nil {
			return "", false
		}
		return *d.FirstImageInContent, true
	}

	byPath := listDir()

	img, ok := firstImage(byPath["/with-image"])
	require.True(t, ok)
	require.Equal(t, "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi", img,
		"cover-less doc must get its first content image derived")

	_, ok = firstImage(byPath["/with-cover"])
	require.False(t, ok, "doc with an explicit cover must not derive a fallback")

	img, ok = firstImage(byPath["/text-only"])
	require.True(t, ok, "imageless doc must carry the empty sentinel so cards skip the fallback fetch")
	require.Empty(t, img)

	// Removing the document's only image must overwrite the previously derived
	// value with the empty sentinel — a stale first-image must never outlive
	// the image's removal.
	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Path:           "/with-image",
		Account:        aliceSpace,
		BaseVersion:    withImage.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_DeleteBlock{DeleteBlock: "b2"}},
		},
	})
	require.NoError(t, err)

	img, ok = firstImage(listDir()["/with-image"])
	require.True(t, ok)
	require.Empty(t, img, "removing the image must clear the derived value")
}

func TestReindexDerivesFallbackCoverImage(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()
	aliceSpace := alice.me.Account.PublicKey.String()

	image := "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi"

	publish := func(path, base string, changes ...*documents.DocumentChange) *documents.Document {
		t.Helper()
		doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        aliceSpace,
			Path:           path,
			BaseVersion:    base,
			Changes:        changes,
		})
		require.NoError(t, err)
		return doc
	}

	setMeta := func(k, v string) *documents.DocumentChange {
		return &documents.DocumentChange{Op: &documents.DocumentChange_SetMetadata_{
			SetMetadata: &documents.DocumentChange_SetMetadata{Key: k, Value: v},
		}}
	}
	moveBlock := func(id, left string) *documents.DocumentChange {
		return &documents.DocumentChange{Op: &documents.DocumentChange_MoveBlock_{
			MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: id, Parent: "", LeftSibling: left},
		}}
	}
	replaceBlock := func(b *documents.Block) *documents.DocumentChange {
		return &documents.DocumentChange{Op: &documents.DocumentChange_ReplaceBlock{ReplaceBlock: b}}
	}

	// Several versions of the same document, i.e. several Refs against one
	// generation. This is the shape the old per-Ref derivation made quadratic:
	// each Ref replayed the whole history again.
	v1 := publish("/with-image", "",
		setMeta("name", "Has Image"),
		moveBlock("b1", ""),
		replaceBlock(&documents.Block{Id: "b1", Type: "Paragraph", Text: "hello"}),
	)
	v2 := publish("/with-image", v1.Version,
		moveBlock("b2", "b1"),
		replaceBlock(&documents.Block{Id: "b2", Type: "Image", Link: image}),
	)
	publish("/with-image", v2.Version,
		moveBlock("b3", "b2"),
		replaceBlock(&documents.Block{Id: "b3", Type: "Paragraph", Text: "trailing"}),
	)

	publish("/text-only", "",
		setMeta("name", "Text Only"),
		moveBlock("t1", ""),
		replaceBlock(&documents.Block{Id: "t1", Type: "Paragraph", Text: "no pictures"}),
	)

	// A document that had no cover when its image was first indexed, and gained
	// one later.
	c1 := publish("/cover-added-later", "",
		setMeta("name", "Cover Later"),
		moveBlock("c1", ""),
		replaceBlock(&documents.Block{Id: "c1", Type: "Image", Link: image}),
	)
	publish("/cover-added-later", c1.Version, setMeta("cover", image))

	firstImage := func(path string) (string, bool) {
		t.Helper()
		list, err := alice.ListDirectory(ctx, &documents.ListDirectoryRequest{
			Account:       aliceSpace,
			DirectoryPath: "",
			Recursive:     true,
		})
		require.NoError(t, err)
		for _, d := range list.Documents {
			if d.Path != path {
				continue
			}
			if d.FirstImageInContent == nil {
				return "", false
			}
			return *d.FirstImageInContent, true
		}
		t.Fatalf("document %s not found in listing", path)
		return "", false
	}

	img, ok := firstImage("/with-image")
	require.True(t, ok)
	require.Equal(t, image, img)

	_, ok = firstImage("/cover-added-later")
	require.False(t, ok, "gaining a cover drops the fallback derived before it")

	require.NoError(t, alice.idx.Reindex(ctx), "reindex must succeed")

	// The reindex derives once per document from its final merged heads, and
	// must land on the same values as incremental indexing.
	img, ok = firstImage("/with-image")
	require.True(t, ok, "reindex must re-derive the fallback cover")
	require.Equal(t, image, img, "reindex must derive the same image as incremental indexing")

	img, ok = firstImage("/text-only")
	require.True(t, ok, "imageless doc must keep the empty sentinel after a reindex")
	require.Empty(t, img)

	_, ok = firstImage("/cover-added-later")
	require.False(t, ok, "a doc that gained a cover must not carry a derived fallback after reindex")
}

func TestDeriveDocFieldsHugeChange(t *testing.T) {
	t.Parallel()

	alice := coretest.NewTester("alice").Account

	// A single move op with this many blocks overflows the docmodel's op ID
	// index cap when the change is applied (the apply loop advances the index
	// quadratically per block). Today's writer would fail authoring such a
	// change (it re-applies its own ops), but blobs like this exist in the wild
	// from older writers, and the indexer derives these fields for every
	// document Ref — including during the boot-time backfill reindex — so the
	// deriver must surface an error instead of taking down the daemon.
	const numBlocks = 70_000

	moved := make([]string, numBlocks)
	for i := range moved {
		moved[i] = fmt.Sprintf("b%d", i)
	}

	ch := &blob.Change{
		BaseBlob: blob.BaseBlob{
			Type:   blob.TypeChange,
			Signer: alice.Principal(),
			Ts:     time.Now(),
		},
		Body: blob.ChangeBody{
			Ops: []blob.OpMap{blob.NewOpMoveBlocks("", moved, []uint64{0, 0, 0})},
		},
	}

	_, err := DeriveDocFields("hm://alice/huge", []blob.ChangeRecord{{
		CID:  cid.Undef,
		Data: ch,
	}})
	require.ErrorContains(t, err, "op ID index")
}

func TestUpdateReadStatus(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	bob := newTestDocsAPI(t, "bob")
	ctx := context.Background()

	// Create home document for Bob.
	bobHome, err := bob.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        bob.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Bob's profile"},
			}},
		},
	})
	require.NoError(t, err)

	// Create some nested documents for Bob.
	bobDoc1, err := bob.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        bob.me.Account.PublicKey.String(),
		Path:           "/doc-1",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Bob's Document 1"},
			}},
		},
	})
	require.NoError(t, err)

	bobDoc2, err := bob.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        bob.me.Account.PublicKey.String(),
		Path:           "/nested/doc-2",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Bob's Nested Document 2"},
			}},
		},
	})
	require.NoError(t, err)

	// Verify the documents were created correctly.
	require.NotNil(t, bobHome)
	require.NotNil(t, bobDoc1)
	require.NotNil(t, bobDoc2)

	// Sync bob into alice.
	syncStores(ctx, t, alice.idx, bob.idx)

	list, err := alice.ListDocuments(ctx, &documents.ListDocumentsRequest{Account: bob.me.Account.PublicKey.String(), PageSize: 1000})
	require.NoError(t, err)
	require.Len(t, list.Documents, 3, "alice must have all bob's docs")

	for _, x := range list.Documents {
		require.True(t, x.ActivitySummary.IsUnread, "all bob's docs must be unread")
	}

	_, err = alice.UpdateDocumentReadStatus(ctx, &documents.UpdateDocumentReadStatusRequest{
		Account: bobDoc1.Account,
		Path:    bobDoc1.Path,
		IsRead:  true,
	})
	require.NoError(t, err)

	list, err = alice.ListDocuments(ctx, &documents.ListDocumentsRequest{Account: bob.me.Account.PublicKey.String(), PageSize: 1000})
	require.NoError(t, err)

	for _, x := range list.Documents {
		if x.Account == bobDoc1.Account && x.Path == bobDoc1.Path {
			require.False(t, x.ActivitySummary.IsUnread, "bob's doc 1 must be read")
		} else {
			require.True(t, x.ActivitySummary.IsUnread, "other bob's docs must be unread")
		}
	}

	_, err = alice.UpdateDocumentReadStatus(ctx, &documents.UpdateDocumentReadStatusRequest{
		Account:     bobDoc1.Account,
		Path:        "",
		IsRead:      true,
		IsRecursive: true,
	})
	require.NoError(t, err)

	list, err = alice.ListDocuments(ctx, &documents.ListDocumentsRequest{Account: bob.me.Account.PublicKey.String(), PageSize: 1000})
	require.NoError(t, err)

	for _, x := range list.Documents {
		require.False(t, x.ActivitySummary.IsUnread, "all bob's docs must be unread")
	}
}

func TestDocumentAttributesFullJSONModel(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	want := map[string]any{
		"stringValue":    "Hello World",
		"intValue":       int64(42),
		"boolValue":      true,
		"boolValueFalse": false,
		"a": map[string]any{
			"b": map[string]any{
				"c": "Nested String",
			},
		},
	}

	doc, err := alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(alice.me.Account.Principal(), "", "", "main").
		SetAttribute("", []string{"stringValue"}, "Hello World").
		SetAttribute("", []string{"intValue"}, 42).
		SetAttribute("", []string{"boolValue"}, true).
		SetAttribute("", []string{"boolValueFalse"}, false).
		SetAttribute("", []string{"nullValue"}, nil).
		SetAttribute("", []string{"a", "b", "c"}, "Nested String").
		Build(),
	)
	require.NoError(t, err)
	testutil.StructsEqual(want, docmodel.ProtoStructAsMap(doc.Metadata)).Compare(t, "document attributes must match")

	accs, err := alice.ListAccounts(ctx, &documents.ListAccountsRequest{})
	require.NoError(t, err)
	testutil.StructsEqual(want, docmodel.ProtoStructAsMap(accs.Accounts[0].Metadata)).Compare(t, "document attributes must match")

	{
		doc, err := alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(alice.me.Account.Principal(), "", doc.Version, "main").
			SetAttribute("", []string{"stringValue"}, "ChangedString").
			SetAttribute("", []string{"intValue"}, 52).
			SetAttribute("", []string{"boolValueFalse"}, nil). // Make sure value is removed.
			SetAttribute("", []string{"nullValue"}, nil).
			SetAttribute("", []string{"a"}, nil).
			Build(),
		)
		require.NoError(t, err)
		want := map[string]any{
			"stringValue": "ChangedString",
			"intValue":    int64(52),
			"boolValue":   true,
		}
		testutil.StructsEqual(want, docmodel.ProtoStructAsMap(doc.Metadata)).Compare(t, "document attributes must match")
	}
}

func TestDocumentAttributeIdentityIsCaseSensitive(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := t.Context()

	doc, err := alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(alice.me.Account.Principal(), "/folded", "", "main").
		SetAttribute("", []string{"Category"}, "Old").
		SetAttribute("", []string{"category"}, "Current").
		SetAttribute("", []string{"Straße"}, "One").
		SetAttribute("", []string{"STRASSE"}, "Two").
		SetAttribute("", []string{"Résumé"}, "Composed").
		SetAttribute("", []string{"RE\u0301SUME\u0301"}, "Decomposed").
		Build())
	require.NoError(t, err)
	testutil.StructsEqual(map[string]any{
		"Category":           "Old",
		"category":           "Current",
		"Straße":             "One",
		"STRASSE":            "Two",
		"Résumé":             "Composed",
		"RE\u0301SUME\u0301": "Decomposed",
	}, docmodel.ProtoStructAsMap(doc.Metadata)).Compare(t, "differently spelled paths must remain distinct")

	doc, err = alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(alice.me.Account.Principal(), "/folded", doc.Version, "main").
		SetAttribute("", []string{"cAtEgOrY"}, "Current").
		Build())
	require.NoError(t, err)
	metadata := docmodel.ProtoStructAsMap(doc.Metadata)
	require.Equal(t, map[string]any{
		"Category":           "Old",
		"category":           "Current",
		"cAtEgOrY":           "Current",
		"Straße":             "One",
		"STRASSE":            "Two",
		"Résumé":             "Composed",
		"RE\u0301SUME\u0301": "Decomposed",
	}, metadata)

	names, err := alice.ListDocumentAttributeNames(ctx, &documents.ListDocumentAttributeNamesRequest{
		Account: alice.me.Account.PublicKey.String(),
		Prefix:  "stras",
	})
	require.NoError(t, err)
	require.Len(t, names.Names, 2)
	require.Equal(t, "STRASSE", names.Names[0].Name)
	require.Equal(t, "Straße", names.Names[1].Name)

	values, err := alice.ListDocumentAttributeValues(ctx, &documents.ListDocumentAttributeValuesRequest{
		Account: alice.me.Account.PublicKey.String(),
		Path:    []string{"STRASSE"},
		Kind:    documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_STRING,
		Prefix:  "tW",
	})
	require.NoError(t, err)
	require.Len(t, values.Values, 1)
	require.Equal(t, "Two", values.Values[0].Value.GetStringValue())

	values, err = alice.ListDocumentAttributeValues(ctx, &documents.ListDocumentAttributeValuesRequest{
		Account: alice.me.Account.PublicKey.String(),
		Path:    []string{"straße"},
		Kind:    documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_STRING,
	})
	require.NoError(t, err)
	require.Empty(t, values.Values, "value autocomplete must use the selected attribute's exact spelling")

	conn, release, err := alice.db.ReadConn(ctx)
	require.NoError(t, err)
	defer release()
	var keyRows int
	err = sqlitex.ExecTransient(conn, `
		SELECT COUNT(*)
		FROM document_attributes da
		JOIN document_attribute_keys dak ON dak.id = da.key
		JOIN resources r ON r.id = da.resource
		WHERE r.iri = ? AND dak.search_key = ?
	`, func(row *sqlite.Stmt) error {
		keyRows = row.ColumnInt(0)
		return nil
	}, "hm://"+alice.me.Account.PublicKey.String()+"/folded", "category")
	require.NoError(t, err)
	require.Equal(t, 3, keyRows, "folded search keys must not collapse exact attribute identities")
}

func TestDocumentAttributesDoNotResurrectStructurallyReplacedValues(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := t.Context()
	account := alice.me.Account.PublicKey.String()

	doc, err := alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(alice.me.Account.Principal(), "/shadowed", "", "main").
		SetAttribute("", []string{"theme"}, "Legacy").
		Build())
	require.NoError(t, err)
	doc, err = alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(alice.me.Account.Principal(), "/shadowed", doc.Version, "main").
		SetAttribute("", []string{"theme", "Color"}, "Red").
		Build())
	require.NoError(t, err)
	require.Equal(t, map[string]any{"theme": map[string]any{"Color": "Red"}}, docmodel.ProtoStructAsMap(doc.Metadata))

	values, err := alice.ListDocumentAttributeValues(ctx, &documents.ListDocumentAttributeValuesRequest{
		Account: account,
		Path:    []string{"theme"},
		Kind:    documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_STRING,
	})
	require.NoError(t, err)
	require.Empty(t, values.Values, "a scalar hidden by a newer child must not be suggested")

	names, err := alice.ListDocumentAttributeNames(ctx, &documents.ListDocumentAttributeNamesRequest{
		Account: account,
		Prefix:  "theme",
	})
	require.NoError(t, err)
	require.Len(t, names.Names, 1)
	require.Len(t, names.Names[0].Kinds, 1)
	require.Equal(t, documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_OBJECT, names.Names[0].Kinds[0].Kind)

	doc, err = alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(alice.me.Account.Principal(), "/shadowed", doc.Version, "main").
		SetAttribute("", []string{"theme", "Color"}, nil).
		Build())
	require.NoError(t, err)
	require.Empty(t, docmodel.ProtoStructAsMap(doc.Metadata), "deleting the child must not resurrect the replaced parent")

	values, err = alice.ListDocumentAttributeValues(ctx, &documents.ListDocumentAttributeValuesRequest{
		Account: account,
		Path:    []string{"theme"},
		Kind:    documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_STRING,
	})
	require.NoError(t, err)
	require.Empty(t, values.Values)

	{
		conn, release, err := alice.db.ReadConn(ctx)
		require.NoError(t, err)
		var stored []string
		rows, discard, check := sqlitex.Query(conn, `
			SELECT dak.key || ':' || da.kind
			FROM document_attributes da
			JOIN document_attribute_keys dak ON dak.id = da.key
			JOIN resources r ON r.id = da.resource
			WHERE r.iri = ? AND dak.key NOT GLOB '$*'
			ORDER BY dak.key
		`, "hm://"+account+"/shadowed").All()
		for row := range rows {
			stored = append(stored, row.ColumnText(0))
		}
		require.NoError(t, check())
		var discardErr error
		discard(&discardErr)
		require.NoError(t, discardErr)
		release()
		// The replaced parent stays only as a null tombstone row, like the deleted
		// child: no view, and every reader skips null rows. The tombstone keeps
		// its order so it still supersedes older children indexed later.
		require.Equal(t, []string{"theme:n", "theme.Color:n"}, stored, "the replaced parent must only remain as a tombstone")
	}

	inverse, err := alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(alice.me.Account.Principal(), "/shadowed-inverse", "", "main").
		SetAttribute("", []string{"theme", "Color"}, "Blue").
		Build())
	require.NoError(t, err)
	inverse, err = alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(alice.me.Account.Principal(), "/shadowed-inverse", inverse.Version, "main").
		SetAttribute("", []string{"theme"}, "Modern").
		Build())
	require.NoError(t, err)
	require.Equal(t, map[string]any{"theme": "Modern"}, docmodel.ProtoStructAsMap(inverse.Metadata))

	inverse, err = alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(alice.me.Account.Principal(), "/shadowed-inverse", inverse.Version, "main").
		SetAttribute("", []string{"theme"}, nil).
		Build())
	require.NoError(t, err)
	require.Empty(t, docmodel.ProtoStructAsMap(inverse.Metadata), "deleting the parent must not resurrect replaced children")
}

func TestDocumentAttributesRemoveMultiChildObject(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	// An object with multiple children, plus an unrelated key.
	doc, err := alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(alice.me.Account.Principal(), "", "", "main").
		SetAttribute("", []string{"name"}, "Doc").
		SetAttribute("", []string{"obj", "b"}, "beee").
		SetAttribute("", []string{"obj", "number"}, 123).
		SetAttribute("", []string{"obj", "toggle"}, true).
		Build(),
	)
	require.NoError(t, err)
	testutil.StructsEqual(map[string]any{
		"name": "Doc",
		"obj":  map[string]any{"b": "beee", "number": float64(123), "toggle": true},
	}, docmodel.ProtoStructAsMap(doc.Metadata)).Compare(t, "object must have all children")

	// Removing the object with a single parent-null must clear ALL children,
	// not just the first one (regression: the object used to survive).
	doc, err = alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(alice.me.Account.Principal(), "", doc.Version, "main").
		SetAttribute("", []string{"obj"}, nil).
		Build(),
	)
	require.NoError(t, err)
	testutil.StructsEqual(map[string]any{
		"name": "Doc",
	}, docmodel.ProtoStructAsMap(doc.Metadata)).Compare(t, "object must be fully removed")
}

func TestQueryDocuments(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	bob := newTestDocsAPI(t, "bob")
	ctx := t.Context()
	account := alice.me.Account.Principal()
	urlFilter := func(path string, prefix bool) *documents.DocumentFilter {
		url, err := blob.NewIRI(account, path)
		require.NoError(t, err)
		return &documents.DocumentFilter{Filter: &documents.DocumentFilter_UrlMatch{UrlMatch: &documents.DocumentFilter_URLMatch{
			Url:    url.String(),
			Prefix: prefix,
		}}}
	}
	and := func(filters ...*documents.DocumentFilter) *documents.DocumentFilter {
		return &documents.DocumentFilter{Filter: &documents.DocumentFilter_And_{And: &documents.DocumentFilter_And{Filters: filters}}}
	}
	spaceFilter := func(space string) *documents.DocumentFilter {
		return &documents.DocumentFilter{Filter: &documents.DocumentFilter_SpaceMatch_{SpaceMatch: &documents.DocumentFilter_SpaceMatch{Space: space}}}
	}
	pathFilter := func(path string, prefix bool) *documents.DocumentFilter {
		return &documents.DocumentFilter{Filter: &documents.DocumentFilter_PathMatch_{PathMatch: &documents.DocumentFilter_PathMatch{Path: path, Prefix: prefix}}}
	}

	for _, doc := range []struct {
		path     string
		title    string
		priority int
	}{
		{"/one", "First Note", 1},
		{"/two", "Second Note", 2},
		{"/nested/three", "Third Note", 3},
		{"/nestedness/four", "Third Imposter", 1},
	} {
		_, err := alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(account, doc.path, "", "main").
			SetAttribute("", []string{"title"}, doc.title).
			SetAttribute("", []string{"priority"}, doc.priority).
			Build())
		require.NoError(t, err)
	}
	_, err := bob.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(bob.me.Account.Principal(), "/nested/five", "", "main").
		SetAttribute("", []string{"title"}, "Other account note").
		Build())
	require.NoError(t, err)
	syncStores(ctx, t, alice.idx, bob.idx)

	priorityAtLeastTwo := &documents.DocumentFilter{Filter: &documents.DocumentFilter_Comparison_{Comparison: &documents.DocumentFilter_Comparison{
		Key:      "priority",
		Operator: documents.DocumentFilter_Comparison_GREATER_THAN_OR_EQUAL,
		Value:    &documents.AttributeValue{Value: &documents.AttributeValue_IntValue{IntValue: 2}},
	}}}
	priorityInAccount := and(urlFilter("", true), priorityAtLeastTwo)
	resp, err := alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{
		Filter:   priorityInAccount,
		Sort:     []*documents.DocumentSort{{Key: "priority"}},
		PageSize: 1,
	})
	require.NoError(t, err)
	require.Len(t, resp.Documents, 1)
	require.Equal(t, "/two", resp.Documents[0].Path)
	require.NotEmpty(t, resp.NextPageToken)

	resp, err = alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{
		Filter:    priorityInAccount,
		Sort:      []*documents.DocumentSort{{Key: "priority"}},
		PageSize:  1,
		PageToken: resp.NextPageToken,
	})
	require.NoError(t, err)
	require.Len(t, resp.Documents, 1)
	require.Equal(t, "/nested/three", resp.Documents[0].Path)

	resp, err = alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{
		Filter: and(spaceFilter(account.String()), priorityAtLeastTwo),
		Sort:   []*documents.DocumentSort{{Key: "priority"}},
	})
	require.NoError(t, err)
	require.Len(t, resp.Documents, 2)
	require.Equal(t, "/two", resp.Documents[0].Path)
	require.Equal(t, "/nested/three", resp.Documents[1].Path)

	resp, err = alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{Filter: and(spaceFilter(account.String()))})
	require.NoError(t, err)
	require.Len(t, resp.Documents, 4)
	for _, doc := range resp.Documents {
		require.Equal(t, account.String(), doc.Account)
	}

	resp, err = alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{Filter: pathFilter("/nested", true)})
	require.NoError(t, err)
	require.Len(t, resp.Documents, 2)
	require.ElementsMatch(t, []string{account.String(), bob.me.Account.Principal().String()}, []string{resp.Documents[0].Account, resp.Documents[1].Account})

	resp, err = alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{Filter: pathFilter("/nested/three", false)})
	require.NoError(t, err)
	require.Len(t, resp.Documents, 1)
	require.Equal(t, account.String(), resp.Documents[0].Account)

	changed, err := alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(account, "/changed", "", "main").
		SetAttribute("", []string{"priority"}, 2).
		Build())
	require.NoError(t, err)
	_, err = alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(account, "/changed", changed.Version, "main").
		SetAttribute("", []string{"priority"}, 0).
		Build())
	require.NoError(t, err)

	resp, err = alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{
		Filter:   priorityInAccount,
		PageSize: 100,
	})
	require.NoError(t, err)
	for _, document := range resp.Documents {
		require.NotEqual(t, "/changed", document.Path)
	}

	resp, err = alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{
		Filter: and(urlFilter("/nested", true), &documents.DocumentFilter{Filter: &documents.DocumentFilter_StringMatch_{StringMatch: &documents.DocumentFilter_StringMatch{
			Key:   "title",
			Value: "third",
		}}}),
	})
	require.NoError(t, err)
	require.Len(t, resp.Documents, 1)
	require.Equal(t, "/nested/three", resp.Documents[0].Path)

	_, err = alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{
		Filter: &documents.DocumentFilter{Filter: &documents.DocumentFilter_UrlMatch{UrlMatch: &documents.DocumentFilter_URLMatch{
			Url: "https://example.com/not-a-document",
		}}},
	})
	require.Equal(t, codes.InvalidArgument, status.Code(err))

	_, err = alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{Filter: spaceFilter("not-a-space")})
	require.Equal(t, codes.InvalidArgument, status.Code(err))

	_, err = alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{Filter: pathFilter("nested/", true)})
	require.Equal(t, codes.InvalidArgument, status.Code(err))

	_, err = alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{PageSize: 1<<31 - 1})
	require.Equal(t, codes.InvalidArgument, status.Code(err))
	require.Equal(t, "page_size must not exceed 1000", status.Convert(err).Message())
}

func TestQueryDocumentsAuthorMatch(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	bob := coretest.NewTester("bob")
	ctx := t.Context()
	require.NoError(t, alice.keys.StoreKey(ctx, "bob", bob.Account))
	account := alice.me.Account.Principal()

	publish := func(path, baseVersion, key string) *documents.Document {
		doc, err := alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(account, path, baseVersion, key).
			SetAttribute("", []string{"title"}, path+" by "+key).
			Build())
		require.NoError(t, err)
		return doc
	}

	publish("/notes/solo", "", "main")
	shared := publish("/notes/shared", "", "main")
	_, err := alice.CreateCapability(ctx, &documents.CreateCapabilityRequest{
		SigningKeyName: "main",
		Delegate:       bob.Account.PublicKey.String(),
		Account:        account.String(),
		Path:           "/notes",
		Role:           documents.Role_WRITER,
	})
	require.NoError(t, err)
	// Bob edits Alice's document, making him a co-author, and writes one of his own.
	publish("/notes/shared", shared.Version, "bob")
	publish("/notes/bobs", "", "bob")

	query := func(author string) []string {
		url, err := blob.NewIRI(account, "/notes")
		require.NoError(t, err)
		resp, err := alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{
			Filter: &documents.DocumentFilter{Filter: &documents.DocumentFilter_And_{And: &documents.DocumentFilter_And{Filters: []*documents.DocumentFilter{
				{Filter: &documents.DocumentFilter_UrlMatch{UrlMatch: &documents.DocumentFilter_URLMatch{Url: url.String(), Prefix: true}}},
				{Filter: &documents.DocumentFilter_AuthorMatch_{AuthorMatch: &documents.DocumentFilter_AuthorMatch{Author: author}}},
			}}}},
		})
		require.NoError(t, err)
		paths := make([]string, len(resp.Documents))
		for i, doc := range resp.Documents {
			paths[i] = doc.Path
		}
		return paths
	}

	require.ElementsMatch(t, []string{"/notes/solo", "/notes/shared"}, query(account.String()),
		"the original author keeps matching a document someone else also edited")
	require.ElementsMatch(t, []string{"/notes/shared", "/notes/bobs"}, query(bob.Account.Principal().String()),
		"a co-author matches the documents they contributed to")
	require.Empty(t, query(coretest.NewTester("carol").Account.Principal().String()),
		"an account that wrote nothing matches nothing")

	_, err = alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{
		Filter: &documents.DocumentFilter{Filter: &documents.DocumentFilter_AuthorMatch_{AuthorMatch: &documents.DocumentFilter_AuthorMatch{Author: "not-an-account"}}},
	})
	require.Equal(t, codes.InvalidArgument, status.Code(err))
}

func TestQueryDocumentsTimeRange(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := t.Context()
	account := alice.me.Account.Principal()

	created, err := alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(account, "/edited", "", "main").
		SetAttribute("", []string{"title"}, "Draft").
		Build())
	require.NoError(t, err)
	_, err = alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(account, "/edited", created.Version, "main").
		SetAttribute("", []string{"title"}, "Final").
		Build())
	require.NoError(t, err)

	url, err := blob.NewIRI(account, "/edited")
	require.NoError(t, err)
	onlyEdited := &documents.DocumentFilter{Filter: &documents.DocumentFilter_UrlMatch{UrlMatch: &documents.DocumentFilter_URLMatch{Url: url.String()}}}
	query := func(span *documents.DocumentFilter_TimeRange) ([]*documents.DocumentInfo, error) {
		resp, err := alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{
			Filter: &documents.DocumentFilter{Filter: &documents.DocumentFilter_And_{And: &documents.DocumentFilter_And{Filters: []*documents.DocumentFilter{
				onlyEdited,
				{Filter: &documents.DocumentFilter_TimeRange_{TimeRange: span}},
			}}}},
		})
		if err != nil {
			return nil, err
		}
		return resp.Documents, nil
	}

	// Read the times back through the API, so the ranges below use exactly the stored values.
	all, err := alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{Filter: onlyEdited})
	require.NoError(t, err)
	require.Len(t, all.Documents, 1)
	createTime, updateTime := all.Documents[0].CreateTime.AsTime(), all.Documents[0].UpdateTime.AsTime()
	require.True(t, updateTime.After(createTime), "an edit must land after the change it builds on")

	createField, updateField := documents.DocumentFilter_TimeRange_CREATE_TIME, documents.DocumentFilter_TimeRange_UPDATE_TIME
	cases := []struct {
		name  string
		span  *documents.DocumentFilter_TimeRange
		match bool
	}{
		{"created since the edit", &documents.DocumentFilter_TimeRange{Field: createField, Start: timestamppb.New(updateTime)}, false},
		{"updated since the edit", &documents.DocumentFilter_TimeRange{Field: updateField, Start: timestamppb.New(updateTime)}, true},
		{"start is inclusive", &documents.DocumentFilter_TimeRange{Field: createField, Start: timestamppb.New(createTime), End: timestamppb.New(createTime.Add(time.Millisecond))}, true},
		{"end is exclusive", &documents.DocumentFilter_TimeRange{Field: createField, End: timestamppb.New(createTime)}, false},
		{"start just after creation excludes it", &documents.DocumentFilter_TimeRange{Field: createField, Start: timestamppb.New(createTime.Add(time.Nanosecond))}, false},
		{"end just after creation includes it", &documents.DocumentFilter_TimeRange{Field: createField, End: timestamppb.New(createTime.Add(time.Nanosecond))}, true},
		{"start just before creation includes it", &documents.DocumentFilter_TimeRange{Field: createField, Start: timestamppb.New(createTime.Add(-time.Nanosecond))}, true},
		{"end just before creation excludes it", &documents.DocumentFilter_TimeRange{Field: createField, End: timestamppb.New(createTime.Add(-time.Nanosecond))}, false},
		{"updated before the edit", &documents.DocumentFilter_TimeRange{Field: updateField, End: timestamppb.New(updateTime)}, false},
		{"unbounded", &documents.DocumentFilter_TimeRange{Field: updateField}, true},
	}
	for _, tc := range cases {
		docs, err := query(tc.span)
		require.NoError(t, err, tc.name)
		require.Equal(t, tc.match, len(docs) == 1, tc.name)
	}

	_, err = query(&documents.DocumentFilter_TimeRange{Start: timestamppb.New(createTime)})
	require.Equal(t, codes.InvalidArgument, status.Code(err), "the field is required")
	_, err = query(&documents.DocumentFilter_TimeRange{Field: createField, Start: timestamppb.New(updateTime), End: timestamppb.New(createTime)})
	require.Equal(t, codes.InvalidArgument, status.Code(err), "start must not be after end")
	_, err = query(&documents.DocumentFilter_TimeRange{
		Field: createField,
		Start: timestamppb.New(createTime.Add(2 * time.Nanosecond)),
		End:   timestamppb.New(createTime.Add(time.Nanosecond)),
	})
	require.Equal(t, codes.InvalidArgument, status.Code(err), "validate ordering before rounding")
}

func TestDocumentFilterTimeRangeCeiling(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name    string
		seconds int64
		nanos   int32
		want    int64
	}{
		{"aligned", 0, 1_000_000, 1},
		{"just above a millisecond", 0, 1_000_001, 2},
		{"across a second", 0, 999_999_999, 1000},
		{"before epoch", -1, 1, -999},
		{"just before epoch", -1, 999_999_999, 0},
		{"latest protobuf timestamp", 253_402_300_799, 999_999_999, 253_402_300_800_000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bound := &timestamppb.Timestamp{Seconds: tc.seconds, Nanos: tc.nanos}
			args := colx.Slice[any]{}
			sql, err := documentFilterSQL(&documents.DocumentFilter{Filter: &documents.DocumentFilter_TimeRange_{
				TimeRange: &documents.DocumentFilter_TimeRange{Field: documents.DocumentFilter_TimeRange_UPDATE_TIME, Start: bound, End: bound},
			}}, &args, 0)
			require.NoError(t, err)
			require.Equal(t, "dg.last_change_time >= ? AND dg.last_change_time < ?", sql)
			require.Equal(t, colx.Slice[any]{tc.want, tc.want}, args)
		})
	}
}

// A folder's childAttributesSchema types its direct children (hypermedia/schema/typed-documents.md),
// so a filter on attributesSchema must find those children even though they carry no binding of
// their own. Grandchildren are not typed by it: the rule is one level deep.
func TestQueryDocumentsInheritedAttributesSchema(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := t.Context()
	account := alice.me.Account.Principal()
	const animal = "hm://z6MkTypes/types/animal"
	const plant = "hm://z6MkTypes/types/plant"

	publish := func(path string, attrs map[string]any) {
		b := apitest.NewChangeBuilder(account, path, "", "main").SetAttribute("", []string{"title"}, path)
		for key, value := range attrs {
			b = b.SetAttribute("", []string{key}, value)
		}
		_, err := alice.PublishDocumentChangeForTest(ctx, b.Build())
		require.NoError(t, err)
	}
	publish("/animals", map[string]any{"childAttributesSchema": animal})
	publish("/animals/dog", nil)                                        // typed by its folder only
	publish("/animals/cat", map[string]any{"attributesSchema": animal}) // typed by both
	publish("/animals/deep/fern", map[string]any{"attributesSchema": plant})
	publish("/animals/deep/rock", nil) // a grandchild of the folder: untyped
	publish("/tree", map[string]any{"attributesSchema": plant})
	publish("/loose", nil)

	filter := func(f any) *documents.DocumentFilter {
		switch f := f.(type) {
		case *documents.DocumentFilter_Comparison_:
			return &documents.DocumentFilter{Filter: f}
		case *documents.DocumentFilter_StringMatch_:
			return &documents.DocumentFilter{Filter: f}
		case *documents.DocumentFilter_Exists:
			return &documents.DocumentFilter{Filter: f}
		case *documents.DocumentFilter_Missing:
			return &documents.DocumentFilter{Filter: f}
		default:
			t.Fatalf("unexpected filter %T", f)
			return nil
		}
	}
	equals := func(key, value string) *documents.DocumentFilter {
		return filter(&documents.DocumentFilter_Comparison_{Comparison: &documents.DocumentFilter_Comparison{
			Key:      key,
			Operator: documents.DocumentFilter_Comparison_EQUAL,
			Value:    &documents.AttributeValue{Value: &documents.AttributeValue_StringValue{StringValue: value}},
		}})
	}
	paths := func(f *documents.DocumentFilter) []string {
		resp, err := alice.QueryDocuments(ctx, &documents.QueryDocumentsRequest{Filter: f, PageSize: 100})
		require.NoError(t, err)
		out := make([]string, 0, len(resp.Documents))
		for _, doc := range resp.Documents {
			out = append(out, doc.Path)
		}
		return out
	}

	require.ElementsMatch(t, []string{"/animals/dog", "/animals/cat"}, paths(equals("attributesSchema", animal)))
	require.ElementsMatch(t, []string{"/animals/deep/fern", "/tree"}, paths(equals("attributesSchema", plant)))

	// String matching and presence go through the same effective-schema rule.
	require.ElementsMatch(t, []string{"/animals/dog", "/animals/cat"}, paths(filter(&documents.DocumentFilter_StringMatch_{StringMatch: &documents.DocumentFilter_StringMatch{
		Key:   "attributesSchema",
		Value: "types/animal",
	}})))
	require.ElementsMatch(t, []string{"/animals/dog", "/animals/cat", "/animals/deep/fern", "/tree"},
		paths(filter(&documents.DocumentFilter_Exists{Exists: &documents.DocumentFilter_Presence{Key: "attributesSchema"}})))
	untyped := paths(filter(&documents.DocumentFilter_Missing{Missing: &documents.DocumentFilter_Presence{Key: "attributesSchema"}}))
	require.Subset(t, untyped, []string{"/animals", "/animals/deep/rock", "/loose"})
	require.NotContains(t, untyped, "/animals/dog")
	require.NotContains(t, untyped, "/animals/cat")

	// Only attributesSchema inherits: the folder's own binding is not a child attribute.
	require.ElementsMatch(t, []string{"/animals"}, paths(equals("childAttributesSchema", animal)))
}

func TestDocumentAttributeAutocomplete(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	bob := newTestDocsAPI(t, "bob")
	ctx := t.Context()
	aliceAccount := alice.me.Account.Principal()

	for _, change := range []*apitest.DocumentChangeRequest{
		apitest.NewChangeBuilder(aliceAccount, "/one", "", "main").
			SetAttribute("", []string{"category"}, "Work").
			SetAttribute("", []string{"priority"}, 2).
			SetAttribute("", []string{"%name"}, "Percent").
			SetAttribute("", []string{"_name"}, "Underscore").
			SetAttribute("", []string{"specialValue"}, "%percent").
			SetAttribute("", []string{"theme", "headerLayout"}, "Center").
			SetAttribute("", []string{"theme", "accent"}, "Blue").
			Build(),
		apitest.NewChangeBuilder(aliceAccount, "/two", "", "main").
			SetAttribute("", []string{"category"}, "Personal").
			SetAttribute("", []string{"priority"}, "High").
			SetAttribute("", []string{"specialValue"}, "_underscore").
			SetAttribute("", []string{"removed"}, nil).
			Build(),
	} {
		_, err := alice.PublishDocumentChangeForTest(ctx, change)
		require.NoError(t, err)
	}
	for name, change := range map[string]*apitest.DocumentChangeRequest{
		"root attribute": apitest.NewChangeBuilder(aliceAccount, "/forbidden-root", "", "main").
			SetAttribute("", []string{"$foo"}, "Hidden").Build(),
		"nested attribute": apitest.NewChangeBuilder(aliceAccount, "/forbidden-nested", "", "main").
			SetAttribute("", []string{"parent", "$child"}, "Hidden").Build(),
		"legacy metadata": apitest.NewChangeBuilder(aliceAccount, "/forbidden-metadata", "", "main").
			SetMetadata("$legacy", "Hidden").Build(),
	} {
		_, err := alice.PublishDocumentChangeForTest(ctx, change)
		require.Equal(t, codes.InvalidArgument, status.Code(err), name)
	}

	_, err := bob.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(bob.me.Account.Principal(), "/global", "", "main").
		SetAttribute("", []string{"category"}, "Global").
		SetAttribute("", []string{"globalOnly"}, true).
		Build())
	require.NoError(t, err)
	syncStores(ctx, t, alice.idx, bob.idx)

	keyCount, err := sqlitex.QueryOnePool[int](ctx, alice.db, `SELECT COUNT(*) FROM document_attribute_keys WHERE key = 'category'`)
	require.NoError(t, err)
	require.Equal(t, 1, keyCount, "attribute keys must be interned globally across spaces")

	query, args := alice.attributeAutocompleteQuery(ctx, attributeAutocompleteNameQueries, aliceAccount)
	args = append(args, "ca", "ca", "", "", "", false, 0, false, 1, 10, 0)
	conn, release, err := alice.db.ReadConn(ctx)
	require.NoError(t, err)
	var queryPlan []string
	err = sqlitex.ExecTransient(conn, "EXPLAIN QUERY PLAN "+query(), func(row *sqlite.Stmt) error {
		queryPlan = append(queryPlan, row.ColumnText(3))
		return nil
	}, args...)
	require.NoError(t, err)
	plan := strings.Join(queryPlan, "\n")
	require.Contains(t, plan, "document_attribute_keys_by_search")
	require.Contains(t, plan, "(search_key>? AND search_key<?)", "name autocomplete must use a bounded folded prefix range")

	query, args = alice.attributeAutocompleteQuery(ctx, attributeAutocompleteStringValueQueries, aliceAccount)
	args = append(args, "category", "s", "", "", 10, 0)
	queryPlan = nil
	err = sqlitex.ExecTransient(conn, "EXPLAIN QUERY PLAN "+query(), func(row *sqlite.Stmt) error {
		queryPlan = append(queryPlan, row.ColumnText(3))
		return nil
	}, args...)
	release()
	require.NoError(t, err)
	plan = strings.Join(queryPlan, "\n")
	require.Contains(t, plan, "document_attributes_by_key")
	require.Contains(t, plan, "(key=? AND kind=? AND value>?)", "value autocomplete must scan only the selected exact attribute, kind, and value prefix")

	names, err := alice.ListDocumentAttributeNames(ctx, &documents.ListDocumentAttributeNamesRequest{
		Account: alice.me.Account.PublicKey.String(),
		Prefix:  "CA",
	})
	require.NoError(t, err)
	require.Len(t, names.Names, 1)
	require.Equal(t, "category", names.Names[0].Name)
	require.Equal(t, documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_STRING, names.Names[0].Kinds[0].Kind)
	for prefix, want := range map[string]string{"%": "%name", "_": "_name"} {
		literalPrefix, err := alice.ListDocumentAttributeNames(ctx, &documents.ListDocumentAttributeNamesRequest{
			Account: alice.me.Account.PublicKey.String(),
			Prefix:  prefix,
		})
		require.NoError(t, err)
		require.Len(t, literalPrefix.Names, 1, prefix)
		require.Equal(t, want, literalPrefix.Names[0].Name, prefix)
	}

	nested, err := alice.ListDocumentAttributeNames(ctx, &documents.ListDocumentAttributeNamesRequest{
		Account:    alice.me.Account.PublicKey.String(),
		ParentPath: []string{"theme"},
	})
	require.NoError(t, err)
	require.Equal(t, []string{"accent", "headerLayout"}, []string{nested.Names[0].Name, nested.Names[1].Name})
	nestedPrefix, err := alice.ListDocumentAttributeNames(ctx, &documents.ListDocumentAttributeNamesRequest{
		Account:    alice.me.Account.PublicKey.String(),
		ParentPath: []string{"theme"},
		Prefix:     "HE",
	})
	require.NoError(t, err)
	require.Len(t, nestedPrefix.Names, 1)
	require.Equal(t, "headerLayout", nestedPrefix.Names[0].Name)
	for _, path := range [][]string{{"$foo"}, {"parent", "$child"}, {"only", "$hidden"}} {
		_, err := alice.ListDocumentAttributeNames(ctx, &documents.ListDocumentAttributeNamesRequest{
			Account:    alice.me.Account.PublicKey.String(),
			ParentPath: path,
		})
		require.Equal(t, codes.InvalidArgument, status.Code(err), path)
	}
	for _, path := range [][]string{{"$foo"}, {"parent", "$child"}} {
		_, err := alice.ListDocumentAttributeValues(ctx, &documents.ListDocumentAttributeValuesRequest{
			Account: alice.me.Account.PublicKey.String(),
			Path:    path,
			Kind:    documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_STRING,
		})
		require.Equal(t, codes.InvalidArgument, status.Code(err), path)
	}

	firstNamePage, err := alice.ListDocumentAttributeNames(ctx, &documents.ListDocumentAttributeNamesRequest{
		Account:  alice.me.Account.PublicKey.String(),
		PageSize: 1,
	})
	require.NoError(t, err)
	require.Len(t, firstNamePage.Names, 1)
	require.NotEmpty(t, firstNamePage.NextPageToken)
	secondNamePage, err := alice.ListDocumentAttributeNames(ctx, &documents.ListDocumentAttributeNamesRequest{
		Account:   alice.me.Account.PublicKey.String(),
		PageSize:  1,
		PageToken: firstNamePage.NextPageToken,
	})
	require.NoError(t, err)
	require.Len(t, secondNamePage.Names, 1)
	require.NotEqual(t, firstNamePage.Names[0].Name, secondNamePage.Names[0].Name)

	root, err := alice.ListDocumentAttributeNames(ctx, &documents.ListDocumentAttributeNamesRequest{
		Account:  alice.me.Account.PublicKey.String(),
		PageSize: 100,
	})
	require.NoError(t, err)
	rootByName := map[string]*documents.DocumentAttributeName{}
	for _, item := range root.Names {
		rootByName[item.Name] = item
	}
	require.NotContains(t, rootByName, "$db")
	require.NotContains(t, rootByName, "$foo")
	require.NotContains(t, rootByName, "parent")
	require.NotContains(t, rootByName, "only")
	require.NotContains(t, rootByName, "removed")
	require.Equal(t, documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_OBJECT, rootByName["theme"].Kinds[0].Kind)
	require.Len(t, rootByName["priority"].Kinds, 2, "mixed scalar kinds must be preserved")
	priorityKinds := map[documents.DocumentAttributeKind]bool{}
	for _, usage := range rootByName["priority"].Kinds {
		priorityKinds[usage.Kind] = true
	}
	require.True(t, priorityKinds[documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_STRING])
	require.True(t, priorityKinds[documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_INT])
	require.Contains(t, rootByName, "globalOnly", "third-party keys must follow keys from the requested space")
	localPriority := slices.IndexFunc(root.Names, func(item *documents.DocumentAttributeName) bool { return item.Name == "priority" })
	externalGlobalOnly := slices.IndexFunc(root.Names, func(item *documents.DocumentAttributeName) bool { return item.Name == "globalOnly" })
	require.Less(t, localPriority, externalGlobalOnly)

	globalNames, err := alice.ListDocumentAttributeNames(ctx, &documents.ListDocumentAttributeNamesRequest{PageSize: 100})
	require.NoError(t, err)
	globalNameStrings := make([]string, 0, len(globalNames.Names))
	for _, item := range globalNames.Names {
		globalNameStrings = append(globalNameStrings, item.Name)
	}
	require.Contains(t, globalNameStrings, "globalOnly")

	flatNames, err := alice.ListDocumentAttributeNames(ctx, &documents.ListDocumentAttributeNamesRequest{Recursive: true, PageSize: 100})
	require.NoError(t, err)
	flatNameStrings := make([]string, 0, len(flatNames.Names))
	for _, item := range flatNames.Names {
		flatNameStrings = append(flatNameStrings, item.Name)
	}
	require.Contains(t, flatNameStrings, "theme.headerLayout")
	require.NotContains(t, flatNameStrings, "theme")

	first, err := alice.ListDocumentAttributeValues(ctx, &documents.ListDocumentAttributeValuesRequest{
		Account:  alice.me.Account.PublicKey.String(),
		Path:     []string{"category"},
		Kind:     documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_STRING,
		PageSize: 1,
	})
	require.NoError(t, err)
	require.Len(t, first.Values, 1)
	require.Equal(t, "Personal", first.Values[0].Value.GetStringValue())
	require.NotEmpty(t, first.NextPageToken)

	second, err := alice.ListDocumentAttributeValues(ctx, &documents.ListDocumentAttributeValuesRequest{
		Account:   alice.me.Account.PublicKey.String(),
		Path:      []string{"category"},
		Kind:      documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_STRING,
		PageSize:  1,
		PageToken: first.NextPageToken,
	})
	require.NoError(t, err)
	require.Len(t, second.Values, 1)
	require.Equal(t, "Work", second.Values[0].Value.GetStringValue())

	global, err := alice.ListDocumentAttributeValues(ctx, &documents.ListDocumentAttributeValuesRequest{
		Account: bob.me.Account.PublicKey.String(),
		Path:    []string{"category"},
		Kind:    documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_STRING,
		Prefix:  "gLo",
	})
	require.NoError(t, err)
	require.Len(t, global.Values, 1)
	require.Equal(t, "Global", global.Values[0].Value.GetStringValue())

	globalValues, err := alice.ListDocumentAttributeValues(ctx, &documents.ListDocumentAttributeValuesRequest{
		Path: []string{"category"},
		Kind: documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_STRING,
	})
	require.NoError(t, err)
	globalValueStrings := make([]string, 0, len(globalValues.Values))
	for _, item := range globalValues.Values {
		globalValueStrings = append(globalValueStrings, item.Value.GetStringValue())
	}
	require.Equal(t, []string{"Global", "Personal", "Work"}, globalValueStrings)
	for prefix, want := range map[string]string{"%": "%percent", "_": "_underscore"} {
		literalPrefix, err := alice.ListDocumentAttributeValues(ctx, &documents.ListDocumentAttributeValuesRequest{
			Account: alice.me.Account.PublicKey.String(),
			Path:    []string{"specialValue"},
			Kind:    documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_STRING,
			Prefix:  prefix,
		})
		require.NoError(t, err)
		require.Len(t, literalPrefix.Values, 1, prefix)
		require.Equal(t, want, literalPrefix.Values[0].Value.GetStringValue(), prefix)
	}

	priority, err := alice.ListDocumentAttributeValues(ctx, &documents.ListDocumentAttributeValuesRequest{
		Account: alice.me.Account.PublicKey.String(),
		Path:    []string{"priority"},
		Kind:    documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_INT,
	})
	require.NoError(t, err)
	require.Len(t, priority.Values, 1)
	require.EqualValues(t, 2, priority.Values[0].Value.GetIntValue())

	globalOnly, err := alice.ListDocumentAttributeValues(ctx, &documents.ListDocumentAttributeValuesRequest{
		Account: bob.me.Account.PublicKey.String(),
		Path:    []string{"globalOnly"},
		Kind:    documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_BOOL,
	})
	require.NoError(t, err)
	require.Len(t, globalOnly.Values, 1)
	require.True(t, globalOnly.Values[0].Value.GetBoolValue())

	_, err = alice.ListDocumentAttributeValues(ctx, &documents.ListDocumentAttributeValuesRequest{
		Account: alice.me.Account.PublicKey.String(),
		Path:    []string{"category"},
		Kind:    documents.DocumentAttributeKind_DOCUMENT_ATTRIBUTE_KIND_OBJECT,
	})
	require.Equal(t, codes.InvalidArgument, status.Code(err))
}

func TestRedirect(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := t.Context()

	v1, err := alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(alice.me.Account.Principal(), "/src", "", "main").
		SetAttribute("", []string{"stringValue"}, "Hello World").
		SetAttribute("", []string{"intValue"}, 42).
		SetAttribute("", []string{"boolValue"}, true).
		SetAttribute("", []string{"boolValueFalse"}, false).
		SetAttribute("", []string{"nullValue"}, nil).
		SetAttribute("", []string{"a", "b", "c"}, "Nested String").
		Build(),
	)
	require.NoError(t, err)

	v2, err := alice.PublishDocumentChangeForTest(ctx, apitest.NewChangeBuilder(alice.me.Account.Principal(), v1.Path, v1.Version, "main").
		SetAttribute("", []string{"stringValue"}, "Changed string").
		Build(),
	)
	require.NoError(t, err)

	newRef, err := alice.CreateRef(ctx, &documents.CreateRefRequest{
		Account: v1.Account,
		Path:    "/fork",
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Version_{
				Version: &documents.RefTarget_Version{
					Genesis: v2.Genesis,
					Version: v2.Version,
				},
			},
		},
		SigningKeyName: "main",
	})
	require.NoError(t, err)
	_ = newRef

	fork, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: v2.Account,
		Path:    "/fork",
		Version: v2.Version,
	})
	require.NoError(t, err)

	testutil.StructsEqual(v2, fork).
		IgnoreFields(documents.GenerationInfo{}, "Generation").
		IgnoreFields(documents.Document{}, "Path").
		Compare(t, "fork must match the original document")

	// Now let's redirect /src to /fork.
	_, err = alice.CreateRef(ctx, &documents.CreateRefRequest{
		Account:        v2.Account,
		Path:           v2.Path,
		SigningKeyName: "main",
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Redirect_{
				Redirect: &documents.RefTarget_Redirect{
					Account: v2.Account,
					Path:    fork.Path,
				},
			},
		},
	})
	require.NoError(t, err)

	{
		_, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: v2.Account,
			Path:    v2.Path,
		})
		require.Error(t, err)

		s, ok := status.FromError(err)
		require.True(t, ok, "error must be grpc status")
		details := s.Details()
		require.Lenf(t, details, 1, "redirect must have one detail object in the status error: %v", s)
		redirectDetails := details[0].(*documents.RedirectErrorDetails)
		wantDetails := &documents.RedirectErrorDetails{
			TargetAccount: fork.Account,
			TargetPath:    fork.Path,
		}
		testutil.StructsEqual(wantDetails, redirectDetails).Compare(t, "redirect details must match")
	}
}

func TestUpdateProfile(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	profile := &documents.Profile{
		Name:        "Alice in Wonderland",
		Icon:        "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
		Description: "Down the rabbit hole!",
	}
	account, err := alice.UpdateProfile(ctx, &documents.UpdateProfileRequest{
		Account:        alice.me.Account.PublicKey.String(),
		SigningKeyName: "main",
		Profile:        profile,
	})
	require.NoError(t, err)
	require.NotNil(t, account)
	require.NotEmpty(t, account.Profile.Version)
	profile.UpdateTime = account.Profile.UpdateTime
	profile.Version = account.Profile.Version

	testutil.StructsEqual(profile, account.Profile).Compare(t, "profiles must match")
}

func TestProfileOwnKeyOnly(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	agent := coretest.NewTester("bob").Account
	ctx := t.Context()
	owner := alice.me.Account.Principal()
	start := time.Now().Add(-time.Minute).Truncate(time.Millisecond)

	agentCap, err := blob.NewCapability(alice.me.Account, agent.Principal(), owner, "", blob.RoleAgent, "", start)
	require.NoError(t, err)
	older, err := blob.NewProfile(alice.me.Account, "Old Alice", "", "Old description", owner, start.Add(time.Second))
	require.NoError(t, err)
	newest, err := blob.NewProfile(alice.me.Account, "Alice", "", "", owner, start.Add(2*time.Second))
	require.NoError(t, err)
	byAgent, err := blob.NewProfile(agent, "Alice by agent", "", "By agent", owner, start.Add(3*time.Second))
	require.NoError(t, err)

	// The older blob is stored last, so storage order can't decide which one is read.
	for _, blk := range []blocks.Block{agentCap, byAgent, newest, older} {
		require.NoError(t, alice.idx.Put(ctx, blk))
	}

	// The agent's newer Profile is ignored, and the older description isn't merged in.
	account, err := alice.GetAccount(ctx, &documents.GetAccountRequest{Id: owner.String()})
	require.NoError(t, err)
	require.Equal(t, "Alice", account.Profile.Name)
	require.Empty(t, account.Profile.Description)
	require.Equal(t, newest.CID.String(), account.Profile.Version)

	// The agent key can't sign a Profile for the account through the API either.
	require.NoError(t, alice.keys.StoreKey(ctx, "agent", agent))
	_, err = alice.UpdateProfile(ctx, &documents.UpdateProfileRequest{
		Account:        owner.String(),
		SigningKeyName: "agent",
		Profile:        &documents.Profile{Name: "Alice by agent"},
	})
	require.Equal(t, codes.PermissionDenied, status.Code(err))
}

type testServer struct {
	*Server
	me coretest.Tester
}

func (srv testServer) PublishDocumentChangeForTest(ctx context.Context, in *apitest.DocumentChangeRequest) (*documents.Document, error) {
	if in.SigningKeyName == "" {
		return nil, status.Errorf(codes.InvalidArgument, "missing required argument signing_key_name")
	}

	kp, err := srv.keys.GetKey(ctx, in.SigningKeyName)
	if err != nil {
		return nil, err
	}

	ns, err := core.DecodePrincipal(in.Account)
	if err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "failed to decode account %s: %v", in.Account, err)
	}

	if err := srv.checkWriteAccess(ctx, ns, in.Path, kp); err != nil {
		return nil, err
	}

	if in.Path == "" && ns.Equal(kp.Principal()) {
		if err := srv.ensureProfileGenesis(ctx, kp); err != nil {
			return nil, err
		}
	}

	doc, err := srv.handleDocumentChangeRequest(ctx, documentChangeParams{
		Account:                     in.Account,
		Path:                        in.Path,
		BaseVersion:                 in.BaseVersion,
		Changes:                     in.Changes,
		Capability:                  in.Capability,
		Visibility:                  in.Visibility,
		allowPrivateCreationForTest: true,
	})
	if err != nil {
		return nil, err
	}

	var docChange blob.Encoded[*blob.Change]
	if in.Timestamp != nil {
		docChange, err = doc.SignChangeAt(kp, in.Timestamp.AsTime())
		if err != nil {
			return nil, fmt.Errorf("failed to create document change with the provided timestamp: %w", err)
		}
	} else {
		docChange, err = doc.SignChange(kp)
		if err != nil {
			return nil, fmt.Errorf("failed to create document change: %w", err)
		}
	}

	visibility := doc.Visibility()
	switch in.Visibility {
	case documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE:
		visibility = blob.VisibilityPrivate
	case documents.ResourceVisibility_RESOURCE_VISIBILITY_PUBLIC:
		visibility = blob.VisibilityDefault
	case documents.ResourceVisibility_RESOURCE_VISIBILITY_UNSPECIFIED:
	default:
		return nil, status.Errorf(codes.InvalidArgument, "unknown visibility value: %v", in.Visibility)
	}

	ref, err := doc.Ref(kp, visibility)
	if err != nil {
		return nil, err
	}
	if err := srv.idx.PutMany(ctx, []blocks.Block{docChange, ref}); err != nil {
		return nil, err
	}

	doc, err = srv.loadDocument(ctx, ns, in.Path, []cid.Cid{docChange.CID}, false)
	if err != nil {
		return nil, fmt.Errorf("failed to reload document after creating change: %w", err)
	}
	return doc.Hydrate(ctx)
}

func newTestDocsAPI(t testing.TB, name string) testServer {
	return newTestDocsAPIWithConfig(t, name, config.Base{})
}

func newTestDocsAPIWithConfig(t testing.TB, name string, cfg config.Base) testServer {
	u := coretest.NewTester(name)
	db := storage.MakeTestMemoryDB(t)
	ks := keystore.NewMemory()
	require.NoError(t, ks.StoreKey(context.Background(), "main", u.Account))

	idx := must.Do2(blob.OpenIndex(context.Background(), db, logging.New("seed/index"+"/"+name, "debug")))
	srv := NewServer(cfg, ks, idx, db, logging.New("seed/documents"+"/"+name, "debug"), nil)

	return testServer{Server: srv, me: u}
}

func syncStores(ctx context.Context, t *testing.T, dst, src *blob.Index) {
	t.Helper()

	ctx = blob.ContextWithUnreadsTracking(ctx)

	cids, err := src.AllKeysChan(ctx)
	require.NoError(t, err)

	batch := make([]blocks.Block, 0, 50)

	var count int
	for c := range cids {
		if len(batch) == cap(batch) {
			err = dst.PutMany(ctx, batch)
			require.NoError(t, err)
			batch = batch[:0]
		}

		blk, err := src.Get(ctx, c)
		require.NoError(t, err)
		batch = append(batch, blk)
		count++
	}

	if len(batch) > 0 {
		err = dst.PutMany(ctx, batch)
		require.NoError(t, err)
	}

	require.Greater(t, count, 0)
}

func TestDetachedBlocks(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	// Create a document with blocks that are not moved into the content tree.
	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "/detached-test",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Detached Blocks Test"},
			}},
			// Create blocks without moving them into the content tree.
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "detached1",
					Type: "paragraph",
					Text: "This block is detached",
				},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "detached2",
					Type: "paragraph",
					Text: "This block is also detached",
				},
			}},
			// Create one block that IS moved into the content tree for comparison.
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "content1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "content1",
					Type: "paragraph",
					Text: "This block is in the content tree",
				},
			}},
			// Create one more contant block that will be deleted later to make sure deletes are not considered detached.
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "content2", Parent: "", LeftSibling: "content1"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "content2",
					Type: "paragraph",
					Text: "This will be deleted later",
				},
			}},
		},
	})
	require.NoError(t, err)
	_ = doc

	// Create a document with blocks that are not moved into the content tree.
	doc, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		BaseVersion:    doc.Version,
		Path:           "/detached-test",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_DeleteBlock{
				DeleteBlock: "content2",
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "detached1.1", Parent: "detached1", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "detached1.1",
					Type: "paragraph",
					Text: "This is a child of an detached block.",
				},
			}},
		},
	})
	require.NoError(t, err)

	// The document should only contain blocks that were moved into the content tree.
	want := &documents.Document{
		Account: alice.me.Account.PublicKey.String(),
		Path:    "/detached-test",
		Metadata: must.Do2(structpb.NewStruct(map[string]any{
			"title": "Detached Blocks Test",
		})),
		Authors: []string{alice.me.Account.PublicKey.String()},
		Content: []*documents.BlockNode{
			{
				Block: &documents.Block{
					Id:   "content1",
					Type: "paragraph",
					Text: "This block is in the content tree",
				},
			},
		},
		DetachedBlocks: map[string]*documents.BlockNode{
			"detached1": &documents.BlockNode{
				Block: &documents.Block{
					Id:   "detached1",
					Type: "paragraph",
					Text: "This block is detached",
				},
				Children: []*documents.BlockNode{
					{
						Block: &documents.Block{
							Id:   "detached1.1",
							Type: "paragraph",
							Text: "This is a child of an detached block.",
						},
					},
				},
			},
			"detached2": &documents.BlockNode{
				Block: &documents.Block{
					Id:   "detached2",
					Type: "paragraph",
					Text: "This block is also detached",
				},
			},
		},
		Visibility: documents.ResourceVisibility_RESOURCE_VISIBILITY_PUBLIC,
	}

	require.NotNil(t, doc.DetachedBlocks, "document must have detached blocks")

	want.NavigationCards = &documents.NavigationCards{} // Hydrate derives it for every document.
	testutil.StructsEqual(want, doc).
		IgnoreFields(documents.Block{}, "Revision").
		IgnoreFields(documents.Document{}, "CreateTime", "UpdateTime", "Version", "Genesis", "GenerationInfo").
		Compare(t, "document must contain detached blocks")

	// Verify that detached blocks are not in the content tree.
	require.Len(t, doc.Content, 1, "document should only have one block in content tree")
	require.Equal(t, "content1", doc.Content[0].Block.Id, "only the moved block should be in content")

	// Create another change that moves one of the detached blocks into the tree.
	doc2, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "/detached-test",
		BaseVersion:    doc.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "detached1", Parent: "content1", LeftSibling: ""},
			}},
		},
	})
	require.NoError(t, err)

	// Now the document should have the previously detached block.
	require.Len(t, doc2.Content, 1, "document should still have one root block")
	require.Len(t, doc2.Content[0].Children, 1, "root block should now have one child")
	require.Equal(t, "detached1", doc2.Content[0].Children[0].Block.Id, "detached block should now be in content tree")
	require.Equal(t, "This block is detached", doc2.Content[0].Children[0].Block.Text, "detached block text should be preserved")
}

func TestBug_DetachedBlocksWithChildrenInTheSameChange(t *testing.T) {
	// We had a bug when a detached block was created along with its children in the same change.
	// It's because when we clean up and prepare the change we put move operations before replace operations,
	// which resulted in moves refering to parents that were never mentioned before.
	// We fixed this by just allowing this to happen.

	t.Parallel()

	ctx := t.Context()
	alice := newTestDocsAPI(t, "alice")

	// 1. Create home document with content blocks and a detached navigation block.
	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Home"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "b1",
					Type: "paragraph",
					Text: "Welcome!",
				},
			}},
			// {Op: &documents.DocumentChange_ReplaceBlock{
			// 	ReplaceBlock: &documents.Block{
			// 		Id:   "navigation",
			// 		Type: "navigation",
			// 	},
			// }},
		},
	})
	require.NoError(t, err)

	// 2. Add navigation items as children of the navigation block in a separate change.
	doc, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		BaseVersion:    doc.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "navigation",
					Type: "navigation",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "nav1", Parent: "navigation", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "nav1",
					Type: "navigation_item",
					Text: "First",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "nav2", Parent: "navigation", LeftSibling: "nav1"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "nav2",
					Type: "navigation_item",
					Text: "Second",
				},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "nav3", Parent: "navigation", LeftSibling: "nav2"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "nav3",
					Type: "navigation_item",
					Text: "Third",
				},
			}},
		},
	})
	require.NoError(t, err)

	// 3. Move navigation items around and check the order.
	doc, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "",
		BaseVersion:    doc.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "navigation",
					Type: "navigation",
				},
			}},
			// Move nav3 to the front (before nav1)
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "nav3", Parent: "navigation", LeftSibling: ""},
			}},
			// Move nav1 after nav2 (so order: nav3, nav2, nav1)
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "nav1", Parent: "navigation", LeftSibling: "nav2"},
			}},
		},
	})
	require.NoError(t, err)

	nav := doc.DetachedBlocks["navigation"]
	require.NotNil(t, nav, "navigation block must exist")
	require.Len(t, nav.Children, 3, "navigation must have 3 children")
	require.Equal(t, "nav3", nav.Children[0].Block.Id, "first nav item must be nav3")
	require.Equal(t, "nav2", nav.Children[1].Block.Id, "second nav item must be nav2")
	require.Equal(t, "nav1", nav.Children[2].Block.Id, "third nav item must be nav1")
}

func TestRepublishDocument(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	bob := coretest.NewTester("bob")
	ctx := context.Background()
	require.NoError(t, alice.keys.StoreKey(ctx, "bob", bob.Account))

	// Create a document with alice's key.
	originalDoc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "/science/physics",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Physics Research"},
			}},
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "author", Value: "Dr. Alice"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "content", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id:   "content",
					Type: "paragraph",
					Text: "Advanced physics research findings.",
				},
			}},
		},
	})
	require.NoError(t, err)

	// Create a republished document on Bob's account using CreateRef with redirect target and republish=true.
	_, err = alice.CreateRef(ctx, &documents.CreateRefRequest{
		SigningKeyName: "bob",
		Account:        bob.Account.PublicKey.String(),
		Path:           "/research/physics",
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Redirect_{
				Redirect: &documents.RefTarget_Redirect{
					Account:   originalDoc.Account,
					Path:      originalDoc.Path,
					Republish: true,
				},
			},
		},
	})
	require.NoError(t, err)

	// List documents for Bob's account to verify the republished document is there.
	bobDocs, err := alice.ListDocuments(ctx, &documents.ListDocumentsRequest{
		Account: bob.Account.PublicKey.String(),
	})
	require.NoError(t, err)
	require.Len(t, bobDocs.Documents, 1, "bob must have one document")

	republishedDoc := bobDocs.Documents[0]

	{
		got, err := alice.GetDocumentInfo(ctx, &documents.GetDocumentInfoRequest{
			Account: republishedDoc.Account,
			Path:    republishedDoc.Path,
		})
		require.NoError(t, err)
		testutil.StructsEqual(republishedDoc, got).Compare(t, "document info for the republished doc must match")
	}

	{
		got, err := alice.BatchGetDocumentInfo(ctx, &documents.BatchGetDocumentInfoRequest{
			Requests: []*documents.GetDocumentInfoRequest{
				{
					Account: republishedDoc.Account,
					Path:    republishedDoc.Path,
				},
			},
		})
		require.NoError(t, err)
		require.Len(t, got.Documents, 1, "batch get document response must contain one document")
		testutil.StructsEqual(republishedDoc, got.Documents[0]).Compare(t, "document info for the republished doc must match")
	}

	require.Equal(t, bob.Account.PublicKey.String(), republishedDoc.Account, "republished doc must be in Bob's account")
	require.Equal(t, "/research/physics", republishedDoc.Path, "republished doc must have correct path")
	require.Equal(t, originalDoc.Account, republishedDoc.RedirectInfo.Account)
	require.Equal(t, originalDoc.Path, republishedDoc.RedirectInfo.Path)
	require.Equal(t, originalDoc.Genesis, republishedDoc.Genesis, "republished doc must have the same genesis")
	require.Equal(t, originalDoc.GenerationInfo.Genesis, republishedDoc.GenerationInfo.Genesis, "republished doc must have the same genesis")
	require.True(t, republishedDoc.RedirectInfo.Republish, "republished doc must have republish flag set")

	{
		// Get the full document to verify content.
		_, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: bob.Account.PublicKey.String(),
			Path:    "/research/physics",
		})
		require.Error(t, err)
		require.Equal(t, codes.FailedPrecondition, status.Code(err))
	}

	// The web page for a republish advertises the target's version under the republish's own
	// address, so a version-pinned embed of the republish asks for exactly that. The path holds
	// no such version, but it must still report the republish redirect, not a not-found.
	wantRedirect := &documents.RedirectErrorDetails{
		TargetAccount: originalDoc.Account,
		TargetPath:    originalDoc.Path,
		Republish:     true,
	}
	requireRepublishRedirect := func(t *testing.T, err error) {
		t.Helper()
		require.Error(t, err)
		s, ok := status.FromError(err)
		require.True(t, ok, "error must be grpc status")
		require.Equal(t, codes.FailedPrecondition, s.Code(), "version-pinned republish must report the redirect: %v", s)
		details := s.Details()
		require.Lenf(t, details, 1, "redirect must have one detail object in the status error: %v", s)
		testutil.StructsEqual(wantRedirect, details[0].(*documents.RedirectErrorDetails)).Compare(t, "redirect details must match")
	}

	{
		_, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: bob.Account.PublicKey.String(),
			Path:    "/research/physics",
			Version: originalDoc.Version,
		})
		requireRepublishRedirect(t, err)
	}

	{
		_, err := alice.GetResource(ctx, &documents.GetResourceRequest{
			Iri: "hm://" + bob.Account.PublicKey.String() + "/research/physics?v=" + originalDoc.Version,
		})
		requireRepublishRedirect(t, err)
	}

	{
		// A version that exists nowhere is still a plain not-found at a path without a redirect.
		_, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
			Account: originalDoc.Account,
			Path:    "/no-such-doc",
			Version: originalDoc.Version,
		})
		require.Equal(t, codes.NotFound, status.Code(err), "unexpected error: %v", err)
	}

	// We test that we can delete the document correctly even if it's a republish.
	_, err = alice.CreateRef(ctx, &documents.CreateRefRequest{
		SigningKeyName: "bob",
		Account:        bob.Account.PublicKey.String(),
		Path:           "/research/physics",
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Tombstone_{
				Tombstone: &documents.RefTarget_Tombstone{},
			},
		},
	})
	require.NoError(t, err)
}

func TestPrepareChangeAndSubmit(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	// Step 1: Create a document with blocks [A, B] using the normal server-side signing.
	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "/prepare-test",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Prepare Test"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "a", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "a", Type: "paragraph", Text: "Block A"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b", Parent: "", LeftSibling: "a"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b", Type: "paragraph", Text: "Block B"},
			}},
		},
	})
	require.NoError(t, err)
	require.Len(t, doc.Content, 2, "must have 2 blocks initially")
	require.Equal(t, "a", doc.Content[0].Block.Id)
	require.Equal(t, "b", doc.Content[1].Block.Id)

	// Step 2: Call PrepareChange to add block C after B.
	prepared, err := alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
		Account:     alice.me.Account.PublicKey.String(),
		Path:        "/prepare-test",
		BaseVersion: doc.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "c", Parent: "", LeftSibling: "b"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "c", Type: "paragraph", Text: "Block C"},
			}},
		},
		Message: "Add block C",
	})
	require.NoError(t, err)
	require.NotEmpty(t, prepared.UnsignedChange, "must return unsigned CBOR bytes")

	// Step 3: Simulate client-side signing.
	// Decode unsigned CBOR into a Change struct, fill signer + sign, re-encode.
	kp := alice.me.Account
	signedChange, err := signPreparedChangeBlob(prepared.UnsignedChange, kp)
	require.NoError(t, err)

	// Step 4: Create a Ref blob pointing to the new change.
	genesisCid, err := cid.Decode(doc.Genesis)
	require.NoError(t, err)

	ref, err := blob.NewRef(
		kp,
		doc.GenerationInfo.Generation,
		genesisCid,
		kp.Principal(),
		"/prepare-test",
		[]cid.Cid{signedChange.CID},
		time.Now().Round(blob.ClockPrecision),
		blob.VisibilityDefault,
	)
	require.NoError(t, err)

	// Step 5: Submit both blobs to the index.
	require.NoError(t, alice.idx.PutMany(ctx, []blocks.Block{signedChange, ref}))

	// Step 6: Verify the document has blocks [A, B, C] in order.
	got, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: alice.me.Account.PublicKey.String(),
		Path:    "/prepare-test",
	})
	require.NoError(t, err)
	require.Len(t, got.Content, 3, "must have 3 blocks after prepare+submit")
	require.Equal(t, "a", got.Content[0].Block.Id, "first block must be A")
	require.Equal(t, "b", got.Content[1].Block.Id, "second block must be B")
	require.Equal(t, "c", got.Content[2].Block.Id, "third block must be C")
	require.Equal(t, "Block C", got.Content[2].Block.Text, "block C text must match")

	// Step 7: Verify the version includes our submitted change CID.
	require.Contains(t, got.Version, signedChange.CID.String(), "version must reference the submitted change")

	// Step 8: The change message survives client-side signing and is reported by the changes API.
	info, err := alice.GetDocumentChange(ctx, &documents.GetDocumentChangeRequest{Id: signedChange.CID.String()})
	require.NoError(t, err)
	require.Equal(t, "Add block C", info.Message)

	list, err := alice.ListDocumentChanges(ctx, &documents.ListDocumentChangesRequest{
		Account: alice.me.Account.PublicKey.String(),
		Path:    "/prepare-test",
		Version: got.Version,
	})
	require.NoError(t, err)
	messages := map[string]string{}
	for _, c := range list.Changes {
		messages[c.Id] = c.Message
	}

	require.Equal(t, "Add block C", messages[signedChange.CID.String()])
	require.Contains(t, messages, doc.Version)
	require.Equal(t, "", messages[doc.Version], "changes created without a message must report none")
}

func TestPrepareChangeTakesOverRedirect(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()
	space := alice.me.Account.PublicKey.String()

	// A canonical document with blocks [a, b].
	target, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        space,
		Path:           "/guide",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "a", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "a", Type: "paragraph", Text: "Block A"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b", Parent: "", LeftSibling: "a"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b", Type: "paragraph", Text: "Block B"},
			}},
		},
	})
	require.NoError(t, err)
	targetGenesis, err := cid.Decode(target.Genesis)
	require.NoError(t, err)

	// Republish it at /mirror: a redirect Ref with republish=true.
	_, err = alice.CreateRef(ctx, &documents.CreateRefRequest{
		SigningKeyName: "main",
		Account:        space,
		Path:           "/mirror",
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Redirect_{
				Redirect: &documents.RefTarget_Redirect{
					Account:   space,
					Path:      "/guide",
					Republish: true,
				},
			},
		},
	})
	require.NoError(t, err)

	// Editing the republished path is a takeover: PrepareChange must build on the redirect
	// target's DAG rather than minting a fresh genesis that disagrees with the client-signed Ref.
	prepared, err := alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
		Account:     space,
		Path:        "/mirror",
		BaseVersion: target.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "c", Parent: "", LeftSibling: "b"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "c", Type: "paragraph", Text: "Block C"},
			}},
		},
	})
	require.NoError(t, err)

	var unsigned blob.Change
	require.NoError(t, cbornode.DecodeInto(prepared.UnsignedChange, &unsigned))
	require.Equal(t, targetGenesis, unsigned.Genesis, "the change must build on the redirect target's genesis, not a fresh one")
	require.NotEmpty(t, unsigned.Deps, "the change must depend on the target's heads")

	// Sign the change and submit a fresh-generation Ref at the redirect path, superseding the redirect.
	kp := alice.me.Account
	signedChange, err := signPreparedChangeBlob(prepared.UnsignedChange, kp)
	require.NoError(t, err)

	redirectInfo, err := alice.GetDocumentInfo(ctx, &documents.GetDocumentInfoRequest{Account: space, Path: "/mirror"})
	require.NoError(t, err)

	ref, err := blob.NewRef(
		kp,
		redirectInfo.GenerationInfo.Generation+1,
		targetGenesis,
		kp.Principal(),
		"/mirror",
		[]cid.Cid{signedChange.CID},
		time.Now().Round(blob.ClockPrecision),
		blob.VisibilityDefault,
	)
	require.NoError(t, err)
	require.NoError(t, alice.idx.PutMany(ctx, []blocks.Block{signedChange, ref}))

	// The republished path now serves the edited document, no longer a redirect.
	got, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: space,
		Path:    "/mirror",
	})
	require.NoError(t, err)
	require.Len(t, got.Content, 3, "must have 3 blocks after takeover")
	require.Equal(t, "Block C", got.Content[2].Block.Text, "the new block must be present")
	require.Equal(t, targetGenesis.String(), got.Genesis, "the takeover keeps the target's genesis")
}

// publishRedirectTestDoc publishes a one-block document, so the redirect tests below read as tests
// about redirects rather than about block plumbing.
func publishRedirectTestDoc(ctx context.Context, t *testing.T, srv testServer, signingKey, space, path, text string) *documents.Document {
	t.Helper()

	doc, err := srv.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: signingKey,
		Account:        space,
		Path:           path,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "a", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "a", Type: "paragraph", Text: text},
			}},
		},
	})
	require.NoError(t, err)

	return doc
}

// createRedirectRef points path at a target with a redirect Ref. isRepublish picks the kind: a
// republish keeps the path alive, a move writes a tombstone.
func createRedirectRef(ctx context.Context, t *testing.T, srv testServer, signingKey, space, path, targetSpace, targetPath string, isRepublish bool) {
	t.Helper()

	_, err := srv.CreateRef(ctx, &documents.CreateRefRequest{
		SigningKeyName: signingKey,
		Account:        space,
		Path:           path,
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Redirect_{
				Redirect: &documents.RefTarget_Redirect{
					Account:   targetSpace,
					Path:      targetPath,
					Republish: isRepublish,
				},
			},
		},
	})
	require.NoError(t, err)
}

// appendBlockChange builds the change every test below applies: one more paragraph at the end.
func appendBlockChange(id, text, leftSibling string) []*documents.DocumentChange {
	return []*documents.DocumentChange{
		{Op: &documents.DocumentChange_MoveBlock_{
			MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: id, Parent: "", LeftSibling: leftSibling},
		}},
		{Op: &documents.DocumentChange_ReplaceBlock{
			ReplaceBlock: &documents.Block{Id: id, Type: "paragraph", Text: text},
		}},
	}
}

// A server-signed publish at a republished path has to write its Ref to that path. The document is
// loaded from the redirect target, but Document.Ref reads the space and the path from the document's
// own IRI, so a document carrying the target's identity appends a head to the target instead of
// taking over the redirect.
func TestPublishDocumentChangeTakesOverRedirectAtItsOwnPath(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	alice := newTestDocsAPI(t, "alice")
	space := alice.me.Account.PublicKey.String()

	target := publishRedirectTestDoc(ctx, t, alice, "main", space, "/guide", "Block A")
	createRedirectRef(ctx, t, alice, "main", space, "/mirror", space, "/guide", true)

	edited, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        space,
		Path:           "/mirror",
		BaseVersion:    target.Version,
		Changes:        appendBlockChange("b", "Block B", "a"),
	})
	require.NoError(t, err)
	require.Equal(t, "/mirror", edited.Path, "the Ref must land on the redirect path, not on its target")
	require.Equal(t, target.Genesis, edited.Genesis, "the takeover keeps the target's genesis")

	got, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: space, Path: "/mirror"})
	require.NoError(t, err)
	require.Len(t, got.Content, 2, "the republished path must serve the edited document")

	// crossLinkRefMaybe writes only to the Ref's own resource row, so the source keeps its heads.
	source, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: space, Path: "/guide"})
	require.NoError(t, err)
	require.Equal(t, target.Version, source.Version, "the redirect target must not gain a new head")
	require.Len(t, source.Content, 1, "the redirect target's content must not change")
}

// A move redirect is a tombstone Ref, which the listing queries filter out entirely. Editing a moved
// path must take over just like a republish does.
func TestPrepareChangeTakesOverMoveRedirect(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	alice := newTestDocsAPI(t, "alice")
	space := alice.me.Account.PublicKey.String()

	target := publishRedirectTestDoc(ctx, t, alice, "main", space, "/new-home", "Moved here")
	targetGenesis, err := cid.Decode(target.Genesis)
	require.NoError(t, err)

	publishRedirectTestDoc(ctx, t, alice, "main", space, "/old-home", "Was here")
	createRedirectRef(ctx, t, alice, "main", space, "/old-home", space, "/new-home", false)

	// A move redirect is a tombstone, but GetDocumentInfo reports it as redirect info
	// (republish=false) so the sidebar can resolve the moved Card to its target.
	movedInfo, err := alice.GetDocumentInfo(ctx, &documents.GetDocumentInfoRequest{Account: space, Path: "/old-home"})
	require.NoError(t, err, "a moved path must be reported as redirect info, not hidden")
	require.NotNil(t, movedInfo.RedirectInfo, "a moved path must carry redirect info")
	require.Equal(t, space, movedInfo.RedirectInfo.Account, "the redirect points at the target space")
	require.Equal(t, "/new-home", movedInfo.RedirectInfo.Path, "the redirect points at the target path")
	require.False(t, movedInfo.RedirectInfo.Republish, "a move redirect is not a republish")

	prepared, err := alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
		Account:     space,
		Path:        "/old-home",
		BaseVersion: target.Version,
		Changes:     appendBlockChange("b", "Block B", "a"),
	})
	require.NoError(t, err)

	var unsigned blob.Change
	require.NoError(t, cbornode.DecodeInto(prepared.UnsignedChange, &unsigned))
	require.Equal(t, targetGenesis, unsigned.Genesis, "the change must build on the move target's genesis")
	require.NotEmpty(t, unsigned.Deps, "the change must depend on the move target's heads")
}

// GetDocumentInfo and BatchGetDocumentInfo report a moved path as redirect info (republish=false)
// instead of NotFound, so the space sidebar can resolve a Card whose target was moved. A plain
// deletion (a tombstone with no redirect) still reports NotFound.
func TestGetDocumentInfoReportsMoveRedirect(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	alice := newTestDocsAPI(t, "alice")
	space := alice.me.Account.PublicKey.String()

	publishRedirectTestDoc(ctx, t, alice, "main", space, "/new-home", "Moved here")
	createRedirectRef(ctx, t, alice, "main", space, "/old-home", space, "/new-home", false)

	// A plain deletion: publish a doc, then tombstone it without a redirect target.
	publishRedirectTestDoc(ctx, t, alice, "main", space, "/deleted", "Gone for good")
	_, err := alice.CreateRef(ctx, &documents.CreateRefRequest{
		SigningKeyName: "main",
		Account:        space,
		Path:           "/deleted",
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Tombstone_{
				Tombstone: &documents.RefTarget_Tombstone{},
			},
		},
	})
	require.NoError(t, err)

	wantRedirect := &documents.RefTarget_Redirect{
		Account:   space,
		Path:      "/new-home",
		Republish: false,
	}

	t.Run("GetDocumentInfo reports the move redirect", func(t *testing.T) {
		t.Parallel()

		info, err := alice.GetDocumentInfo(ctx, &documents.GetDocumentInfoRequest{Account: space, Path: "/old-home"})
		require.NoError(t, err)
		require.NotNil(t, info.RedirectInfo, "a moved path must carry redirect info")
		require.Equal(t, wantRedirect.Account, info.RedirectInfo.Account)
		require.Equal(t, wantRedirect.Path, info.RedirectInfo.Path)
		require.False(t, info.RedirectInfo.Republish)
	})

	t.Run("BatchGetDocumentInfo reports the move redirect", func(t *testing.T) {
		t.Parallel()

		got, err := alice.BatchGetDocumentInfo(ctx, &documents.BatchGetDocumentInfoRequest{
			Requests: []*documents.GetDocumentInfoRequest{
				{Account: space, Path: "/old-home"},
			},
		})
		require.NoError(t, err)
		require.Len(t, got.Documents, 1)
		info := got.Documents[0]
		require.NotNil(t, info.RedirectInfo, "a moved path must carry redirect info")
		require.Equal(t, wantRedirect.Account, info.RedirectInfo.Account)
		require.Equal(t, wantRedirect.Path, info.RedirectInfo.Path)
		require.False(t, info.RedirectInfo.Republish)
	})

	t.Run("a plain deletion stays NotFound", func(t *testing.T) {
		t.Parallel()

		_, err := alice.GetDocumentInfo(ctx, &documents.GetDocumentInfoRequest{Account: space, Path: "/deleted"})
		require.Error(t, err, "a plain tombstone without a redirect must stay NotFound")
		require.Equal(t, codes.NotFound, status.Code(err))

		_, err = alice.BatchGetDocumentInfo(ctx, &documents.BatchGetDocumentInfoRequest{
			Requests: []*documents.GetDocumentInfoRequest{
				{Account: space, Path: "/deleted"},
			},
		})
		require.Error(t, err, "a plain tombstone without a redirect must stay NotFound in batch")
		require.Equal(t, codes.NotFound, status.Code(err))
	})
}

func TestPrepareChangeRedirectChainLimits(t *testing.T) {
	t.Parallel()

	ctx := context.Background()

	t.Run("follows a two-hop chain", func(t *testing.T) {
		t.Parallel()

		alice := newTestDocsAPI(t, "alice")
		space := alice.me.Account.PublicKey.String()

		target := publishRedirectTestDoc(ctx, t, alice, "main", space, "/c", "Block A")
		targetGenesis, err := cid.Decode(target.Genesis)
		require.NoError(t, err)

		createRedirectRef(ctx, t, alice, "main", space, "/b", space, "/c", true)
		createRedirectRef(ctx, t, alice, "main", space, "/a", space, "/b", true)

		prepared, err := alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
			Account:     space,
			Path:        "/a",
			BaseVersion: target.Version,
			Changes:     appendBlockChange("b", "Block B", "a"),
		})
		require.NoError(t, err)

		var unsigned blob.Change
		require.NoError(t, cbornode.DecodeInto(prepared.UnsignedChange, &unsigned))
		require.Equal(t, targetGenesis, unsigned.Genesis, "the chain must resolve to the document at its end")
	})

	t.Run("refuses a cycle instead of minting an empty document", func(t *testing.T) {
		t.Parallel()

		alice := newTestDocsAPI(t, "alice")
		space := alice.me.Account.PublicKey.String()

		publishRedirectTestDoc(ctx, t, alice, "main", space, "/a", "Block A")
		publishRedirectTestDoc(ctx, t, alice, "main", space, "/b", "Block B")
		createRedirectRef(ctx, t, alice, "main", space, "/a", space, "/b", true)
		createRedirectRef(ctx, t, alice, "main", space, "/b", space, "/a", true)

		_, err := alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
			Account: space,
			Path:    "/a",
			Changes: appendBlockChange("c", "Block C", "a"),
		})
		require.Error(t, err, "a cycle must be an error, not a silent empty document")
		require.Equal(t, codes.FailedPrecondition, status.Code(err))
		require.Contains(t, status.Convert(err).Message(), "cycle")
	})

	t.Run("refuses a chain longer than the reader limit", func(t *testing.T) {
		t.Parallel()

		alice := newTestDocsAPI(t, "alice")
		space := alice.me.Account.PublicKey.String()

		// One hop more than a reader can follow, so the daemon must not accept a takeover that
		// every client would then fail to resolve.
		const hops = maxRedirectHops + 1
		end := fmt.Sprintf("/h%d", hops)
		target := publishRedirectTestDoc(ctx, t, alice, "main", space, end, "The end")

		for i := hops - 1; i >= 0; i-- {
			createRedirectRef(ctx, t, alice, "main", space, fmt.Sprintf("/h%d", i), space, fmt.Sprintf("/h%d", i+1), true)
		}

		_, err := alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
			Account:     space,
			Path:        "/h0",
			BaseVersion: target.Version,
			Changes:     appendBlockChange("b", "Block B", "a"),
		})
		require.Error(t, err, "an over-long chain must be an error, not a silent empty document")
		require.Equal(t, codes.FailedPrecondition, status.Code(err))
		require.Contains(t, status.Convert(err).Message(), "longer than")
	})
}

// A redirect is not an authorisation. Following one on the write path replays a private document on
// a server-mode node, where every read RPC denies it, and that leaked two things to an
// unauthenticated caller: the target's existence, because "base_version is required" is only
// reported when a document really is there; and its genesis and heads, to anyone who already knew
// the version to ask with. The write path must refuse at the read instead, so neither depends on
// what else the request happens to carry.
func TestPrepareChangeRefusesPrivateRedirectTargetOnServerModeNode(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	alice := newTestDocsAPIWithConfig(t, "alice", config.Base{ServerMode: true})
	space := alice.me.Account.PublicKey.String()

	_, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        space,
		Path:           "/private",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes:        appendBlockChange("a", "Secret", ""),
	})
	require.NoError(t, err)

	// The redirect Ref is written straight to the index, the way one would arrive from a peer.
	// CreateRef reads its target, and on a server-mode node that read already refuses.
	privateState, err := alice.idx.ResolveLatest(ctx, blob.IRI("hm://"+space+"/private"))
	require.NoError(t, err)
	require.Equal(t, blob.VisibilityPrivate, privateState.Visibility)

	privateDoc, err := alice.loadDocument(ctx, alice.me.Account.Principal(), "/private", nil, false)
	require.NoError(t, err)
	hydrated, err := privateDoc.Hydrate(ctx)
	require.NoError(t, err)
	genesis, err := cid.Decode(hydrated.Genesis)
	require.NoError(t, err)

	redirect, err := blob.NewRefRedirect(
		alice.me.Account,
		time.Now().UnixMilli(),
		genesis,
		alice.me.Account.Principal(),
		"/bait",
		blob.RedirectTarget{Space: alice.me.Account.Principal(), Path: "/private", Republish: true},
		time.Now().Round(blob.ClockPrecision),
	)
	require.NoError(t, err)
	require.NoError(t, alice.idx.Put(ctx, redirect))

	// Knowing nothing: the refusal must not come from a downstream validation, which would still
	// report that something is there.
	_, err = alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
		Account: space,
		Path:    "/bait",
		Changes: appendBlockChange("b", "Block B", "a"),
	})
	require.Error(t, err, "a redirect must not read a private document on a server-mode node")
	require.Equal(t, codes.PermissionDenied, status.Code(err))

	// Knowing the version: this is the request that used to come back with the private document's
	// genesis and heads in the prepared change.
	_, err = alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
		Account:     space,
		Path:        "/bait",
		BaseVersion: hydrated.Version,
		Changes:     appendBlockChange("b", "Block B", "a"),
	})
	require.Error(t, err)
	require.Equal(t, codes.PermissionDenied, status.Code(err))
}

// PrepareChange must stamp the new change after its dependencies, even when the wall clock hasn't
// passed them yet: another device's clock can run ahead, and two edits can land in one millisecond.
func TestPrepareChangeStampsAfterDependencies(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	alice := newTestDocsAPI(t, "alice")
	space := alice.me.Account.PublicKey.String()

	doc := publishRedirectTestDoc(ctx, t, alice, "main", space, "/clock", "First")
	genesis, err := cid.Decode(doc.Genesis)
	require.NoError(t, err)

	prepared, err := alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
		Account:     space,
		Path:        "/clock",
		BaseVersion: doc.Version,
		Changes:     appendBlockChange("b", "Second", "a"),
	})
	require.NoError(t, err)

	// Stamp the parent ahead of the wall clock, within the clock's skew threshold.
	var ahead blob.Change

	require.NoError(t, cbornode.DecodeInto(prepared.UnsignedChange, &ahead))
	ahead.Ts = ahead.Ts.Add(5 * time.Second)
	aheadBytes, err := cbornode.DumpObject(&ahead)
	require.NoError(t, err)

	parent, err := signPreparedChangeBlob(aheadBytes, alice.me.Account)
	require.NoError(t, err)

	ref, err := blob.NewRef(alice.me.Account, doc.GenerationInfo.Generation, genesis, alice.me.Account.Principal(),
		"/clock", []cid.Cid{parent.CID}, time.Now().Round(blob.ClockPrecision), blob.VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, alice.idx.PutMany(ctx, []blocks.Block{parent, ref}))

	latest, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: space, Path: "/clock"})
	require.NoError(t, err)
	require.Len(t, latest.Content, 2)

	prepared, err = alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
		Account:     space,
		Path:        "/clock",
		BaseVersion: latest.Version,
		Changes:     appendBlockChange("c", "Third", "b"),
	})
	require.NoError(t, err)

	var child blob.Change

	require.NoError(t, cbornode.DecodeInto(prepared.UnsignedChange, &child))
	require.True(t, child.Ts.After(ahead.Ts), "the change must be stamped after its dependency")
}

// The case from #1074: bob republishes alice's document into his own space and then edits it. The
// generation the clients pick comes from the wall clock, not from the redirect Ref, so the takeover
// has to win on that value too, and a second edit has to keep working afterwards.
func TestPrepareChangeTakesOverCrossSpaceRepublish(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	alice := newTestDocsAPI(t, "alice")
	bob := coretest.NewTester("bob")
	require.NoError(t, alice.keys.StoreKey(ctx, "bob", bob.Account))

	aliceSpace := alice.me.Account.PublicKey.String()
	bobSpace := bob.Account.PublicKey.String()

	target := publishRedirectTestDoc(ctx, t, alice, "main", aliceSpace, "/guide", "Alice's guide")
	targetGenesis, err := cid.Decode(target.Genesis)
	require.NoError(t, err)

	// Both generations come from one clock, as one client's would, so the takeover's is strictly
	// greater. Separate wall-clock reads can land in the same millisecond and tie.
	clock := cclock.New()

	_, err = alice.CreateRef(ctx, &documents.CreateRefRequest{
		SigningKeyName: "bob",
		Account:        bobSpace,
		Path:           "/mirror",
		Generation:     clock.MustNow().UnixMilli(),
		Target: &documents.RefTarget{
			Target: &documents.RefTarget_Redirect_{
				Redirect: &documents.RefTarget_Redirect{Account: aliceSpace, Path: "/guide", Republish: true},
			},
		},
	})
	require.NoError(t, err)

	prepared, err := alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
		Account:     bobSpace,
		Path:        "/mirror",
		BaseVersion: target.Version,
		Changes:     appendBlockChange("b", "Bob's addition", "a"),
	})
	require.NoError(t, err)

	var unsigned blob.Change
	require.NoError(t, cbornode.DecodeInto(prepared.UnsignedChange, &unsigned))
	require.Equal(t, targetGenesis, unsigned.Genesis, "the change must build on alice's genesis")

	signed, err := signPreparedChangeBlob(prepared.UnsignedChange, bob.Account)
	require.NoError(t, err)

	// The generation a real client picks: a clock value, not redirectRef.Generation + 1.
	ref, err := blob.NewRef(
		bob.Account,
		clock.MustNow().UnixMilli(),
		targetGenesis,
		bob.Account.Principal(),
		"/mirror",
		[]cid.Cid{signed.CID},
		clock.MustNow(),
		blob.VisibilityDefault,
	)
	require.NoError(t, err)
	require.NoError(t, alice.idx.PutMany(ctx, []blocks.Block{signed, ref}))

	got, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: bobSpace, Path: "/mirror"})
	require.NoError(t, err)
	require.Len(t, got.Content, 2, "bob's copy must serve the edited document, no longer a redirect")

	// The redirect attribute is gone from the newest generation, so a second edit stays on the DAG.
	prepared2, err := alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
		Account:     bobSpace,
		Path:        "/mirror",
		BaseVersion: got.Version,
		Changes:     appendBlockChange("c", "And more", "b"),
	})
	require.NoError(t, err)

	var unsigned2 blob.Change
	require.NoError(t, cbornode.DecodeInto(prepared2.UnsignedChange, &unsigned2))
	require.Equal(t, targetGenesis, unsigned2.Genesis, "the second edit must stay on the same DAG")

	source, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: aliceSpace, Path: "/guide"})
	require.NoError(t, err)
	require.Equal(t, target.Version, source.Version, "alice's original must not change")
	require.Len(t, source.Content, 1, "alice's original must not change")
}

func TestPrepareChangeBlockReordering(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	// Create a document with blocks [A, B, C].
	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "/reorder-test",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "a", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "a", Type: "paragraph", Text: "A"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b", Parent: "", LeftSibling: "a"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b", Type: "paragraph", Text: "B"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "c", Parent: "", LeftSibling: "b"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "c", Type: "paragraph", Text: "C"},
			}},
		},
	})
	require.NoError(t, err)
	require.Len(t, doc.Content, 3)

	// PrepareChange to move C before A (C becomes first).
	prepared, err := alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
		Account:     alice.me.Account.PublicKey.String(),
		Path:        "/reorder-test",
		BaseVersion: doc.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "c", Parent: "", LeftSibling: ""},
			}},
		},
	})
	require.NoError(t, err)

	kp := alice.me.Account
	signedChange, err := signPreparedChangeBlob(prepared.UnsignedChange, kp)
	require.NoError(t, err)

	genesisCid, err := cid.Decode(doc.Genesis)
	require.NoError(t, err)

	ref, err := blob.NewRef(
		kp,
		doc.GenerationInfo.Generation,
		genesisCid,
		kp.Principal(),
		"/reorder-test",
		[]cid.Cid{signedChange.CID},
		time.Now().Round(blob.ClockPrecision),
		blob.VisibilityDefault,
	)
	require.NoError(t, err)

	require.NoError(t, alice.idx.PutMany(ctx, []blocks.Block{signedChange, ref}))

	got, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: alice.me.Account.PublicKey.String(),
		Path:    "/reorder-test",
	})
	require.NoError(t, err)
	require.Len(t, got.Content, 3, "must still have 3 blocks")
	require.Equal(t, "c", got.Content[0].Block.Id, "first block must be C after reorder")
	require.Equal(t, "a", got.Content[1].Block.Id, "second block must be A after reorder")
	require.Equal(t, "b", got.Content[2].Block.Id, "third block must be B after reorder")
}

// A request that re-lists a whole level starts with "first block at the start",
// which is already true. That move used to be dropped only when the change was written,
// leaving the block that follows it anchored on nothing: [f1, f2, f3] plus a new block
// after f1 read back as [new, f1, f2, f3]. Similarly, clearing a map attribute and setting
// some of the entries it already had used to store the clear only, losing the map.
func TestPrepareChangeRelistedLevelAndClearedMap(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()
	account := alice.me.Account.PublicKey.String()

	move := func(block, left string) *documents.DocumentChange {
		return &documents.DocumentChange{Op: &documents.DocumentChange_MoveBlock_{
			MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: block, Parent: "", LeftSibling: left},
		}}
	}
	replace := func(block string) *documents.DocumentChange {
		return &documents.DocumentChange{Op: &documents.DocumentChange_ReplaceBlock{
			ReplaceBlock: &documents.Block{Id: block, Type: "paragraph", Text: block},
		}}
	}
	attr := func(value string, key ...string) *documents.DocumentChange {
		return &documents.DocumentChange{Op: &documents.DocumentChange_SetAttribute_{
			SetAttribute: &documents.DocumentChange_SetAttribute{Key: key, Value: &documents.DocumentChange_SetAttribute_StringValue{StringValue: value}},
		}}
	}
	clearAttr := func(key ...string) *documents.DocumentChange {
		return &documents.DocumentChange{Op: &documents.DocumentChange_SetAttribute_{
			SetAttribute: &documents.DocumentChange_SetAttribute{Key: key, Value: &documents.DocumentChange_SetAttribute_NullValue{NullValue: &emptypb.Empty{}}},
		}}
	}

	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/relist-test",
		Changes: []*documents.DocumentChange{
			move("f1", ""), replace("f1"),
			move("f2", "f1"), replace("f2"),
			move("f3", "f2"), replace("f3"),
			attr("x", "source", "type"),
			attr("1", "source", "a"),
			attr("2", "source", "b"),
		},
	})
	require.NoError(t, err)

	prepared, err := alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
		Account:     account,
		Path:        "/relist-test",
		BaseVersion: doc.Version,
		Changes: []*documents.DocumentChange{
			move("f1", ""),
			move("new", "f1"),
			move("f2", "new"),
			move("f3", "f2"),
			replace("new"),
			clearAttr("source"),
			attr("x", "source", "type"),
			attr("1", "source", "a"),
		},
	})
	require.NoError(t, err)

	kp := alice.me.Account
	signedChange, err := signPreparedChangeBlob(prepared.UnsignedChange, kp)
	require.NoError(t, err)

	genesisCid, err := cid.Decode(doc.Genesis)
	require.NoError(t, err)

	ref, err := blob.NewRef(
		kp,
		doc.GenerationInfo.Generation,
		genesisCid,
		kp.Principal(),
		"/relist-test",
		[]cid.Cid{signedChange.CID},
		time.Now().Round(blob.ClockPrecision),
		blob.VisibilityDefault,
	)
	require.NoError(t, err)

	require.NoError(t, alice.idx.PutMany(ctx, []blocks.Block{signedChange, ref}))

	got, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: account, Path: "/relist-test"})
	require.NoError(t, err)

	order := make([]string, len(got.Content))
	for i, node := range got.Content {
		order[i] = node.Block.Id
	}

	require.Equal(t, []string{"f1", "new", "f2", "f3"}, order)
	require.Equal(t, map[string]any{"type": "x", "a": "1"}, got.Metadata.AsMap()["source"])

	// Only what changed is stored: one move, one block, and the entry that is gone.
	stored := &blob.Change{}
	require.NoError(t, cbornode.DecodeInto(signedChange.RawData(), stored))
	require.Equal(t, 3, stored.Body.OpCount, "stored ops: %v", stored.Body.Ops)
}

// Requests whose moves depend on each other: a parent written after the first move of the request,
// and a parent and its child trading places. The latter made older daemons spin forever.
func TestPrepareChangeParentsAndChildrenInOneRequest(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()
	account := alice.me.Account.PublicKey.String()
	kp := alice.me.Account

	const path = "/parents-test"

	move := func(block, parent, left string) *documents.DocumentChange {
		return &documents.DocumentChange{Op: &documents.DocumentChange_MoveBlock_{
			MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: block, Parent: parent, LeftSibling: left},
		}}
	}
	replace := func(block string) *documents.DocumentChange {
		return &documents.DocumentChange{Op: &documents.DocumentChange_ReplaceBlock{
			ReplaceBlock: &documents.Block{Id: block, Type: "paragraph", Text: block},
		}}
	}

	var outline func(nodes []*documents.BlockNode) string

	outline = func(nodes []*documents.BlockNode) string {
		parts := make([]string, len(nodes))
		for i, n := range nodes {
			parts[i] = n.Block.Id
			if sub := outline(n.Children); sub != "" {
				parts[i] += "(" + sub + ")"
			}
		}

		return strings.Join(parts, " ")
	}

	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           path,
		Changes: []*documents.DocumentChange{
			move("a", "", ""), replace("a"),
			move("b", "", "a"), replace("b"),
		},
	})
	require.NoError(t, err)

	genesisCid, err := cid.Decode(doc.Genesis)
	require.NoError(t, err)

	version := doc.Version

	// prepare fails the test if the daemon doesn't answer, instead of hanging the whole suite.
	prepare := func(changes ...*documents.DocumentChange) (*documents.PrepareChangeResponse, error) {
		type result struct {
			resp *documents.PrepareChangeResponse
			err  error
		}

		done := make(chan result, 1)

		go func() {
			resp, err := alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
				Account:     account,
				Path:        path,
				BaseVersion: version,
				Changes:     changes,
			})
			done <- result{resp, err}
		}()

		select {
		case r := <-done:
			return r.resp, r.err
		case <-time.After(20 * time.Second):
			t.Fatal("PrepareChange is still running after 20s")
			return nil, nil
		}
	}

	// submit signs and stores the prepared change, and returns the document read back with what was stored.
	submit := func(prepared *documents.PrepareChangeResponse) (*documents.Document, *blob.Change) {
		signedChange, err := signPreparedChangeBlob(prepared.UnsignedChange, kp)
		require.NoError(t, err)

		ref, err := blob.NewRef(
			kp,
			doc.GenerationInfo.Generation,
			genesisCid,
			kp.Principal(),
			path,
			[]cid.Cid{signedChange.CID},
			time.Now().Round(blob.ClockPrecision),
			blob.VisibilityDefault,
		)
		require.NoError(t, err)
		require.NoError(t, alice.idx.PutMany(ctx, []blocks.Block{signedChange, ref}))

		got, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: account, Path: path})
		require.NoError(t, err)

		version = got.Version

		stored := &blob.Change{}
		require.NoError(t, cbornode.DecodeInto(signedChange.RawData(), stored))

		return got, stored
	}

	// P and c are written after the first move of the request, and P gets its child before its own position.
	prepared, err := prepare(
		replace("x1"),
		move("x1", "a", ""),
		replace("P"),
		replace("c"),
		move("c", "P", ""),
		move("P", "", "b"),
	)
	require.NoError(t, err)

	got, stored := submit(prepared)
	require.Equal(t, "a(x1) b P(c)", outline(got.Content))
	require.Empty(t, got.DetachedBlocks)
	require.Equal(t, 6, stored.Body.OpCount, "stored ops: %v", stored.Body.Ops)

	// P(c) becomes c(P), the child moved first.
	prepared, err = prepare(
		move("c", "", "b"),
		move("P", "c", ""),
	)
	require.NoError(t, err)

	got, stored = submit(prepared)
	require.Equal(t, "a(x1) b c(P)", outline(got.Content))
	require.Empty(t, got.DetachedBlocks)
	require.Equal(t, 2, stored.Body.OpCount, "stored ops: %v", stored.Body.Ops)

	// The parent moved first would have to go under its own child: the request is refused.
	_, err = prepare(
		move("c", "P", ""),
		move("P", "", "b"),
	)
	require.ErrorContains(t, err, "cycle detected")

	// Nothing was stored, and the document still takes changes.
	prepared, err = prepare(move("new", "P", ""), replace("new"))
	require.NoError(t, err)

	got, stored = submit(prepared)
	require.Equal(t, "a(x1) b c(P(new))", outline(got.Content))
	require.Equal(t, 2, stored.Body.OpCount, "stored ops: %v", stored.Body.Ops)
}

func TestPrepareChangeMetadataUpdate(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	// Create a document with title "Original".
	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "/metadata-test",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Original"},
			}},
		},
	})
	require.NoError(t, err)
	require.Equal(t, "Original", doc.Metadata.Fields["title"].GetStringValue())

	// PrepareChange to update title to "Updated".
	prepared, err := alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
		Account:     alice.me.Account.PublicKey.String(),
		Path:        "/metadata-test",
		BaseVersion: doc.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Updated"},
			}},
		},
	})
	require.NoError(t, err)

	kp := alice.me.Account
	signedChange, err := signPreparedChangeBlob(prepared.UnsignedChange, kp)
	require.NoError(t, err)

	genesisCid, err := cid.Decode(doc.Genesis)
	require.NoError(t, err)

	ref, err := blob.NewRef(
		kp,
		doc.GenerationInfo.Generation,
		genesisCid,
		kp.Principal(),
		"/metadata-test",
		[]cid.Cid{signedChange.CID},
		time.Now().Round(blob.ClockPrecision),
		blob.VisibilityDefault,
	)
	require.NoError(t, err)

	require.NoError(t, alice.idx.PutMany(ctx, []blocks.Block{signedChange, ref}))

	got, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{
		Account: alice.me.Account.PublicKey.String(),
		Path:    "/metadata-test",
	})
	require.NoError(t, err)
	require.Equal(t, "Updated", got.Metadata.Fields["title"].GetStringValue(), "title must be updated")
}

// signPreparedChangeBlob simulates client-side signing of unsigned CBOR from PrepareChange.
// It decodes the unsigned bytes, fills in the signer and signature, and re-encodes.
func signPreparedChangeBlob(unsignedBytes []byte, kp *core.KeyPair) (blob.Encoded[*blob.Change], error) {
	var change blob.Change
	if err := cbornode.DecodeInto(unsignedBytes, &change); err != nil {
		return blob.Encoded[*blob.Change]{}, fmt.Errorf("decoding unsigned change: %w", err)
	}

	// Fill in the signer (NopSigner leaves it nil).
	change.Signer = kp.Principal()

	// Sign the change (sets sig to zeros, encodes, signs, fills sig).
	if err := blob.Sign(kp, &change, &change.Sig); err != nil {
		return blob.Encoded[*blob.Change]{}, fmt.Errorf("signing change: %w", err)
	}

	// Re-encode to get final CBOR bytes + CID.
	data, err := cbornode.DumpObject(&change)
	if err != nil {
		return blob.Encoded[*blob.Change]{}, fmt.Errorf("encoding signed change: %w", err)
	}

	blk := ipfs.NewBlock(uint64(multicodec.DagCbor), data)

	return blob.Encoded[*blob.Change]{
		CID:     blk.Cid(),
		Data:    blk.RawData(),
		Decoded: &change,
	}, nil
}

func TestListDirectoryDerivesIsCollection(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()
	aliceSpace := alice.me.Account.PublicKey.String()

	queryAttrs := func(space, path, mode string) *structpb.Struct {
		return must.Do2(structpb.NewStruct(map[string]any{
			"style": "Table",
			"query": map[string]any{
				"includes": []any{
					map[string]any{"space": space, "path": path, "mode": mode},
				},
			},
		}))
	}

	// A Collection with one top-level self-query block. Nothing in its metadata says so — shape is the only thing that
	// makes a document a collection, which is why the indexer has to derive it.
	notes, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Path:           "/notes",
		Account:        aliceSpace,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "name", Value: "Notes"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "q1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id: "q1", Type: "Query",
					Attributes: queryAttrs(aliceSpace, "/notes", "Children"),
				},
			}},
		},
	})
	require.NoError(t, err)

	// Same shape, but the query points somewhere else: it lists another
	// document's children, so it is not this document's collection.
	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Path:           "/elsewhere-query",
		Account:        aliceSpace,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "q1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{
					Id: "q1", Type: "Query",
					Attributes: queryAttrs(aliceSpace, "/notes", "Children"),
				},
			}},
		},
	})
	require.NoError(t, err)

	// An ordinary prose document.
	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Path:           "/prose",
		Account:        aliceSpace,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "p1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "p1", Type: "Paragraph", Text: "just prose"},
			}},
		},
	})
	require.NoError(t, err)

	// A document carrying an authored Collection claim but without the Collection shape.
	// Authored metadata must not override structural derivation.
	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Path:           "/flagged",
		Account:        aliceSpace,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "collectionClaim", Value: "true"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "p1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "p1", Type: "Paragraph", Text: "flagged but shapeless"},
			}},
		},
	})
	require.NoError(t, err)

	list, err := alice.ListDirectory(ctx, &documents.ListDirectoryRequest{
		Account:       aliceSpace,
		DirectoryPath: "",
		Recursive:     true,
	})
	require.NoError(t, err)

	byPath := map[string]*documents.DocumentInfo{}
	for _, d := range list.Documents {
		byPath[d.Path] = d
	}

	// The derived value must ride the typed field only, never the user-authored
	// metadata map.
	isCollection := func(path string) bool {
		d := byPath[path]
		require.NotNil(t, d, "expected %s in the listing", path)
		require.NotNil(t, d.Metadata)
		require.NotContains(t, d.Metadata.Fields, "isCollection",
			"derived value must not pollute the metadata map")
		require.NotNil(t, d.IsCollection, "derivation must have run for %s", path)
		return *d.IsCollection
	}

	require.True(t, isCollection("/notes"),
		"one top-level self-query block makes the document a Collection")
	require.False(t, isCollection("/elsewhere-query"),
		"a query listing another document's children is not this document's collection")
	require.False(t, isCollection("/prose"))
	require.False(t, isCollection("/flagged"),
		`authored metadata must not make a shapeless document a Collection`)

	// Adding a second top-level block stops it being a collection, and the
	// derived value must be overwritten rather than left stale.
	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Path:           "/notes",
		Account:        aliceSpace,
		BaseVersion:    notes.Version,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "p1", Parent: "", LeftSibling: "q1"},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "p1", Type: "Paragraph", Text: "now with prose"},
			}},
		},
	})
	require.NoError(t, err)

	list, err = alice.ListDirectory(ctx, &documents.ListDirectoryRequest{
		Account:       aliceSpace,
		DirectoryPath: "",
		Recursive:     true,
	})
	require.NoError(t, err)
	for _, d := range list.Documents {
		byPath[d.Path] = d
	}

	require.False(t, isCollection("/notes"),
		"a stale collection flag must not outlive the shape that produced it")
}

func TestListingRepublishedDocumentPresentsTargetDisplayFields(t *testing.T) {
	t.Parallel()

	// A republish Ref has no content of its own. Before this test, every listing returned its
	// bare row — empty metadata, no authors, zero timestamps — so the web and desktop file
	// browsers showed the path segment and collection views showed "Untitled" for a republished
	// document (ht26.hyper.media/pro, 2026-09-15).
	alice := newTestDocsAPI(t, "alice")
	ctx := t.Context()
	account := alice.me.Account.PublicKey.String()

	original, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/2026/paper",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "name", Value: "Link-Traced Amplification"},
			}},
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "b1", Type: "paragraph", Text: "Abstract."},
			}},
		},
	})
	require.NoError(t, err)

	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/pro",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "name", Value: "Proceedings"},
			}},
		},
	})
	require.NoError(t, err)

	republish := func(path, targetPath string) {
		t.Helper()
		_, err := alice.CreateRef(ctx, &documents.CreateRefRequest{
			SigningKeyName: "main",
			Account:        account,
			Path:           path,
			Target: &documents.RefTarget{
				Target: &documents.RefTarget_Redirect_{
					Redirect: &documents.RefTarget_Redirect{Account: account, Path: targetPath, Republish: true},
				},
			},
		})
		require.NoError(t, err)
	}
	republish("/pro/paper", original.Path)
	// A republish of the republish must still show the document that has content.
	republish("/pro/paper-again", "/pro/paper")

	// A private document republished into a public listing must not leak its fields.
	_, err = alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        account,
		Path:           "/secret",
		Visibility:     documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE,
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "name", Value: "Secret Document"},
			}},
		},
	})
	require.NoError(t, err)
	republish("/pro/leak", "/secret")

	list, err := alice.ListDirectory(ctx, &documents.ListDirectoryRequest{Account: account, DirectoryPath: "/pro"})
	require.NoError(t, err)
	byPath := map[string]*documents.DocumentInfo{}
	for _, d := range list.Documents {
		byPath[d.Path] = d
	}
	// ListDirectory includes the directory document itself.
	require.Len(t, byPath, 4, "the directory and all three republishes must be listed: %v", list.Documents)
	require.Equal(t, "Proceedings", byPath["/pro"].Metadata.GetFields()["name"].GetStringValue())

	for _, path := range []string{"/pro/paper", "/pro/paper-again"} {
		got := byPath[path]
		require.True(t, got.RedirectInfo.GetRepublish(), "%s must still be reported as a republish", path)
		require.Equal(t, "Link-Traced Amplification", got.Metadata.GetFields()["name"].GetStringValue(), "%s must present the target's name", path)
		require.Equal(t, original.Authors, got.Authors, "%s must present the target's authors", path)
		require.Equal(t, original.CreateTime.AsTime(), got.CreateTime.AsTime(), "%s must present the target's create time", path)
		// Identity stays the redirect's own: pinning the target's version onto this address made
		// republished pages resolve as not-found (#1120).
		require.Equal(t, "", got.Version, "%s must not carry the target's version", path)
		require.Equal(t, account, got.Account)
	}

	leak := byPath["/pro/leak"]
	require.True(t, leak.RedirectInfo.GetRepublish())
	require.Empty(t, leak.Metadata.GetFields(), "a private target's metadata must not leak through the listing")
	require.Empty(t, leak.Authors)

	// Single-item lookups agree with the listing.
	info, err := alice.GetDocumentInfo(ctx, &documents.GetDocumentInfoRequest{Account: account, Path: "/pro/paper"})
	require.NoError(t, err)
	testutil.StructsEqual(byPath["/pro/paper"], info).Compare(t, "GetDocumentInfo must match the listed republish")

	// Documents with content are untouched.
	root, err := alice.ListDirectory(ctx, &documents.ListDirectoryRequest{Account: account, DirectoryPath: "/2026"})
	require.NoError(t, err)
	require.Len(t, root.Documents, 1)
	require.Nil(t, root.Documents[0].RedirectInfo)
	require.Equal(t, "Link-Traced Amplification", root.Documents[0].Metadata.GetFields()["name"].GetStringValue())
}

// TestHomeGenesisBootstrap pins the two sides of the home-document genesis contract:
//
//   - The daemon's own bootstrap (ensureProfileGenesis) creates the deterministic empty genesis
//     the SDK also produces (same bytes; see backend/blob/home_genesis_test.go), so a home
//     created on desktop and one created through the SDK are the same document.
//   - When a client already published the home with that genesis under the SDK's sha256
//     address, the daemon's bootstrap (generation 0, ts 0) must not replace it: the home keeps
//     the client's genesis and its content history.
func TestHomeGenesisBootstrap(t *testing.T) {
	t.Parallel()

	t.Run("daemon bootstrap equals the SDK home genesis bytes", func(t *testing.T) {
		alice := newTestDocsAPI(t, "alice")
		ctx := context.Background()
		kp := alice.me.Account

		want, err := blob.NewChange(kp, cid.Undef, nil, 0, blob.ChangeBody{}, blob.ZeroUnixTime())
		require.NoError(t, err)

		home, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        kp.Principal().String(),
			Path:           "",
			Changes: []*documents.DocumentChange{{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "name", Value: "Alice"}}}},
		})
		require.NoError(t, err)
		require.Equal(t, want.CID.String(), home.Genesis, "the home genesis must be the deterministic empty change")
	})

	t.Run("a client-published home survives the daemon bootstrap", func(t *testing.T) {
		alice := newTestDocsAPI(t, "alice")
		ctx := context.Background()
		kp := alice.me.Account
		space := kp.Principal()

		// The SDK publishes the same bytes under a sha256 address.
		genesis, err := blob.NewChange(kp, cid.Undef, nil, 0, blob.ChangeBody{}, blob.ZeroUnixTime())
		require.NoError(t, err)
		sha, err := multihash.Sum(genesis.Data, multihash.SHA2_256, -1)
		require.NoError(t, err)
		sdkGenesisCID := cid.NewCidV1(uint64(multicodec.DagCbor), sha)
		sdkGenesis, err := blocks.NewBlockWithCid(genesis.Data, sdkGenesisCID)
		require.NoError(t, err)
		require.NotEqual(t, genesis.CID.String(), sdkGenesisCID.String(), "precondition: daemon and SDK address the same bytes differently")

		// A client-signed home Ref at generation 1, as the SDK's publishDocument writes.
		ref, err := blob.NewRef(kp, 1, sdkGenesisCID, space, "", []cid.Cid{sdkGenesisCID}, time.Now().UTC().Round(blob.ClockPrecision), blob.VisibilityDefault)
		require.NoError(t, err)
		require.NoError(t, alice.idx.PutMany(ctx, []blocks.Block{sdkGenesis, ref}))

		before, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: space.String(), Path: ""})
		require.NoError(t, err)
		require.Equal(t, sdkGenesisCID.String(), before.Genesis)

		// Editing the home through the daemon triggers ensureProfileGenesis (generation 0).
		after, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        space.String(),
			Path:           "",
			BaseVersion:    before.Version,
			Changes: []*documents.DocumentChange{{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "name", Value: "Alice, edited on the daemon"}}}},
		})
		require.NoError(t, err)
		require.Equal(t, sdkGenesisCID.String(), after.Genesis, "the daemon's bootstrap must not replace a client-published home")
		require.Equal(t, "Alice, edited on the daemon", after.Metadata.Fields["name"].GetStringValue())

		got, err := alice.GetDocument(ctx, &documents.GetDocumentRequest{Account: space.String(), Path: ""})
		require.NoError(t, err)
		require.Equal(t, sdkGenesisCID.String(), got.Genesis)
	})
}

// Applying the same changes twice must not produce any ops the second time,
// regardless of the types of the values involved. The document is loaded from
// the blob store here, so the committed state went through the CBOR round trip.
func TestPrepareChangeIdenticalChangesAreNoOp(t *testing.T) {
	t.Parallel()

	alice := newTestDocsAPI(t, "alice")
	ctx := context.Background()

	setAttr := func(value any, key ...string) *documents.DocumentChange {
		attr := &documents.DocumentChange_SetAttribute{Key: key}
		switch v := value.(type) {
		case string:
			attr.Value = &documents.DocumentChange_SetAttribute_StringValue{StringValue: v}
		case int:
			attr.Value = &documents.DocumentChange_SetAttribute_IntValue{IntValue: int64(v)}
		case bool:
			attr.Value = &documents.DocumentChange_SetAttribute_BoolValue{BoolValue: v}
		case nil:
			attr.Value = &documents.DocumentChange_SetAttribute_NullValue{NullValue: &emptypb.Empty{}}
		default:
			t.Fatalf("unsupported value type %T", value)
		}

		return &documents.DocumentChange{Op: &documents.DocumentChange_SetAttribute_{SetAttribute: attr}}
	}

	changes := []*documents.DocumentChange{
		{Op: &documents.DocumentChange_SetMetadata_{
			SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "No-op Test"},
		}},
		setAttr(5, "priority"),
		setAttr(true, "showOutline"),
		setAttr(false, "showActivity"),
		setAttr(nil, "cover"),
		setAttr(3, "theme", "header", "size"),
		setAttr("fancy", "theme", "header", "layout"),
		{Op: &documents.DocumentChange_MoveBlock_{
			MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "a", Parent: "", LeftSibling: ""},
		}},
		{Op: &documents.DocumentChange_ReplaceBlock{
			ReplaceBlock: &documents.Block{
				Id:   "a",
				Type: "Image",
				Link: "https://example.com/image.png",
				Attributes: must.Do2(structpb.NewStruct(map[string]any{
					"width": 300,
					"ratio": 1.5,
				})),
			},
		}},
		{Op: &documents.DocumentChange_MoveBlock_{
			MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b", Parent: "", LeftSibling: "a"},
		}},
		{Op: &documents.DocumentChange_ReplaceBlock{
			ReplaceBlock: &documents.Block{
				Id:   "b",
				Type: "Query",
				Text: "Hello",
				Attributes: must.Do2(structpb.NewStruct(map[string]any{
					"query": map[string]any{"limit": 10, "includes": []any{map[string]any{"depth": 2}}},
				})),
				Annotations: []*documents.Annotation{{
					Type:       "Bold",
					Starts:     []int32{0},
					Ends:       []int32{5},
					Attributes: must.Do2(structpb.NewStruct(map[string]any{"weight": 700})),
				}},
			},
		}},
	}

	doc, err := alice.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        alice.me.Account.PublicKey.String(),
		Path:           "/noop-test",
		Changes:        changes,
	})
	require.NoError(t, err)

	prepare := func(changes []*documents.DocumentChange) blob.Change {
		prepared, err := alice.PrepareChange(ctx, &documents.PrepareChangeRequest{
			Account:     alice.me.Account.PublicKey.String(),
			Path:        "/noop-test",
			BaseVersion: doc.Version,
			Changes:     changes,
		})
		require.NoError(t, err)

		var change blob.Change

		require.NoError(t, cbornode.DecodeInto(prepared.UnsignedChange, &change))
		return change
	}

	change := prepare(changes)
	require.Empty(t, change.Body.Ops, "re-applying identical changes must not produce ops")
	require.Equal(t, 0, change.Body.OpCount)

	// Writing back the blocks exactly as the API returned them must be a no-op too.
	var readBack []*documents.DocumentChange

	for _, node := range doc.Content {
		readBack = append(readBack, &documents.DocumentChange{
			Op: &documents.DocumentChange_ReplaceBlock{ReplaceBlock: node.Block},
		})
	}

	require.Len(t, readBack, 2)
	change = prepare(readBack)
	require.Empty(t, change.Body.Ops, "writing back blocks as read must not produce ops")

	// Sanity check: a real change is still detected.
	changed := proto.Clone(doc.Content[0].Block).(*documents.Block)
	changed.Attributes.Fields["width"] = structpb.NewNumberValue(301)
	change = prepare([]*documents.DocumentChange{
		{Op: &documents.DocumentChange_ReplaceBlock{ReplaceBlock: changed}},
		setAttr(6, "priority"),
	})
	require.Len(t, change.Body.Ops, 2)
	require.Equal(t, 2, change.Body.OpCount)
}
