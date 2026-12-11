package hmnet

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"io/ioutil"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"seed/backend/blob"
	"seed/backend/core/coretest"
	"seed/backend/ipfs"
	"seed/backend/logging"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/ipfs/boxo/blockstore"
	uio "github.com/ipfs/boxo/ipld/unixfs/io"
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/ipfs/go-datastore"
	"github.com/ipfs/go-datastore/sync"
	ipld "github.com/ipfs/go-ipld-format"
	crypto "github.com/libp2p/go-libp2p/core/crypto"
	"github.com/libp2p/go-libp2p/p2p/host/peerstore/pstoremem"
	"github.com/multiformats/go-multiaddr"
	"github.com/stretchr/testify/require"
)

const (
	fileBoundary = 100000
	fileCID      = "bafybeiecq2irw4fl5vunnxo6cegoutv4de63h7n27tekkjtak3jrvrzzhe"
)

var akey = coretest.NewTester("alice").Device.Libp2pKey()

func TestAddFile(t *testing.T) {
	server := makeManager(t, akey)
	fileBytes, err := createFile0toBound(fileBoundary)
	require.NoError(t, err)
	fileReader := bytes.NewReader(fileBytes)
	node, _, err := server.addFile(fileReader)
	require.NoError(t, err)
	size, err := node.Size()
	require.NoError(t, err)
	require.Greater(t, int(size), len(fileBytes))
	cid := node.Cid().String()
	require.Equal(t, fileCID, cid)
}
func TestPostGet(t *testing.T) {
	server := makeManager(t, akey)
	fileBytes, err := createFile0toBound(fileBoundary)
	require.NoError(t, err)
	router := http.NewServeMux()
	router.HandleFunc("/ipfs/file-upload", server.UploadFile)
	router.HandleFunc("/ipfs/{cid}", server.GetFile)
	const port = 8085
	srv := &http.Server{
		Addr:         ":" + strconv.Itoa(port),
		ReadTimeout:  5 * time.Second,
		WriteTimeout: 10 * time.Second,
		Handler:      router,
	}

	lis, err := net.Listen("tcp", srv.Addr)
	require.NoError(t, err)

	go func() { _ = srv.Serve(lis) }()

	t.Cleanup(func() {
		require.NoError(t, srv.Shutdown(context.Background()))
	})

	res := makeRequest(t, "POST", uploadURL, fileBytes, router)
	require.Equal(t, http.StatusCreated, res.Code)
	responseData, err := ioutil.ReadAll(res.Body)
	require.NoError(t, err)
	require.Equal(t, fileCID, string(responseData))
	res = makeRequest(t, "GET", "/ipfs/"+string(responseData), nil, router)
	require.Equal(t, http.StatusOK, res.Code)
	require.Equal(t, fileBytes, res.Body.Bytes())
}

