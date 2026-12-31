package hmnet

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"path"
	"seed/backend/blob"
	"seed/backend/core"
	"seed/backend/ipfs"
	"strconv"
	"strings"
	"time"

	"github.com/gabriel-vasile/mimetype"
	"github.com/ipfs/boxo/blockservice"
	blockstore "github.com/ipfs/boxo/blockstore"
	"github.com/ipfs/boxo/exchange"
	"github.com/ipfs/boxo/files"
	"github.com/ipfs/boxo/ipld/merkledag"
	unixfile "github.com/ipfs/boxo/ipld/unixfs/file"
	uio "github.com/ipfs/boxo/ipld/unixfs/io"
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	ipld "github.com/ipfs/go-ipld-format"
	"github.com/multiformats/go-multicodec"
	"github.com/multiformats/go-multihash"
	"go.uber.org/zap"
)

const (
	// MaxFileBytes is the maximum file size in bytes to be uploaded.
	MaxFileBytes = 150 * 1024 * 1024 // 150 MiB.
	// SearchTimeout is the maximum time we are searching for a file.
	SearchTimeout = 30 * time.Second
	// PublicIPFSCacheControl is used for content the daemon can prove is public.
	PublicIPFSCacheControl = "public, max-age=29030400, immutable"
	// PrivateIPFSCacheControl permits browser caching but prevents shared CDN caches from storing private content.
	PrivateIPFSCacheControl = "private, max-age=29030400, immutable"
	// DefaultContentType is served when the type of a file can't be determined.
	DefaultContentType = "application/octet-stream"
	// SandboxContentSecurityPolicy is sent with any file whose type could carry script (SVG, XML, text, unknown binaries),
	// so that navigating to the file directly renders it in an opaque origin with no script execution.
	// Without it, an uploaded SVG or HTML file would run as the daemon's own origin and could call its API.
	// Loading such a file in <img> is unaffected: images never execute script anyway.
	SandboxContentSecurityPolicy = "sandbox"

	// sniffBytes is how much of the file is inspected to determine its type.
	// This is what the detector reads at most; more doesn't improve accuracy.
	sniffBytes = 3072
)

// FileIndex is what the file manager needs from the blob index.
type FileIndex interface {
	// IsPublicCID reports whether a stored blob is live in an area
	// everyone reads, so shared caches may keep it.
	IsPublicCID(ctx context.Context, c cid.Cid) (bool, error)
	// Place stores blobs and places them in an area.
	Place(ctx context.Context, send blob.Send, blks []blocks.Block) error
}

// FileManager is the main object to handle ipfs files.
type FileManager struct {
	log        *zap.Logger
	bs         blockstore.Blockstore
	bsvc       blockservice.BlockService
	dagService ipld.DAGService
	idx        FileIndex
}

// NewFileManager creates a new fileManager instance.
// Uploads are placed through idx, in the area the request names.
func NewFileManager(log *zap.Logger, bs blockstore.Blockstore, ex exchange.Interface, idx FileIndex) *FileManager {
	bsvc := blockservice.New(bs, ex)
	// Don't close the blockservice, because it doesn't do anything useful.
	// It's actually closing the exchange, which is not even its responsibility.
	// The whole blockservice interface is just bad, and IPFS keeps talking about removing it,
	// but I guess it's too engrained everywhere to remove easily.

	dag := merkledag.NewDAGService(bsvc)

	return &FileManager{
		log:        log,
		bs:         bs,
		bsvc:       bsvc,
		dagService: dag,
		idx:        idx,
	}
}

// GetBlock fetches a single raw block, from the local store or, when it's
// not available locally, through the exchange: from peers of the areas
// where something live links to it.
func (fm *FileManager) GetBlock(ctx context.Context, c cid.Cid) (blocks.Block, error) {
	return fm.bsvc.GetBlock(ctx, c)
}

