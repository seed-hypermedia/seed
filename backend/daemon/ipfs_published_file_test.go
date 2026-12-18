package daemon

import (
	"bytes"
	"io"
	"math/rand"
	"net"
	"net/http"
	"strconv"
	"testing"

	"seed/backend/api/apitest"
	daemon "seed/backend/genproto/daemon/v1alpha"
	documents "seed/backend/genproto/documents/v3alpha"
	"seed/backend/ipfs"
	"seed/backend/util/must"

	dagtest "github.com/ipfs/boxo/ipld/merkledag/test"
	"github.com/ipfs/go-cid"
	format "github.com/ipfs/go-ipld-format"
	"github.com/multiformats/go-multicodec"
	"github.com/stretchr/testify/require"
)

// A client that chunks a file itself publishes the chunks and the root as blobs,
// then links the root from a comment. A public server must serve the whole file:
// the root has to be stored as dag-pb, so that its links to the chunks are known
// and the chunks become public along with it.
func TestServerModeServesPublishedChunkedFile(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	alice, doc := publishedFileServer(t)

	// 4 MiB is 16 chunks under one dag-pb root.
	content, root, chunks := chunkedTestFile(t, 7, 4*1024*1024)

	// Chunks go first and in their own requests: a large file does not fit one.
	half := len(chunks) / 2
	for _, batch := range [][]*daemon.Blob{chunks[:half], chunks[half:], {{Cid: root.Cid().String(), Data: root.RawData()}}} {
		_, err := alice.RPC.Daemon.StoreBlobs(ctx, &daemon.StoreBlobsRequest{Blobs: batch})
		require.NoError(t, err)
	}

	resp, _ := getPublishedFile(t, alice, root.Cid(), "")
	require.Equal(t, http.StatusNotFound, resp.StatusCode, "an upload that nothing public links is not public")

	linkFileFromComment(t, alice, doc, root.Cid())

	resp, got := getPublishedFile(t, alice, root.Cid(), "")
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.True(t, bytes.Equal(content, got), "the whole file must be served, got %d of %d bytes", len(got), len(content))
	// A player shows a duration and a seek bar only when it knows the length,
	// and plays in the page only when nothing asks for a download.
	require.Equal(t, int64(len(content)), resp.ContentLength)
	require.Empty(t, resp.Header.Get("Content-Disposition"))

	// A player seeks with range requests.
	resp, got = getPublishedFile(t, alice, root.Cid(), "bytes=3000000-3000099")
	require.Equal(t, http.StatusPartialContent, resp.StatusCode)
	require.Equal(t, content[3000000:3000100], got)
	require.Equal(t, int64(100), resp.ContentLength)
	require.Equal(t, "bytes 3000000-3000099/"+strconv.Itoa(len(content)), resp.Header.Get("Content-Range"))
}

// Clients used to publish every block of a chunked file under a raw CID, the
// root included. Such a file can't be served: the root is opaque, so nothing
// makes its chunks public. Publishing the root again under its dag-pb CID
// repairs it, with the comment that links it already in place.
func TestServerModeRepairsChunkedFilePublishedAsRaw(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	alice, doc := publishedFileServer(t)
	content, root, blobs := chunkedTestFile(t, 11, 2*1024*1024)

	rawRoot := cid.NewCidV1(cid.Raw, root.Cid().Hash())
	blobs = append(blobs, &daemon.Blob{Cid: rawRoot.String(), Data: root.RawData()})
	_, err := alice.RPC.Daemon.StoreBlobs(ctx, &daemon.StoreBlobsRequest{Blobs: blobs})
	require.NoError(t, err)

	linkFileFromComment(t, alice, doc, root.Cid())

	_, err = alice.RPC.Daemon.StoreBlobs(ctx, &daemon.StoreBlobsRequest{
		Blobs: []*daemon.Blob{{Cid: root.Cid().String(), Data: root.RawData()}},
	})
	require.NoError(t, err)

	resp, got := getPublishedFile(t, alice, root.Cid(), "")
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.True(t, bytes.Equal(content, got), "the whole file must be served, got %d of %d bytes", len(got), len(content))
}

