package daemon

import (
	"testing"
	"time"

	"seed/backend/blob"
	"seed/backend/core/coretest"
	daemon "seed/backend/genproto/daemon/v1alpha"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// An app that signs an edit of a private document without marking its Ref Private
// would flip the document public and expose its whole history. The local store call
// must refuse such a Ref.
func TestStoreBlobsRefusesUnmarkedRefForPrivateDocument(t *testing.T) {
	srv := newTestServer(t, "alice")
	idx := srv.blocks.(*blob.Index)
	alice := coretest.NewTester("alice").Account
	space := alice.Principal()
	ctx := t.Context()
	base := time.UnixMilli(1_700_000_000_000)

	// Private Refs go into the private area, the rest into the default one.
	areaFor := func(vis blob.Visibility) blob.AreaKind {
		if vis == blob.VisibilityPrivate {
			return blob.AreaPrivate
		}

		return blob.AreaDefault
	}

	store := func(area blob.AreaKind, blks ...blocks.Block) error {
		in := &daemon.StoreBlobsRequest{Space: space.String(), Area: string(area)}
		for _, b := range blks {
			in.Blobs = append(in.Blobs, &daemon.Blob{Cid: b.Cid().String(), Data: b.RawData()})
		}

		_, err := srv.StoreBlobs(ctx, in)
		return err
	}

	genesis, err := blob.NewChange(alice, cid.Undef, nil, 0, blob.ChangeBody{}, blob.ZeroUnixTime())
	require.NoError(t, err)

	// Publish two documents: one private, one public.
	for path, vis := range map[string]blob.Visibility{"/secret": blob.VisibilityPrivate, "/open": blob.VisibilityDefault} {
		ref, err := blob.NewRef(alice, 1, genesis.CID, space, path, []cid.Cid{genesis.CID}, base, vis)
		require.NoError(t, err)
		require.NoError(t, store(areaFor(vis), genesis, ref))
	}

	visibility := func(path string) blob.Visibility {
		v, err := idx.GetDocumentVisibility(ctx, space, path)
		require.NoError(t, err)
		return v
	}
	require.Equal(t, blob.VisibilityPrivate, visibility("/secret"))

	edit, err := blob.NewChange(alice, genesis.CID, []cid.Cid{genesis.CID}, 1, blob.ChangeBody{}, base.Add(time.Second))
	require.NoError(t, err)

	editRef := func(path string, vis blob.Visibility) blocks.Block {
		ref, err := blob.NewRef(alice, 1, genesis.CID, space, path, []cid.Cid{edit.CID}, base.Add(time.Second), vis)
		require.NoError(t, err)
		return ref
	}

	// The edit of the private document comes without a visibility, as the desktop signed it.
	err = store(blob.AreaDefault, edit, editRef("/secret", blob.VisibilityDefault))
	require.Equal(t, codes.FailedPrecondition, status.Code(err), "%v", err)
	require.Equal(t, blob.VisibilityPrivate, visibility("/secret"), "the refused Ref must not flip the document public")

	// The same edit marked Private goes through and keeps the document private.
	require.NoError(t, store(blob.AreaPrivate, edit, editRef("/secret", blob.VisibilityPrivate)))
	require.Equal(t, blob.VisibilityPrivate, visibility("/secret"))

	// Edits of public documents carry no visibility, and the guard leaves them alone.
	require.NoError(t, store(blob.AreaDefault, edit, editRef("/open", blob.VisibilityDefault)))
	require.Equal(t, blob.VisibilityDefault, visibility("/open"))
}

func TestServerStoreBlobsKeepsClosedHistoryInItsArea(t *testing.T) {
	srv := newTestServer(t, "alice")
	srv.serverMode = true
	idx := srv.blocks.(*blob.Index)
	alice := coretest.NewTester("alice")
	space := alice.Account.Principal()
	ctx := t.Context()
	ts := time.UnixMilli(1_700_000_000_000)
	profile, err := blob.NewProfile(alice.Account, "Alice", "", "", blob.ProfileSettings{Private: true}, ts)
	require.NoError(t, err)
	agent, err := blob.NewCapability(alice.Account, alice.Device.Principal(), space, "", blob.RoleAgent, "", ts)
	require.NoError(t, err)
	change, err := blob.NewChange(alice.Account, cid.Undef, nil, 0, blob.ChangeBody{}, ts)
	require.NoError(t, err)
	ref, err := blob.NewRef(alice.Account, 1, change.CID, space, "/notes", []cid.Cid{change.CID}, ts, blob.VisibilityDefault)
	require.NoError(t, err)
	require.NoError(t, idx.PlaceLocal(ctx, profile, agent, change, ref))
	web := blob.WithAuthenticatedCaller(blob.WithServerMode(ctx), alice.Device.Principal())
	_, err = idx.Get(web, change.CID)
	require.True(t, blob.IsServerModeDenied(err))

	// A session can publish in the public area, but the server must not supply
	// a closed document's history on its behalf.
	fork, err := blob.NewRef(alice.Device, 1, change.CID, space, "/public", []cid.Cid{change.CID}, ts.Add(time.Second), blob.VisibilityPublic)
	require.NoError(t, err)
	_, err = srv.StoreBlobs(web, &daemon.StoreBlobsRequest{
		Space: space.String(), Area: string(blob.AreaPublic), Blobs: []*daemon.Blob{{Data: fork.Data}},
	})
	require.NoError(t, err)
	_, err = idx.Get(web, change.CID)
	require.True(t, blob.IsServerModeDenied(err), "closed history must stay closed")

	// Supplying the entire new version is valid for a new public path, but
	// cannot give a web signer authority to replace the closed document.
	public, err := blob.NewChange(alice.Device, cid.Undef, nil, 0, blob.ChangeBody{}, ts.Add(time.Second))
	require.NoError(t, err)
	for _, path := range []string{"/new", "/notes"} {
		update, err := blob.NewRef(alice.Device, 2, public.CID, space, path, []cid.Cid{public.CID}, ts.Add(2*time.Second), blob.VisibilityPublic)
		require.NoError(t, err)

		_, err = srv.StoreBlobs(web, &daemon.StoreBlobsRequest{
			Space: space.String(), Area: string(blob.AreaPublic), Blobs: []*daemon.Blob{{Data: public.Data}, {Data: update.Data}},
		})
		if path == "/new" {
			require.NoError(t, err)
			_, err = idx.Get(web, update.CID)
			require.NoError(t, err)
		} else {
			_, readErr := idx.Get(web, update.CID)
			require.Error(t, readErr, "a public replacement must not go live on a closed path")
			require.Equal(t, codes.PermissionDenied, status.Code(err))
		}
	}

	body := []blob.CommentBlock{{Block: blob.Block{Type: "paragraph", Text: "hello"}}}
	private, err := blob.NewComment(alice.Account, "", space, space, "/notes", []cid.Cid{change.CID}, cid.Undef, cid.Undef, body, blob.VisibilityDefault, ts.Add(time.Second))
	require.NoError(t, err)
	require.NoError(t, idx.PlaceLocal(ctx, private))
	for _, tc := range []struct {
		name, path   string
		head, parent cid.Cid
		id           blob.TSID
		want         codes.Code
	}{
		{"public comment", "/new", public.CID, cid.Undef, "", codes.OK},
		{"closed path", "/notes", change.CID, cid.Undef, "", codes.PermissionDenied},
		{"closed version", "/new", change.CID, cid.Undef, "", codes.PermissionDenied},
		{"closed parent", "/new", public.CID, private.CID, "", codes.PermissionDenied},
		{"closed original", "/new", public.CID, cid.Undef, private.TSID(), codes.PermissionDenied},
	} {
		t.Run(tc.name, func(t *testing.T) {
			comment, err := blob.NewComment(alice.Device, tc.id, space, space, tc.path, []cid.Cid{tc.head}, tc.parent, tc.parent, body, blob.VisibilityPublic, ts.Add(3*time.Second))
			require.NoError(t, err)
			_, err = srv.StoreBlobs(web, &daemon.StoreBlobsRequest{
				Space: space.String(), Area: string(blob.AreaPublic), Blobs: []*daemon.Blob{{Data: comment.Data}},
			})

			_, readErr := idx.Get(web, comment.CID)
			if tc.want == codes.OK {
				require.NoError(t, readErr)
			} else {
				require.Error(t, readErr, "the comment must not go live")
			}

			require.Equal(t, tc.want, status.Code(err))
		})
	}

	// The current comment can come from this very upload. Both open access
	// and membership must work before the batch marks its placements live.
	for _, tc := range []struct {
		name        string
		replacement []blob.CommentBlock
		closed      bool
		reverse     bool
	}{
		{name: "public edit", replacement: body},
		{name: "public edit first", replacement: body, reverse: true},
		{name: "member deletion", closed: true},
		{name: "member deletion first", closed: true, reverse: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			signer, caller := alice.Device, web
			path, head, area, vis := "/new", public.CID, blob.AreaPublic, blob.VisibilityPublic

			if tc.closed {
				signer, caller = alice.Account, blob.WithAuthenticatedCaller(blob.WithServerMode(ctx), space)
				path, head, area, vis = "/notes", change.CID, blob.AreaDefault, blob.VisibilityDefault
			}

			original, err := blob.NewComment(signer, "", space, space, path, []cid.Cid{head}, cid.Undef, cid.Undef,
				[]blob.CommentBlock{{Block: blob.Block{Type: "paragraph", Text: tc.name}}}, vis, ts.Add(4*time.Second))
			require.NoError(t, err)
			update, err := blob.NewComment(signer, original.TSID(), space, space, path, []cid.Cid{head}, cid.Undef, cid.Undef, tc.replacement, vis, ts.Add(5*time.Second))
			require.NoError(t, err)

			blobs := []*daemon.Blob{{Data: original.Data}, {Data: update.Data}}
			if tc.reverse {
				blobs[0], blobs[1] = blobs[1], blobs[0]
			}

			_, err = srv.StoreBlobs(caller, &daemon.StoreBlobsRequest{Space: space.String(), Area: string(area), Blobs: blobs})
			require.NoError(t, err)
			_, err = idx.Get(caller, update.CID)
			require.NoError(t, err)

			if tc.closed {
				_, err = idx.Get(web, update.CID)
				require.True(t, blob.IsServerModeDenied(err))
			}
		})
	}
}

