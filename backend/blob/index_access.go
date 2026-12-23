package blob

import (
	"context"
	"seed/backend/core"
	"seed/backend/keyline"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ipfs/go-cid"
	"github.com/libp2p/go-libp2p/core/peer"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// AuthenticatePeer verifies an authentication token and stores the authenticated peer.
// This method is called when a peer sends an authentication request.
func (idx *Index) AuthenticatePeer(callerPID peer.ID, account core.Principal, serverPID peer.ID, ts time.Time, sig core.Signature) error {
	return idx.peerAuth.authenticatePeer(callerPID, account, serverPID, ts, sig)
}

// ClearPeer removes all authentication state and allowlist for a disconnected peer.
func (idx *Index) ClearPeer(pid peer.ID) {
	idx.peerAuth.clearPeer(pid)
}

// isAuthenticated checks if a peer has authenticated with a specific account.
func (idx *Index) isAuthenticated(peerID peer.ID, account core.Principal) bool {
	return idx.peerAuth.isAuthenticated(peerID, account)
}

// ResolveSiteURL resolves a site URL to peer.ID using the cache.
func (idx *Index) ResolveSiteURL(ctx context.Context, siteURL string) (peer.AddrInfo, error) {
	return idx.sitePeerResolver.getAddrInfo(ctx, siteURL)
}

// ResolveSiteConfig resolves a site URL to its full config using the cache.
// This includes the registered account ID if available.
func (idx *Index) ResolveSiteConfig(ctx context.Context, siteURL string) (SiteConfigResponse, error) {
	return idx.sitePeerResolver.getConfig(ctx, siteURL)
}

// CanPeerAccessCID decides what bitswap gives out. It has the signature
// bitswap.WithPeerBlockRequestFilter requires. Bitswap can't name an area, so
// it gives only blobs live in an area everyone reads, without asking who's
// asking.
func (idx *Index) CanPeerAccessCID(_ peer.ID, c cid.Cid) bool {
	ok, err := idx.IsPublicCID(context.Background(), c)
	return err == nil && ok
}

// PeerPrincipals lists the Keyline principals a peer speaks for in a space:
// the account keys it introduced itself with, and the space's server, as a
// domain, when the peer's ID matches the one this node got by looking up the
// space's current siteUrl. A missing or stale lookup withholds the domain.
func (idx *Index) PeerPrincipals(ctx context.Context, pid peer.ID, space core.Principal) ([]keyline.Node, error) {
	var out []keyline.Node

	for _, account := range idx.peerAuth.accountsForPeer(pid) {
		out = append(out, keyNode(account))
	}

	siteURL, err := idx.GetSiteURL(ctx, space)
	if err != nil || siteURL == "" {
		return out, nil //nolint:nilerr // No server known: the peer speaks only for its keys.
	}

	resolved, err := idx.sitePeerResolver.getPeerID(ctx, siteURL)
	if err == nil && resolved == pid {
		if host := siteHost(siteURL); host != "" {
			out = append(out, DomainNode(host))
		}
	}

	return out, nil
}

// PeerCanRead reports whether a peer reads an area: it's open, or the peer
// speaks for a principal that reads it.
func (idx *Index) PeerCanRead(ctx context.Context, pid peer.ID, a Area) (bool, error) {
	open, err := idx.IsOpen(ctx, a)
	if err != nil || open {
		return open, err
	}

	principals, err := idx.PeerPrincipals(ctx, pid, a.Space)
	if err != nil {
		return false, err
	}

	return idx.CanRead(ctx, a, principals...)
}

// PeerIsPrivateMember reports whether a peer introduced itself with the account key
// of a private member of the space. The space's server is never one.
func (idx *Index) PeerIsPrivateMember(ctx context.Context, pid peer.ID, space core.Principal) (bool, error) {
	for _, account := range idx.peerAuth.accountsForPeer(pid) {
		ok, err := idx.IsPrivateMember(ctx, space, account)
		if err != nil || ok {
			return ok, err
		}
	}

	return false, nil
}

// BeginSiteSignIn returns a callback to run on successful explicit authentication.
// ClearPeer detaches the flag, so a late reply cannot revive a disconnected session.
func (idx *Index) BeginSiteSignIn(pid peer.ID) func() {
	auth := idx.peerAuth
	auth.mu.Lock()
	defer auth.mu.Unlock()
	confirmed := auth.siteSignIns[pid]
	if confirmed == nil {
		confirmed = new(bool)
		auth.siteSignIns[pid] = confirmed
	}
	return func() {
		auth.mu.Lock()
		*confirmed = true
		auth.mu.Unlock()
	}
}

// SignedInToSite reports whether the user signed in on this peer connection.
func (idx *Index) SignedInToSite(pid peer.ID) bool {
	auth := idx.peerAuth
	auth.mu.Lock()
	defer auth.mu.Unlock()
	confirmed := auth.siteSignIns[pid]
	return confirmed != nil && *confirmed
}

// servedDomainsTTL is how long the answer of ServedDomains is reused.
const servedDomainsTTL = time.Minute

// servedDomainsLookupTimeout caps looking up one site.
const servedDomainsLookupTimeout = 5 * time.Second

// servedDomainsSettleTTL is how long an answer is reused when it was worked
// out just after a space's settings changed. The change is announced from
// inside the transaction that makes it, so the first answer may predate the
// commit; looking again this soon picks it up.
const servedDomainsSettleTTL = 2 * time.Second

// closedSpacesGen counts the changes to what ServedDomains reads: a space
// turned private, a space named a site, a private area appeared. A site
// server that learned of them only when the old answer expired would spend
// up to a minute not reading a space it had just become the server of, and
// its notify service would never hear of what was written in that minute.
var closedSpacesGen atomic.Uint64

// servedDomains remembers which domains this node is the server of.
type servedDomains struct {
	mu      sync.Mutex
	self    peer.ID
	domains []keyline.Node
	expires time.Time
	gen     uint64
}

// SetSelfPeer tells the index the peer ID of its own node, which
// ServedDomains compares site lookups against.
func (idx *Index) SetSelfPeer(pid peer.ID) {
	idx.served.mu.Lock()
	defer idx.served.mu.Unlock()

	idx.served.self = pid
	idx.served.expires = time.Time{}
}

// ServedDomains lists the domains this node is the site server of, among the
// spaces that keep something everyone doesn't read. It applies the rule peers
// are gated by, see PeerPrincipals: a space's server is the peer its current
// siteUrl resolves to, so this node serves the space only if that lookup
// gives its own peer ID. A failed or stale lookup withholds the domain.
//
// The answer is reused for a minute. Lookups go over HTTP, so call this
// before taking a database connection, not while holding one.
func (idx *Index) ServedDomains(ctx context.Context) ([]keyline.Node, error) {
	s := &idx.served

	s.mu.Lock()
	defer s.mu.Unlock()

	if s.self == "" {
		return nil, nil
	}

	gen := closedSpacesGen.Load()
	if gen == s.gen && time.Now().Before(s.expires) {
		return s.domains, nil
	}

	var siteURLs []string

	if err := idx.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		return sqlitex.Exec(conn, qClosedSpaceSiteURLs(), func(stmt *sqlite.Stmt) error {
			siteURLs = append(siteURLs, stmt.ColumnText(0))
			return nil
		})
	}); err != nil {
		return nil, err
	}

	var (
		wg  sync.WaitGroup
		mu  sync.Mutex
		out []keyline.Node
		sem = make(chan struct{}, 8)
	)

	for _, siteURL := range siteURLs {
		host := siteHost(siteURL)
		if host == "" {
			continue
		}

		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()

			ctx, cancel := context.WithTimeout(ctx, servedDomainsLookupTimeout)
			defer cancel()

			resolved, err := idx.sitePeerResolver.getPeerID(ctx, siteURL)
			if err != nil || resolved != s.self {
				return
			}

			mu.Lock()
			out = append(out, DomainNode(host))
			mu.Unlock()
		}()
	}

	wg.Wait()

	if err := ctx.Err(); err != nil {
		return nil, err
	}

	slices.Sort(out)
	s.domains = slices.Compact(out)

	ttl := servedDomainsTTL
	if gen != s.gen {
		ttl = servedDomainsSettleTTL
	}

	s.gen = gen
	s.expires = time.Now().Add(ttl)

	return s.domains, nil
}

