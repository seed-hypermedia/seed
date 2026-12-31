package main

import (
	"context"
	"fmt"
	"net"
	"strconv"
	"strings"
	"testing"
	"time"

	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/core"
	"seed/backend/core/coretest"
	"seed/backend/core/keystore"
	"seed/backend/daemon"
	documents "seed/backend/genproto/documents/v3alpha"
	"seed/backend/storage"
	"seed/backend/testutil"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/ipfs/boxo/ipld/merkledag"
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
)

// startDaemon runs a daemon for the test user on a new data directory.
func startDaemon(t *testing.T, name string) *daemon.App {
	t.Helper()

	cfg := config.Default()
	cfg.HTTP.Port = 0
	cfg.GRPC.Port = 0
	cfg.Base.DataDir = testutil.MakeRepoPath(t)
	cfg.P2P.Port = 0
	cfg.P2P.BootstrapPeers = nil
	cfg.P2P.NoRelay = true
	cfg.P2P.NoMetrics = true

	ctx, cancel := context.WithCancel(context.Background())

	u := coretest.NewTester(name)

	repo, err := storage.Open(cfg.Base.DataDir, u.Device.Libp2pKey(), keystore.NewMemory(), "error")
	require.NoError(t, err)

	app, err := daemon.Load(ctx, cfg, repo)
	require.NoError(t, err)
	t.Cleanup(func() {
		cancel()
		_ = app.Wait()
		_ = repo.Close()
	})

	return app
}

// noBootstrap keeps pull from connecting to Seed's gateways.
const noBootstrap = "--p2p.bootstrap-peers=none"

// addr is the multiaddr seedx dials to reach the app.
func addr(t *testing.T, app *daemon.App) string {
	t.Helper()

	info := app.Net.AddrInfo()
	require.NotEmpty(t, info.Addrs)

	return fmt.Sprintf("%s/p2p/%s", info.Addrs[0], info.ID)
}

// putDoc places a document in the default area of the key's space.
func putDoc(t *testing.T, app *daemon.App, kp *core.KeyPair, path, title string) {
	t.Helper()
	putDocIn(t, app, kp, blob.AreaDefault, path, title)
}

// putDocIn places a document in an area of the key's space.
func putDocIn(t *testing.T, app *daemon.App, kp *core.KeyPair, kind blob.AreaKind, path, title string) {
	t.Helper()

	ts := time.Now().Round(blob.ClockPrecision)

	op, err := blob.NewOpSetKey("title", title)
	require.NoError(t, err)

	ch, err := blob.NewChange(kp, cid.Undef, nil, 0, blob.ChangeBody{OpCount: 1, Ops: []blob.OpMap{op}}, ts)
	require.NoError(t, err)

	visibility := blob.VisibilityDefault
	if kind == blob.AreaPrivate {
		visibility = blob.VisibilityPrivate
	}

	ref, err := blob.NewRef(kp, ts.UnixMilli(), ch.CID, kp.Principal(), path, []cid.Cid{ch.CID}, ts.Add(blob.ClockPrecision), visibility)
	require.NoError(t, err)

	require.NoError(t, app.Index.Place(t.Context(), blob.Send{
		Area:   blob.Area{Space: kp.Principal(), Kind: kind},
		Origin: blob.OriginLocal,
	}, []blocks.Block{ch, ref}))
}

// TestPullPush pulls a document tree from one daemon into a new data
// directory, then pushes it from there to another daemon, which then shows
// the documents.
func TestPullPush(t *testing.T) {
	clearSeedEnv(t)

	alice := startDaemon(t, "alice")
	carol := startDaemon(t, "carol")

	kp := coretest.NewTester("alice").Account
	space := "hm://" + kp.Principal().String()

	putDoc(t, alice, kp, "/a", "A")
	putDoc(t, alice, kp, "/a/b", "B")
	putDoc(t, alice, kp, "/c", "C")

	dataDir := t.TempDir()
	keys := t.TempDir()

	// Pull and push report on stderr, and print nothing to stdout.
	seedx := func(args ...string) string {
		_, stdout, stderr, err := runSeedx(t, append([]string{"--data-dir", dataDir, "--log-level", "error"}, args...))
		require.NoError(t, err, stderr)
		require.Empty(t, stdout)
		return stderr
	}

	pull := func(args ...string) string {
		return seedx(append([]string{"pull", "--keystore-dir", keys, noBootstrap, "--peer", addr(t, alice)}, args...)...)
	}

	out := pull("-r", space+"/a")
	require.Contains(t, out, "pull: fetched")

	// The subtree came, and the sibling didn't.
	got := localDocs(t, dataDir)
	require.Equal(t, []string{space + "/a", space + "/a/b"}, got)

	// Pulling again finds nothing new.
	out = pull("-r", space+"/a")
	require.Contains(t, out, "pull: fetched 0 blobs")

	seedx("push", "--keystore-dir", keys, "-r", addr(t, carol), space+"/a")

	for _, path := range []string{"/a", "/a/b"} {
		doc, err := carol.RPC.DocumentsV3.GetDocument(t.Context(), &documents.GetDocumentRequest{Account: kp.Principal().String(), Path: path})
		require.NoError(t, err, path)
		require.Equal(t, path, doc.Path)
	}

	_, err := carol.RPC.DocumentsV3.GetDocument(t.Context(), &documents.GetDocumentRequest{Account: kp.Principal().String(), Path: "/c"})
	require.Error(t, err, "the push must not send what it wasn't asked to")

	// -space takes the whole space of the document it names.
	pull("--space", space+"/a")
	require.Equal(t, []string{space + "/a", space + "/a/b", space + "/c"}, localDocs(t, dataDir))
}

