package syncing

import (
	"strings"
	"testing"

	"seed/backend/blob"
	"seed/backend/core"
	"seed/backend/core/coretest"
	"seed/backend/storage"
	"seed/backend/util/cclock"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/ipfs/boxo/ipld/merkledag"
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

// Every sync with every peer runs these statements once per range, and every
// push runs the last one, so what one costs must follow what the range or the
// push holds, not what the database holds. On a desktop with 183,000 blobs,
// the plans SQLite picked by itself read every blob, and every Capability, on
// each call: ten syncs at once kept five CPUs busy.
func TestRangeQueriesReadOnlyTheRange(t *testing.T) {
	t.Parallel()

	db := storage.MakeTestDB(t)
	conn, release, err := db.ReadConn(t.Context())
	require.NoError(t, err)

	defer release()

	plan := func(t *testing.T, query string) string {
		t.Helper()

		var sb strings.Builder

		require.NoError(t, sqlitex.ExecTransient(conn, "EXPLAIN QUERY PLAN "+strings.TrimSpace(query), func(stmt *sqlite.Stmt) error {
			sb.WriteString(stmt.ColumnText(3))
			sb.WriteString("\n")

			return nil
		}))

		return sb.String()
	}

	t.Run("file wants start from the walk", func(t *testing.T) {
		got := plan(t, qFileWants())

		for _, alias := range []string{"t", "r", "s"} {
			require.NotContains(t, got, "SCAN "+alias+" ",
				"reading every blob puts the whole database on every sync of every range\nplan:\n%s", got)
		}

		require.NotContains(t, got, "AUTOMATIC",
			"the walk must drive the last step, not be looked up from the blobs\nplan:\n%s", got)
		require.NotContains(t, got, "INTEGER PRIMARY KEY",
			"blobs must be read through blobs_metadata, not through the table that holds their data\nplan:\n%s", got)
	})

	t.Run("agent Capabilities are looked up per signer", func(t *testing.T) {
		got := plan(t, qRangeSigners())

		require.Contains(t, got, "SEARCH cap USING INDEX capabilities_by_delegate (<expr>=?)",
			"the Capabilities issued to a signer must come from the index by delegate\nplan:\n%s", got)
		require.NotContains(t, got, "structural_blobs_by_type",
			"reading every Capability puts all of them on every sync of every range\nplan:\n%s", got)
	})

	t.Run("a push walks from the blocks it sent", func(t *testing.T) {
		got := plan(t, qMissingLinked())

		require.NotContains(t, got, "blob_placements_by_area",
			"going through every placement in the area puts the whole area on every block walked\nplan:\n%s", got)

		for _, alias := range []string{"b", "t"} {
			require.NotContains(t, got, "SCAN "+alias+" ",
				"reading every blob puts the whole database on every push\nplan:\n%s", got)
		}

		require.NotContains(t, got, "AUTOMATIC",
			"the walk must drive the last step, not be looked up from the blobs\nplan:\n%s", got)
	})

	t.Run("a push finds file roots from the range", func(t *testing.T) {
		got := plan(t, qPushFileRoots())

		require.NotContains(t, got, "blob_placements_by_area",
			"going through every placement in the area puts the whole area on every range pushed\nplan:\n%s", got)
		require.Contains(t, got, "SEARCH t USING COVERING INDEX blobs_metadata (id=?)",
			"blobs must be read through blobs_metadata, one at a time\nplan:\n%s", got)
	})

	t.Run("waiting writes are found from the stash", func(t *testing.T) {
		got := plan(t, qAreaStash())

		require.NotContains(t, got, "blob_placements_by_area",
			"going through every placement in the area puts the whole area on every follow-up round\nplan:\n%s", got)
	})
}

// A follow-up asks about the keys that signed the writes of a range, and
// about the accounts that made those keys their agents. It asks about nobody
// else: neither an account that gave a signer another role, nor an account
// whose agent signed nothing in the range.
func TestFollowUpsFindSignersAndWhoMadeThemAgents(t *testing.T) {
	t.Parallel()

	db := storage.MakeTestDB(t)
	idx, err := blob.OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)
	idx.PlaceOnPutForTests()

	clock := cclock.New()
	alice := coretest.NewTester("alice").Account
	bob := coretest.NewTester("bob")
	carol := coretest.NewTester("carol")

	change, err := blob.NewChange(alice, cid.Undef, nil, 0, blob.ChangeBody{}, clock.MustNow())
	require.NoError(t, err)
	ref, err := blob.NewRef(alice, 0, change.CID, alice.Principal(), "/doc", []cid.Cid{change.CID}, clock.MustNow(), blob.VisibilityDefault)
	require.NoError(t, err)
	agent, err := blob.NewCapability(bob.Account, bob.Device.Principal(), bob.Account.Principal(), "", blob.RoleAgent, "", clock.MustNow())
	require.NoError(t, err)
	writer, err := blob.NewCapability(alice, bob.Device.Principal(), alice.Principal(), "", blob.RoleWriter, "", clock.MustNow())
	require.NoError(t, err)
	otherAgent, err := blob.NewCapability(carol.Account, carol.Device.Principal(), carol.Account.Principal(), "", blob.RoleAgent, "", clock.MustNow())
	require.NoError(t, err)
	comment, err := blob.NewComment(bob.Device, "", bob.Account.Principal(), alice.Principal(), "/doc", []cid.Cid{change.CID}, cid.Undef, cid.Undef,
		[]blob.CommentBlock{{Block: blob.Block{Type: "paragraph", Text: "hi"}}}, blob.VisibilityDefault, clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, idx.PutMany(t.Context(), []blocks.Block{change, ref, agent, writer, otherAgent, comment}))

	area := blob.Area{Space: alice.Principal(), Kind: blob.AreaDefault}
	rq := &requester{s: &Service{db: db}}

	followed := func(t *testing.T, index string) []core.Principal {
		t.Helper()

		ranges, missing, err := rq.followUps(t.Context(), []syncRange{indexRange(area, blob.SyncIndexKey(index, "/doc"))}, nil)
		require.NoError(t, err)
		require.Empty(t, missing)

		out := make([]core.Principal, 0, len(ranges))
		for _, r := range ranges {
			require.Equal(t, blob.AreaPublic, r.area.Kind)
			out = append(out, r.area.Space)
		}

		return out
	}

	require.ElementsMatch(t, []core.Principal{bob.Device.Principal(), bob.Account.Principal()}, followed(t, blob.IndexComment),
		"the comment's signer, and the account it is an agent of")
	require.ElementsMatch(t, []core.Principal{alice.Principal()}, followed(t, blob.IndexDoc),
		"the document's signer, who is nobody's agent")

	// Later follow-ups reuse what an earlier one found in a range only while
	// nothing that changes the answer has arrived.
	reply, err := blob.NewComment(carol.Device, "", carol.Account.Principal(), alice.Principal(), "/doc", []cid.Cid{change.CID}, cid.Undef, cid.Undef,
		[]blob.CommentBlock{{Block: blob.Block{Type: "paragraph", Text: "hello"}}}, blob.VisibilityDefault, clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, idx.Put(t.Context(), reply))

	require.ElementsMatch(t, []core.Principal{bob.Device.Principal(), bob.Account.Principal(), carol.Device.Principal(), carol.Account.Principal()},
		followed(t, blob.IndexComment), "a new comment in the range brings its signer and the account it is an agent of")

	david := coretest.NewTester("david").Account
	davidAgent, err := blob.NewCapability(david, bob.Device.Principal(), david.Principal(), "", blob.RoleAgent, "", clock.MustNow())
	require.NoError(t, err)
	require.NoError(t, idx.Put(t.Context(), davidAgent))

	require.ElementsMatch(t, []core.Principal{bob.Device.Principal(), bob.Account.Principal(), carol.Device.Principal(), carol.Account.Principal(), david.Principal()},
		followed(t, blob.IndexComment), "a Capability filed outside the range makes a signer of the range another account's agent")
}

