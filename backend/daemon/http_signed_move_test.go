package daemon

import (
	"bytes"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strconv"
	"testing"
	"time"

	"seed/backend/api/apitest"
	"seed/backend/blob"
	"seed/backend/core"
	"seed/backend/core/coretest"
	daemonpb "seed/backend/genproto/daemon/v1alpha"
	documents "seed/backend/genproto/documents/v3alpha"

	"github.com/ipfs/go-cid"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestHTTPSignedMove(t *testing.T) {
	ctx := t.Context()
	cfg := makeTestConfig(t)
	cfg.ServerMode = true
	app := makeTestApp(t, "alice", cfg, true)
	key := coretest.NewTester("alice").Account
	space := key.Principal()

	publish := func(path string, visibility documents.ResourceVisibility) *documents.Document {
		t.Helper()
		doc, err := createTestDocumentChange(ctx, t, app, &apitest.DocumentChangeRequest{
			Account: space.String(), Path: path, SigningKeyName: "main", Visibility: visibility,
			Changes: []*documents.DocumentChange{
				{Op: &documents.DocumentChange_MoveBlock_{MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "a"}}},
				{Op: &documents.DocumentChange_ReplaceBlock{ReplaceBlock: &documents.Block{Id: "a", Type: "paragraph", Text: path}}},
			},
		})
		require.NoError(t, err)
		return doc
	}
	defaultVisibility := documents.ResourceVisibility_RESOURCE_VISIBILITY_DEFAULT
	publicVisibility := documents.ResourceVisibility_RESOURCE_VISIBILITY_PUBLIC
	publish("/dest", defaultVisibility)
	root := publish("/source", publicVisibility)
	child := publish("/source/child", publicVisibility)
	occupied := publish("/dest/occupied/extra", defaultVisibility)
	require.Equal(t, publicVisibility, root.Visibility)
	require.Equal(t, publicVisibility, child.Visibility)

	audience, err := core.PrincipalFromPeerID(app.Net.AddrInfo().ID)
	require.NoError(t, err)
	assertion := &blob.Capability{
		BaseBlob: blob.BaseBlob{Type: blob.TypeCapability, Signer: space, Ts: time.Now().Truncate(time.Millisecond)},
		Delegate: space,
		Audience: audience,
	}
	require.NoError(t, blob.Sign(key, assertion, &assertion.Sig))
	auth, err := app.RPC.Daemon.Authenticate(ctx, &daemonpb.AuthenticateRequest{
		Account: space, Timestamp: assertion.Ts.UnixMilli(), Signature: assertion.Sig,
	})
	require.NoError(t, err)

	build := func(to string) (signedMoveEnvelope, []cid.Cid) {
		t.Helper()
		payload := signedMovePayload{Space: space.String(), From: "/source", To: to}
		var cids []cid.Cid

		for _, item := range []struct {
			doc    *documents.Document
			suffix string
		}{{root, ""}, {child, "/child"}} {
			genesis, err := cid.Decode(item.doc.Genesis)
			require.NoError(t, err)
			heads, err := blob.Version(item.doc.Version).Parse()
			require.NoError(t, err)
			gen := item.doc.GetGenerationInfo().GetGeneration()
			at := time.Now().Add(time.Second).Round(blob.ClockPrecision)
			live, err := blob.NewRef(key, gen, genesis, space, to+item.suffix, heads, at, blob.VisibilityPublic)
			require.NoError(t, err)
			redirect, err := blob.NewRefRedirectWithVisibility(key, gen+1, genesis, space, "/source"+item.suffix, blob.RedirectTarget{Space: space, Path: to + item.suffix}, at, blob.VisibilityPublic)
			require.NoError(t, err)
			payload.Entries = append(payload.Entries, blob.SignedMoveEntry{Live: live.Data, Redirect: redirect.Data})
			cids = append(cids, live.CID, redirect.CID)
		}

		raw, err := json.Marshal(payload)
		require.NoError(t, err)
		sig, err := key.Sign(signedMoveDigest(raw))
		require.NoError(t, err)
		return signedMoveEnvelope{Payload: raw, Signature: sig}, cids
	}

	url := "http://127.0.0.1:" + strconv.Itoa(app.HTTPListener.Addr().(*net.TCPAddr).Port) + "/ipfs/document-move"
	client := &http.Client{Timeout: 5 * time.Second}
	post := func(token string, body signedMoveEnvelope, want int) {
		t.Helper()
		raw, err := json.Marshal(body)
		require.NoError(t, err)
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(raw))
		require.NoError(t, err)
		req.Header.Set("Content-Type", "application/json")

		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}

		resp, err := client.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		msg, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		require.Equal(t, want, resp.StatusCode, "%s", msg)
	}
	read := func(path string) (*documents.Document, error) {
		return app.RPC.DocumentsV3.GetDocument(ctx, &documents.GetDocumentRequest{Account: space.String(), Path: path})
	}
	assertVersion := func(path string, original *documents.Document) {
		t.Helper()
		doc, err := read(path)
		require.NoError(t, err)
		require.Equal(t, original.Version, doc.Version)
		require.Equal(t, original.Genesis, doc.Genesis)
		require.Equal(t, original.Visibility, doc.Visibility)
	}
	assertBlobs := func(cids []cid.Cid, want bool) {
		t.Helper()
		for _, c := range cids {
			has, err := app.Index.Has(ctx, c)
			require.NoError(t, err)
			require.Equal(t, want, has, "%s", c)
		}
	}

	move, moveCIDs := build("/dest/moved")
	post("", move, http.StatusUnauthorized)
	post("invalid", move, http.StatusUnauthorized)
	tampered := move
	var payload signedMovePayload

	require.NoError(t, json.Unmarshal(move.Payload, &payload))
	payload.Entries = payload.Entries[:1]
	tampered.Payload, err = json.Marshal(payload)
	require.NoError(t, err)
	post(auth.BearerToken, tampered, http.StatusForbidden)
	assertBlobs(moveCIDs, false)

	collision, failedCIDs := build("/dest/occupied")
	post(auth.BearerToken, collision, http.StatusConflict)
	assertVersion("/source", root)
	assertVersion("/source/child", child)
	assertVersion("/dest/occupied/extra", occupied)
	for _, p := range []string{"/dest/occupied", "/dest/occupied/child"} {
		_, err := read(p)
		require.Equal(t, codes.NotFound, status.Code(err))
	}

	assertBlobs(failedCIDs, false)

	post(auth.BearerToken, move, http.StatusNoContent)
	assertVersion("/dest/moved", root)
	assertVersion("/dest/moved/child", child)
	assertBlobs(moveCIDs, true)
	for _, suffix := range []string{"", "/child"} {
		info, err := app.RPC.DocumentsV3.GetDocumentInfo(ctx, &documents.GetDocumentInfoRequest{Account: space.String(), Path: "/source" + suffix})
		require.NoError(t, err)
		require.Equal(t, "/dest/moved"+suffix, info.GetRedirectInfo().GetPath())
	}
}