// GetFile retrieves a file from ipfs.
func (fm *FileManager) GetFile(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Accept-Ranges", "bytes")

	if r.Method != "GET" {
		w.WriteHeader(http.StatusMethodNotAllowed)
		fmt.Fprintf(w, "Only GET method is supported.")
		return
	}
	cidStr := r.PathValue("cid")
	if cidStr == "" {
		w.WriteHeader(http.StatusBadRequest)
		fmt.Fprintf(w, "URL format not recognized.")
		return
	}
	cid, err := cid.Decode(cidStr)
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		fmt.Fprintf(w, "Failed to decode CID %s: %v.", cidStr, err)
		return
	}

	// The time limit is on waiting for the block store, not on the request: a client may take as
	// long as it likes to read what we send. A video player reads the start of a file and then
	// stops reading until it needs more, so a limit on the whole request cuts the file short.
	ctx, wait := newFetchWait(r.Context(), fileFetchTimeout)
	defer wait.stop()

	n, err := fm.dagService.Get(ctx, cid)
	if err != nil {
		if wait.timedOut() {
			w.WriteHeader(http.StatusRequestTimeout)
		} else if blob.IsServerModeDenied(err) {
			w.WriteHeader(http.StatusNotFound)
		} else if ipld.IsNotFound(err) {
			w.WriteHeader(http.StatusNotFound)
		} else {
			w.WriteHeader(http.StatusInternalServerError)
		}
		fmt.Fprintf(w, "Could not get the data with the given CID %s: %v", cid, err)
		return
	}

	// A UnixFS directory is a folder of files: `/ipfs/{cid}/{path}` walks into it the way an
	// IPFS gateway would, and a folder itself serves its index.html. Custom HTML pages publish
	// a folder with an index.html and reference the folder's CID from document metadata.
	n, entryName, err := fm.resolveUnixFSPath(ctx, n, r.PathValue("path"))
	if err != nil {
		status := http.StatusNotFound
		if wait.timedOut() {
			status = http.StatusRequestTimeout
		} else if errors.Is(err, errBadPath) {
			status = http.StatusBadRequest
		}

		http.Error(w, fmt.Sprintf("Could not resolve %s inside %s: %v", r.PathValue("path"), cidStr, err), status)
		return
	}

	// If the CID is not a UnixFS file we want to return the raw bytes.
	// Otherwise we assemble the file and return it as a file.
	var response io.Reader
	var size int64
	codec, _ := ipfs.DecodeCID(n.Cid())
	if codec == multicodec.DagPb {
		ufsNode, err := unixfile.NewUnixfsFile(ctx, fm.dagService, n)
		if err != nil {
			response = bytes.NewReader(n.RawData())
			size = int64(len(n.RawData()))
		} else {
			f, ok := ufsNode.(files.File)
			if ok {
				response = f
				if s, ok := f.(io.Seeker); ok {
					// Get the size if we can seek
					if size, err = s.Seek(0, io.SeekEnd); err == nil {
						_, err = s.Seek(0, io.SeekStart)
					}
					if err != nil {
						fm.log.Warn("GetFile: failed to get file size", zap.Error(err), zap.String("cid", cidStr))
						size = -1
					}
				} else {
					size = -1
				}
			} else {
				response = bytes.NewReader(n.RawData())
				size = int64(len(n.RawData()))
			}
		}
	} else {
		response = bytes.NewReader(n.RawData())
		size = int64(len(n.RawData()))
	}

	filename := r.URL.Query().Get("filename")

	// IPFS addresses bytes, not files: nothing in the DAG says what the content is.
	// The type is a property of the bytes, so derive it from them at the one place that serves them,
	// rather than asking every writer to record it and every reader to trust that record.
	// A download name, when the caller gives one, wins because it's what the user will see.
	head, body, err := peekHead(response)
	if err != nil {
		fm.log.Warn("GetFile: failed to read file head", zap.Error(err), zap.String("cid", cidStr))
		http.Error(w, "Could not read the data with the given CID: "+err.Error(), http.StatusInternalServerError)
		return
	}

	response = body

	typeName := filename
	if typeName == "" {
		typeName = entryName
	}

	contentType := ContentTypeFor(typeName, head)

	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")

	if !isInertContentType(contentType) {
		w.Header().Set("Content-Security-Policy", SandboxContentSecurityPolicy)
	}

	w.Header().Set("ETag", n.Cid().String())
	w.Header().Set("Cache-Control", fm.cacheControlForCID(ctx, cid))

	if filename != "" {
		w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=\"%s\"", filename))
	}

	// Handle range requests if we know the size
	if size >= 0 {
		rangeHeader := r.Header.Get("Range")
		if rangeHeader != "" {
			// Parse the range header
			rangeStr := strings.TrimPrefix(rangeHeader, "bytes=")
			parts := strings.Split(rangeStr, "-")
			if len(parts) != 2 {
				w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				return
			}

			start, err := strconv.ParseInt(parts[0], 10, 64)
			if err != nil {
				w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				return
			}

			var end int64
			if parts[1] == "" {
				end = size - 1
			} else {
				end, err = strconv.ParseInt(parts[1], 10, 64)
				if err != nil {
					w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
					return
				}
			}

			// Validate range
			if start < 0 || end >= size || start > end {
				w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				return
			}

			// Set up the response for a range request
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, size))
			w.Header().Set("Content-Length", strconv.FormatInt(end-start+1, 10))
			w.WriteHeader(http.StatusPartialContent)

			// If we can seek, use that to get the range
			if seeker, ok := response.(io.Seeker); ok {
				if _, err := seeker.Seek(start, io.SeekStart); err != nil {
					fm.log.Warn("GetFile: failed to seek to range start", zap.Error(err), zap.String("cid", cidStr))
					w.WriteHeader(http.StatusInternalServerError)
					return
				}
				response = io.LimitReader(response, end-start+1)
			} else {
				// If we can't seek, we need to read and discard up to start
				_, err := io.CopyN(io.Discard, response, start)
				if err != nil {
					fm.log.Warn("GetFile: failed to seek to range start", zap.Error(err), zap.String("cid", cidStr))
					w.WriteHeader(http.StatusInternalServerError)
					return
				}
				response = io.LimitReader(response, end-start+1)
			}
		} else {
			w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
			w.WriteHeader(http.StatusOK)
		}
	} else {
		w.WriteHeader(http.StatusOK)
	}

	// From here the limit applies to each read from the block store, and the clock is stopped
	// while the client is being written to.
	wait.stop()

	if _, err := io.Copy(w, &fetchWaitReader{r: response, wait: wait}); err != nil {
		fm.log.Warn("GetFile: failed to write response in full", zap.Error(err), zap.String("cid", cidStr))
		// The status and headers are already sent, so the only way left to say the file is
		// incomplete is to break the connection. Returning normally would end the response
		// cleanly, and the client would take the part it got for the whole file.
		if r.Context().Err() == nil {
			panic(http.ErrAbortHandler)
		}
	}
}

