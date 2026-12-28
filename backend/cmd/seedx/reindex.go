package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	documentsv3 "seed/backend/api/documents/v3alpha"
	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/logging"
	"seed/backend/storage"
	"seed/backend/util/pprofx"

	"github.com/urfave/cli/v3"
	"golang.org/x/term"
)

const reindexLongHelp = `Forces a full reindex of the database in the data directory, using the same code path as the daemon. The daemon must not be running on the same data directory.

If the data directory needs a schema migration, you are asked to confirm it first, or pass --allow-migrations to skip the question. The reindex runs in a single transaction, so interrupting it leaves the previous index intact.

The data directory and the log level come from the global flags, which can be given before or after the command name. The data directory must be given explicitly (with --data-dir or SEED_DATA_DIR): the default one is never reindexed by accident.`

// reindexOptions are the flags specific to the reindex subcommand.
type reindexOptions struct {
	AllowMigrations  bool
	ProgressInterval time.Duration
	ProfileDir       string
}

// newReindexCmd creates the reindex command. It reads the data directory and the log level from cfg
// once the flags are parsed.
func newReindexCmd(cfg *config.Config) *cli.Command {
	var opts reindexOptions

	return &cli.Command{
		Name:         "reindex",
		Usage:        "Force a full reindex of the database in the data directory",
		Description:  reindexLongHelp,
		OnUsageError: usageError,
		Flags: []cli.Flag{
			&cli.BoolFlag{Name: "allow-migrations", Usage: "Apply pending schema migrations without asking for confirmation", Destination: &opts.AllowMigrations},
			&cli.DurationFlag{Name: "progress-interval", Usage: "How often to print progress", Value: 15 * time.Second, Destination: &opts.ProgressInterval},
			&cli.StringFlag{Name: "profile-dir", Usage: "If set, write CPU, trace, heap, block, mutex, and other runtime profiles of the reindex into this directory", Destination: &opts.ProfileDir},
		},
		Action: func(ctx context.Context, cmd *cli.Command) error {
			if cmd.Args().Present() {
				return fmt.Errorf("db reindex: unexpected arguments %q", cmd.Args().Slice())
			}

			// Reindexing is slow and rewrites the index, so the default data dir is not good enough.
			if !cmd.IsSet("data-dir") {
				return errors.New("db reindex: the data directory must be given explicitly with --data-dir or SEED_DATA_DIR")
			}

			return runReindex(ctx, cmd.Root().ErrWriter, cfg.Base, opts)
		},
	}
}