// publishedFileServer starts a public server holding one public document.
func publishedFileServer(t *testing.T) (*App, *documents.Document) {
	t.Helper()

	cfg := makeTestConfig(t)
	cfg.Base.ServerMode = true
	app := makeTestApp(t, "alice", cfg, true)

	doc, err := createTestDocumentChange(t.Context(), t, app, &apitest.DocumentChangeRequest{
		SigningKeyName: "main",
		Account:        must.Do2(app.Storage.KeyStore().GetKey(t.Context(), "main")).String(),
		Path:           "/task",
		Changes: []*documents.DocumentChange{
			{Op: &documents.DocumentChange_SetMetadata_{
				SetMetadata: &documents.DocumentChange_SetMetadata{Key: "title", Value: "Task"},
			}},
		},
	})
	require.NoError(t, err)

	return app, doc
}

// chunkedTestFile chunks random content outside the daemon, as the web app, the
// CLI and the agents server do. It returns the content, the dag-pb root, and
// the chunks the root links, each under its own CID.
func chunkedTestFile(t *testing.T, seed int64, size int) ([]byte, format.Node, []*daemon.Blob) {
	t.Helper()

	content := make([]byte, size)
	_, err := io.ReadFull(rand.New(rand.NewSource(seed)), content) //nolint:gosec // Test data.
	require.NoError(t, err)

	dag := dagtest.Mock()
	root, err := ipfs.WriteUnixFSFile(dag, bytes.NewReader(content))
	require.NoError(t, err)

	codec, _ := ipfs.DecodeCID(root.Cid())
	require.Equal(t, multicodec.DagPb, codec)
	require.Greater(t, len(root.Links()), 1)

	chunks := make([]*daemon.Blob, 0, len(root.Links()))

	for _, link := range root.Links() {
		n, err := dag.Get(t.Context(), link.Cid)
		require.NoError(t, err)

		chunks = append(chunks, &daemon.Blob{Cid: n.Cid().String(), Data: n.RawData()})
	}

	return content, root, chunks
}

// linkFileFromComment publishes a public comment whose text links the file.
func linkFileFromComment(t *testing.T, app *App, doc *documents.Document, file cid.Cid) {
	t.Helper()

	_, err := app.RPC.DocumentsV3.CreateComment(t.Context(), &documents.CreateCommentRequest{
		SigningKeyName: "main",
		TargetAccount:  doc.Account,
		TargetPath:     doc.Path,
		TargetVersion:  doc.Version,
		Content: []*documents.BlockNode{
			{Block: &documents.Block{
				Id:   "c1",
				Type: "paragraph",
				Text: "Recording",
				Annotations: []*documents.Annotation{
					{Type: "Link", Link: "ipfs://" + file.String(), Starts: []int32{0}, Ends: []int32{9}},
				},
			}},
		},
	})
	require.NoError(t, err)
}

// publishedFileResponse is what the public /ipfs route answered.
type publishedFileResponse struct {
	StatusCode    int
	ContentLength int64
	Header        http.Header
}

// getPublishedFile requests a file over the public /ipfs route.
func getPublishedFile(t *testing.T, app *App, file cid.Cid, byteRange string) (publishedFileResponse, []byte) {
	t.Helper()

	port := app.HTTPListener.Addr().(*net.TCPAddr).Port
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://127.0.0.1:"+strconv.Itoa(port)+"/ipfs/"+file.String(), nil)
	require.NoError(t, err)

	if byteRange != "" {
		req.Header.Set("Range", byteRange)
	}

	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)

	body, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	require.NoError(t, resp.Body.Close())

	return publishedFileResponse{StatusCode: resp.StatusCode, ContentLength: resp.ContentLength, Header: resp.Header}, body
}