// TestPushCompletesFiles pushes a document whose writes the peer already
// holds, without its image. Equal ranges say nothing about files, so the
// push must still deliver the image, such as after an interrupted push.
func TestPushCompletesFiles(t *testing.T) {
	clearSeedEnv(t)

	alice := startDaemon(t, "alice")
	carol := startDaemon(t, "carol")

	kp := coretest.NewTester("alice").Account
	area := blob.Area{Space: kp.Principal(), Kind: blob.AreaDefault}

	img := merkledag.NewRawNode([]byte("the image's bytes"))

	ts := time.Now().Round(blob.ClockPrecision)
	ch, err := blob.NewChange(kp, cid.Undef, nil, 0, blob.ChangeBody{OpCount: 1, Ops: []blob.OpMap{
		blob.NewOpReplaceBlock(blob.Block{ID_Good: "img", Type: "Image", Link: "ipfs://" + img.Cid().String()}),
	}}, ts)
	require.NoError(t, err)
	ref, err := blob.NewRef(kp, ts.UnixMilli(), ch.CID, kp.Principal(), "/a", []cid.Cid{ch.CID}, ts.Add(blob.ClockPrecision), blob.VisibilityDefault)
	require.NoError(t, err)

	require.NoError(t, alice.Index.Place(t.Context(), blob.Send{Area: area, Origin: blob.OriginLocal}, []blocks.Block{img, ch, ref}))
	require.NoError(t, carol.Index.Place(t.Context(), blob.Send{Area: area, Origin: blob.OriginLocal}, []blocks.Block{ch, ref}))

	// Carol needs Bob's grant to index his comment's image link, even
	// though the push names only Alice's document.
	bob := coretest.NewTester("bob")
	putDoc(t, alice, bob.Account, "", "Bob")
	grant, err := blob.NewCapability(bob.Account, bob.Device.Principal(), bob.Account.Principal(), "", blob.RoleAgent, "", ts)
	require.NoError(t, err)
	public := blob.Area{Space: bob.Account.Principal(), Kind: blob.AreaPublic}
	require.NoError(t, alice.Index.Place(t.Context(), blob.Send{Area: public, Origin: blob.OriginLocal}, []blocks.Block{grant}))
	photo := merkledag.NewRawNode([]byte("Bob's photo"))
	comment, err := blob.NewComment(bob.Device, "", bob.Account.Principal(), kp.Principal(), "/a", []cid.Cid{ch.CID}, cid.Undef, cid.Undef,
		[]blob.CommentBlock{{Block: blob.Block{Type: "Image", Link: "ipfs://" + photo.Cid().String()}}}, blob.VisibilityDefault, ts.Add(2*blob.ClockPrecision))
	require.NoError(t, err)
	require.NoError(t, alice.Index.Place(t.Context(), blob.Send{Area: area, Origin: blob.OriginLocal}, []blocks.Block{photo, comment}))

	has, err := carol.Index.Has(t.Context(), img.Cid())
	require.NoError(t, err)
	require.False(t, has)

	dataDir := t.TempDir()
	keys := t.TempDir()

	seedx := func(args ...string) {
		_, _, out, err := runSeedx(t, append([]string{"--data-dir", dataDir, "--log-level", "error"}, args...))
		require.NoError(t, err, out)
	}

	space := "hm://" + kp.Principal().String()
	author := "hm://" + bob.Account.Principal().String()
	seedx("pull", "--keystore-dir", keys, noBootstrap, "--peer", addr(t, alice), space+"/a", author)
	seedx("push", "--keystore-dir", keys, addr(t, carol), space+"/a")

	for _, b := range []blocks.Block{img, comment, grant, photo} {
		got, err := carol.Index.Get(t.Context(), b.Cid())
		require.NoError(t, err, "one push must deliver %s", b.Cid())
		require.Equal(t, b.RawData(), got.RawData())
	}

	_, err = carol.RPC.DocumentsV3.GetDocument(t.Context(), &documents.GetDocumentRequest{Account: bob.Account.Principal().String()})
	require.Error(t, err, "the grant must not bring along Bob's home document")
}

