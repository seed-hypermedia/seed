package documents

import (
	"testing"
	"time"

	"seed/backend/blob"
	documents "seed/backend/genproto/documents/v3alpha"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// A Ref only replaces the Refs it orders after. CreateRef must order its Ref after everything the
// node holds for the path, even when that's ahead of the local clock: a Ref from another device, or
// one signed earlier in the same millisecond. Otherwise a delete or a move silently does nothing.
func TestCreateRefOrdersAfterRefsAtPath(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	alice := newTestDocsAPI(t, "alice")
	kp := alice.me.Account
	space := kp.Principal()
	ahead := time.Now().Add(5 * time.Second).Round(blob.ClockPrecision)

	genesis, err := blob.NewChange(kp, cid.Undef, nil, 0, blob.ChangeBody{}, blob.ZeroUnixTime())
	require.NoError(t, err)

	for _, path := range []string{"/deleted", "/old-home", "/new-home"} {
		ref, err := blob.NewRef(kp, ahead.UnixMilli(), genesis.CID, space, path, []cid.Cid{genesis.CID}, ahead, blob.VisibilityDefault)
		require.NoError(t, err)
		require.NoError(t, alice.idx.PutMany(ctx, []blocks.Block{genesis, ref}))
	}

	_, err = alice.CreateRef(ctx, &documents.CreateRefRequest{
		SigningKeyName: "main",
		Account:        space.String(),
		Path:           "/deleted",
		Target:         &documents.RefTarget{Target: &documents.RefTarget_Tombstone_{Tombstone: &documents.RefTarget_Tombstone{}}},
	})
	require.NoError(t, err)

	_, err = alice.GetDocumentInfo(ctx, &documents.GetDocumentInfoRequest{Account: space.String(), Path: "/deleted"})
	require.Equal(t, codes.NotFound, status.Code(err), "the delete must take effect: %v", err)

	createRedirectRef(ctx, t, alice, "main", space.String(), "/old-home", space.String(), "/new-home", false)

	moved, err := alice.GetDocumentInfo(ctx, &documents.GetDocumentInfoRequest{Account: space.String(), Path: "/old-home"})
	require.NoError(t, err)
	require.NotNil(t, moved.RedirectInfo, "the move must take effect")
	require.Equal(t, "/new-home", moved.RedirectInfo.Path)
	require.False(t, moved.RedirectInfo.Republish)
}