func TestServerStoreBlobsAppliesMembershipBeforePublication(t *testing.T) {
	srv := newTestServer(t, "alice")
	srv.serverMode = true
	idx := srv.blocks.(*blob.Index)
	alice := coretest.NewTester("alice").Account
	bob := coretest.NewTester("bob").Account
	space := alice.Principal()
	ctx := blob.WithAuthenticatedCaller(t.Context(), bob.Principal())
	ts := time.UnixMilli(1_700_000_000_000)
	profile, err := blob.NewProfile(alice, "Alice", "", "", blob.ProfileSettings{Private: true}, ts)
	require.NoError(t, err)
	require.NoError(t, idx.PlaceLocal(ctx, profile))
	grant, err := blob.NewCapability(alice, bob.Principal(), space, "", blob.RoleWriter, "", ts)
	require.NoError(t, err)
	change, err := blob.NewChange(bob, cid.Undef, nil, 0, blob.ChangeBody{}, ts)
	require.NoError(t, err)
	ref, err := blob.NewRef(bob, 1, change.CID, space, "/notes", []cid.Cid{change.CID}, ts.Add(time.Second), blob.VisibilityDefault)
	require.NoError(t, err)
	_, err = srv.StoreBlobs(ctx, &daemon.StoreBlobsRequest{
		Space: space.String(), Area: string(blob.AreaDefault), Blobs: []*daemon.Blob{{Data: change.Data}, {Data: ref.Data}, {Data: grant.Data}},
	})
	require.NoError(t, err)
	_, err = idx.Get(blob.WithServerMode(ctx), ref.CID)
	require.NoError(t, err)
}
