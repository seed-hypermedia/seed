package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	documentsv3 "seed/backend/api/documents/v3alpha"
	"seed/backend/blob"
	"seed/backend/cmd/internal/daemoncmd"
	"seed/backend/config"
	"seed/backend/core"
	documents "seed/backend/genproto/documents/v3alpha"
	"seed/backend/hmnet"
	"seed/backend/hmnet/netutil"
	"seed/backend/hmnet/syncing"
	"seed/backend/ipfs"
	"seed/backend/logging"
	"seed/backend/storage"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"

	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/protocol"
	"github.com/multiformats/go-multiaddr"
)

// remoteHelp is the part of the help that pull and push share.
const remoteHelp = `They sync the latest version of a resource: they ignore views, versions and blocks in its URL. ` + urlHelp + `

The command runs a short-lived node on the data directory, so the daemon may keep running. The node serves nothing, and has its own key, stored next to the daemon's. It listens on no port, so it reaches only peers it can dial directly. It authenticates with the keys of the spaces' members held in the key store, but only to the server each space names, which then shares the closed areas they read. When no key store opens, only open areas move.

Peers sync only when they speak the same protocol version on the same network, which --p2p.testnet-name sets. The data directory must have this version's schema and index: run the daemon or seedx db reindex first if it doesn't.`

// remoteTimeout bounds syncing with the peers. Ctrl+C stops it sooner.
const remoteTimeout = 24 * time.Hour

// bootstrapTimeout bounds connecting to one bootstrap peer.
const bootstrapTimeout = 10 * time.Second

// remoteNode is a short-lived node on the data directory that syncs with peers.
type remoteNode struct {
	store  *storage.Store
	idx    *blob.Index
	dialer *hmnet.Dialer
	sync   *syncing.Service
	docs   *documentsv3.Server
}

// openRemoteNode opens the data directory and starts a node on it that serves nothing.
// It refuses a data directory that needs a migration or a reindex, which the
// daemon running on it must do.
// Warnings go to errOut.
func openRemoteNode(ctx context.Context, cfg config.Config, errOut io.Writer) (_ *remoteNode, err error) {
	if err := cfg.Base.ExpandDataDir(); err != nil {
		return nil, err
	}

	status, err := storage.CheckMigrations(cfg.Base.DataDir)
	if err != nil {
		return nil, err
	}

	if status.CurrentVersion != "" && len(status.Pending) > 0 {
		return nil, fmt.Errorf("data directory %q needs a schema migration from %s to %s: run the daemon of this version, or seedx db reindex, first",
			cfg.Base.DataDir, status.CurrentVersion, status.DesiredVersion)
	}

	log := logging.New("seedx", cfg.LogLevel)

	ks, err := daemoncmd.OpenKeyStore(cfg, log)
	if err != nil {
		fmt.Fprintf(errOut, "warning: no key store, so only open areas move: %v\n", err)
	}

	store, err := storage.Open(cfg.Base.DataDir, nil, ks, cfg.LogLevel)
	if err != nil {
		return nil, err
	}

	n := &remoteNode{store: store}
	defer func() {
		if err != nil {
			err = errors.Join(err, n.Close())
		}
	}()

	if err := checkIndexed(ctx, store); err != nil {
		return nil, err
	}

	n.idx = blob.OpenIndexPendingReindex(store.DB(), logging.New("seed/indexing", cfg.LogLevel))
	n.idx.SetDeriveDocFields(documentsv3.DeriveDocFields)

	// The index is current, so this only records that.
	if err := n.idx.MaybeReindex(ctx); err != nil {
		return nil, err
	}

	key, err := store.CLIKey()
	if err != nil {
		return nil, fmt.Errorf("failed to load the CLI key: %w", err)
	}

	n.dialer, err = hmnet.NewDialer(key, cfg.P2P.TestnetName)
	if err != nil {
		return nil, err
	}

	scfg := cfg.Syncing
	scfg.TimeoutPerPeer = remoteTimeout
	scfg.DiscoveryTimeout = remoteTimeout

	n.sync = syncing.NewService(scfg, logging.New("seed/syncing", cfg.LogLevel), store.DB(), n.idx, n.dialer, ks)
	n.docs = documentsv3.NewServer(cfg.Base, ks, n.idx, store.DB(), logging.New("seed/documents", cfg.LogLevel), nil)

	return n, nil
}

