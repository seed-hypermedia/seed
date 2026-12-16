package activity

import (
	"fmt"
	"testing"

	"seed/backend/core/coretest"
	activity "seed/backend/genproto/activity/v1alpha"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/multiformats/go-multihash"
	"github.com/stretchr/testify/require"
)

// An author-filtered feed is fetched once per author and merged. Paging
// through it must deliver every event of the requested authors exactly once,
// newest first, and nothing of anybody else.
func TestListEventsMergesAuthorsAcrossPages(t *testing.T) {
	srv := newTestServer(t, "alice")
	ctx := t.Context()

	authors := []string{
		coretest.NewTester("alice").Account.Principal().String(),
		coretest.NewTester("bob").Account.Principal().String(),
		coretest.NewTester("carol").Account.Principal().String(),
	}

	// Twelve Profile blobs, written in turn by the three authors, one second
	// apart. Half a second after each, the same author writes a Change that
	// links to a document of its own. No two events share a timestamp: a page
	// that ends between two events of the same timestamp loses the second one,
	// with or without an author filter, and that is not what this test is about.
	const blobs = 12

	require.NoError(t, srv.db.WithTx(ctx, func(conn *sqlite.Conn) error {
		for i, name := range []string{"alice", "bob", "carol"} {
			if err := sqlitex.Exec(conn, `INSERT INTO public_keys (id, principal) VALUES (?, ?);`, nil, int64(i+1), []byte(coretest.NewTester(name).Account.Principal())); err != nil {
				return err
			}
		}

		for i := int64(1); i <= blobs; i++ {
			author := (i-1)%3 + 1

			hash, err := multihash.Sum(fmt.Appendf(nil, "blob %d", i), multihash.SHA2_256, -1)
			if err != nil {
				return err
			}

			linkHash, err := multihash.Sum(fmt.Appendf(nil, "link %d", i), multihash.SHA2_256, -1)
			if err != nil {
				return err
			}

			for _, stmt := range []struct {
				query string
				args  []any
			}{
				{`INSERT INTO blobs (id, multihash, codec, data, size, insert_time) VALUES (?, ?, ?, ?, 1, ?);`, []any{i, []byte(hash), int64(0x55), []byte{1}, i}},
				{`INSERT INTO resources (id, iri, owner, genesis_blob, create_time) VALUES (?, ?, ?, ?, 0);`, []any{i, fmt.Sprintf("hm://%s/p%d", authors[author-1], i), author, i}},
				{`INSERT INTO resources (id, iri, owner, create_time) VALUES (?, ?, ?, 0);`, []any{100 + i, fmt.Sprintf("hm://%s/target%d", authors[author-1], i), author}},
				{`INSERT INTO structural_blobs (id, type, ts, author, genesis_blob, resource, extra_attrs) VALUES (?, 'Profile', ?, ?, ?, ?, '{}');`, []any{i, i * 1000, author, i, i}},
				{`INSERT INTO blobs (id, multihash, codec, data, size, insert_time) VALUES (?, ?, ?, ?, 1, ?);`, []any{50 + i, []byte(linkHash), int64(0x71), []byte{1}, i}},
				{`INSERT INTO structural_blobs (id, type, ts, author, genesis_blob, resource, extra_attrs) VALUES (?, 'Change', ?, ?, ?, ?, '{}');`, []any{50 + i, i*1000 + 500, author, i, i}},
				{`INSERT INTO resource_links (source, target, type, is_pinned, extra_attrs) VALUES (?, ?, 'doc/Link', 0, '{}');`, []any{50 + i, 100 + i}},
			} {
				if err := sqlitex.Exec(conn, stmt.query, nil, stmt.args...); err != nil {
					return err
				}
			}
		}

		return nil
	}))

	var (
		gotBlobs    []int64
		gotMentions []string
		token       string
		lastTime    int64
	)

	for page := 0; ; page++ {
		require.Less(t, page, 20, "the feed must end")

		resp, err := srv.ListEvents(ctx, &activity.ListEventsRequest{
			PageSize:        3,
			PageToken:       token,
			FilterAuthors:   authors[:2],
			FilterEventType: []string{"Profile", "doc/Link"},
		})
		require.NoError(t, err)

		for _, e := range resp.Events {
			require.Contains(t, authors[:2], e.Account, "only the requested authors")

			ts := e.EventTime.AsTime().UnixMilli()
			if lastTime != 0 {
				require.LessOrEqual(t, ts, lastTime, "newest first, across pages too")
			}

			lastTime = ts

			if nb := e.GetNewBlob(); nb != nil {
				gotBlobs = append(gotBlobs, nb.BlobId)
			} else if m := e.GetNewMention(); m != nil {
				gotMentions = append(gotMentions, m.Target)
			}
		}

		if resp.NextPageToken == "" {
			break
		}

		token = resp.NextPageToken
	}

	// Alice wrote blobs 1, 4, 7 and 10; Bob wrote 2, 5, 8 and 11.
	require.Equal(t, []int64{11, 10, 8, 7, 5, 4, 2, 1}, gotBlobs)

	var wantMentions []string

	for _, i := range []int64{11, 10, 8, 7, 5, 4, 2, 1} {
		wantMentions = append(wantMentions, fmt.Sprintf("hm://%s/target%d", authors[(i-1)%3], i))
	}

	require.Equal(t, wantMentions, gotMentions)
}