// qClosedSpaceSiteURLs lists the siteUrls of the spaces that may hold blobs
// not everyone reads: private spaces, and spaces with a private area.
var qClosedSpaceSiteURLs = dqb.Str(`
	SELECT DISTINCT ` + SiteURLSQL + ` AS site_url
	FROM spaces
	WHERE (
		spaces.private = 1
		OR EXISTS (SELECT 1 FROM areas WHERE areas.node = 'area:' || spaces.id || '/private')
	)
	AND ` + SiteURLSQL + ` != ''
`)

// BlobReaders reports who reads a blob this node holds: whether everyone
// does, and which of the given accounts do, in the order given. A blob is
// read by those who read an area where it's live.
//
// With restrict set, the caller in ctx must read the blob itself, or the blob
// is reported as not found: who reads a closed blob says who the members of
// its space are.
func (idx *Index) BlobReaders(ctx context.Context, c cid.Cid, accounts []core.Principal, restrict bool) (open bool, readers []bool, err error) {
	readers = make([]bool, len(accounts))

	err = idx.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		res, err := dbBlobsGetSize(conn, c.Hash(), false)
		if err != nil {
			return err
		}

		if res.BlobsID == 0 || res.BlobsSize < 0 {
			return status.Errorf(codes.NotFound, "blob %s is not found", c)
		}

		isOpen, err := sqlitex.QueryOne[int](conn, qBlobIsOpen(), res.BlobsID)
		if err != nil {
			return err
		}

		open = isOpen != 0

		if open {
			for i := range readers {
				readers[i] = true
			}

			return nil
		}

		if restrict {
			caller, _ := CallerNodes(ctx)

			allowed := false
			if len(caller) > 0 {
				allowed, err = dbBlobCanCallerAccess(conn, res.BlobsID, caller...)
				if err != nil {
					return err
				}
			}

			if !allowed {
				return status.Errorf(codes.NotFound, "blob %s is not found", c)
			}
		}

		for i, account := range accounts {
			readers[i], err = dbBlobCanCallerAccess(conn, res.BlobsID, keyNode(account))
			if err != nil {
				return err
			}
		}

		return nil
	})

	return open, readers, err
}

var qBlobIsOpen = dqb.Str(`SELECT EXISTS (SELECT 1 FROM open_placements WHERE blob = ?1)`)