func TestRangeRequests(t *testing.T) {
	server := makeManager(t, akey)
	fileBytes, err := createFile0toBound(fileBoundary)
	require.NoError(t, err)
	router := http.NewServeMux()
	router.HandleFunc("/ipfs/file-upload", server.UploadFile)
	router.HandleFunc("/ipfs/{cid}", server.GetFile)
	const port = 8086
	srv := &http.Server{
		Addr:         ":" + strconv.Itoa(port),
		ReadTimeout:  5 * time.Second,
		WriteTimeout: 10 * time.Second,
		Handler:      router,
	}

	lis, err := net.Listen("tcp", srv.Addr)
	require.NoError(t, err)

	go func() { _ = srv.Serve(lis) }()

	t.Cleanup(func() {
		require.NoError(t, srv.Shutdown(context.Background()))
	})

	// First upload the file
	res := makeRequest(t, "POST", uploadURL, fileBytes, router)
	require.Equal(t, http.StatusCreated, res.Code)
	cid := res.Body.String()

	// Test full file request
	res = makeRequest(t, "GET", "/ipfs/"+cid, nil, router)
	require.Equal(t, http.StatusOK, res.Code)
	require.Equal(t, fileBytes, res.Body.Bytes())

	// Test range request for first 100 bytes
	req, err := http.NewRequest("GET", "/ipfs/"+cid, nil)
	require.NoError(t, err)
	req.Header.Set("Range", "bytes=0-99")
	res = httptest.NewRecorder()
	router.ServeHTTP(res, req)
	require.Equal(t, http.StatusPartialContent, res.Code)
	require.Equal(t, "bytes 0-99/"+strconv.Itoa(len(fileBytes)), res.Header().Get("Content-Range"))
	require.Equal(t, fileBytes[:100], res.Body.Bytes())

	// Test range request for middle 100 bytes
	mid := len(fileBytes) / 2
	req, err = http.NewRequest("GET", "/ipfs/"+cid, nil)
	require.NoError(t, err)
	req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", mid, mid+99))
	res = httptest.NewRecorder()
	router.ServeHTTP(res, req)
	require.Equal(t, http.StatusPartialContent, res.Code)
	require.Equal(t, fmt.Sprintf("bytes %d-%d/%d", mid, mid+99, len(fileBytes)), res.Header().Get("Content-Range"))
	require.Equal(t, fileBytes[mid:mid+100], res.Body.Bytes())

	// Test range request for last 100 bytes
	last := len(fileBytes) - 100
	req, err = http.NewRequest("GET", "/ipfs/"+cid, nil)
	require.NoError(t, err)
	req.Header.Set("Range", fmt.Sprintf("bytes=%d-", last))
	res = httptest.NewRecorder()
	router.ServeHTTP(res, req)
	require.Equal(t, http.StatusPartialContent, res.Code)
	require.Equal(t, fmt.Sprintf("bytes %d-%d/%d", last, len(fileBytes)-1, len(fileBytes)), res.Header().Get("Content-Range"))
	require.Equal(t, fileBytes[last:], res.Body.Bytes())

	// Test invalid range request
	req, err = http.NewRequest("GET", "/ipfs/"+cid, nil)
	require.NoError(t, err)
	req.Header.Set("Range", "bytes=invalid")
	res = httptest.NewRecorder()
	router.ServeHTTP(res, req)
	require.Equal(t, http.StatusRequestedRangeNotSatisfiable, res.Code)

	// Test out of bounds range request
	req, err = http.NewRequest("GET", "/ipfs/"+cid, nil)
	require.NoError(t, err)
	req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", len(fileBytes), len(fileBytes)+100))
	res = httptest.NewRecorder()
	router.ServeHTTP(res, req)
	require.Equal(t, http.StatusRequestedRangeNotSatisfiable, res.Code)
}

func makeRequest(t *testing.T, method, url string, body []byte, router http.Handler) *httptest.ResponseRecorder {
	var request *http.Request
	var err error
	if strings.ToUpper(method) == "POST" {
		var b bytes.Buffer
		w := multipart.NewWriter(&b)
		// h := make(textproto.MIMEHeader)
		// h.Set("Content-Type", "application/octet-stream")
		// ioWriter, err := w.CreatePart(h)
		ioWriter, err := w.CreateFormFile("file", "myFile.csv")
		require.NoError(t, err)
		size, err := ioWriter.Write(body)
		require.NoError(t, err)
		require.Equal(t, len(body), int(size))
		// Don't forget to close the multipart writer.
		// If you don't close it, your request will be missing the terminating boundary.
		w.Close()
		// Now that you have a form, you can submit it to your handler.
		request, err = http.NewRequest(method, url, &b)
		require.NoError(t, err)
		// Don't forget to set the content type, this will contain the boundary.
		request.Header.Set("Content-Type", w.FormDataContentType())
	} else {
		request, err = http.NewRequest(method, url, bytes.NewBuffer(body))
		require.NoError(t, err)
	}
	writer := httptest.NewRecorder()
	router.ServeHTTP(writer, request)
	return writer
}