// checkIndexed refuses a store that holds blobs but was never indexed by
// this version, so opening the index doesn't start a reindex.
func checkIndexed(ctx context.Context, store *storage.Store) error {
	conn, release, err := store.DB().ReadConn(ctx)
	if err != nil {
		return err
	}
	defer release()

	pending, err := sqlitex.QueryOne[int](conn, `
		SELECT NOT EXISTS (SELECT 1 FROM kv WHERE key = 'last_reindex_time' AND value != '')
		AND EXISTS (SELECT 1 FROM blobs)
	`)
	if err != nil {
		return err
	}

	if pending == 1 {
		return errors.New("the data directory needs a reindex: run the daemon of this version, or seedx db reindex, first")
	}

	return nil
}

// Close stops the node and closes the data directory.
func (n *remoteNode) Close() error {
	var errs []error

	if n.dialer != nil {
		errs = append(errs, n.dialer.Close())
	}

	if n.idx != nil {
		errs = append(errs, n.idx.Domains.Close())
	}

	return errors.Join(append(errs, n.store.Close())...)
}

// connect connects to the peer and checks that it speaks this node's
// protocol, so pull and push fail with the reason instead of timing out on
// their first call.
func (n *remoteNode) connect(ctx context.Context, info peer.AddrInfo) error {
	if err := dial(ctx, n.dialer, info); err != nil {
		return err
	}

	return checkProtocol(n.dialer, info.ID)
}

// dial connects the dialer to the peer.
func dial(ctx context.Context, d *hmnet.Dialer, info peer.AddrInfo) error {
	h := d.Libp2p().Host
	h.Peerstore().AddAddrs(info.ID, info.Addrs, time.Hour)

	ctx, cancel := context.WithTimeout(ctx, netutil.ConnectTimeout)
	defer cancel()

	if err := h.Connect(ctx, info); err != nil {
		return fmt.Errorf("failed to connect to %s: %w", info.ID, err)
	}

	return nil
}

// checkProtocol checks that a connected peer speaks the dialer's Hypermedia
// protocol, whose name holds the protocol version and the network. Peers
// that don't share both can't sync.
func checkProtocol(d *hmnet.Dialer, pid peer.ID) error {
	protos, err := d.Libp2p().Peerstore().GetProtocols(pid)
	if err != nil {
		return err
	}

	if slices.Contains(protos, protocol.ID(hmnet.ProtocolPrefix+d.ProtocolVersion())) {
		return nil
	}

	theirs, ok := hmnet.FindHypermediaProtocol(protos)
	if !ok {
		return fmt.Errorf("%s speaks no Hypermedia protocol, so it isn't a Seed peer", pid)
	}

	return protocolMismatch(pid, theirs.Version, d.ProtocolVersion())
}

// protocolMismatch says how the protocol versions of a peer and this node
// differ, such as 0.10.0 and 0.10.0-dev: the version, then the network.
func protocolMismatch(pid peer.ID, theirs, ours string) error {
	theirVersion, theirNet, _ := strings.Cut(theirs, "-")
	ourVersion, ourNet, _ := strings.Cut(ours, "-")

	if theirNet != ourNet {
		msg := fmt.Sprintf("can't sync with %s: it's on %s and this node is on %s", pid, networkName(theirNet), networkName(ourNet))

		// The variable is easy to have set without knowing, such as by direnv in the Seed repository.
		env := envVarName("p2p.testnet-name")
		if ourNet != "" && os.Getenv(env) == ourNet {
			msg += ", which " + env + " sets"
		}

		return fmt.Errorf("%s: pass --p2p.testnet-name=%q to join the peer's network", msg, theirNet)
	}

	return fmt.Errorf("can't sync with %s: it speaks protocol version %s and this node %s: run the same version of Seed on both", pid, theirVersion, ourVersion)
}

// networkName names the network a --p2p.testnet-name value joins.
func networkName(testnet string) string {
	if testnet == "" {
		return "mainnet"
	}

	return fmt.Sprintf("testnet %q", testnet)
}

