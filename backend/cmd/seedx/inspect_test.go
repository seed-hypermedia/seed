package main

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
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
	// The document is deleted, then created again as a new generation with its own genesis.
	tombstone := must.Do2(blob.NewRef(alice, 0, change.CID, alice.Principal(), "/doc", nil, ts.Add(2*time.Minute), blob.VisibilityDefault))
	change2 := must.Do2(blob.NewChange(alice, cid.Undef, nil, 0, blob.ChangeBody{
		Ops: []blob.OpMap{must.Do2(blob.NewOpSetKey("name", "Doc again"))},
	}, ts.Add(3*time.Minute)))
	ref2 := must.Do2(blob.NewRef(alice, 1, change2.CID, alice.Principal(), "/doc", []cid.Cid{change2.CID}, ts.Add(4*time.Minute), blob.VisibilityDefault))
	// /copy republishes /doc, and /moved redirects to it.
	republish := must.Do2(blob.NewRefRedirect(alice, 0, change2.CID, alice.Principal(), "/copy", blob.RedirectTarget{Path: "/doc", Republish: true}, ts.Add(5*time.Minute), blob.VisibilityDefault))
	redirect := must.Do2(blob.NewRefRedirect(alice, 0, change2.CID, alice.Principal(), "/moved", blob.RedirectTarget{Path: "/doc"}, ts.Add(5*time.Minute), blob.VisibilityDefault))
	// Carol's space turns private and names its server in a later Profile.
	carolProfile := must.Do2(blob.NewProfile(carol, "Carol", "", "", blob.ProfileSettings{}, ts))
	carolPrivate := must.Do2(blob.NewProfile(carol, "Carol Private", "", "", blob.ProfileSettings{Private: true, SiteURL: "https://carol.example"}, ts.Add(time.Minute)))
	// A Ref whose head the node doesn't have waits in the stash.
	unseen := must.Do2(blob.NewChange(alice, cid.Undef, nil, 0, blob.ChangeBody{
		Ops: []blob.OpMap{must.Do2(blob.NewOpSetKey("name", "Pending"))},
	}, ts))
	pending := must.Do2(blob.NewRef(alice, 0, unseen.CID, alice.Principal(), "/pending", []cid.Cid{unseen.CID}, ts, blob.VisibilityDefault))

	{
		store, err := storage.Open(dataDir, nil, nil, "error")
		require.NoError(t, err)

		require.NoError(t, dqb.GlobalQueries.Test(store.DB()), "inspect queries must match the schema")

		idx, err := blob.OpenIndex(t.Context(), store.DB(), zap.NewNop())
		require.NoError(t, err)
		idx.PlaceOnPutForTests()
		require.NoError(t, idx.PutMany(t.Context(), []blocks.Block{capability, contact, renamed, profile, change, ref, tombstone, change2, ref2, republish, redirect, pending, carolProfile, carolPrivate}))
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
	require.Regexp(t, regexp.MustCompile(regexp.QuoteMeta(shortPrincipal(alice.Principal().String()))+`\s+Alice Space\s+2\s+1\s+0\s+1\s+no\s`), out.String())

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
	require.Regexp(t, `(?m)^Documents\s+2$`, out.String())

	// A document's history shows each generation, which one the node reads, and the Refs that moved them.
	doc := blob.IRI("hm://" + alice.Principal().String() + "/doc")
	out.Reset()
	require.NoError(t, inspectResourceInfo(conn, &out, doc))
	require.Regexp(t, `(?m)^State\s+live$`, out.String())
	require.Regexp(t, `(?m)^\s*1\s+`+shortCID(change2.CID.String())+`\s+1\s+1\s+`+shortCID(change2.CID.String())+`\s.*\sno\s+yes$`, out.String(), "the new generation is live and read")
	require.Regexp(t, `(?m)^\s*0\s+`+shortCID(change.CID.String())+`\s.*\syes\s+no$`, out.String(), "the old generation is deleted and not read")
	require.Regexp(t, shortCID(tombstone.CID.String())+`\s+\S+\s+0\s+\S+\s+tombstone\s+0\s+default`, out.String())
	require.Regexp(t, shortCID(ref2.CID.String())+`\s+\S+\s+1\s+\S+\s+heads\s+1\s+default`, out.String())

	out.Reset()
	require.NoError(t, inspectResourceChanges(conn, &out, doc))
	require.Regexp(t, `(?s)Generation 0.*`+shortCID(change.CID.String())+`\s+\S+\s+0\s+yes.*Generation 1.*`+shortCID(change2.CID.String())+`\s+\S+\s+0\s+yes`, out.String())

	// A republish is a redirect that says so, and neither is a tombstone.
	out.Reset()
	require.NoError(t, inspectResourceInfo(conn, &out, blob.IRI("hm://"+alice.Principal().String()+"/copy")))
	require.Regexp(t, shortCID(republish.CID.String())+`.*\srepublish of hm://`+alice.Principal().String()+`/doc\s+0\s`, out.String())

	out.Reset()
	require.NoError(t, inspectResourceInfo(conn, &out, blob.IRI("hm://"+alice.Principal().String()+"/moved")))
	require.Regexp(t, shortCID(redirect.CID.String())+`.*\sredirect to hm://`+alice.Principal().String()+`/doc\s+0\s`, out.String())
	// The stash says what each blob waits for.
	out.Reset()
	require.NoError(t, inspectStashed(conn, &out, "", 0))
	require.Regexp(t, shortCID(pending.CID.String())+`\s+Ref\s+`+shortPrincipal(alice.Principal().String())+`\s+FailedPrecondition\s+blob `+shortCID(unseen.CID.String())+`\s+0\s`, out.String())

	out.Reset()
	require.NoError(t, inspectStashed(conn, &out, "BadData", 0))
	require.NotContains(t, out.String(), shortCID(pending.CID.String()))

	out.Reset()
	require.NoError(t, inspectBlobInfo(conn, &out, pending.CID))
	require.Regexp(t, `(?m)^Waits for\s+blob `+shortCID(unseen.CID.String())+`$`, out.String())

	n, err := countWaitingFor(conn, unseen.CID.String())
	require.NoError(t, err)
	require.Equal(t, int64(1), n, "the missing head blocks the stashed Ref")

	// Profiles, newest first, mark the latest.
	out.Reset()
	require.NoError(t, inspectSpaceProfiles(conn, &out, carol.Principal()))
	require.Regexp(t, `(?s)`+shortCID(carolPrivate.CID.String())+`\s+Carol Private\s+-\s+-\s+yes\s+https://carol.example\s+-\s+yes\n.*`+shortCID(carolProfile.CID.String())+`\s+Carol\s+-\s+-\s+no\s+-\s+-\s+no\n`, out.String())

	// Members can write in the default area of a private space. Its server can only read.
	out.Reset()
	require.NoError(t, inspectSpaceInfo(conn, &out, carol.Principal()))
	require.Regexp(t, `(?m)^Private\s+yes`, out.String())
	require.Regexp(t, `(?m)^Site URL in Profiles\s+https://carol.example \(Profile `+shortCID(carolPrivate.CID.String())+`\)$`, out.String())
	require.Regexp(t, `(?m)^Name\s+Carol Private$`, out.String())
	require.Regexp(t, `(?m)^default\s+domain:carol.example read, space:`+shortPrincipal(carol.Principal().String())+` write\s+no\s`, out.String())
	require.Regexp(t, `(?m)^public\s+anyone write, .*\s+yes\s`, out.String())

	// A writer Capability for the whole space makes bob a private member, and his access traces to it.
	out.Reset()
	require.NoError(t, inspectSpaceAccess(conn, &out, alice.Principal(), blob.KeyNode(bob.Principal())))
	require.Regexp(t, `(?m)^private\s+yes\s+write\s+area:`+shortPrincipal(alice.Principal().String())+`/private → space:`+shortPrincipal(alice.Principal().String())+` \(write\) → key:`+shortPrincipal(bob.Principal().String())+` \(write\)$`, out.String())
	require.Contains(t, out.String(), "blob "+shortCID(capability.CID.String()))
	require.Contains(t, out.String(), "Private member: yes")

	out.Reset()
	require.NoError(t, inspectSpaceAccess(conn, &out, alice.Principal(), blob.KeyNode(carol.Principal())))
	require.Regexp(t, `(?m)^public\s+yes\s+none\s+everyone reads it$`, out.String())
	require.Regexp(t, `(?m)^private\s+no\s+none\s+no delegation reaches it$`, out.String())
	require.Contains(t, out.String(), "Private member: no")

	// A claim is live where it applied, and the changes it names are live through it.
	out.Reset()
	require.NoError(t, inspectBlobInfo(conn, &out, change2.CID))
	require.Regexp(t, `area:`+shortPrincipal(alice.Principal().String())+`/default\s+yes\s+linked from `+shortCID(ref2.CID.String())+` by ref/head\s+yes\s`, out.String())

	_, err = iriArg("resources info", []string{"hm://example.com/doc"})
	require.ErrorContains(t, err, "name the account")

	// The commands are reachable as noun groups, with the daemon flags before or after them.
	noDaemon := func(context.Context, config.Config) error { return nil }
	require.NoError(t, run(t.Context(), []string{"--data-dir", dataDir, "db", "info"}, &out, io.Discard, noDaemon))
	require.NoError(t, run(t.Context(), []string{"blobs", "ls", "--data-dir", dataDir, "--type", "Capability"}, &out, io.Discard, noDaemon))

	// A group without a subcommand prints its help.
	out.Reset()
	require.NoError(t, run(t.Context(), []string{"--data-dir", dataDir, "blobs"}, &out, io.Discard, noDaemon))
	require.Contains(t, out.String(), "Show the content of a blob")

	// A canceled context, as after Ctrl+C, stops a command before it reads anything.
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	require.ErrorIs(t, run(canceled, []string{"--data-dir", dataDir, "db", "info"}, &out, io.Discard, noDaemon), context.Canceled)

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

	// blobs show prints only the blob to stdout, so it pipes, and names the full CID on stderr.
	var errOut bytes.Buffer
	out.Reset()
	require.NoError(t, run(t.Context(), []string{"--data-dir", dataDir, "blobs", "show", "-f", "raw", shortCID(capability.CID.String())}, &out, &errOut, noDaemon))
	require.Equal(t, capability.Data, out.Bytes())
	require.Equal(t, "blob "+capability.CID.String()+"\n", errOut.String())

	// On a terminal both streams interleave, and the CID comes last, so it stays on screen after a long blob.
	out.Reset()
	require.NoError(t, run(t.Context(), []string{"--data-dir", dataDir, "blobs", "show", shortCID(capability.CID.String())}, &out, &out, noDaemon))
	require.True(t, strings.HasPrefix(out.String(), "{"), out.String())
	require.True(t, strings.HasSuffix(out.String(), "}\nblob "+capability.CID.String()+"\n"), out.String())

	// A data directory of another schema version must be refused.
	require.NoError(t, os.WriteFile(filepath.Join(dataDir, "VERSION"), []byte("2024-10-19.01"), 0o600))
	_, err = openInspectDB(base)
	require.ErrorContains(t, err, "this build expects")
}
