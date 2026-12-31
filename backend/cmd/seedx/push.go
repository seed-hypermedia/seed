package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"sync/atomic"
	"time"

	"seed/backend/config"
	"seed/backend/core"
	"seed/backend/hmnet/syncing"

	"github.com/urfave/cli/v3"
)

// newPushCmd creates the push command. configFlags are the config flags it shares with the daemon.
func newPushCmd(cfg *config.Config, configFlags []cli.Flag) *cli.Command {
	var recursive, space bool

	return &cli.Command{
		Name:      "push",
		Usage:     "Push resources from the data directory to a peer",
		ArgsUsage: "PEER URL...",
		Description: `Pushes each document to the peer with its comments and the identity of its space, with -r the documents below it too, and with --space everything in its space. ` +
			`The peer takes the open areas. Closed areas go only to the space's server, which takes them from the space's members.

PEER is ` + peerHelp + `.

` + remoteHelp,
		OnUsageError: usageError,
		Flags: append([]cli.Flag{
			&cli.BoolFlag{Name: "recursive", Aliases: []string{"r"}, Usage: "Also push the documents below each resource", Destination: &recursive},
			&cli.BoolFlag{Name: "space", Usage: "Push the whole space of each resource", Destination: &space},
		}, configFlags...),
		Action: func(ctx context.Context, cmd *cli.Command) error {
			args := cmd.Args().Slice()
			if len(args) < 2 {
				return errors.New("push: name a peer and at least one resource")
			}

			return runPush(ctx, *cfg, cmd.Root().ErrWriter, args[0], args[1:], recursive, space)
		},
	}
}

// runPush implements the push command. It reports progress and the result to out.
// It fails when the peer didn't take some of what it lacked.
func runPush(ctx context.Context, cfg config.Config, out io.Writer, target string, urls []string, recursive, space bool) error {
	n, err := openRemoteNode(ctx, cfg, out)
	if err != nil {
		return err
	}
	defer n.Close()

	iris, _, err := parseResources(ctx, urls, n.idx.ResolveSiteConfig, space)
	if err != nil {
		return fmt.Errorf("push: %w", err)
	}

	var spaces []syncing.SpacePaths

	index := make(map[core.PrincipalUnsafeString]int)
	for _, iri := range iris {
		sp, path, err := iri.SpacePath()
		if err != nil {
			return err
		}

		i, ok := index[sp.UnsafeString()]
		if !ok {
			i = len(spaces)
			index[sp.UnsafeString()] = i
			spaces = append(spaces, syncing.SpacePaths{Space: sp})
		}

		spaces[i].Paths = append(spaces[i].Paths, path)
	}

	info, err := resolvePeer(ctx, target, n.idx.ResolveSiteURL, n.storedAddrs)
	if err != nil {
		return fmt.Errorf("push: %w", err)
	}

	if err := n.connect(ctx, info); err != nil {
		return fmt.Errorf("push: %w", err)
	}

	start := time.Now()

	var last atomic.Pointer[syncing.PushProgress]

	last.Store(&syncing.PushProgress{})

	reportCtx, stopReport := context.WithCancel(ctx)
	defer stopReport()

	go reportEvery(reportCtx, 5*time.Second, func() {
		p := last.Load()
		fmt.Fprintf(out, "push: sent %d of %d blobs the peer lacks so far\n", p.Processed, p.Wanted)
	})

	// This node only dials out, so the peer cannot pull missing files from it.
	opts := syncing.PushOptions{Recursive: recursive || space, RepairFiles: true}
	err = n.sync.PushToPeer(ctx, info, spaces, opts, func(p syncing.PushProgress) error {
		last.Store(&p)
		return nil
	})
	stopReport()

	p := last.Load()
	fmt.Fprintf(out, "push: the peer had %d of %d blobs, took %d of the %d it lacked, failed %d, to %s in %s\n",
		p.Known, p.Announced, p.Processed, p.Wanted, p.Failed, info.ID, time.Since(start).Round(time.Millisecond))

	if err != nil {
		return fmt.Errorf("push: %w", err)
	}

	if p.Failed > 0 {
		return fmt.Errorf("push: the peer didn't take %d blobs", p.Failed)
	}

	return nil
}
