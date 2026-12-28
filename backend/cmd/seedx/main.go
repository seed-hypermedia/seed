// Command seedx is the Seed executable. It will supersede seed-daemon as the one binary for everything Seed does on
// a machine. Its commands are grouped by what they act on, Docker style: daemon runs the daemon, db inspects and
// reindexes its database (db info, db reindex), sql opens a SQLite shell with Seed's extensions, pull and push sync
// resources with peers, ping checks that a peer can be reached, resolve turns a web URL into a Seed URL, and groups
// such as blobs and spaces hold read-only inspection commands (blobs ls, blobs show). There's no default command:
// without one, seedx prints its help, and so does a group without its subcommand.
//
// The daemon command takes the flags of seed-daemon, with the same names, bound to the same config structures.
// --data-dir and --log-level are global: they go before or after the command name, and every command can read them.
// The other daemon flags go after daemon. Each config flag is also read from its own environment variable, SEED_
// followed by the flag name in upper case with dots and dashes turned into underscores (SEED_DATA_DIR for
// --data-dir). The command line beats the environment.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"slices"
	"strconv"
	"strings"

	"seed/backend/cmd/internal/daemoncmd"
	"seed/backend/config"
	"seed/backend/util/pprofx"

	"github.com/burdiyan/go/mainutil"
	"github.com/urfave/cli/v3"
)

func main() {
	pprofx.UseRecommendedSettings()

	// The first Ctrl+C or SIGTERM cancels ctx, and every command shuts down gracefully when it's done.
	// TrapSignals stops listening after that, so a second one kills the process.
	ctx := mainutil.TrapSignals()

	// A command stopped by a signal returns the context error, which is a normal exit.
	if err := run(ctx, os.Args[1:], os.Stdout, os.Stderr, daemoncmd.Run); err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintf(os.Stderr, "seedx: %+v\n", err)
		os.Exit(1)
	}
}

// run parses the command line and runs the selected command until it's done or ctx is canceled.
// Help and the results of commands go to stdout, so they can be piped. Progress, warnings, and prompts go to stderr.
// runDaemon runs the daemon command. It's a parameter so tests can check the parsed config.
func run(ctx context.Context, args []string, stdout, stderr io.Writer, runDaemon func(context.Context, config.Config) error) error {
	if err := daemoncmd.CheckRemovedEnv(); err != nil {
		return err
	}

	cfg := config.Default()
	stdfs := flag.NewFlagSet("seedx", flag.ContinueOnError)
	cfg.BindFlags(stdfs)

	// Global flags are the config every command can use. The other config flags belong to the daemon.
	globals := []string{"data-dir", "log-level"}

	var globalFlags, daemonFlags []cli.Flag

	stdfs.VisitAll(func(f *flag.Flag) {
		fl := configFlag(f)
		if slices.Contains(globals, f.Name) {
			globalFlags = append(globalFlags, fl)
		} else {
			daemonFlags = append(daemonFlags, fl)
		}
	})

	// configFlags returns daemon flags that other commands use too, such as which key store to open, and which
	// network to join. Each command gets its own flags, which set the same config.
	configFlags := func(names ...string) []cli.Flag {
		var out []cli.Flag

		for _, name := range names {
			out = append(out, configFlag(stdfs.Lookup(name)))
		}

		return out
	}

	root := &cli.Command{
		Name:  "seedx",
		Usage: "Run the Seed daemon, and work with its data",
		Flags: globalFlags,
		Commands: []*cli.Command{
			{
				Name:         "daemon",
				Usage:        "Run the Seed daemon until it's stopped",
				OnUsageError: usageError,
				Flags:        daemonFlags,
				Action: func(ctx context.Context, cmd *cli.Command) error {
					if cmd.Args().Present() {
						return fmt.Errorf("daemon takes no arguments, got %q", cmd.Args().Slice())
					}

					return runDaemon(ctx, cfg)
				},
			},
			newDBCmd(&cfg),
			newSQLCmd(&cfg),
			newSpacesCmd(&cfg),
			newBlobsCmd(&cfg),
			newResourcesCmd(&cfg),
			newCapsCmd(&cfg),
			newContactsCmd(&cfg),
			newPullCmd(&cfg, configFlags("keystore-dir", "p2p.testnet-name", "p2p.bootstrap-peers")),
			newPushCmd(&cfg, configFlags("keystore-dir", "p2p.testnet-name")),
			newPingCmd(&cfg, configFlags("p2p.testnet-name")),
			newResolveCmd(),
		},
		Writer:       stdout,
		ErrWriter:    stderr,
		OnUsageError: usageError,
		// By default the library calls os.Exit on some errors. Errors go back to main instead.
		ExitErrHandler: func(context.Context, *cli.Command, error) {},
		// A repeated flag, such as pull --peer, takes one value each time, which may contain a comma.
		DisableSliceFlagSeparator: true,
	}

	return root.Run(ctx, slices.Concat([]string{root.Name}, args))
}

// usageError reports a command-line mistake, such as an unknown flag, without the full help, which would bury it.
func usageError(_ context.Context, cmd *cli.Command, err error, _ bool) error {
	return fmt.Errorf("%w: run '%s -h' for usage", err, cmd.FullName())
}

// envVarName returns the environment variable that sets the flag with the given name.
// It's the naming of ff.WithEnvVarPrefix("SEED") in seed-daemon.
func envVarName(flagName string) string {
	return "SEED_" + strings.ToUpper(envVarSeparators.Replace(flagName))
}

var envVarSeparators = strings.NewReplacer("-", "_", ".", "_", "/", "_")

// configFlag returns a flag that sets the config value of f when parsed, and reads it from its environment variable
// when not given. The config binds its flags to the standard library, because seed-daemon parses them too.
func configFlag(f *flag.Flag) cli.Flag {
	sources := cli.EnvVars(envVarName(f.Name))

	// A bool flag needs its own type to be written without a value, and to show without a placeholder in help.
	if isBoolFlag(f) {
		def, _ := strconv.ParseBool(f.DefValue)

		return &cli.BoolFlag{
			Name:    f.Name,
			Usage:   f.Usage,
			Value:   def,
			Sources: sources,
			Action: func(_ context.Context, _ *cli.Command, v bool) error {
				return f.Value.Set(strconv.FormatBool(v))
			},
		}
	}

	return &cli.GenericFlag{
		Name:    f.Name,
		Usage:   f.Usage,
		Value:   value{f.Value},
		Sources: sources,
	}
}

func isBoolFlag(f *flag.Flag) bool {
	b, ok := f.Value.(interface{ IsBoolFlag() bool })
	return ok && b.IsBoolFlag()
}

// value adapts a standard library flag value to the library. Help names the type of a flag's value as the
// placeholder for it, hence the name.
type value struct{ flag.Value }

// Get implements cli.Value.
func (v value) Get() any {
	if g, ok := v.Value.(flag.Getter); ok {
		return g.Get()
	}

	return v.String()
}
