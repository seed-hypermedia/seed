package main

import (
	"bytes"
	"context"
	"os"
	"strings"
	"testing"

	"seed/backend/config"

	"github.com/stretchr/testify/require"
)

// clearSeedEnv unsets every SEED_* environment variable for the duration of the test,
// because the dev environment exports some of them, and they would set daemon flags.
func clearSeedEnv(t *testing.T) {
	t.Helper()

	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(k, envVarPrefix+"_") {
			t.Setenv(k, "") // Registers the cleanup that restores the original value.
			require.NoError(t, os.Unsetenv(k))
		}
	}
}

// runRoot runs the command line and returns the config the daemon would have started with,
// or nil if the daemon wasn't started.
func runRoot(t *testing.T, args []string) (*config.Config, string, error) {
	t.Helper()

	var (
		got  *config.Config
		help bytes.Buffer
	)

	err := run(t.Context(), args, &help, func(_ context.Context, cfg config.Config) error {
		got = &cfg
		return nil
	})

	return got, help.String(), err
}

func TestRootRunsDaemonWithFlags(t *testing.T) {
	clearSeedEnv(t)

	// The flags the desktop app passes, in the forms it uses.
	cfg, _, err := runRoot(t, []string{
		"-http.port=56001",
		"-grpc.port=56002",
		"-p2p.port=56000",
		"-lndhub.mainnet=true",
		"-p2p.testnet-name", "dev",
		"-data-dir=/tmp/seed-daemon-test",
		"-llm.embedding.enabled",
	})
	require.NoError(t, err)
	require.NotNil(t, cfg, "daemon must run when no subcommand is given")

	require.Equal(t, 56001, cfg.HTTP.Port)
	require.Equal(t, 56002, cfg.GRPC.Port)
	require.Equal(t, 56000, cfg.P2P.Port)
	require.Equal(t, "dev", cfg.P2P.TestnetName)
	require.Equal(t, "/tmp/seed-daemon-test", cfg.Base.DataDir)
	require.True(t, cfg.LLM.Embedding.Enabled)
}

func TestRootRunsDaemonWithDefaults(t *testing.T) {
	clearSeedEnv(t)

	cfg, _, err := runRoot(t, nil)
	require.NoError(t, err)
	require.NotNil(t, cfg)

	// Bootstrap peers come out of a map, so their order differs even between two Default() calls.
	want := config.Default()
	require.ElementsMatch(t, want.P2P.BootstrapPeers, cfg.P2P.BootstrapPeers)
	want.P2P.BootstrapPeers, cfg.P2P.BootstrapPeers = nil, nil
	require.Equal(t, want, *cfg)
}

func TestRootFlagSources(t *testing.T) {
	clearSeedEnv(t)
	t.Setenv("SEED_HTTP_PORT", "57001")
	t.Setenv("SEED_GRPC_PORT", "57002")

	// The command line beats the dedicated env vars.
	cfg, _, err := runRoot(t, []string{"-grpc.port=59002"})
	require.NoError(t, err)
	require.NotNil(t, cfg)

	require.Equal(t, 57001, cfg.HTTP.Port)
	require.Equal(t, 59002, cfg.GRPC.Port)
}

func TestRootRefusesRemovedEnvVar(t *testing.T) {
	clearSeedEnv(t)
	t.Setenv("SEED_DAEMON_FLAGS", "-http.port=1")

	cfg, _, err := runRoot(t, nil)
	require.ErrorContains(t, err, "SEED_DAEMON_FLAGS is no longer supported")
	require.Nil(t, cfg, "daemon must not start with the flags it would ignore")
}

func TestRootRejectsPositionalArgs(t *testing.T) {
	clearSeedEnv(t)

	cfg, _, err := runRoot(t, []string{"-data-dir=/tmp/x", "reindx"})
	require.ErrorContains(t, err, `unexpected argument "reindx"`)
	require.Nil(t, cfg, "daemon must not start with an unexpected argument")
}

// Deployments have long passed the site URL as a trailing argument, and the daemon ignored it.
// It must still start (2026.11.8 refused it and every such site crash-looped).
func TestRootIgnoresTrailingSiteURL(t *testing.T) {
	clearSeedEnv(t)

	cfg, help, err := runRoot(t, []string{"-data-dir=/tmp/x", "-http.port=56000", "https://hyper.media"})
	require.NoError(t, err)
	require.NotNil(t, cfg, "daemon must start despite a trailing site URL")
	require.Equal(t, 56000, cfg.HTTP.Port)
	require.Contains(t, help, `ignoring positional argument "https://hyper.media"`)
}

func TestRootRejectsWordAfterURL(t *testing.T) {
	clearSeedEnv(t)

	cfg, _, err := runRoot(t, []string{"https://hyper.media", "reindx"})
	require.ErrorContains(t, err, `unexpected argument "reindx"`)
	require.Nil(t, cfg)
}

func TestRootRejectsUnknownFlag(t *testing.T) {
	clearSeedEnv(t)

	cfg, _, err := runRoot(t, []string{"-no-such-flag"})
	require.ErrorContains(t, err, "unknown flag")
	require.Nil(t, cfg)
}

func TestRootHelp(t *testing.T) {
	clearSeedEnv(t)

	cfg, help, err := runRoot(t, []string{"-help"})
	require.NoError(t, err)
	require.Nil(t, cfg, "help must not start the daemon")
	require.Contains(t, help, "-data-dir")
}
