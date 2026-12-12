package daemon

import (
	"testing"
	"time"

	"seed/backend/blob"
	"seed/backend/core/coretest"
	daemon "seed/backend/genproto/daemon/v1alpha"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/multiformats/go-multicodec"
	"github.com/multiformats/go-multihash"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestCreateRootIfAbsent(t *testing.T) {
	srv := newTestServer(t, "alice")
	idx := srv.blocks.(*blob.Index)
	alice := coretest.NewTester("alice").Account
	space := alice.Principal()
	ctx := t.Context()
	genesis, err := blob.NewChange(alice, cid.Undef, nil, 0, blob.ChangeBody{}, blob.ZeroUnixTime())
	require.NoError(t, err)

	// The mobile client hashes signed DAG-CBOR with SHA-256, unlike Go's
	// default builder. Build the linked CIDs in that format here.
	prefix := cid.Prefix{Version: 1, Codec: uint64(multicodec.DagCbor), MhType: multihash.SHA2_256, MhLength: 32}
	shaCID := func(b blocks.Block) cid.Cid {
		t.Helper()
		c, err := prefix.Sum(b.RawData())
		require.NoError(t, err)
		return c
	}
	genesisCID := shaCID(genesis)
	request := func(path, name string, ts time.Time) *daemon.CreateRootIfAbsentRequest {
		attr, err := blob.NewOpSetKey("title", name)
		require.NoError(t, err)
		change, err := blob.NewChange(alice, genesisCID, []cid.Cid{genesisCID}, 1, blob.ChangeBody{OpCount: 1, Ops: []blob.OpMap{attr}}, ts)
		require.NoError(t, err)
		ref, err := blob.NewRef(alice, 1, genesisCID, space, path, []cid.Cid{shaCID(change)}, ts, blob.VisibilityDefault)
		require.NoError(t, err)
		in := &daemon.CreateRootIfAbsentRequest{Space: space.String()}
		for _, b := range []blocks.Block{genesis, change, ref} {
			in.Blobs = append(in.Blobs, &daemon.Blob{Cid: shaCID(b).String(), Data: b.RawData()})
		}

		return in
	}
	base := time.UnixMilli(1_700_000_000_000)
	bad := request("/child", "Not a root", base)
	_, err = srv.CreateRootIfAbsent(ctx, bad)
	require.Equal(t, codes.InvalidArgument, status.Code(err), "%v", err)
	bad = request("", "Wrong account", base)
	bad.Space = coretest.NewTester("bob").Account.Principal().String()
	_, err = srv.CreateRootIfAbsent(ctx, bad)
	require.Equal(t, codes.InvalidArgument, status.Code(err), "%v", err)

	// The current writer rejects new root redirects; seed historical index
	// state directly to verify a redirect alone still counts as occupied.
	iri := "hm://" + space.String()
	require.NoError(t, srv.store.DB().WithTx(ctx, func(conn *sqlite.Conn) error {
		if err := sqlitex.Exec(conn, `INSERT INTO resources (iri) VALUES (?)`, nil, iri); err != nil {
			return err
		}

		if err := sqlitex.Exec(conn, `INSERT OR IGNORE INTO document_attribute_keys (key, search_key) VALUES ('$db.redirect', '$db.redirect')`, nil); err != nil {
			return err
		}

		return sqlitex.Exec(conn, `INSERT INTO document_attributes (resource, key, kind, value, timestamp, operation, actor)
			SELECT r.id, k.id, 's', ?, 1, 0, 0 FROM resources r, document_attribute_keys k
			WHERE r.iri = ? AND k.key = '$db.redirect'`, nil, iri+"/old", iri)
	}))
	_, err = srv.CreateRootIfAbsent(ctx, request("", "Blocked by redirect", base))
	require.Equal(t, codes.AlreadyExists, status.Code(err), "%v", err)
	require.NoError(t, srv.store.DB().WithTx(ctx, func(conn *sqlite.Conn) error {
		return sqlitex.Exec(conn, `DELETE FROM document_attributes WHERE resource = (SELECT id FROM resources WHERE iri = ?)`, nil, iri)
	}))

	// Two different first homes race. An exact retry of whichever wins is
	// successful; the other request must not leave its Change or Ref behind.
	attempts := []*daemon.CreateRootIfAbsentRequest{request("", "First", base), request("", "Second", base.Add(time.Millisecond))}
	type result struct {
		attempt *daemon.CreateRootIfAbsentRequest
		out     *daemon.CreateRootIfAbsentResponse
		err     error
	}

	start := make(chan struct{})
	results := make(chan result, len(attempts))
	for _, in := range attempts {
		go func() {
			<-start
			out, err := srv.CreateRootIfAbsent(ctx, in)
			results <- result{in, out, err}
		}()
	}

	close(start)
	var wins int

	for range attempts {
		res := <-results
		if res.err == nil {
			wins++
			require.Equal(t, res.attempt.Blobs[1].Cid, res.out.Version)
			retry, err := srv.CreateRootIfAbsent(ctx, res.attempt)
			require.NoError(t, err)
			require.Equal(t, res.out.Version, retry.Version)
			continue
		}

		require.Equal(t, codes.AlreadyExists, status.Code(res.err), "%v", res.err)
		for _, b := range res.attempt.Blobs[1:] {
			has, err := idx.Has(ctx, cid.MustParse(b.Cid))
			require.NoError(t, err)
			require.False(t, has, "loser wrote %s", b.Cid)
		}
	}

	require.Equal(t, 1, wins)
}
