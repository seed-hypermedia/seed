package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"regexp"
	"testing"
	"time"

	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/core/coretest"
	"seed/backend/storage"
	"seed/backend/util/dqb"
	"seed/backend/util/must"

	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

func TestInspect(t *testing.T) {
	alice := coretest.NewTester("alice").Account
	bob := coretest.NewTester("bob").Account
	carol := coretest.NewTester("carol").Account

	dataDir := t.TempDir()
	base := config.Base{DataDir: dataDir}

	_, err := openInspectDB(base)
	require.ErrorContains(t, err, "not initialized")

	ts := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	capability := must.Do2(blob.NewCapability(alice, bob.Principal(), alice.Principal(), "", blob.RoleWriter, "", ts))
	contact := must.Do2(blob.NewContact(alice, "", alice.Principal(), carol.Principal(), "Carol", nil, ts))
	renamed := must.Do2(blob.NewContact(alice, contact.TSID(), alice.Principal(), carol.Principal(), "Carol Renamed", nil, ts.Add(time.Second)))
	profile := must.Do2(blob.NewProfile(alice, "Alice Space", "", "", blob.ProfileSettings{}, ts))
	change := must.Do2(blob.NewChange(alice, cid.Undef, nil, 0, blob.ChangeBody{
		Ops: []blob.OpMap{must.Do2(blob.NewOpSetKey("name", "Doc"))},
	}, ts))
	ref := must.Do2(blob.NewRef(alice, 0, change.CID, alice.Principal(), "/doc", []cid.Cid{change.CID}, ts.Add(time.Minute), blob.VisibilityDefault))

	{
		store, err := storage.Open(dataDir, nil, nil, "error")
		require.NoError(t, err)

		require.NoError(t, dqb.GlobalQueries.Test(store.DB()), "inspect queries must match the schema")

		idx, err := blob.OpenIndex(t.Context(), store.DB(), zap.NewNop())
		require.NoError(t, err)
		idx.PlaceOnPutForTests()
		require.NoError(t, idx.PutMany(t.Context(), []blocks.Block{capability, contact, renamed, profile, change, ref}))
		require.NoError(t, store.Close())
	}

	pool, err := openInspectDB(base)
	require.NoError(t, err)
	defer pool.Close()

	conn, release, err := pool.ReadConn(t.Context())
	require.NoError(t, err)
	defer release()

	var out bytes.Buffer

	require.NoError(t, inspectCapabilities(conn, &out, bob.Principal()))
	require.Contains(t, out.String(), shortCID(capability.CID.String()))
	require.Contains(t, out.String(), "WRITER")
	require.Contains(t, out.String(), "2026-01-02T03:04:05Z")

	out.Reset()
	require.NoError(t, inspectCapabilities(conn, &out, carol.Principal()))
	require.NotContains(t, out.String(), shortCID(capability.CID.String()), "carol is neither issuer, delegate, nor space")

	out.Reset()
	require.NoError(t, inspectContacts(conn, &out, nil))
	require.Contains(t, out.String(), "Carol Renamed")
	require.NotContains(t, out.String(), shortCID(contact.CID.String()), "only the live version of a contact is listed")

	out.Reset()
	require.NoError(t, inspectSpaces(conn, &out, 0))
	// Space, name, docs, deleted, comments, caps, private.
	require.Regexp(t, regexp.MustCompile(regexp.QuoteMeta(shortPrincipal(alice.Principal().String()))+`\s+Alice Space\s+1\s+0\s+0\s+1\s+no\s`), out.String())

	out.Reset()
	require.NoError(t, inspectBlobs(conn, &out, "Contact", 10))
	require.Contains(t, out.String(), shortCID(contact.CID.String()))
	require.Contains(t, out.String(), shortCID(renamed.CID.String()))
	require.NotContains(t, out.String(), shortCID(capability.CID.String()))

	out.Reset()
	require.NoError(t, inspectBlobInfo(conn, &out, capability.CID))
	require.Contains(t, out.String(), "Capability")
	require.Contains(t, out.String(), `{"del":`, "info must show the indexed attributes")
	require.NotContains(t, out.String(), `"signer"`, "info must not dump the content")

	out.Reset()
	require.NoError(t, inspectBlobShow(conn, &out, capability.CID, formatJSON))
	require.Contains(t, out.String(), `"role": "WRITER"`)
	require.Contains(t, out.String(), `"delegate": {
    "$bytes": "`, "bytes must use the atproto $bytes form")
	require.NotContains(t, out.String(), `"/"`)

	out.Reset()
	require.NoError(t, inspectBlobShow(conn, &out, ref.CID, formatJSON))
	require.Contains(t, out.String(), `{
      "$link": "`+change.CID.String()+`"
    }`, "links must use the atproto $link form")

	out.Reset()
	require.NoError(t, inspectBlobShow(conn, &out, capability.CID, formatDAGJSON))
	require.Contains(t, out.String(), `"/": {`, "-f dag-json must keep DAG-JSON")

	out.Reset()
	require.NoError(t, inspectBlobShow(conn, &out, capability.CID, formatRaw))
	require.Equal(t, capability.Data, out.Bytes())

	out.Reset()
	require.NoError(t, inspectResources(conn, &out, "hm://"+alice.Principal().String()+"/", 10))
	require.Contains(t, out.String(), "hm://"+alice.Principal().String()+"/doc")

	out.Reset()
	require.NoError(t, inspectInfo(conn, &out, dataDir))
	require.Regexp(t, `(?m)^Documents\s+1$`, out.String())

	// The commands are reachable as noun groups, with the daemon flags before or after them.
	noDaemon := func(context.Context, config.Config) error { return nil }
	require.NoError(t, run(t.Context(), []string{"-data-dir", dataDir, "db", "info"}, &out, noDaemon))
	require.NoError(t, run(t.Context(), []string{"blobs", "ls", "-data-dir", dataDir, "-type", "Capability"}, &out, noDaemon))

	// A group without a subcommand prints its help.
	out.Reset()
	require.NoError(t, run(t.Context(), []string{"-data-dir", dataDir, "blobs"}, &out, noDaemon))
	require.Contains(t, out.String(), "Show the content of a blob")

	// A canceled context, as after Ctrl+C, stops a command before it reads anything.
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	require.ErrorIs(t, run(canceled, []string{"-data-dir", dataDir, "db", "info"}, &out, noDaemon), context.Canceled)

	// Short CIDs and accounts resolve like git's short hashes.
	c, err := resolveCID(conn, shortCID(capability.CID.String()))
	require.NoError(t, err)
	require.Equal(t, capability.CID, c)

	c, err = resolveCID(conn, capability.CID.String())
	require.NoError(t, err)
	require.Equal(t, capability.CID, c)

	// Every blake2b DAG-CBOR CID starts like this, so all our blobs match.
	_, err = resolveCID(conn, "bafy2bzace")
	require.ErrorContains(t, err, "ambiguous")

	_, err = resolveCID(conn, "bafy2bzaceaaaaaaaaaaaaaaaa")
	require.ErrorContains(t, err, "no blob")

	acc, err := resolvePrincipal(conn, shortPrincipal(bob.Principal().String()))
	require.NoError(t, err)
	require.Equal(t, bob.Principal(), acc)

	_, err = resolvePrincipal(conn, "z6Mk")
	require.ErrorContains(t, err, "ambiguous")

	out.Reset()
	require.NoError(t, run(t.Context(), []string{"-data-dir", dataDir, "blobs", "show", "-f", "raw", shortCID(capability.CID.String())}, &out, noDaemon))

	// A data directory of another schema version must be refused.
	require.NoError(t, os.WriteFile(filepath.Join(dataDir, "VERSION"), []byte("2024-10-19.01"), 0o600))
	_, err = openInspectDB(base)
	require.ErrorContains(t, err, "this build expects")
}
