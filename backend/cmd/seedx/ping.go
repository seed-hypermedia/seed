package main

import (
	"context"
	"crypto/rand"
	"errors"
	"flag"
	"fmt"
	"io"
	"slices"
	"time"

	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/hmnet"

	"github.com/libp2p/go-libp2p/core/crypto"
	"github.com/libp2p/go-libp2p/core/host"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/p2p/protocol/ping"
	"github.com/urfave/cli/v3"
)

// pingInterval is the time between pings.
const pingInterval = time.Second

// newPingCmd creates the ping command. netFlags are the config flags it shares with the daemon.
func newPingCmd(cfg *config.Config, netFlags []cli.Flag) *cli.Command {
	var count int

	stdfs := flag.NewFlagSet("ping", flag.ContinueOnError)
	stdfs.IntVar(&count, "c", 0, "Stop after this many replies; 0 pings until stopped")

	return &cli.Command{
		Name:      "ping",
		Usage:     "Check that a peer can be reached, and that pull and push can sync with it",
		ArgsUsage: "PEER",
		Description: `Connects to the peer and says at which address. ` +
			`Then it names the peer's software and says whether pull and push can sync with it, and pings it once a second.

PEER is a site URL, such as https://example.com, which resolves to the site's server, or a multiaddr that ends with /p2p/<peer-id>. ` +
			`Only direct addresses work: ping listens on no port, so it can't join the hole punch that reaches a peer behind NAT through a relay.

Pull and push sync only with peers that speak the same protocol version on the same network, which -p2p.testnet-name sets. ` +
			`Ping connects the way they do, with a new key, and doesn't open the data directory.`,
		OnUsageError: usageError,
		Flags:        append(cliFlags(stdfs), netFlags...),
		Action: func(ctx context.Context, cmd *cli.Command) error {
			if cmd.Args().Len() != 1 {
				return errors.New("ping: name one peer")
			}

			return runPing(ctx, *cfg, cmd.Root().Writer, cmd.Args().First(), count)
		},
	}
}

// runPing implements the ping command. It reports to out, and stops after
// count replies, or when ctx is done if count is 0.
func runPing(ctx context.Context, cfg config.Config, out io.Writer, peerArg string, count int) error {
	info, err := resolvePeer(ctx, peerArg, fetchSite, nil)
	if err != nil {
		return fmt.Errorf("ping: %w", err)
	}

	key, _, err := crypto.GenerateEd25519Key(rand.Reader)
	if err != nil {
		return err
	}

	d, err := hmnet.NewDialer(key, cfg.P2P.TestnetName)
	if err != nil {
		return err
	}
	defer d.Close()

	h := d.Libp2p().Host

	start := time.Now()

	if err := dial(ctx, d, info); err != nil {
		return fmt.Errorf("ping: %w", err)
	}

	fmt.Fprintf(out, "connected to %s %s in %s\n", info.ID, describeConn(h, info.ID), time.Since(start).Round(time.Millisecond))

	agent, err := h.Peerstore().Get(info.ID, "AgentVersion")
	if err != nil {
		agent = "unknown"
	}

	fmt.Fprintf(out, "software: %v\n", agent)

	if err := checkProtocol(d, info.ID); err != nil {
		fmt.Fprintf(out, "pull and push %v\n", err)
	} else {
		fmt.Fprintf(out, "protocol: %s%s, the same as this node's\n", hmnet.ProtocolPrefix, d.ProtocolVersion())
	}

	var rtts []time.Duration

	results := ping.Ping(ctx, h, info.ID)

	t := time.NewTimer(0)
	defer t.Stop()

loop:
	for count == 0 || len(rtts) < count {
		select {
		case <-ctx.Done():
			break loop
		case <-t.C:
		}

		res, ok := <-results
		if !ok {
			break
		}

		if res.Error != nil {
			printPingSummary(out, rtts)
			return fmt.Errorf("ping: %w", res.Error)
		}

		rtts = append(rtts, res.RTT)
		fmt.Fprintf(out, "reply from %s: time=%s\n", info.ID, res.RTT.Round(time.Microsecond))

		t.Reset(pingInterval)
	}

	printPingSummary(out, rtts)

	if len(rtts) == 0 {
		if err := ctx.Err(); err != nil {
			return err
		}

		return errors.New("ping: no reply")
	}

	return nil
}

// fetchSite resolves a site URL to its server by asking the site.
func fetchSite(ctx context.Context, siteURL string) (peer.AddrInfo, error) {
	cfg, err := blob.FetchSiteConfig(ctx, siteURL)
	if err != nil {
		return peer.AddrInfo{}, err
	}

	return cfg.AddrInfo()
}

// describeConn says at which address the host is connected to the peer.
func describeConn(h host.Host, pid peer.ID) string {
	conns := h.Network().ConnsToPeer(pid)
	if len(conns) == 0 {
		return ""
	}

	return "at " + conns[0].RemoteMultiaddr().String()
}

// printPingSummary prints how many replies came, and their fastest, average and slowest times.
func printPingSummary(out io.Writer, rtts []time.Duration) {
	if len(rtts) == 0 {
		fmt.Fprintln(out, "no replies")
		return
	}

	var sum time.Duration

	for _, rtt := range rtts {
		sum += rtt
	}

	avg := sum / time.Duration(len(rtts))

	fmt.Fprintf(out, "%d replies, time min/avg/max = %s/%s/%s\n", len(rtts),
		slices.Min(rtts).Round(time.Microsecond), avg.Round(time.Microsecond), slices.Max(rtts).Round(time.Microsecond))
}
