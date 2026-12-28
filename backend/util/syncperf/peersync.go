package syncperf

import (
	"sync"
	"time"
)

// maxPeerSyncs bounds the peer syncs kept for one capture.
const maxPeerSyncs = 5000

// PeerSync describes one sync with one peer. It is filled only while
// performance debugging records, see sqlitex.PerfDebugActive.
type PeerSync struct {
	Start time.Time
	// Peer is the peer ID, and Space the space every scope is in, or empty
	// when they are in several.
	Peer  string
	Space string
	// Trigger says which kind of discovery asked for the sync.
	Trigger string
	// Scopes, Areas and Ranges are how much was asked of the peer.
	Scopes int
	Areas  int
	Ranges int
	// Rounds is how many times the ranges were compared with the peer.
	Rounds int
	// AccessChecks is how many times the sync asked whether it may pull an
	// area from the peer, and AccessTime how long the answers took.
	AccessChecks int
	AccessTime   time.Duration
	// FileLookups is how many times the sync read the database to look for
	// missing files, and FileTime how long finding and fetching them took.
	FileLookups int
	FileTime    time.Duration
	// Missing is how many blobs the peer had that this node lacked.
	Missing int
	// Phase is the last phase the sync entered, and Total its duration.
	Phase string
	Total time.Duration
	// Failed is set when the sync ended with an error.
	Failed bool
}

var peerSyncs struct {
	mu      sync.Mutex
	rows    []PeerSync
	dropped int
}

// RecordPeerSync keeps one peer sync for the capture being taken.
func RecordPeerSync(p PeerSync) {
	peerSyncs.mu.Lock()
	defer peerSyncs.mu.Unlock()

	if len(peerSyncs.rows) >= maxPeerSyncs {
		peerSyncs.dropped++
		return
	}

	peerSyncs.rows = append(peerSyncs.rows, p)
}

// TakePeerSyncs returns the peer syncs recorded since the last call, and how
// many more there were than could be kept. It frees the memory they used.
func TakePeerSyncs() (rows []PeerSync, dropped int) {
	peerSyncs.mu.Lock()
	defer peerSyncs.mu.Unlock()

	rows, dropped = peerSyncs.rows, peerSyncs.dropped
	peerSyncs.rows, peerSyncs.dropped = nil, 0

	return rows, dropped
}
