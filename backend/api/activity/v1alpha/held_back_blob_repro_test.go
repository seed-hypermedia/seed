package activity

import (
	"testing"

	"seed/backend/blob"
	"seed/backend/core/coretest"
	activity "seed/backend/genproto/activity/v1alpha"
	"seed/backend/logging"
	"seed/backend/storage"
	"seed/backend/util/cclock"
	"seed/backend/util/cleanup"
	"seed/backend/util/sqlite/sqlitex"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

// TestFeedFollowerSeesBlobsIndexedLate follows the feed the way the desktop main process and the
// web server do (frontend/packages/shared/src/activity-changes.ts): observed order, newest first,
// stopping at the highest blob id seen so far.
//
// A Ref and a Comment arrive before the Change they name, so the index holds them back. Another
// document changes meanwhile and the follower moves its watermark past them. Then the Change
// arrives and the index applies the held-back Ref and Comment. The follower must hear of them.
func TestFeedFollowerSeesBlobsIndexedLate(t *testing.T) {
	ctx := t.Context()
	alice := coretest.NewTester("alice")
	clock := cclock.New()
	me := alice.Account.Principal()

	db := storage.MakeTestDB(t)
	idx, err := blob.OpenIndex(ctx, db, zap.NewNop())
	require.NoError(t, err)
	var clean cleanup.Stack
	srv := NewServer(db, logging.New("seed/Activity", "debug"), &clean, nil)

	// The follower: returns the blob events above its watermark and advances it.
	var watermark int64
	poll := func() (types []string) {
		resp, err := srv.ListEvents(ctx, &activity.ListEventsRequest{
			PageSize:        30,
			FilterEventType: []string{"Capability", "Ref", "Comment", "DagPB", "Profile", "Contact"},
			Order:           activity.FeedOrder_FEED_ORDER_OBSERVED_TIME,
		})
		require.NoError(t, err)
		top := watermark
		for _, event := range resp.Events {
			b := event.GetNewBlob()
			if b.GetBlobId() <= watermark {
				break
			}
			types = append(types, b.GetBlobType())
			top = max(top, b.GetBlobId())
		}
		watermark = top
		return types
	}
	spaceComments := func() int {
		n, err := sqlitex.QueryOnePool[int](ctx, db, "SELECT COALESCE(SUM(comment_count), 0) FROM spaces")
		require.NoError(t, err)
		return n
	}
	documents := func() int {
		n, err := sqlitex.QueryOnePool[int](ctx, db, "SELECT COUNT(*) FROM document_generations")
		require.NoError(t, err)
		return n
	}

	// Document /seen is complete from the start.
	seenChange, err := blob.NewChange(alice.Account, cid.Undef, nil, 0, blob.ChangeBody{}, clock.MustNow())
	require.NoError(t, err)
	seenRef, err := blob.NewRef(alice.Account, 0, seenChange.CID, me, "/seen", []cid.Cid{seenChange.CID}, clock.MustNow(), blob.VisibilityPublic)
	require.NoError(t, err)
	require.NoError(t, idx.PutMany(ctx, []blocks.Block{seenChange, seenRef}))
	require.Equal(t, []string{"Ref"}, poll())

	// Document /late: its Ref and a Comment on it arrive before its Change.
	lateChange, err := blob.NewChange(alice.Account, cid.Undef, nil, 0, blob.ChangeBody{}, clock.MustNow())
	require.NoError(t, err)
	lateRef, err := blob.NewRef(alice.Account, 0, lateChange.CID, me, "/late", []cid.Cid{lateChange.CID}, clock.MustNow(), blob.VisibilityPublic)
	require.NoError(t, err)
	lateComment, err := blob.NewComment(alice.Account, "", me, me, "/late", []cid.Cid{lateChange.CID}, cid.Undef, cid.Undef,
		[]blob.CommentBlock{{Block: blob.Block{Type: "paragraph", Text: "hello"}}}, blob.VisibilityPublic, clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, idx.PutMany(ctx, []blocks.Block{lateRef, lateComment}))

	held, err := sqlitex.QueryOnePool[int](ctx, db, "SELECT COUNT(*) FROM stashed_blobs")
	require.NoError(t, err)
	require.Equal(t, 2, held, "the Ref and the Comment wait for their Change")
	require.Empty(t, poll(), "held-back blobs are not in the feed yet")
	require.Equal(t, 1, documents())
	require.Zero(t, spaceComments())

	// Meanwhile /seen changes again, and the follower's watermark moves past the held-back blobs.
	seenRef2, err := blob.NewRef(alice.Account, 0, seenChange.CID, me, "/seen", []cid.Cid{seenChange.CID}, clock.MustNow(), blob.VisibilityPublic)
	require.NoError(t, err)
	require.NoError(t, idx.Put(ctx, seenRef2))
	require.Equal(t, []string{"Ref"}, poll())

	// The Change arrives. The index applies the Ref and the Comment it was holding back.
	require.NoError(t, idx.Put(ctx, lateChange))
	held, err = sqlitex.QueryOnePool[int](ctx, db, "SELECT COUNT(*) FROM stashed_blobs")
	require.NoError(t, err)
	require.Zero(t, held)
	require.Equal(t, 2, documents(), "the node now has the document /late")
	require.Equal(t, 1, spaceComments(), "and its space has a comment")

	ids, err := sqlitex.QueryOnePool[string](ctx, db, "SELECT group_concat(id || ':' || type, ' ') FROM (SELECT id, type FROM structural_blobs ORDER BY id)")
	require.NoError(t, err)
	t.Logf("indexed blobs by id: %s; follower watermark: %d", ids, watermark)

	require.ElementsMatch(t, []string{"Ref", "Comment"}, poll(),
		"the follower was never told of the Ref and the Comment that the late Change released")
}