// fileFetchTimeout is how long GetFile waits for the block store to produce data.
var fileFetchTimeout = time.Minute

// fetchWait cancels a context when the block store takes too long to produce data.
// The clock runs only while we wait for data, so it can be stopped while a client reads.
type fetchWait struct {
	ctx    context.Context
	cancel context.CancelCauseFunc
	timer  *time.Timer
	limit  time.Duration
}

func newFetchWait(parent context.Context, limit time.Duration) (context.Context, *fetchWait) {
	ctx, cancel := context.WithCancelCause(parent)
	fw := &fetchWait{ctx: ctx, cancel: cancel, limit: limit}
	fw.timer = time.AfterFunc(limit, func() { cancel(context.DeadlineExceeded) })
	return ctx, fw
}

// start restarts the clock.
func (fw *fetchWait) start() { fw.timer.Reset(fw.limit) }

// stop pauses the clock without cancelling the context.
func (fw *fetchWait) stop() { fw.timer.Stop() }

// timedOut reports whether the context was cancelled by the clock.
func (fw *fetchWait) timedOut() bool {
	return errors.Is(context.Cause(fw.ctx), context.DeadlineExceeded)
}

// fetchWaitReader runs the clock for the duration of each read.
type fetchWaitReader struct {
	r    io.Reader
	wait *fetchWait
}

func (fr *fetchWaitReader) Read(p []byte) (int, error) {
	fr.wait.start()
	defer fr.wait.stop()

	n, err := fr.r.Read(p)
	if err != nil && fr.wait.timedOut() {
		err = context.DeadlineExceeded
	}

	return n, err
}

var errBadPath = errors.New("invalid path")

// resolveUnixFSPath walks subPath through UnixFS directories starting at root. A directory
// at the end of the walk resolves to its index.html. The returned name is the entry's file
// name when a directory was walked, and empty when root itself is the file.
func (fm *FileManager) resolveUnixFSPath(ctx context.Context, root ipld.Node, subPath string) (ipld.Node, string, error) {
	node := root
	name := ""
	for _, segment := range strings.Split(subPath, "/") {
		if segment == "" {
			continue
		}

		if segment == "." || segment == ".." {
			return nil, "", errBadPath
		}

		dir, err := uio.NewDirectoryFromNode(fm.dagService, node)
		if err != nil {
			return nil, "", fmt.Errorf("%s is not a directory", name)
		}

		child, err := dir.Find(ctx, segment)
		if err != nil {
			return nil, "", err
		}

		node = child
		name = segment
	}

	if dir, err := uio.NewDirectoryFromNode(fm.dagService, node); err == nil {
		child, err := dir.Find(ctx, "index.html")
		if err != nil {
			return nil, "", fmt.Errorf("directory has no index.html: %w", err)
		}

		node = child
		name = "index.html"
	}

	return node, name, nil
}

