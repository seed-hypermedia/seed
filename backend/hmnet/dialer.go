package hmnet

import (
	"context"
	"errors"
	"fmt"
	"time"

	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/ipfs"

	"github.com/libp2p/go-libp2p"
	"github.com/libp2p/go-libp2p/core/crypto"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/protocol"
	"github.com/multiformats/go-multiaddr"
)

// Dialer is a Seed node that only dials out, for short-lived tools such as
// the seedx pull and push commands. It listens on no address and serves no
// protocol, so remotes have no address to store or hand out for it, and it
// has no bitswap, DHT or relays. So it reaches only peers it can dial
// directly: a peer behind NAT needs a hole punch, which needs a listener, and
// Seed's relays carry little more than the punch's setup. It satisfies the
// node interface of the syncing service, whose requester and pusher only need
// outbound calls.
type Dialer struct {
	p2p      *ipfs.Libp2p
	client   *Client
	protocol ProtocolInfo
}

// NewDialer starts a dial-only host with the key. testnetName picks the
// protocol the way the daemon's p2p.testnet-name flag does.
func NewDialer(key crypto.PrivKey, testnetName string) (*Dialer, error) {
	version := protocolVersion
	if testnetName != "" {
		version += "-" + testnetName
	}

	h, err := libp2p.New(
		libp2p.Identity(key),
		libp2p.NoListenAddrs,
		libp2p.UserAgent(userAgent),
	)
	if err != nil {
		return nil, fmt.Errorf("failed to start libp2p host: %w", err)
	}

	proto := newProtocolInfo(ProtocolPrefix, version)

	return &Dialer{
		p2p:      &ipfs.Libp2p{Host: h},
		client:   newClient(h.ID(), h, proto.ID),
		protocol: proto,
	}, nil
}

// Close closes the connections and the host.
func (d *Dialer) Close() error {
	return errors.Join(d.client.Close(), d.p2p.Host.Close())
}

// Libp2p returns the host. It has no routing.
func (d *Dialer) Libp2p() *ipfs.Libp2p { return d.p2p }

// Bitswap returns nil: the dialer has no bitswap.
func (d *Dialer) Bitswap() *ipfs.Bitswap { return nil }

// ProtocolVersion returns the Hypermedia protocol version the dialer speaks.
func (d *Dialer) ProtocolVersion() string { return d.protocol.Version }

// IsConnCached reports whether an RPC connection to the peer is open.
func (d *Dialer) IsConnCached(pid peer.ID) bool { return d.client.IsConnCached(pid) }

// Client connects to the peer and returns its RPC client.
func (d *Dialer) Client(ctx context.Context, pid peer.ID, addrs ...multiaddr.Multiaddr) (p2p.P2PClient, error) {
	if err := d.connect(ctx, pid, addrs); err != nil {
		return nil, err
	}

	return d.client.Dial(ctx, pid)
}

// SyncingClient connects to the peer and returns its syncing client.
func (d *Dialer) SyncingClient(ctx context.Context, pid peer.ID, addrs ...multiaddr.Multiaddr) (p2p.SyncingClient, error) {
	if err := d.connect(ctx, pid, addrs); err != nil {
		return nil, err
	}

	conn, err := d.client.dialPeer(ctx, pid)
	if err != nil {
		return nil, err
	}

	return p2p.NewSyncingClient(conn), nil
}

// CheckHyperMediaProtocolVersion checks that the protocols include the
// Hypermedia protocol at the version. It doesn't wait for the peer's
// protocols to be known.
func (d *Dialer) CheckHyperMediaProtocolVersion(_ context.Context, pid peer.ID, desiredVersion string, protos ...protocol.ID) error {
	if len(protos) == 0 {
		var err error

		protos, err = d.p2p.Peerstore().GetProtocols(pid)
		if err != nil {
			return err
		}
	}

	pinfo, ok := FindHypermediaProtocol(protos)
	if !ok {
		return fmt.Errorf("not a Hypermedia peer")
	}

	if pinfo.Version != desiredVersion {
		return fmt.Errorf("peer with incompatible Hypermedia protocol version: want=%s, got=%v", d.protocol.ID, pinfo.ID)
	}

	return nil
}

func (d *Dialer) connect(ctx context.Context, pid peer.ID, addrs []multiaddr.Multiaddr) error {
	d.p2p.Peerstore().AddAddrs(pid, addrs, 5*time.Minute)

	return d.p2p.Connect(ctx, d.p2p.Peerstore().PeerInfo(pid))
}