// connectPeer connects to a peer that should have what's pulled, such as one
// named with --peer, and checks that it speaks this node's protocol. It marks
// the peer the way the daemon marks its bootstrap peers, so discovery always
// asks it.
func (n *remoteNode) connectPeer(ctx context.Context, info peer.AddrInfo) error {
	if err := n.connect(ctx, info); err != nil {
		return err
	}

	n.dialer.Libp2p().ConnManager().Protect(info.ID, ipfs.BootstrapSupportKey)

	return nil
}

// bootstrap connects to the peers at once, and marks the ones that speak
// this node's protocol the way the daemon marks its bootstrap peers, so
// discovery asks them. It returns how many it marked. The others, such as
// the IPFS peers on the default list, are left alone.
func (n *remoteNode) bootstrap(ctx context.Context, peers []peer.AddrInfo) int {
	var (
		wg     sync.WaitGroup
		marked atomic.Int32
	)

	for _, info := range peers {
		wg.Go(func() {
			ctx, cancel := context.WithTimeout(ctx, bootstrapTimeout)
			defer cancel()

			if n.connectPeer(ctx, info) == nil {
				marked.Add(1)
			}
		})
	}

	wg.Wait()

	return int(marked.Load())
}

// storedAddrs returns the addresses the data directory stores for the peer,
// which the daemon learns from the peers it connects to.
func (n *remoteNode) storedAddrs(ctx context.Context, pid peer.ID) ([]multiaddr.Multiaddr, error) {
	conn, release, err := n.store.DB().ReadConn(ctx)
	if err != nil {
		return nil, err
	}
	defer release()

	var addrs []multiaddr.Multiaddr

	err = sqlitex.Exec(conn, qPeerAddrs(), func(stmt *sqlite.Stmt) error {
		info, err := netutil.AddrInfoFromStrings(strings.Split(stmt.ColumnText(0), ",")...)
		if err != nil {
			return nil //nolint:nilerr // A malformed row only means no stored addresses.
		}

		addrs = info.Addrs

		return nil
	}, pid.String())

	return addrs, err
}

var qPeerAddrs = dqb.Str(`
	SELECT addresses FROM peers WHERE pid = ?;
`)

// pull runs a discovery of each IRI, the way the daemon does when it's asked
// for a resource, with the peers this node is connected to and the ones
// discovery finds. Discovery tells the member keys that read the closed
// areas only to the server a space names, which a new data directory learns
// from the space's public area during the first run. So pull runs again when
// that changed a space's server.
func (n *remoteNode) pull(ctx context.Context, iris []blob.IRI, recursive bool, prog *syncing.Progress) error {
	spaces := make(map[core.PrincipalUnsafeString]core.Principal)

	for _, iri := range iris {
		space, _, err := iri.SpacePath()
		if err != nil {
			return err
		}

		spaces[space.UnsafeString()] = space
	}

	servers := func() map[core.PrincipalUnsafeString]string {
		out := make(map[core.PrincipalUnsafeString]string, len(spaces))

		for k, space := range spaces {
			out[k], _ = n.idx.GetSiteURL(ctx, space)
		}

		return out
	}

	for pass := 0; ; pass++ {
		before := servers()

		for _, iri := range iris {
			if _, err := n.sync.DiscoverObjectWithProgress(ctx, iri, "", recursive, false, nil, prog); err != nil {
				return err
			}
		}

		if pass > 0 || maps.Equal(before, servers()) {
			return nil
		}
	}
}

// missing returns the IRIs that name no resource this node holds, and why.
func (n *remoteNode) missing(ctx context.Context, iris []blob.IRI) (map[blob.IRI]error, error) {
	out := make(map[blob.IRI]error)

	for _, iri := range iris {
		_, err := n.docs.GetResource(ctx, &documents.GetResourceRequest{Iri: string(iri)})
		if err == nil {
			continue
		}

		if ctx.Err() != nil {
			return nil, ctx.Err()
		}

		out[iri] = err
	}

	return out, nil
}

// reportEvery prints report every interval until ctx is done.
func reportEvery(ctx context.Context, interval time.Duration, report func()) {
	t := time.NewTimer(interval)
	defer t.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			report()
			t.Reset(interval)
		}
	}
}