// peekHead reads the beginning of r for type detection and hands back a reader
// positioned at the start of the content again. Seekable readers (UnixFS files,
// raw blocks) are rewound so that range requests can still seek on them; anything
// else gets the consumed bytes stitched back in front.
func peekHead(r io.Reader) ([]byte, io.Reader, error) {
	head := make([]byte, sniffBytes)

	n, err := io.ReadFull(r, head)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return nil, nil, err
	}

	head = head[:n]

	if s, ok := r.(io.Seeker); ok {
		if _, err := s.Seek(0, io.SeekStart); err == nil {
			return head, r, nil
		}
	}

	return head, io.MultiReader(bytes.NewReader(head), r), nil
}

// ContentTypeFor determines the Content-Type to serve for a file.
// A filename with a known extension takes precedence; otherwise the type is
// detected from the leading bytes of the content, falling back to DefaultContentType.
// Types that would render as a document on the daemon's origin (HTML) are downgraded to plain text.
func ContentTypeFor(filename string, head []byte) string {
	if ext := path.Ext(filename); ext != "" {
		if t := mime.TypeByExtension(ext); t != "" {
			return neuterContentType(t)
		}
	}

	if len(head) == 0 {
		return DefaultContentType
	}

	return neuterContentType(mimetype.Detect(head).String())
}

// neuterContentType replaces types the browser would render as an active document with plain text.
// There's no reason for the daemon to ever serve a page, and doing so would be a stored XSS on its origin.
func neuterContentType(contentType string) string {
	mediaType, _, err := mime.ParseMediaType(contentType)
	if err != nil {
		return DefaultContentType
	}

	switch mediaType {
	case "text/html", "application/xhtml+xml":
		return "text/plain; charset=utf-8"
	}

	return contentType
}

// isInertContentType reports whether a type is rendered by the browser without
// any possibility of script execution, so it needs no Content-Security-Policy.
// SVG is an image that can carry <script>, so it's deliberately not in this set.
func isInertContentType(contentType string) bool {
	mediaType, _, err := mime.ParseMediaType(contentType)
	if err != nil {
		return false
	}

	if mediaType == "image/svg+xml" {
		return false
	}

	switch {
	case strings.HasPrefix(mediaType, "image/"),
		strings.HasPrefix(mediaType, "video/"),
		strings.HasPrefix(mediaType, "audio/"),
		strings.HasPrefix(mediaType, "font/"),
		mediaType == "application/pdf":
		return true
	}

	return false
}

func (fm *FileManager) cacheControlForCID(ctx context.Context, c cid.Cid) string {
	if fm.idx == nil {
		return PrivateIPFSCacheControl
	}

	isPublic, err := fm.idx.IsPublicCID(ctx, c)
	if err != nil {
		fm.log.Warn("GetFile: failed to determine cache policy", zap.Error(err), zap.String("cid", c.String()))
		return PrivateIPFSCacheControl
	}
	if !isPublic {
		return PrivateIPFSCacheControl
	}
	return PublicIPFSCacheControl
}

