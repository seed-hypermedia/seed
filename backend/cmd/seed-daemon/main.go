// Command seed-daemon runs the Seed daemon. seedx supersedes it, and also has the tools that work on the data directory.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"seed/backend/cmd/internal/daemoncmd"
	"seed/backend/config"
	"seed/backend/util/pprofx"

	"github.com/burdiyan/go/mainutil"
	"github.com/peterbourgon/ff/v4"
	"github.com/peterbourgon/ff/v4/ffhelp"
)

// envVarPrefix is the prefix of the environment variables that set flags, e.g. SEED_DATA_DIR for -data-dir.
const envVarPrefix = "SEED"

func main() {
	pprofx.UseRecommendedSettings()

	// The first Ctrl+C or SIGTERM cancels ctx, and every command shuts down gracefully when it's done.
	// TrapSignals stops listening after that, so a second one kills the process.
	ctx := mainutil.TrapSignals()

	// A command stopped by a signal returns the context error, which is a normal exit.
	if err := run(ctx, os.Args[1:], os.Stderr, daemoncmd.Run); err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintf(os.Stderr, "%+v\n", err)
		os.Exit(1)
	}
}

// run parses the command line and runs the selected command until it's done or ctx is canceled.
// Help goes to helpOut.
// runDaemon runs the daemon. It's a parameter so tests can check the parsed config.
func run(ctx context.Context, args []string, helpOut io.Writer, runDaemon func(context.Context, config.Config) error) error {
	if err := daemoncmd.CheckRemovedEnv(); err != nil {
		return err
	}

	cfg := config.Default()
	stdfs := flag.NewFlagSet("seed-daemon", flag.ContinueOnError)
	cfg.BindFlags(stdfs)

	root := &ff.Command{
		Name:      "seed-daemon",
		Usage:     "seed-daemon [FLAGS]",
		ShortHelp: "Run the Seed daemon.",
		Flags:     ff.NewFlagSetFrom(stdfs.Name(), stdfs),
		Exec: func(ctx context.Context, args []string) error {
			// The daemon takes no positional arguments, so anything left is most likely a mistake.
			// Except a URL: every deployment template (ops/docker-compose.yml, the hosted gateways) has long passed
			// the site URL last, and the daemon always ignored it. Refusing it took every one of those sites down,
			// so it is still ignored, with a warning.
			for _, arg := range args {
				if !strings.Contains(arg, "://") {
					return fmt.Errorf("unexpected argument %q: the daemon takes none", arg)
				}
			}

			for _, arg := range args {
				_, _ = fmt.Fprintf(helpOut, "seed-daemon: ignoring positional argument %q: the daemon takes none\n", arg)
			}

			return runDaemon(ctx, cfg)
		},
	}

	if err := root.Parse(args, ff.WithEnvVarPrefix(envVarPrefix)); err != nil {
		if errors.Is(err, ff.ErrHelp) {
			_, _ = ffhelp.Command(root.GetSelected()).WriteTo(helpOut)
			return nil
		}

		return err
	}

	return root.Run(ctx)
}