func makeManager(t *testing.T, k crypto.PrivKey) *FileManager {
	ds := sync.MutexWrap(datastore.NewMapDatastore())
	t.Cleanup(func() { require.NoError(t, ds.Close()) })
	ps, err := pstoremem.NewPeerstore()
	require.NoError(t, err)
	n, err := ipfs.NewLibp2pNode(k, ds, ps, ProtocolPrefix+protocolVersion, "", false, logging.New("test", "debug"), nil)
	require.NoError(t, err)

	ma, err := multiaddr.NewMultiaddr("/ip4/0.0.0.0/tcp/0")
	require.NoError(t, err)

	bs := blockstore.NewBlockstore(ds)

	bitswap, err := ipfs.NewBitswap(n, n.Routing, bs)
	require.NoError(t, err)

	t.Cleanup(func() { require.NoError(t, bitswap.Close()) })

	require.NoError(t, n.Network().Listen(ma))

	t.Cleanup(func() { require.NoError(t, n.Close()) })

	return NewFileManager(logging.New("seed/ipfs", "debug"), bs, bitswap, storeOnlyIndex{bs})
}

// storeOnlyIndex stores what the file manager places, and serves nothing
// as public.
type storeOnlyIndex struct {
	bs blockstore.Blockstore
}

func (storeOnlyIndex) IsPublicCID(context.Context, cid.Cid) (bool, error) {
	return false, nil
}

func (s storeOnlyIndex) Place(ctx context.Context, _ blob.Send, blks []blocks.Block) error {
	return s.bs.PutMany(ctx, blks)
}

// uploadURL is the upload endpoint with the area uploads in tests go to.
var uploadURL = "/ipfs/file-upload?space=" + coretest.NewTester("alice").Account.Principal().String() + "&area=default"

// createFile0toBound creates a file with the number 0 to bound.
func createFile0toBound(bound uint) ([]byte, error) {
	b := strings.Builder{}
	for i := uint(0); i <= bound; i++ {
		s := strconv.Itoa(int(i))
		_, err := b.WriteString(s)
		if err != nil {
			return nil, err
		}
	}
	return []byte(b.String()), nil
}

// A custom HTML page is a UnixFS folder with an index.html: the gateway walks into the folder by
// path, types entries by extension, and serves the folder itself as its index.html.
func TestGetDirectoryEntries(t *testing.T) {
	server := makeManager(t, akey)
	ctx := context.Background()
	addFile := func(content string) ipld.Node {
		node, _, err := server.addFile(strings.NewReader(content))
		require.NoError(t, err)
		return node
	}
	assets, err := uio.NewDirectory(server.dagService)
	require.NoError(t, err)
	require.NoError(t, assets.AddChild(ctx, "app.js", addFile("console.log('hi')")))
	assetsNode, err := assets.GetNode()
	require.NoError(t, err)
	require.NoError(t, server.dagService.Add(ctx, assetsNode))
	root, err := uio.NewDirectory(server.dagService)
	require.NoError(t, err)
	require.NoError(t, root.AddChild(ctx, "index.html", addFile("<h1>App</h1>")))
	require.NoError(t, root.AddChild(ctx, "assets", assetsNode))
	rootNode, err := root.GetNode()
	require.NoError(t, err)
	require.NoError(t, server.dagService.Add(ctx, rootNode))
	dirCID := rootNode.Cid().String()

	router := http.NewServeMux()
	router.HandleFunc("GET /ipfs/{cid}", server.GetFile)
	router.HandleFunc("GET /ipfs/{cid}/{path...}", server.GetFile)

	res := makeRequest(t, "GET", "/ipfs/"+dirCID, nil, router)
	require.Equal(t, http.StatusOK, res.Code)
	require.Equal(t, "<h1>App</h1>", res.Body.String())
	require.Equal(t, "text/plain; charset=utf-8", res.Header().Get("Content-Type"))
	require.Equal(t, "sandbox", res.Header().Get("Content-Security-Policy"))
	require.Equal(t, "nosniff", res.Header().Get("X-Content-Type-Options"))

	res = makeRequest(t, "GET", "/ipfs/"+dirCID+"/index.html", nil, router)
	require.Equal(t, http.StatusOK, res.Code)
	require.Equal(t, "<h1>App</h1>", res.Body.String())

	res = makeRequest(t, "GET", "/ipfs/"+dirCID+"/assets/app.js", nil, router)
	require.Equal(t, http.StatusOK, res.Code)
	require.Equal(t, "console.log('hi')", res.Body.String())
	require.Equal(t, "text/javascript; charset=utf-8", res.Header().Get("Content-Type"))

	res = makeRequest(t, "GET", "/ipfs/"+dirCID+"/assets", nil, router)
	require.Equal(t, http.StatusNotFound, res.Code, "a folder without index.html is not a page")

	res = makeRequest(t, "GET", "/ipfs/"+dirCID+"/missing.txt", nil, router)
	require.Equal(t, http.StatusNotFound, res.Code)

	res = makeRequest(t, "GET", "/ipfs/"+dirCID+"/missing%3Cscript%3E.html", nil, router)
	require.Equal(t, http.StatusNotFound, res.Code)
	require.Equal(t, "text/plain; charset=utf-8", res.Header().Get("Content-Type"))
	require.Equal(t, "nosniff", res.Header().Get("X-Content-Type-Options"))

	res = makeRequest(t, "GET", "/ipfs/"+dirCID+"/index.html/deeper", nil, router)
	require.Equal(t, http.StatusNotFound, res.Code, "a file has no entries")

	// A bare file is typed by its bytes, with no index lookup.
	fileCID := addFile("plain").Cid().String()
	res = makeRequest(t, "GET", "/ipfs/"+fileCID, nil, router)
	require.Equal(t, http.StatusOK, res.Code)
	require.Equal(t, "plain", res.Body.String())
	require.Equal(t, "text/plain; charset=utf-8", res.Header().Get("Content-Type"))
}