// PutBlob stores a raw IPFS block uploaded by the client.
// The CID in the URL must match the actual content; mismatches are rejected.
func (fm *FileManager) PutBlob(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, "Only POST method is supported.", http.StatusMethodNotAllowed)
		return
	}

	cidStr := r.PathValue("cid")
	if cidStr == "" {
		http.Error(w, "URL format not recognized.", http.StatusBadRequest)
		return
	}

	declared, err := cid.Decode(cidStr)
	if err != nil {
		http.Error(w, fmt.Sprintf("Invalid CID %q: %v", cidStr, err), http.StatusBadRequest)
		return
	}

	area, err := areaFromQuery(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	data, err := io.ReadAll(io.LimitReader(r.Body, MaxFileBytes))
	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to read body: %v", err), http.StatusBadRequest)
		return
	}

	// Verify the data matches the declared CID by recomputing the multihash.
	mh := declared.Hash()
	decoded, err := multihash.Decode(mh)
	if err != nil {
		http.Error(w, fmt.Sprintf("Cannot decode multihash: %v", err), http.StatusBadRequest)
		return
	}
	computed, err := multihash.Sum(data, decoded.Code, decoded.Length)
	if err != nil {
		http.Error(w, fmt.Sprintf("Cannot compute hash: %v", err), http.StatusBadRequest)
		return
	}
	if !bytes.Equal(mh, computed) {
		http.Error(w, "CID mismatch: data does not match declared CID", http.StatusBadRequest)
		return
	}

	blk, err := blocks.NewBlockWithCid(data, declared)
	if err != nil {
		http.Error(w, fmt.Sprintf("Failed to create block: %v", err), http.StatusInternalServerError)
		return
	}

	if err := fm.place(r.Context(), area, []blocks.Block{blk}); err != nil {
		if errors.Is(err, blob.ErrAreaDenied) {
			http.Error(w, err.Error(), http.StatusForbidden)
			return
		}

		http.Error(w, fmt.Sprintf("Failed to store block: %v", err), http.StatusInternalServerError)
		return
	}

	w.WriteHeader(http.StatusOK)
}

// UploadFile uploads a file to ipfs.
func (fm *FileManager) UploadFile(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		fmt.Fprintf(w, "Only POST method is supported.")
		return
	}

	if r.ContentLength > MaxFileBytes {
		http.Error(w, "File too large", http.StatusRequestEntityTooLarge)
		return
	}

	area, err := areaFromQuery(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	if err := r.ParseMultipartForm(MaxFileBytes); err != nil {
		w.WriteHeader(http.StatusRequestEntityTooLarge)
		fmt.Fprintf(w, "Parse body error: %s", err.Error())
		return
	}

	f, _, err := r.FormFile("file")
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		fmt.Fprintf(w, "Error Retrieving file to upload: %v", err.Error())
		return
	}
	defer f.Close()

	n, blks, err := fm.addFile(f)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		fmt.Fprintf(w, "Failed to add file to the IPFS blockstore: %v", err.Error())
		return
	}

	if err := fm.place(r.Context(), area, blks); err != nil {
		http.Error(w, "Failed to place file: "+err.Error(), http.StatusInternalServerError)
		return
	}

	w.WriteHeader(http.StatusCreated)
	w.Header().Add("Content-Type", "text/plain")
	_, _ = w.Write([]byte(n.Cid().String()))
}

// addFile chunks and adds content to the DAGService from a reader. The content
// is stored as a UnixFS DAG (default for IPFS). It returns the root ipld.Node,
// and every block of the DAG, to place.
func (fm *FileManager) addFile(r io.Reader) (ipld.Node, []blocks.Block, error) {
	rec := &recordingDAG{DAGService: fm.dagService}
	n, err := ipfs.WriteUnixFSFile(rec, r)
	return n, rec.blks, err
}

// place places an upload in the area it's for. Uploads are files, which
// name no area of their own, so they go wherever the uploader sends them.
func (fm *FileManager) place(ctx context.Context, a blob.Area, blks []blocks.Block) error {
	if fm.idx == nil {
		return fmt.Errorf("BUG: file manager has no index to place uploads")
	}

	return fm.idx.Place(ctx, blob.Send{Area: a, Origin: blob.OriginLocal}, blks)
}

// areaFromQuery reads the area an upload is for from the space and area query
// parameters. Every upload must name one.
func areaFromQuery(r *http.Request) (blob.Area, error) {
	q := r.URL.Query()

	space, err := core.DecodePrincipal(q.Get("space"))
	if err != nil {
		return blob.Area{}, fmt.Errorf("the space query parameter is required and must be an account ID: %w", err)
	}

	return blob.NewArea(space, q.Get("area"))
}

// recordingDAG remembers the nodes written through it.
type recordingDAG struct {
	ipld.DAGService
	blks []blocks.Block
}

func (d *recordingDAG) Add(ctx context.Context, n ipld.Node) error {
	d.blks = append(d.blks, n)
	return d.DAGService.Add(ctx, n)
}

func (d *recordingDAG) AddMany(ctx context.Context, nodes []ipld.Node) error {
	for _, n := range nodes {
		d.blks = append(d.blks, n)
	}

	return d.DAGService.AddMany(ctx, nodes)
}
