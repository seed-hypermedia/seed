package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"
	"time"

	"seed/backend/config"
	"seed/backend/hmnet/syncing"

	"github.com/urfave/cli/v3"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// newPullCmd creates the pull command. configFlags are the config flags it shares with the daemon.
func newPullCmd(cfg *config.Config, configFlags []cli.Flag) *cli.Command {
	var (
		recursive, space bool
		peers            stringsFlag
	)

	stdfs := flag.NewFlagSet("pull", flag.ContinueOnError)
	stdfs.BoolVar(&recursive, "r", false, "Also pull the documents below each resource")
	stdfs.BoolVar(&space, "space", false, "Pull the whole space of each resource")
	stdfs.Var(&peers, "peer", "A peer to pull from, besides the ones discovery finds. Repeat it for more")

	return &cli.Command{
		Name:      "pull",
		Usage:     "Pull resources from the network into the data directory",
		ArgsUsage: "URL...",
		Description: `Pulls each resource: a document with its comments, with -r the documents below it too, and with -space everything in its space. ` +
			`The identities and capabilities the writes need come along, and so do the files they link.

Pull finds peers the way the daemon does when it's asked for a resource. It asks the peers named with -peer, the site a web URL names, the server the resource's space names, and the bootstrap peers, which are Seed's gateways unless -p2p.bootstrap-peers says otherwise. ` +
			`When those don't have everything, it asks some of the peers the data directory stores. A peer is ` + peerHelp + `.

` + remoteHelp,
		OnUsageError: usageError,
		Flags:        append(cliFlags(stdfs), configFlags...),
		Action: func(ctx context.Context, cmd *cli.Command) error {
			if !cmd.Args().Present() {
				return errors.New("pull: name at least one resource")
			}

			return runPull(ctx, *cfg, cmd.Root().ErrWriter, cmd.Args().Slice(), peers, recursive, space)
		},
	}
}

// runPull implements the pull command. It reports progress and the result to out.
// It fails when no peer had one of the resources, unless it pulls whole spaces.
func runPull(ctx context.Context, cfg config.Config, out io.Writer, urls, peers []string, recursive, space bool) error {
	n, err := openRemoteNode(ctx, cfg, out)
	if err != nil {
		return err
	}
	defer n.Close()

	iris, sites, err := parseResources(ctx, urls, n.idx.ResolveSiteConfig, space)
	if err != nil {
		return fmt.Errorf("pull: %w", err)
	}

	for _, arg := range peers {
		info, err := resolvePeer(ctx, arg, n.idx.ResolveSiteURL, n.storedAddrs)
		if err != nil {
			return fmt.Errorf("pull: %w", err)
		}

		if err := n.connectPeer(ctx, info); err != nil {
			return fmt.Errorf("pull: %w", err)
		}

		fmt.Fprintf(out, "pull: connected to %s\n", arg)
	}

	// A site a URL names serves what it names, but the space's other peers may too.
	for _, site := range sites {
		info, err := n.idx.ResolveSiteURL(ctx, site)
		if err == nil {
			err = n.connectPeer(ctx, info)
		}

		if err != nil {
			fmt.Fprintf(out, "pull: warning: can't pull from %s: %v\n", site, err)
			continue
		}

		fmt.Fprintf(out, "pull: connected to %s\n", site)
	}

	if !cfg.P2P.NoBootstrap() {
		fmt.Fprintf(out, "pull: connected to %d Seed peers of the %d bootstrap peers\n", n.bootstrap(ctx, cfg.P2P.BootstrapPeers), len(cfg.P2P.BootstrapPeers))
	}

	start := time.Now()
	prog := syncing.NewDiscoveryProgress()

	reportCtx, stopReport := context.WithCancel(ctx)
	defer stopReport()

	go reportEvery(reportCtx, 5*time.Second, func() {
		fmt.Fprintf(out, "pull: %d blobs fetched so far\n", prog.BlobsDownloaded.Load())
	})

	err = n.pull(ctx, iris, recursive || space, prog)
	stopReport()

	fmt.Fprintf(out, "pull: fetched %d blobs (%d bytes) in %s\n",
		prog.BlobsDownloaded.Load(), prog.BytesDownloaded.Load(), time.Since(start).Round(time.Millisecond))

	if err != nil {
		return fmt.Errorf("pull: %w", err)
	}

	// A space may hold no home document, such as an account with only a profile.
	if space {
		return nil
	}

	missing, err := n.missing(ctx, iris)
	if err != nil {
		return fmt.Errorf("pull: %w", err)
	}

	for _, iri := range iris {
		err, ok := missing[iri]
		if !ok {
			continue
		}

		if status.Code(err) == codes.NotFound {
			fmt.Fprintf(out, "pull: no peer had %s\n", iri)
		} else {
			fmt.Fprintf(out, "pull: can't read %s: %v\n", iri, err)
		}
	}

	if len(missing) > 0 {
		return fmt.Errorf("pull: %d of the %d resources aren't here", len(missing), len(iris))
	}

	return nil
}

// stringsFlag is a flag that may be repeated. It collects every value given.
type stringsFlag []string

// String implements flag.Value.
func (s *stringsFlag) String() string { return strings.Join(*s, ",") }

// Set implements flag.Value.
func (s *stringsFlag) Set(v string) error {
	*s = append(*s, v)
	return nil
}