// A video player reads the start of a file and then stops reading until it needs more. The time
// limit on fetching data must not count the time the client spends not reading.
func TestGetFileSurvivesPausedReader(t *testing.T) {
	old := fileFetchTimeout
	fileFetchTimeout = 300 * time.Millisecond
	t.Cleanup(func() { fileFetchTimeout = old })

	server := makeManager(t, akey)
	// Large enough that the socket buffers cannot hold the whole response.
	fileBytes := bytes.Repeat([]byte("0123456789abcdef"), 4<<20)

	router := http.NewServeMux()
	router.HandleFunc("/ipfs/file-upload", server.UploadFile)
	router.HandleFunc("/ipfs/{cid}", server.GetFile)

	res := makeRequest(t, "POST", "/ipfs/file-upload", fileBytes, router)
	require.Equal(t, http.StatusCreated, res.Code)
	cid := res.Body.String()

	srv := httptest.NewServer(router)
	t.Cleanup(srv.Close)

	for _, rangeHeader := range []string{"", "bytes=0-"} {
		conn, err := net.Dial("tcp", srv.Listener.Addr().String())
		require.NoError(t, err)
		require.NoError(t, conn.(*net.TCPConn).SetReadBuffer(64<<10))

		req := "GET /ipfs/" + cid + " HTTP/1.1\r\nHost: test\r\nConnection: close\r\n"
		if rangeHeader != "" {
			req += "Range: " + rangeHeader + "\r\n"
		}

		_, err = conn.Write([]byte(req + "\r\n"))
		require.NoError(t, err)

		first := make([]byte, 64<<10)
		_, err = io.ReadFull(conn, first)
		require.NoError(t, err)

		time.Sleep(4 * fileFetchTimeout)

		rest, err := io.ReadAll(conn)
		require.NoError(t, err)
		require.NoError(t, conn.Close())

		raw := append(first, rest...)
		_, body, ok := bytes.Cut(raw, []byte("\r\n\r\n"))
		require.True(t, ok)
		require.Equal(t, len(fileBytes), len(body), "range %q", rangeHeader)
		require.True(t, bytes.Equal(fileBytes, body), "range %q", rangeHeader)
	}
}
