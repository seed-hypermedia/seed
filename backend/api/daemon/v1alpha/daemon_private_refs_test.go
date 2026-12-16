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
