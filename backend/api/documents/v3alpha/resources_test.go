package documents

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"seed/backend/api/apitest"
	"seed/backend/blob"
	"seed/backend/core"
	"seed/backend/core/coretest"
	documents "seed/backend/genproto/documents/v3alpha"
	"seed/backend/util/must"
	"testing"
	"time"

	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestGetResource(t *testing.T) {
	t.Parallel()

	t.Run("InvalidIRI", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "alice")

		_, err := srv.GetResource(context.Background(), &documents.GetResourceRequest{
			Iri: "not-a-valid-iri\n",
		})

		require.Error(t, err)
		st := status.Convert(err)
		require.Equal(t, codes.InvalidArgument, st.Code())
		require.Contains(t, st.Message(), "failed to parse IRI")
	})

	t.Run("UnsupportedScheme", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "bob")

		_, err := srv.GetResource(context.Background(), &documents.GetResourceRequest{
			Iri: "ftp://example.com/test",
		})

		require.Error(t, err)
		st := status.Convert(err)
		require.Equal(t, codes.InvalidArgument, st.Code())
		require.Contains(t, st.Message(), "only [hm http https] schemes are supported")
	})

	t.Run("GetDocumentViaSiteConfig", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "carol")
		ctx := t.Context()
		account := srv.me.Account.Principal().String()

		_, err := srv.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        account,
			Path:           "/test",
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Site URL Test"},
				}},
			},
		})
		require.NoError(t, err)

		// A local site whose config names the account. Any other path, including
		// the config of a site with no registered account, is answered with 404.
		site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/hm/api/config" {
				http.NotFound(w, r)
				return
			}

			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"peerId":"12D3KooWQj83ZdXN7WzdT6Th5uN7ggdYMTCh14uASZzfG4U3VwGa","addrs":[],"registeredAccountUid":%q}`, account)
		}))
		t.Cleanup(site.Close)

		resp, err := srv.GetResource(ctx, &documents.GetResourceRequest{Iri: site.URL + "/test"})
		require.NoError(t, err)
		require.NotNil(t, resp.GetDocument())
		require.Equal(t, account, resp.GetDocument().Account, "the site's registered account owns the document")
		require.Equal(t, "/test", resp.GetDocument().Path)
		require.Equal(t, "Site URL Test", resp.GetDocument().Metadata.Fields["title"].GetStringValue())

		// A site without a Seed config can't be resolved.
		missing := httptest.NewServer(http.NotFoundHandler())
		t.Cleanup(missing.Close)

		_, err = srv.GetResource(ctx, &documents.GetResourceRequest{Iri: missing.URL + "/test"})
		require.Equal(t, codes.NotFound, status.Code(err))
		require.Contains(t, status.Convert(err).Message(), "failed to resolve site config")
	})

	t.Run("InvalidAccount", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "alice")

		_, err := srv.GetResource(context.Background(), &documents.GetResourceRequest{
			Iri: "hm://invalid-account/test",
		})

		require.Error(t, err)
		st := status.Convert(err)
		require.Equal(t, codes.InvalidArgument, st.Code())
		require.Contains(t, st.Message(), "failed to parse account")
	})

	t.Run("InvalidVersion", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "bob")

		_, err := srv.GetResource(context.Background(), &documents.GetResourceRequest{
			Iri: fmt.Sprintf("hm://%s/test?v=invalid-version", srv.me.Account.Principal()),
		})

		require.Error(t, err)
		st := status.Convert(err)
		require.Equal(t, codes.InvalidArgument, st.Code())
		require.Contains(t, st.Message(), "failed to parse version")
	})

	t.Run("GetDocument", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "carol")
		ctx := context.Background()

		_, err := srv.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        srv.me.Account.PublicKey.String(),
			Path:           "/test",
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{
						Key:   "title",
						Value: "Test Document",
					},
				}},
			},
		})
		require.NoError(t, err)

		iri := fmt.Sprintf("hm://%s/test", srv.me.Account.Principal())
		resp, err := srv.GetResource(ctx, &documents.GetResourceRequest{
			Iri: iri,
		})

		require.NoError(t, err)
		require.NotNil(t, resp.GetDocument())
		require.Equal(t, "/test", resp.GetDocument().Path)
		require.Equal(t, "Test Document", resp.GetDocument().Metadata.Fields["title"].GetStringValue())
	})

	t.Run("GetDocumentWithTSIDLookingPath", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "carol")
		ctx := context.Background()

		// Regression: "user-story-maps" multibase-decodes (base64url, 'u' prefix) to exactly
		// 10 bytes, so it used to be mistaken for a comment TSID and GetResource failed with
		// "blob type 'Change' is not supported" when a version was pinned.
		// The second path is a real base58btc TSID string used as a document path.
		paths := []string{
			"/user-story-maps",
			"/" + string(blob.NewTSIDWithHash(time.UnixMilli(1793298326812), [4]byte{1, 2, 3, 4})),
		}

		for _, path := range paths {
			doc, err := srv.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
				SigningKeyName: "main",
				Account:        srv.me.Account.PublicKey.String(),
				Path:           path,
				Changes: []*documents.DocumentChange{
					{Op: &documents.DocumentChange_SetMetadata_{
						SetMetadata: &documents.DocumentChange_SetMetadata{
							Key:   "title",
							Value: "TSID-looking path",
						},
					}},
				},
			})
			require.NoError(t, err, path)

			base := fmt.Sprintf("hm://%s%s", srv.me.Account.Principal(), path)
			for _, iri := range []string{base, base + "?v=" + doc.Version} {
				resp, err := srv.GetResource(ctx, &documents.GetResourceRequest{Iri: iri})
				require.NoError(t, err, iri)
				require.NotNil(t, resp.GetDocument(), iri)
				require.Equal(t, path, resp.GetDocument().Path, iri)
				require.Equal(t, doc.Version, resp.GetDocument().Version, iri)
			}
		}
	})

	t.Run("GetDocumentViaWebURLWithHmPath", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "alice")
		ctx := context.Background()

		_, err := srv.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        srv.me.Account.PublicKey.String(),
			Path:           "/test",
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{
						Key:   "title",
						Value: "Web URL Test",
					},
				}},
			},
		})
		require.NoError(t, err)

		// Use a web URL with /hm/<account-id>/path format.
		iri := fmt.Sprintf("https://example.com/hm/%s/test", srv.me.Account.Principal())
		resp, err := srv.GetResource(ctx, &documents.GetResourceRequest{
			Iri: iri,
		})

		require.NoError(t, err)
		require.NotNil(t, resp.GetDocument())
		require.Equal(t, "/test", resp.GetDocument().Path)
		require.Equal(t, "Web URL Test", resp.GetDocument().Metadata.Fields["title"].GetStringValue())
	})

	t.Run("GetDocumentWithVersion", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "david")
		ctx := context.Background()

		doc1, err := srv.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        srv.me.Account.PublicKey.String(),
			Path:           "/test",
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{
						Key:   "title",
						Value: "Version 1",
					},
				}},
			},
		})
		require.NoError(t, err)

		_, err = srv.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        srv.me.Account.PublicKey.String(),
			Path:           "/test",
			BaseVersion:    doc1.Version,
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{
						Key:   "title",
						Value: "Version 2",
					},
				}},
			},
		})
		require.NoError(t, err)

		iri := fmt.Sprintf("hm://%s/test?v=%s", srv.me.Account.Principal(), doc1.Version)
		resp, err := srv.GetResource(ctx, &documents.GetResourceRequest{
			Iri: iri,
		})

		require.NoError(t, err)
		require.NotNil(t, resp.GetDocument())
		require.Equal(t, "Version 1", resp.GetDocument().Metadata.Fields["title"].GetStringValue())
	})

	t.Run("GetDocumentWithLatestVersion", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "alice")
		ctx := context.Background()

		doc1, err := srv.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        srv.me.Account.PublicKey.String(),
			Path:           "/test",
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{
						Key:   "title",
						Value: "Version 1",
					},
				}},
			},
		})
		require.NoError(t, err)

		_, err = srv.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        srv.me.Account.PublicKey.String(),
			Path:           "/test",
			BaseVersion:    doc1.Version,
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{
						Key:   "title",
						Value: "Version 2",
					},
				}},
			},
		})
		require.NoError(t, err)

		iri := fmt.Sprintf("hm://%s/test?v=%s&l=true", srv.me.Account.Principal(), doc1.Version)
		resp, err := srv.GetResource(ctx, &documents.GetResourceRequest{
			Iri: iri,
		})

		require.NoError(t, err)
		require.NotNil(t, resp.GetDocument())
		require.Equal(t, "Version 2", resp.GetDocument().Metadata.Fields["title"].GetStringValue())
	})

	t.Run("GetComment", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "bob")
		ctx := context.Background()

		doc, err := srv.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        srv.me.Account.PublicKey.String(),
			Path:           "/test",
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{
						Key:   "title",
						Value: "Test Document",
					},
				}},
			},
		})
		require.NoError(t, err)

		commentBody := []blob.CommentBlock{
			{
				Block: blob.Block{
					Type: "paragraph",
					Text: "This is a test comment",
				},
			},
		}

		comment := mustCreateComment(ctx, t, srv.idx, &srv.me, "", srv.me.Account.Principal(), "/test", must.Do2(blob.Version(doc.Version).Parse()), cid.Undef, cid.Undef, commentBody, time.Now())
		tsid := blob.NewTSID(comment.Decoded.BlobTime(), comment.Data)

		iri := fmt.Sprintf("hm://%s/%s", srv.me.Account.Principal(), tsid)
		resp, err := srv.GetResource(ctx, &documents.GetResourceRequest{
			Iri: iri,
		})

		require.NoError(t, err)
		require.NotNil(t, resp.GetComment())
		require.Equal(t, "/test", resp.GetComment().TargetPath)
		require.Equal(t, srv.me.Account.Principal().String(), resp.GetComment().TargetAccount)
	})

	t.Run("GetContact", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "carol")
		ctx := context.Background()

		other := coretest.NewTester("alice-2")
		contact := mustCreateContact(ctx, t, srv.idx, &srv.me, "", other.Account.Principal(), "Test User", time.Now())
		tsid := blob.NewTSID(contact.Decoded.BlobTime(), contact.Data)

		iri := fmt.Sprintf("hm://%s/%s", srv.me.Account.Principal(), tsid)
		resp, err := srv.GetResource(ctx, &documents.GetResourceRequest{
			Iri: iri,
		})

		require.NoError(t, err)
		require.NotNil(t, resp.GetContact())
		require.Equal(t, "Test User", resp.GetContact().Name)
		require.Equal(t, other.Account.Principal().String(), resp.GetContact().Subject)
		require.Equal(t, srv.me.Account.Principal().String(), resp.GetContact().Account)
		require.Equal(t, srv.me.Account.Principal().String(), resp.GetContact().Signer)
	})

	t.Run("GetCommentWithSpecificVersion", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "david")
		ctx := context.Background()

		doc, err := srv.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        srv.me.Account.PublicKey.String(),
			Path:           "/test",
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{
						Key:   "title",
						Value: "Test Document",
					},
				}},
			},
		})
		require.NoError(t, err)

		commentBody := []blob.CommentBlock{
			{
				Block: blob.Block{
					Type: "paragraph",
					Text: "This is a test comment",
				},
			},
		}

		comment := mustCreateComment(ctx, t, srv.idx, &srv.me, "", srv.me.Account.Principal(), "/test", must.Do2(blob.Version(doc.Version).Parse()), cid.Undef, cid.Undef, commentBody, time.Now())

		tsid := blob.NewTSID(comment.Decoded.BlobTime(), comment.Data)
		iri := fmt.Sprintf("hm://%s/%s?v=%s", srv.me.Account.Principal(), tsid, comment.CID)
		resp, err := srv.GetResource(ctx, &documents.GetResourceRequest{
			Iri: iri,
		})

		require.NoError(t, err)
		require.NotNil(t, resp.GetComment())
		require.Equal(t, "/test", resp.GetComment().TargetPath)
	})

	t.Run("GetEditedCommentWithSpecificVersion", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "alice")
		ctx := context.Background()

		doc, err := srv.PublishDocumentChangeForTest(ctx, &apitest.DocumentChangeRequest{
			SigningKeyName: "main",
			Account:        srv.me.Account.PublicKey.String(),
			Path:           "/test",
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_SetMetadata_{
					SetMetadata: &documents.DocumentChange_SetMetadata{
						Key:   "title",
						Value: "Test Document",
					},
				}},
			},
		})
		require.NoError(t, err)

		originalBody := []blob.CommentBlock{
			{
				Block: blob.Block{
					Type: "paragraph",
					Text: "This is the original comment",
				},
			},
		}

		comment := mustCreateComment(ctx, t, srv.idx, &srv.me, "", srv.me.Account.Principal(), "/test", must.Do2(blob.Version(doc.Version).Parse()), cid.Undef, cid.Undef, originalBody, time.Now())
		tsid := blob.NewTSID(comment.Decoded.BlobTime(), comment.Data)

		editedBody := []blob.CommentBlock{
			{
				Block: blob.Block{
					Type: "paragraph",
					Text: "This is the edited comment",
				},
			},
		}

		edited := mustCreateComment(ctx, t, srv.idx, &srv.me, tsid, srv.me.Account.Principal(), "/test", must.Do2(blob.Version(doc.Version).Parse()), cid.Undef, cid.Undef, editedBody, comment.Decoded.BlobTime().Add(time.Second))

		// Pinning the edited version must resolve to the same record, with the
		// edited text and the edit blob's CID as its version.
		iri := fmt.Sprintf("hm://%s/%s?v=%s", srv.me.Account.Principal(), tsid, edited.CID)
		resp, err := srv.GetResource(ctx, &documents.GetResourceRequest{
			Iri: iri,
		})

		require.NoError(t, err)
		require.NotNil(t, resp.GetComment())
		require.Equal(t, blob.RecordID{Authority: srv.me.Account.Principal(), TSID: tsid}.String(), resp.GetComment().Id)
		require.Equal(t, edited.CID.String(), resp.GetComment().Version)
		require.Len(t, resp.GetComment().Content, 1)
		require.Equal(t, "This is the edited comment", resp.GetComment().Content[0].Block.Text)

		// Pinning the original version must still resolve and return the original text.
		originalIRI := fmt.Sprintf("hm://%s/%s?v=%s", srv.me.Account.Principal(), tsid, comment.CID)
		originalResp, err := srv.GetResource(ctx, &documents.GetResourceRequest{
			Iri: originalIRI,
		})

		require.NoError(t, err)
		require.NotNil(t, originalResp.GetComment())
		require.Equal(t, blob.RecordID{Authority: srv.me.Account.Principal(), TSID: tsid}.String(), originalResp.GetComment().Id)
		require.Equal(t, comment.CID.String(), originalResp.GetComment().Version)
		require.Len(t, originalResp.GetComment().Content, 1)
		require.Equal(t, "This is the original comment", originalResp.GetComment().Content[0].Block.Text)
	})

	t.Run("GetContactWithSpecificVersion", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "alice")
		ctx := context.Background()

		account := srv.me.Account.Principal()
		subject := coretest.NewTester("alice-2").Account.Principal()
		created := time.Now().Round(blob.ClockPrecision)
		updated := created.Add(time.Second)
		original := mustCreateContact(ctx, t, srv.idx, &srv.me, "", subject, "Test User", created)
		tsid := original.TSID()
		edited := mustCreateContact(ctx, t, srv.idx, &srv.me, tsid, subject, "Renamed User", updated)
		require.NotEqual(t, original.CID, edited.CID)

		recordID := blob.RecordID{Authority: account, TSID: tsid}.String()
		iri := "hm://" + recordID
		for _, tc := range []struct {
			label       string
			iri         string
			name        string
			updateTime  time.Time
			selectedCID cid.Cid
		}{
			{"PinnedOriginal", iri + "?v=" + original.CID.String(), "Test User", created, original.CID},
			{"PinnedEdited", iri + "?v=" + edited.CID.String(), "Renamed User", updated, edited.CID},
			{"UnpinnedLatest", iri, "Renamed User", updated, edited.CID},
		} {
			t.Run(tc.label, func(t *testing.T) {
				resp, err := srv.GetResource(ctx, &documents.GetResourceRequest{Iri: tc.iri})
				require.NoError(t, err)
				contact := resp.GetContact()
				require.NotNil(t, contact)
				require.Equal(t, recordID, contact.Id)
				require.Equal(t, tc.name, contact.Name)
				require.Equal(t, subject.String(), contact.Subject)
				require.Equal(t, account.String(), contact.Account)
				require.Equal(t, account.String(), contact.Signer)
				require.True(t, created.Equal(contact.CreateTime.AsTime()))
				require.True(t, tc.updateTime.Equal(contact.UpdateTime.AsTime()))
				require.Equal(t, tc.selectedCID.String(), resp.Version, "version must identify the selected contact revision")
			})
		}
	})

	t.Run("MultipleVersionsNotSupported", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "bob")
		ctx := context.Background()

		other := coretest.NewTester("alice-2")
		contact1 := mustCreateContact(ctx, t, srv.idx, &srv.me, "", other.Account.Principal(), "Test User 1", time.Now())
		contact2 := mustCreateContact(ctx, t, srv.idx, &srv.me, "", other.Account.Principal(), "Test User 2", time.Now())

		tsid1 := blob.NewTSID(contact1.Decoded.BlobTime(), contact1.Data)
		iri := fmt.Sprintf("hm://%s/%s?v=%s.%s", srv.me.Account.Principal(), tsid1, contact1.CID, contact2.CID)
		_, err := srv.GetResource(ctx, &documents.GetResourceRequest{
			Iri: iri,
		})

		require.Error(t, err)
		st := status.Convert(err)
		require.Equal(t, codes.InvalidArgument, st.Code())
		require.Contains(t, st.Message(), "multiple versions are not supported for state-based resources")
	})

	t.Run("InvalidTSIDPath", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "carol")
		ctx := context.Background()

		iri := fmt.Sprintf("hm://%s/not-a-valid-tsid", srv.me.Account.Principal())
		_, err := srv.GetResource(ctx, &documents.GetResourceRequest{
			Iri: iri,
		})

		require.Error(t, err)
	})

	t.Run("TSIDMismatch", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "david")
		ctx := context.Background()

		other := coretest.NewTester("alice-2")
		contact := mustCreateContact(ctx, t, srv.idx, &srv.me, "", other.Account.Principal(), "Test User", time.Now())

		wrongTSID := "z2TtQLB6cE"
		iri := fmt.Sprintf("hm://%s/%s?v=%s", srv.me.Account.Principal(), wrongTSID, contact.CID)
		_, err := srv.GetResource(ctx, &documents.GetResourceRequest{
			Iri: iri,
		})

		require.Error(t, err)
		st := status.Convert(err)
		require.Equal(t, codes.NotFound, st.Code())
	})

	t.Run("ResourceNotFound", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "alice")
		ctx := context.Background()

		nonExistentCID := "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku"
		iri := fmt.Sprintf("hm://%s/?v=%s", srv.me.Account.Principal(), nonExistentCID)
		_, err := srv.GetResource(ctx, &documents.GetResourceRequest{
			Iri: iri,
		})

		require.Error(t, err)
	})

	t.Run("DocumentNotFound", func(t *testing.T) {
		t.Parallel()
		srv := newTestDocsAPI(t, "bob")
		ctx := context.Background()

		iri := fmt.Sprintf("hm://%s/nonexistent", srv.me.Account.Principal())
		_, err := srv.GetResource(ctx, &documents.GetResourceRequest{
			Iri: iri,
		})

		require.Error(t, err)
	})
}

func mustCreateComment(ctx context.Context, t *testing.T, idx *blob.Index, u *coretest.Tester, id blob.TSID, space core.Principal, path string, version []cid.Cid, threadRoot, replyParent cid.Cid, body []blob.CommentBlock, ts time.Time) blob.Encoded[*blob.Comment] {
	t.Helper()

	eb, err := blob.NewComment(u.Account, id, u.Account.Principal(), space, path, version, threadRoot, replyParent, body, blob.VisibilityDefault, ts.Round(blob.ClockPrecision))
	require.NoError(t, err)

	// eb implements blocks.Block directly
	require.NoError(t, idx.Put(ctx, eb))

	return eb
}

func mustCreateContact(ctx context.Context, t *testing.T, idx *blob.Index, u *coretest.Tester, id blob.TSID, subject core.Principal, name string, ts time.Time) blob.Encoded[*blob.Contact] {
	t.Helper()
	return mustCreateContactWithSubscribe(ctx, t, idx, u, id, subject, name, nil, ts)
}

func mustCreateContactWithSubscribe(ctx context.Context, t *testing.T, idx *blob.Index, u *coretest.Tester, id blob.TSID, subject core.Principal, name string, subscribe *blob.ContactSubscribe, ts time.Time) blob.Encoded[*blob.Contact] {
	t.Helper()

	eb, err := blob.NewContact(u.Account, id, u.Account.Principal(), subject, name, subscribe, ts.Round(blob.ClockPrecision))
	require.NoError(t, err)

	// eb implements blocks.Block directly
	require.NoError(t, idx.Put(ctx, eb))

	return eb
}
