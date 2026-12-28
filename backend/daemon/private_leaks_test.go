package daemon

import (
	"context"
	crand "crypto/rand"
	"seed/backend/api/apitest"
	documentsimpl "seed/backend/api/documents/v3alpha"
	"seed/backend/blob"
	"seed/backend/core"
	"seed/backend/core/coretest"
	activity "seed/backend/genproto/activity/v1alpha"
	documents "seed/backend/genproto/documents/v3alpha"
	entities "seed/backend/genproto/entities/v1alpha"
	"seed/backend/util/cclock"
	"seed/backend/util/must"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

// privateLeakFixture is a server-mode daemon holding private content of two kinds,
// next to a public control document, and the callers that look at it.
//
//   - Alice's space is public, but /secret is a private document (a private Ref,
//     so it lives in the private area). Alice and Bob, a root writer of Alice's
//     space, commented on it.
//   - Dave's space is private (its Profile says private: true), so /notes lives in
//     a closed default area even though its Ref is not private. Dave commented on it.
//   - Both private documents embed Alice's public /open, so they are mentions and
//     citations of it.
//   - Eve is a root writer of Bob's space and of nothing else.
//   - Carol is an authenticated stranger.
type privateLeakFixture struct {
	app *App

	alice, bob, carol, dave, eve *coretest.Tester

	// Words that appear only in private content.
	secrets []string
	// Strings that identify private blobs and resources.
	privateIDs []string
	// A word that appears only in the public control document.
	publicWord string
}

func (f *privateLeakFixture) as(who *coretest.Tester) context.Context {
	ctx := context.Background()
	if who == nil {
		return ctx
	}

	return blob.WithAuthenticatedCaller(ctx, who.Account.Principal())
}

func newPrivateLeakFixture(t *testing.T, serverMode bool) *privateLeakFixture {
	t.Helper()
	documentsimpl.EnablePrivateDocumentCreationForTests()

	ctx := context.Background()
	cfg := makeTestConfig(t)
	cfg.Base.ServerMode = serverMode
	app := makeTestApp(t, "alice", cfg, true)

	f := &privateLeakFixture{
		app:        app,
		alice:      ptr(coretest.NewTester("alice")),
		bob:        ptr(coretest.NewTester("bob")),
		carol:      ptr(coretest.NewTester("carol")),
		dave:       ptr(coretest.NewTester("david")),
		eve:        &coretest.Tester{Account: must.Do2(core.GenerateKeyPair(core.Ed25519, crand.Reader))},
		publicWord: "otterpublic",
	}
	for name, who := range map[string]*coretest.Tester{"bob": f.bob, "carol": f.carol, "dave": f.dave, "eve": f.eve} {
		require.NoError(t, app.Storage.KeyStore().StoreKey(ctx, name, who.Account))
	}

	alice := f.alice.Account.PublicKey.String()
	dave := f.dave.Account.PublicKey.String()
	openIRI := "hm://" + alice + "/open"

	publish := func(key string, account string, path string, vis documents.ResourceVisibility, title, body, link string) *documents.Document {
		t.Helper()

		changes := []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: title}}},
			{Op: &documents.DocumentChange_MoveBlock_{MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b1"}}},
			{Op: &documents.DocumentChange_ReplaceBlock{ReplaceBlock: &documents.Block{Id: "b1", Type: "Paragraph", Text: body}}},
		}
		if link != "" {
			changes = append(changes,
				&documents.DocumentChange{Op: &documents.DocumentChange_MoveBlock_{MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "b2", LeftSibling: "b1"}}},
				&documents.DocumentChange{Op: &documents.DocumentChange_ReplaceBlock{ReplaceBlock: &documents.Block{Id: "b2", Type: "Embed", Link: link}}},
			)
		}

		doc, err := createTestDocumentChange(ctx, t, app, &apitest.DocumentChangeRequest{
			SigningKeyName: key,
			Account:        account,
			Path:           path,
			Visibility:     vis,
			Changes:        changes,
		})
		require.NoError(t, err, "publish %s%s", account, path)
		return doc
	}

	comment := func(key string, doc *documents.Document, text string) *documents.Comment {
		t.Helper()
		kp, err := app.Storage.KeyStore().GetKey(ctx, key)
		require.NoError(t, err)
		c, err := app.RPC.DocumentsV3.CreateComment(blob.WithAuthenticatedCaller(ctx, kp.Principal()), &documents.CreateCommentRequest{
			SigningKeyName: key,
			TargetAccount:  doc.Account,
			TargetPath:     doc.Path,
			TargetVersion:  doc.Version,
			Content:        []*documents.BlockNode{{Block: &documents.Block{Id: "c1", Type: "Paragraph", Text: text}}},
		})
		require.NoError(t, err)
		return c
	}

	grantRoot := func(key, account string, delegate *coretest.Tester) {
		t.Helper()
		_, err := app.RPC.DocumentsV3.CreateCapability(ctx, &documents.CreateCapabilityRequest{
			SigningKeyName: key,
			Delegate:       delegate.Account.PublicKey.String(),
			Account:        account,
			Role:           documents.Role_WRITER,
		})
		require.NoError(t, err)
	}

	// Dave's space is private before anything is written in it.
	profile, err := blob.NewProfile(f.dave.Account, "Dave", "", "", blob.ProfileSettings{Private: true}, cclock.New().MustNow())
	require.NoError(t, err)
	require.NoError(t, app.Index.PlaceLocal(ctx, profile))

	publish("main", alice, "", documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT, "Alice home", "welcome", "")
	open := publish("main", alice, "/open", documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT, "otterpublic", "otterpublic body", "")
	secret := publish("main", alice, "/secret", documents.ResourceVisibility_RESOURCE_VISIBILITY_PRIVATE, "zebratitle", "zebrabody", openIRI)
	publish("dave", dave, "", documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT, "walrushome", "walrushomebody", "")
	notes := publish("dave", dave, "/notes", documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT, "walrustitle", "walrusbody", openIRI)
	require.NotEmpty(t, open.Version)

	grantRoot("main", alice, f.bob)
	grantRoot("bob", f.bob.Account.PublicKey.String(), f.eve)

	cAlice := comment("main", secret, "zebraalicecomment")
	cBob := comment("bob", secret, "zebrabobcomment")
	cDave := comment("dave", notes, "walruscomment")

	f.secrets = []string{"zebratitle", "zebrabody", "zebraalicecomment", "zebrabobcomment", "walrushome", "walrustitle", "walrusbody", "walruscomment"}
	f.privateIDs = []string{
		alice + "/secret", dave + "/notes",
		secret.Version, notes.Version,
		cAlice.Id, cBob.Id, cDave.Id,
		cAlice.Version, cBob.Version, cDave.Version,
	}
	return f
}