// TestPullPrivate pulls a private document from its space's server into a
// new data directory, named by its web URL on the server alone. The first
// pass brings the space's Profile, which names the server, so the second
// pass may ask it for the private area. Only a data directory that holds a
// member's key gets the document.
func TestPullPrivate(t *testing.T) {
	clearSeedEnv(t)

	server := startDaemon(t, "carol")
	siteURL := "http://127.0.0.1:" + strconv.Itoa(server.HTTPListener.Addr().(*net.TCPAddr).Port)

	kp := coretest.NewTester("alice").Account
	space := "hm://" + kp.Principal().String()

	profile, err := blob.NewProfile(kp, "Alice", "", "", blob.ProfileSettings{Private: true, SiteURL: siteURL}, time.Now().Round(blob.ClockPrecision))
	require.NoError(t, err)
	require.NoError(t, server.Index.Place(t.Context(), blob.Send{
		Area:   blob.Area{Space: kp.Principal(), Kind: blob.AreaPublic},
		Origin: blob.OriginLocal,
	}, []blocks.Block{profile}))

	putDocIn(t, server, kp, blob.AreaPrivate, "/secret", "Secret")

	webURL := siteURL + "/hm/" + kp.Principal().String() + "/secret"

	pull := func(withKey bool) ([]string, error) {
		dataDir := t.TempDir()
		keys := t.TempDir()

		if withKey {
			ks, err := keystore.NewFile(keys)
			require.NoError(t, err)
			require.NoError(t, ks.StoreKey(t.Context(), "main", kp))
		}

		_, _, out, err := runSeedx(t, []string{"--data-dir", dataDir, "--log-level", "error", "pull", "--keystore-dir", keys, noBootstrap, webURL})
		if err != nil {
			err = fmt.Errorf("%w\n%s", err, out)
		}

		return localDocs(t, dataDir), err
	}

	got, err := pull(true)
	require.NoError(t, err)
	require.Equal(t, []string{space + "/secret"}, got, "a member's data directory must get the private document")

	got, err = pull(false)
	require.ErrorContains(t, err, "1 of the 1 resources aren't here", "pull must say what didn't come")
	require.Empty(t, got, "without a member's key, the private document must not come")
}

// TestPullRefusesPeerOnOtherNetwork checks that pull says when the peer is
// on another network, and what sets this node's, instead of timing out on
// its first call. The flag it suggests must fix it.
func TestPullRefusesPeerOnOtherNetwork(t *testing.T) {
	clearSeedEnv(t)

	alice := startDaemon(t, "alice")
	kp := coretest.NewTester("alice").Account
	putDoc(t, alice, kp, "/a", "A")

	t.Setenv("SEED_P2P_TESTNET_NAME", "dev")

	pull := func(args ...string) (string, error) {
		args = append([]string{"--data-dir", t.TempDir(), "--log-level", "error", "pull", "--keystore-dir", t.TempDir(), noBootstrap, "--peer", addr(t, alice)}, args...)
		_, _, out, err := runSeedx(t, append(args, "hm://"+kp.Principal().String()+"/a"))
		return out, err
	}

	out, err := pull()
	require.ErrorContains(t, err, `it's on mainnet and this node is on testnet "dev", which SEED_P2P_TESTNET_NAME sets`, out)
	require.ErrorContains(t, err, `pass --p2p.testnet-name="" to join`, out)

	out, err = pull("--p2p.testnet-name=")
	require.NoError(t, err, out)
}

// TestPing pings a daemon, which replies, and says when pull and push can't
// sync with it because it's on another network.
func TestPing(t *testing.T) {
	clearSeedEnv(t)

	app := startDaemon(t, "alice")

	_, out, _, err := runSeedx(t, []string{"--log-level", "error", "ping", "-c", "2", addr(t, app)})
	require.NoError(t, err, out)
	require.Equal(t, 2, strings.Count(out, "reply from"), out)
	require.Contains(t, out, "2 replies", out)
	require.NotContains(t, out, "can't sync", out)

	_, out, _, err = runSeedx(t, []string{"--log-level", "error", "ping", "-c", "1", "--p2p.testnet-name", "other", addr(t, app)})
	require.NoError(t, err, out)
	require.Contains(t, out, "can't sync", out)
	require.Contains(t, out, "reply from", out)
}

// localDocs lists the documents the data directory holds.
func localDocs(t *testing.T, dataDir string) []string {
	t.Helper()

	db, err := storage.OpenSQLite("file:"+storage.SQLitePath(dataDir), sqlite.SQLITE_OPEN_READONLY|sqlite.SQLITE_OPEN_URI|sqlite.SQLITE_OPEN_NOMUTEX, 1)
	require.NoError(t, err)
	defer db.Close()

	conn, release, err := db.ReadConn(t.Context())
	require.NoError(t, err)
	defer release()

	var out []string

	require.NoError(t, sqlitex.Exec(conn, `
		SELECT r.iri FROM document_generations dg JOIN resources r ON r.id = dg.resource
		WHERE NOT dg.is_deleted ORDER BY r.iri
	`, func(stmt *sqlite.Stmt) error {
		out = append(out, stmt.ColumnText(0))
		return nil
	}))

	return out
}