// fileWants lists what the area lacks under the files its writes link: a root
// the node doesn't hold, a chunk it doesn't hold, and a block it holds only
// in another area. It lists nothing held in the area, and nothing linked from
// outside the range.
func TestFileWantsListWhatTheAreaLacks(t *testing.T) {
	t.Parallel()

	db := storage.MakeTestDB(t)
	idx, err := blob.OpenIndex(t.Context(), db, zap.NewNop())
	require.NoError(t, err)

	alice := coretest.NewTester("alice").Account
	space := alice.Principal()
	area := blob.Area{Space: space, Kind: blob.AreaDefault}
	other := blob.Area{Space: space, Kind: blob.AreaPrivate}
	clock := cclock.New()

	// A file whose root the node holds in the area, with one chunk it holds
	// there, one it holds elsewhere and one it lacks.
	held := merkledag.NewRawNode([]byte("held in the area"))
	elsewhere := merkledag.NewRawNode([]byte("held in another area"))
	lacking := merkledag.NewRawNode([]byte("not held"))
	file := merkledag.NodeWithData([]byte("file"))
	require.NoError(t, file.AddNodeLink("held", held))
	require.NoError(t, file.AddNodeLink("elsewhere", elsewhere))
	require.NoError(t, file.AddNodeLink("lacking", lacking))

	// An image the node doesn't hold at all, and one only another document links.
	image := merkledag.NewRawNode([]byte("an image"))
	unrelated := merkledag.NewRawNode([]byte("another document's image"))

	document := func(path string, links ...cid.Cid) []blocks.Block {
		ops := make([]blob.OpMap, 0, len(links))
		for i, c := range links {
			ops = append(ops, blob.NewOpReplaceBlock(blob.Block{ID_Good: string(rune('a' + i)), Type: "Image", Link: "ipfs://" + c.String()}))
		}

		ts := clock.MustNow()
		change, err := blob.NewChange(alice, cid.Undef, nil, 0, blob.ChangeBody{OpCount: len(ops), Ops: ops}, ts)
		require.NoError(t, err)
		ref, err := blob.NewRef(alice, ts.UnixMilli(), change.CID, space, path, []cid.Cid{change.CID}, clock.MustNow(), blob.VisibilityDefault)
		require.NoError(t, err)

		return []blocks.Block{change, ref}
	}

	send := blob.Send{Area: area, Origin: blob.OriginLocal}
	require.NoError(t, idx.Place(t.Context(), send, document("/a", file.Cid(), image.Cid())))
	require.NoError(t, idx.Place(t.Context(), send, document("/b", unrelated.Cid())))
	require.NoError(t, idx.Place(t.Context(), send, []blocks.Block{file, held}))
	require.NoError(t, idx.Place(t.Context(), blob.Send{Area: other, Origin: blob.OriginLocal}, []blocks.Block{elsewhere}))

	rq := &requester{s: &Service{db: db}}

	synced := []syncRange{
		indexRange(area, blob.SyncIndexKey(blob.IndexDoc, "/a")),
		indexRange(other, blob.SyncIndexKey(blob.IndexDoc, "/a")),
	}

	wants, err := rq.fileWants(t.Context(), synced)
	require.NoError(t, err)

	raw := func(c cid.Cid) cid.Cid { return cid.NewCidV1(cid.Raw, c.Hash()) }
	root := cid.NewCidV1(cid.DagProtobuf, file.Cid().Hash())

	require.Len(t, wants, 1, "the other area lacks nothing, so it's left out")
	require.Equal(t, area, wants[0].area)
	require.ElementsMatch(t, []fileWant{
		{root: root, block: raw(elsewhere.Cid())},
		{root: root, block: raw(lacking.Cid())},
		{root: raw(image.Cid()), block: raw(image.Cid())},
	}, wants[0].wants)

	// Once the area holds them all, the range lacks nothing, until a new write
	// in it links a file the node lacks.
	require.NoError(t, idx.Place(t.Context(), send, []blocks.Block{elsewhere, lacking, image}))

	wants, err = rq.fileWants(t.Context(), synced)
	require.NoError(t, err)
	require.Empty(t, wants)

	added := merkledag.NewRawNode([]byte("a new image"))
	require.NoError(t, idx.Place(t.Context(), send, document("/a", added.Cid())))

	wants, err = rq.fileWants(t.Context(), synced)
	require.NoError(t, err)
	require.Equal(t, []areaWants{{area: area, wants: []fileWant{{root: raw(added.Cid()), block: raw(added.Cid())}}}}, wants)
}