// leaks returns the private markers found in the JSON rendering of msg.
func (f *privateLeakFixture) leaks(msgs ...proto.Message) []string {
	var sb strings.Builder

	for _, m := range msgs {
		sb.Write([]byte(protojson.Format(m)))
	}

	text := sb.String()
	var out []string

	for _, s := range append(append([]string{}, f.secrets...), f.privateIDs...) {
		if strings.Contains(text, s) {
			out = append(out, s)
		}
	}

	return out
}

// TestServerModeReadEndpointsDontLeakPrivateContent checks that in server mode the
// read and search endpoints show private content only to private members of its space:
// not to anonymous callers, not to authenticated strangers, and not to private members of
// some other space.
func TestServerModeReadEndpointsDontLeakPrivateContent(t *testing.T) {
	t.Parallel()
	f := newPrivateLeakFixture(t, true)
	rpc := f.app.RPC
	alice := f.alice.Account.PublicKey.String()
	dave := f.dave.Account.PublicKey.String()
	bob := f.bob.Account.PublicKey.String()
	openIRI := "hm://" + alice + "/open"

	agent := func(who *coretest.Tester) *coretest.Tester {
		t.Helper()
		grant, err := blob.NewCapability(who.Account, who.Device.Principal(), who.Account.Principal(), "", blob.RoleAgent, "", cclock.New().MustNow())
		require.NoError(t, err)
		require.NoError(t, f.app.Index.PlaceLocal(t.Context(), grant))
		return &coretest.Tester{Account: who.Device}
	}

	outsiders := []struct {
		name string
		who  *coretest.Tester
	}{
		{"anonymous", nil},
		{"stranger", f.carol},
		{"private member of another space", f.eve},
		{"private document owner's agent", agent(f.alice)},
		{"root writer's agent", agent(f.bob)},
		{"private space owner's agent", agent(f.dave)},
	}

	search := func(ctx context.Context, t *testing.T, query, iriFilter string) *entities.SearchEntitiesResponse {
		t.Helper()
		res, err := rpc.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{
			Query:       query,
			IncludeBody: true,
			IriFilter:   iriFilter,
		})
		require.NoError(t, err)
		return res
	}

	t.Run("SearchEntities", func(t *testing.T) {
		scopes := map[string]string{
			"global":       "",
			"alice space":  "hm://" + alice + "*",
			"dave space":   "hm://" + dave + "*",
			"bob's things": "hm://" + bob + "*",
		}
		for _, o := range outsiders {
			for scope, filter := range scopes {
				t.Run(o.name+"/"+scope, func(t *testing.T) {
					ctx := f.as(o.who)
					var got []proto.Message

					for _, q := range f.secrets {
						got = append(got, search(ctx, t, q, filter))
					}

					require.Empty(t, f.leaks(got...))
				})
			}
		}

		t.Run("control: public content is found", func(t *testing.T) {
			res := search(context.Background(), t, f.publicWord, "")
			require.NotEmpty(t, res.Entities)
		})

		t.Run("private members find their space's private content", func(t *testing.T) {
			for _, tc := range []struct {
				who    *coretest.Tester
				filter string
				query  string
			}{
				{f.alice, "hm://" + alice + "*", "zebratitle"},
				{f.bob, "hm://" + alice + "*", "zebrabody"},
				{f.bob, "hm://" + alice + "*", "zebraalicecomment"},
				{f.dave, "hm://" + dave + "*", "walrustitle"},
				{f.dave, "hm://" + dave + "*", "walruscomment"},
			} {
				res := search(f.as(tc.who), t, tc.query, tc.filter)
				require.NotEmpty(t, f.leaks(res), "%s should find %q", tc.who.Account.PublicKey, tc.query)
			}
		})

		t.Run("private members see only the private content they read", func(t *testing.T) {
			for _, tc := range []struct {
				who          *coretest.Tester
				filter       string
				find, notSee string
			}{
				{f.bob, "", "zebrabody", "walrusbody"},
				{f.bob, "", "zebrabobcomment", "walruscomment"},
				{f.bob, "hm://" + dave + "*", "", "walrustitle"},
				{f.dave, "", "walrustitle", "zebratitle"},
				{f.dave, "", "walruscomment", "zebraalicecomment"},
				{f.dave, "hm://" + alice + "*", "", "zebrabody"},
			} {
				if tc.find != "" {
					require.Contains(t, f.leaks(search(f.as(tc.who), t, tc.find, tc.filter)), tc.find)
				}

				require.Empty(t, f.leaks(search(f.as(tc.who), t, tc.notSee, tc.filter)), "%q with filter %q", tc.notSee, tc.filter)
			}
		})
	})

	t.Run("ListEntityMentions", func(t *testing.T) {
		list := func(ctx context.Context, t *testing.T, id string) *entities.ListEntityMentionsResponse {
			t.Helper()
			res, err := rpc.Entities.ListEntityMentions(ctx, &entities.ListEntityMentionsRequest{Id: id, PageSize: 100})
			require.NoError(t, err)
			return res
		}
		for _, o := range outsiders {
			t.Run(o.name, func(t *testing.T) {
				require.Empty(t, f.leaks(list(f.as(o.who), t, openIRI)))
			})
		}

		t.Run("private member of the target's space", func(t *testing.T) {
			res := list(f.as(f.bob), t, openIRI)
			require.Contains(t, f.leaks(res), alice+"/secret", "Bob reads Alice's space")
			require.NotContains(t, f.leaks(res), dave+"/notes", "Bob doesn't read Dave's private space")
		})
	})

	t.Run("ListCitations", func(t *testing.T) {
		list := func(ctx context.Context, t *testing.T, iri string) *documents.ListCitationsResponse {
			t.Helper()
			res, err := rpc.DocumentsV3.ListCitations(ctx, &documents.ListCitationsRequest{Iri: iri, PageSize: 100})
			require.NoError(t, err)
			return res
		}
		for _, o := range outsiders {
			t.Run(o.name, func(t *testing.T) {
				require.Empty(t, f.leaks(list(f.as(o.who), t, openIRI)))
			})
		}

		t.Run("private member of the target's space", func(t *testing.T) {
			res := list(f.as(f.bob), t, openIRI)
			require.Contains(t, f.leaks(res), alice+"/secret", "Bob reads Alice's space")
			require.NotContains(t, f.leaks(res), dave+"/notes", "Bob doesn't read Dave's private space")
		})
	})

	t.Run("ListComments", func(t *testing.T) {
		targets := []struct{ account, path string }{{alice, "/secret"}, {dave, "/notes"}}
		for _, o := range outsiders {
			t.Run(o.name, func(t *testing.T) {
				for _, tg := range targets {
					res, err := rpc.DocumentsV3.ListComments(f.as(o.who), &documents.ListCommentsRequest{TargetAccount: tg.account, TargetPath: tg.path})
					require.NoError(t, err)
					require.Empty(t, f.leaks(res), "comments on %s%s", tg.account, tg.path)
				}
			})
		}

		t.Run("private members", func(t *testing.T) {
			res, err := rpc.DocumentsV3.ListComments(f.as(f.bob), &documents.ListCommentsRequest{TargetAccount: alice, TargetPath: "/secret"})
			require.NoError(t, err)
			require.Len(t, res.Comments, 2)
			res, err = rpc.DocumentsV3.ListComments(f.as(f.dave), &documents.ListCommentsRequest{TargetAccount: dave, TargetPath: "/notes"})
			require.NoError(t, err)
			require.Len(t, res.Comments, 1)
		})
	})

	t.Run("ListCommentsByAuthor", func(t *testing.T) {
		authors := []string{alice, bob, dave}
		for _, o := range outsiders {
			t.Run(o.name, func(t *testing.T) {
				for _, author := range authors {
					res, err := rpc.DocumentsV3.ListCommentsByAuthor(f.as(o.who), &documents.ListCommentsByAuthorRequest{Author: author, PageSize: 100})
					require.NoError(t, err)
					require.Empty(t, f.leaks(res), "comments by %s", author)
				}
			})
		}

		t.Run("private members", func(t *testing.T) {
			res, err := rpc.DocumentsV3.ListCommentsByAuthor(f.as(f.alice), &documents.ListCommentsByAuthorRequest{Author: bob, PageSize: 100})
			require.NoError(t, err)
			require.Len(t, res.Comments, 1)
			res, err = rpc.DocumentsV3.ListCommentsByAuthor(f.as(f.dave), &documents.ListCommentsByAuthorRequest{Author: dave, PageSize: 100})
			require.NoError(t, err)
			require.Len(t, res.Comments, 1)
		})
	})

	t.Run("ListEvents", func(t *testing.T) {
		all := func(ctx context.Context, t *testing.T, req *activity.ListEventsRequest) []proto.Message {
			t.Helper()
			var out []proto.Message

			req.PageSize = 100
			for {
				res, err := rpc.Activity.ListEvents(ctx, req)
				require.NoError(t, err)

				out = append(out, res)
				if res.NextPageToken == "" || len(res.Events) == 0 {
					return out
				}

				req.PageToken = res.NextPageToken
			}
		}
		requests := map[string]func() *activity.ListEventsRequest{
			"feed": func() *activity.ListEventsRequest { return &activity.ListEventsRequest{} },
			"alice space": func() *activity.ListEventsRequest {
				return &activity.ListEventsRequest{FilterResource: "hm://" + alice + "*"}
			},
			"dave space": func() *activity.ListEventsRequest {
				return &activity.ListEventsRequest{FilterResource: "hm://" + dave + "*"}
			},
			"by bob":  func() *activity.ListEventsRequest { return &activity.ListEventsRequest{FilterAuthors: []string{bob}} },
			"by dave": func() *activity.ListEventsRequest { return &activity.ListEventsRequest{FilterAuthors: []string{dave}} },
			"secret doc": func() *activity.ListEventsRequest {
				return &activity.ListEventsRequest{FilterResource: "hm://" + alice + "/secret"}
			},
			"private notes": func() *activity.ListEventsRequest {
				return &activity.ListEventsRequest{FilterResource: "hm://" + dave + "/notes"}
			},
		}
		for _, o := range outsiders {
			for name, req := range requests {
				t.Run(o.name+"/"+name, func(t *testing.T) {
					require.Empty(t, f.leaks(all(f.as(o.who), t, req())...))
				})
			}
		}

		t.Run("control: public events are listed", func(t *testing.T) {
			got := all(context.Background(), t, &activity.ListEventsRequest{FilterResource: openIRI})
			require.NotEmpty(t, got[0].(*activity.ListEventsResponse).Events)
		})
		t.Run("private member doesn't see other spaces' private mentions", func(t *testing.T) {
			got := all(f.as(f.bob), t, &activity.ListEventsRequest{FilterResource: openIRI})
			require.NotContains(t, f.leaks(got...), dave+"/notes")
		})
		t.Run("private member's whole feed has only what they read", func(t *testing.T) {
			got := f.leaks(all(f.as(f.bob), t, &activity.ListEventsRequest{})...)
			require.Contains(t, got, alice+"/secret")
			require.NotContains(t, got, dave+"/notes")
			got = f.leaks(all(f.as(f.dave), t, &activity.ListEventsRequest{})...)
			require.Contains(t, got, dave+"/notes")
			require.NotContains(t, got, alice+"/secret")
		})
		t.Run("private members see their space's events", func(t *testing.T) {
			got := all(f.as(f.bob), t, &activity.ListEventsRequest{FilterResource: "hm://" + alice + "/secret"})
			require.Contains(t, f.leaks(got...), alice+"/secret")
			got = all(f.as(f.dave), t, &activity.ListEventsRequest{FilterResource: "hm://" + dave + "/notes"})
			require.Contains(t, f.leaks(got...), dave+"/notes")
		})
	})
}

