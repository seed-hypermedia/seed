package daemon

import (
	"bytes"
	"io"
	"math/rand"
	"net"
	"net/http"
	"strconv"
	"testing"
	"time"

	"seed/backend/api/apitest"
	daemon "seed/backend/genproto/daemon/v1alpha"
	documents "seed/backend/genproto/documents/v3alpha"
	"seed/backend/ipfs"
	"seed/backend/util/must"

	mdtest "github.com/ipfs/boxo/ipld/merkledag/test"
	format "github.com/ipfs/go-ipld-format"
	"github.com/multiformats/go-multicodec"
	"github.com/stretchr/testify/require"
)

// TestServerModeServesMultiBlockFilePublishedAsBlobs covers how agents and web clients upload a file:
// they chunk it into UnixFS blocks themselves and send every block through StoreBlobs, then publish a
// document that links the file's ipfs:// root. A file larger than one chunk has a dag-pb root over raw
// leaves; once a public document links it, the server-mode /ipfs route must serve the whole file.
func TestServerModeServesMultiBlockFilePublishedAsBlobs(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	cfg := makeTestConfig(t)
	cfg.Base.ServerMode = true
	alice := makeTestApp(t, "alice", cfg, true)

	// About 600 KB of distinct bytes: three 256 KiB chunks under a dag-pb root.
	content := make([]byte, 600_000)
	_, err := rand.New(rand.NewSource(7)).Read(content)
	require.NoError(t, err)

	dag := mdtest.Mock()
	root, err := ipfs.WriteUnixFSFile(dag, bytes.NewReader(content))
	require.NoError(t, err)
	require.Equal(t, uint64(multicodec.DagPb), root.Cid().Prefix().Codec, "a multi-chunk file must have a dag-pb root")

	var blobs []*daemon.Blob
	var collect func(format.Node)

	collect = func(n format.Node) {
		for _, l := range n.Links() {
			child, err := l.GetNode(ctx, dag)
			require.NoError(t, err)
			collect(child)
		}

		blobs = append(blobs, &daemon.Blob{Cid: n.Cid().String(), Data: n.RawData()})
	}
	collect(root)
	require.Greater(t, len(blobs), 2, "the file must span several blocks")

	_, err = alice.RPC.Daemon.StoreBlobs(ctx, &daemon.StoreBlobsRequest{Blobs: blobs})
	require.NoError(t, err)

	fileURL := "ipfs://" + root.Cid().String()
	_, err = createTestDocumentChange(ctx, t, alice, &apitest.DocumentChangeRequest{
		Account:        must.Do2(alice.Storage.KeyStore().GetKey(ctx, "main")).String(),
		Path:           "/with-image",
		SigningKeyName: "main",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_MoveBlock_{
				MoveBlock: &documents.DocumentChange_MoveBlock{BlockId: "img", Parent: "", LeftSibling: ""},
			}},
			{Op: &documents.DocumentChange_ReplaceBlock{
				ReplaceBlock: &documents.Block{Id: "img", Type: "Image", Link: fileURL},
			}},
		},
	})
	require.NoError(t, err)

	port := alice.HTTPListener.Addr().(*net.TCPAddr).Port
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Get("http://127.0.0.1:" + strconv.Itoa(port) + "/ipfs/" + root.Cid().String())
	require.NoError(t, err)
	defer resp.Body.Close()
	got, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	require.Equal(t, http.StatusOK, resp.StatusCode, "the linked file must be served: %s", got)
	require.True(t, bytes.Equal(content, got), "the served file must be the uploaded bytes")
}
