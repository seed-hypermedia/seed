package blob

import (
	"context"
	"seed/backend/core"
	"seed/backend/keyline"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"time"

	"github.com/ipfs/go-cid"
	"github.com/libp2p/go-libp2p/core/peer"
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

// GetSpacesByAccount returns the spaces each account can access.
// This includes each account's own space plus any spaces where the account has
// been granted access via WRITER capabilities.
func (idx *Index) GetSpacesByAccount(ctx context.Context, accounts []core.Principal) (map[core.PrincipalUnsafeString][]core.Principal, error) {
	spacesByAccount := make(map[core.PrincipalUnsafeString][]core.Principal, len(accounts))
	if len(accounts) == 0 {
		return spacesByAccount, nil
	}

	// Start with the accounts themselves; users can always access their own space.
	for _, account := range accounts {
		spacesByAccount[account.UnsafeString()] = append(spacesByAccount[account.UnsafeString()], account)
	}

	err := idx.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		for _, account := range accounts {
			del, err := DbPublicKeysLookupID(conn, account)
			if err != nil {
				return err
			}
			// We've never seen this key, so nothing can be delegated to it.
			if del == 0 {
				continue
			}

			key := account.UnsafeString()
			if err := sqlitex.Exec(conn, qWriterSpacesByDelegate(), func(stmt *sqlite.Stmt) error {
				if space := core.Principal(stmt.ColumnBytes(0)); len(space) > 0 {
					spacesByAccount[key] = append(spacesByAccount[key], space)
				}
				return nil
			}, del); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	return spacesByAccount, nil
}

// qWriterSpacesByDelegate lists the spaces that granted a WRITER capability to
// the given delegate. The space is the signer of the capability, and 'del' in
// extra_attrs holds the delegate's public_keys.id (integer), not the principal.
//
// The delegate must be compared to a bound value: that is the only shape where
// SQLite seeks the capabilities_by_delegate expression index. Comparing it to a
// joined column, a subquery or an IN list scans every capability on the node
// instead, and this query runs on every inbound reconcile round.
var qWriterSpacesByDelegate = dqb.Str(`
	SELECT DISTINCT pk.principal
	FROM structural_blobs sb INDEXED BY capabilities_by_delegate
	JOIN public_keys pk ON pk.id = sb.author
	JOIN public_keys delegate ON delegate.id = sb.extra_attrs->>'del'
	JOIN resources r ON r.id = sb.resource
	WHERE sb.type = 'Capability'
	AND sb.extra_attrs->>'del' = :del
	AND sb.extra_attrs->>'role' = 'WRITER'
	AND ` + sqlAuthorityCanWrite(sqlAuthorityNode("r.iri"), sqlKeyNode("delegate.principal")) + `;
`)
