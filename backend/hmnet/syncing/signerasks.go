package syncing

import (
	"sync"
	"time"

	"seed/backend/core"

	"github.com/libp2p/go-libp2p/core/peer"
)

// signerAskInterval is how long a peer's answer about the identity of
// somebody who only commented stands. It bounds how late their changed name
// or avatar arrives when nothing else in the space is new.
const signerAskInterval = 10 * time.Minute

// signerAsks remembers when each peer was last asked about the identity of
// each account, and had nothing new. A sync follows every signer of a space,
// so without it each sync repeats everybody who ever commented to every peer. It holds no answers: a peer is asked in full, only less
// often. The zero value is ready to use.
type signerAsks struct {
	mu    sync.Mutex
	peers map[peer.ID]map[core.PrincipalUnsafeString]time.Time
	swept time.Time
}

// recent reports whether the peer had nothing new about the account within
// signerAskInterval.
func (s *signerAsks) recent(pid peer.ID, account core.Principal, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()

	at, ok := s.peers[pid][account.UnsafeString()]

	return ok && now.Sub(at) < signerAskInterval
}

// asked remembers a match, or drops an earlier match if the latest check
// differed or failed.
func (s *signerAsks) asked(pid peer.ID, account core.Principal, equal bool, now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.sweep(now)

	if !equal {
		delete(s.peers[pid], account.UnsafeString())
		return
	}

	if s.peers == nil {
		s.peers = make(map[peer.ID]map[core.PrincipalUnsafeString]time.Time)
	}

	known := s.peers[pid]
	if known == nil {
		known = make(map[core.PrincipalUnsafeString]time.Time)
		s.peers[pid] = known
	}

	known[account.UnsafeString()] = now
}

// sweep drops what no longer stands, so the map holds the peers and accounts
// of the last few minutes and not everyone ever met.
func (s *signerAsks) sweep(now time.Time) {
	if now.Sub(s.swept) < signerAskInterval {
		return
	}

	s.swept = now

	for pid, known := range s.peers {
		for account, at := range known {
			if now.Sub(at) >= signerAskInterval {
				delete(known, account)
			}
		}

		if len(known) == 0 {
			delete(s.peers, pid)
		}
	}
}