// runReindex implements the reindex subcommand. It reports progress, and asks to confirm a migration, on errOut.
// Canceling ctx interrupts the reindex transaction, and SQLite rolls it back.
func runReindex(ctx context.Context, errOut io.Writer, base config.Base, opts reindexOptions) error {
	if err := base.ExpandDataDir(); err != nil {
		return err
	}

	status, err := storage.CheckMigrations(base.DataDir)
	if err != nil {
		return err
	}

	if status.CurrentVersion == "" {
		return fmt.Errorf("data directory %q is not initialized: nothing to reindex", base.DataDir)
	}

	if len(status.Pending) > 0 {
		fmt.Fprintf(errOut, "WARNING: data directory %q needs a schema migration from %s to %s (%d pending).\n",
			base.DataDir, status.CurrentVersion, status.DesiredVersion, len(status.Pending))
		fmt.Fprintln(errOut, "Migrations can't be undone, and older versions of Seed won't be able to open the migrated data directory.")

		if !opts.AllowMigrations {
			ok, err := confirm(os.Stdin, errOut, "Apply the migrations and continue?")
			if err != nil {
				return err
			}

			if !ok {
				return errors.New("aborted: schema migration not confirmed")
			}
		}
	}

	start := time.Now()

	// The key store is only needed by the API layer, not by indexing.
	store, err := storage.Open(base.DataDir, nil, nil, base.LogLevel)
	if err != nil {
		return err
	}
	defer store.Close()

	if len(status.Pending) > 0 {
		fmt.Fprintf(errOut, "reindex: migrated data directory to %s in %s\n", status.DesiredVersion, time.Since(start).Round(time.Millisecond))
	}

	// Same setup as the daemon (see daemon.Load), minus the network.
	idx := blob.OpenIndexPendingReindex(store.DB(), logging.New("seed/indexing", base.LogLevel))
	idx.SetDeriveDocFields(documentsv3.DeriveDocFields)
	idx.SetOffline(true)
	defer idx.Domains.Close()

	progressCtx, stopProgress := context.WithCancel(ctx)
	defer stopProgress()

	done := make(chan struct{})
	go func() {
		defer close(done)
		reportReindexProgress(progressCtx, errOut, idx, opts.ProgressInterval)
	}()

	reindexStart := time.Now()

	if opts.ProfileDir != "" {
		fmt.Fprintf(errOut, "reindex: writing profiles to %s\n", opts.ProfileDir)
		perr := pprofx.Do(ctx, "db.reindex", opts.ProfileDir, func(ctx context.Context) {
			err = idx.Reindex(ctx)
		})
		err = errors.Join(err, perr)
	} else {
		err = idx.Reindex(ctx)
	}

	stopProgress()
	<-done

	if ctx.Err() != nil {
		fmt.Fprintf(errOut, "reindex: interrupted after %s, the previous index is intact\n", time.Since(reindexStart).Round(time.Millisecond))
		return ctx.Err()
	}

	if err != nil {
		return fmt.Errorf("reindex failed after %s: %w", time.Since(reindexStart).Round(time.Millisecond), err)
	}

	info := idx.ReindexInfo()
	fmt.Fprintf(errOut, "reindex: done, indexed %d blobs in %s\n", info.BlobsIndexed, time.Since(reindexStart).Round(time.Millisecond))

	return nil
}

// confirm asks a yes/no question on out and reads the answer from in.
// It refuses to guess when in is not an interactive terminal.
func confirm(in *os.File, out io.Writer, question string) (bool, error) {
	if !term.IsTerminal(int(in.Fd())) { //nolint:gosec // File descriptors fit into int.
		return false, errors.New("confirmation required but stdin is not a terminal: pass --allow-migrations to apply them")
	}

	r := bufio.NewReader(in)
	for {
		fmt.Fprintf(out, "%s [y/N]: ", question)

		line, err := r.ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return false, err
		}

		switch strings.ToLower(strings.TrimSpace(line)) {
		case "y", "yes":
			return true, nil
		case "", "n", "no":
			return false, nil
		}

		if errors.Is(err, io.EOF) {
			return false, nil
		}
	}
}

type reindexInfoer interface {
	ReindexInfo() blob.ReindexInfo
}

// reportReindexProgress prints the reindex progress every interval until ctx is done.
func reportReindexProgress(ctx context.Context, out io.Writer, idx reindexInfoer, interval time.Duration) {
	start := time.Now()
	var lastIndexed int64

	lastTime := start

	t := time.NewTimer(interval)
	defer t.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}

		now := time.Now()
		info := idx.ReindexInfo()
		elapsed := now.Sub(start).Round(time.Second)

		switch {
		case info.BlobsTotal == 0:
			fmt.Fprintf(out, "reindex: preparing (clearing derived tables), elapsed %s\n", elapsed)
		case info.BlobsIndexed >= info.BlobsTotal:
			fmt.Fprintf(out, "reindex: %d/%d blobs indexed, finalizing (deriving document fields), elapsed %s\n",
				info.BlobsIndexed, info.BlobsTotal, elapsed)
		default:
			rate := float64(info.BlobsIndexed-lastIndexed) / now.Sub(lastTime).Seconds()

			eta := "unknown"
			if rate > 0 {
				eta = time.Duration(float64(info.BlobsTotal-info.BlobsIndexed) / rate * float64(time.Second)).Round(time.Second).String()
			}

			fmt.Fprintf(out, "reindex: %5.1f%% %d/%d blobs, %.0f blobs/s, ETA %s, elapsed %s\n",
				100*float64(info.BlobsIndexed)/float64(info.BlobsTotal), info.BlobsIndexed, info.BlobsTotal, rate, eta, elapsed)
		}

		lastIndexed = info.BlobsIndexed
		lastTime = now
		t.Reset(interval)
	}
}