// TestLocalDaemonShowsPrivateContent checks that outside server mode the read
// and search endpoints hide nothing: the local user of the desktop app reads
// everything its daemon holds, even with no caller in the context.
func TestLocalDaemonShowsPrivateContent(t *testing.T) {
	t.Parallel()
	f := newPrivateLeakFixture(t, false)
	rpc := f.app.RPC
	ctx := context.Background()
	alice := f.alice.Account.PublicKey.String()
	dave := f.dave.Account.PublicKey.String()
	openIRI := "hm://" + alice + "/open"

	for _, q := range f.secrets {
		res, err := rpc.Entities.SearchEntities(ctx, &entities.SearchEntitiesRequest{Query: q, IncludeBody: true})
		require.NoError(t, err)
		require.Contains(t, f.leaks(res), q)
	}

	mentions, err := rpc.Entities.ListEntityMentions(ctx, &entities.ListEntityMentionsRequest{Id: openIRI, PageSize: 100})
	require.NoError(t, err)
	require.Subset(t, f.leaks(mentions), []string{alice + "/secret", dave + "/notes"})

	citations, err := rpc.DocumentsV3.ListCitations(ctx, &documents.ListCitationsRequest{Iri: openIRI, PageSize: 100})
	require.NoError(t, err)
	require.Subset(t, f.leaks(citations), []string{alice + "/secret", dave + "/notes"})

	comments, err := rpc.DocumentsV3.ListComments(ctx, &documents.ListCommentsRequest{TargetAccount: dave, TargetPath: "/notes"})
	require.NoError(t, err)
	require.Len(t, comments.Comments, 1)

	byAuthor, err := rpc.DocumentsV3.ListCommentsByAuthor(ctx, &documents.ListCommentsByAuthorRequest{Author: f.bob.Account.PublicKey.String(), PageSize: 100})
	require.NoError(t, err)
	require.Len(t, byAuthor.Comments, 1)

	events, err := rpc.Activity.ListEvents(ctx, &activity.ListEventsRequest{PageSize: 100})
	require.NoError(t, err)
	require.Subset(t, f.leaks(events), []string{alice + "/secret", dave + "/notes"})
}

func ptr[T any](v T) *T { return &v }
