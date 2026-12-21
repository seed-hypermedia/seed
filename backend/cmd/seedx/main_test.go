package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"seed/backend/config"
	"seed/backend/storage"

	"github.com/stretchr/testify/require"
)

// clearSeedEnv unsets every SEED_* environment variable for the duration of the test,
// because the dev environment exports some of them, and they would set daemon flags.
func clearSeedEnv(t *testing.T) {
	t.Helper()

	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(k, "SEED_") {
			t.Setenv(k, "") // Registers the cleanup that restores the original value.
			require.NoError(t, os.Unsetenv(k))
		}
	}
}

// runSeedx runs the command line and returns the config the daemon would have started with,
// or nil if the daemon wasn't started, and what the command wrote to stdout and to stderr.
func runSeedx(t *testing.T, args []string) (cfg *config.Config, stdout, stderr string, err error) {
	t.Helper()

	var outBuf, errBuf bytes.Buffer

	err = run(t.Context(), args, &outBuf, &errBuf, func(_ context.Context, c config.Config) error {
		cfg = &c
		return nil
	})

	return cfg, outBuf.String(), errBuf.String(), err
}

func TestDaemonFlags(t *testing.T) {
	clearSeedEnv(t)

	// The flags the desktop app passes to seed-daemon. Only global flags may come before the command.
	cfg, _, _, err := runSeedx(t, []string{
		"--data-dir=/tmp/seedx-before",
		"daemon",
		"--http.port=56001",
		"--grpc.port", "56002",
		"--p2p.port=56000",
		"--lndhub.mainnet=true",
		"--p2p.testnet-name", "dev",
		"--data-dir=/tmp/seedx-test",
		"--llm.embedding.enabled",
		"--p2p.listen-addrs=/ip4/127.0.0.1/tcp/56000",
	})
	require.NoError(t, err)
	require.NotNil(t, cfg)

	require.Equal(t, 56001, cfg.HTTP.Port)
	require.Equal(t, 56002, cfg.GRPC.Port)
	require.Equal(t, 56000, cfg.P2P.Port)
	require.True(t, cfg.Lndhub.Mainnet)
	require.Equal(t, "dev", cfg.P2P.TestnetName)
	require.Equal(t, "/tmp/seedx-test", cfg.Base.DataDir)
	require.True(t, cfg.LLM.Embedding.Enabled)
	require.Len(t, cfg.P2P.ListenAddrs, 1)
	require.Equal(t, "/ip4/127.0.0.1/tcp/56000", cfg.P2P.ListenAddrs[0].String())
}

func TestDaemonDefaults(t *testing.T) {
	clearSeedEnv(t)

	cfg, _, _, err := runSeedx(t, []string{"daemon"})
	require.NoError(t, err)
	require.NotNil(t, cfg)

	// Bootstrap peers come out of a map, so their order differs even between two Default() calls.
	want := config.Default()
	require.ElementsMatch(t, want.P2P.BootstrapPeers, cfg.P2P.BootstrapPeers)
	want.P2P.BootstrapPeers, cfg.P2P.BootstrapPeers = nil, nil
	require.Equal(t, want, *cfg)
}

func TestFlagSources(t *testing.T) {
	clearSeedEnv(t)
	t.Setenv("SEED_HTTP_PORT", "57001")
	t.Setenv("SEED_GRPC_PORT", "57002")
	t.Setenv("SEED_DATA_DIR", "/from/env")
	t.Setenv("SEED_LOG_LEVEL", "warning")
	t.Setenv("SEED_API_ALLOWED_ORIGINS", "https://a.example")
	t.Setenv("SEED_SERVER_MODE", "true")

	// The command line beats the env vars, for global flags on either side of the command name too.
	cfg, _, _, err := runSeedx(t, []string{"--data-dir=/from/cli", "daemon", "--grpc.port=59002", "--log-level=error"})
	require.NoError(t, err)
	require.NotNil(t, cfg)

	require.Equal(t, 57001, cfg.HTTP.Port)
	require.Equal(t, 59002, cfg.GRPC.Port)
	require.Equal(t, "/from/cli", cfg.Base.DataDir)
	require.Equal(t, "error", cfg.Base.LogLevel)
	require.Equal(t, "https://a.example", cfg.Base.APIAllowedOrigins)
	require.True(t, cfg.Base.ServerMode)

	cfg, _, _, err = runSeedx(t, []string{"daemon"})
	require.NoError(t, err)
	require.Equal(t, "/from/env", cfg.Base.DataDir)
	require.Equal(t, "warning", cfg.Base.LogLevel)
}

func TestRefusesRemovedEnvVar(t *testing.T) {
	clearSeedEnv(t)
	t.Setenv("SEED_DAEMON_FLAGS", "")

	cfg, _, _, err := runSeedx(t, []string{"daemon"})
	require.ErrorContains(t, err, "SEED_DAEMON_FLAGS is no longer supported")
	require.Nil(t, cfg)
}

func TestNoCommandPrintsHelp(t *testing.T) {
	clearSeedEnv(t)

	cfg, out, _, err := runSeedx(t, []string{"--data-dir=/tmp/x"})
	require.NoError(t, err)
	require.Nil(t, cfg, "seedx must not start the daemon without the daemon command")
	require.Contains(t, out, "daemon")
	require.Contains(t, out, "--data-dir")
	require.Contains(t, out, "$SEED_DATA_DIR")
}

func TestRejectsMistakes(t *testing.T) {
	clearSeedEnv(t)

	cases := map[string]struct {
		args []string
	}{
		"unknown flag":                 {args: []string{"daemon", "--no-such-flag"}},
		"argument":                     {args: []string{"daemon", "reindx"}},
		"invalid value":                {args: []string{"daemon", "--http.port=abc"}},
		"daemon flag before command":   {args: []string{"--http.port=1", "daemon"}},
		"daemon flag on other command": {args: []string{"blobs", "ls", "--http.port=1"}},
	}

	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			cfg, _, _, err := runSeedx(t, tc.args)
			require.Error(t, err)
			require.Nil(t, cfg)
		})
	}
}

func TestGlobalFlags(t *testing.T) {
	clearSeedEnv(t)

	_, out, _, err := runSeedx(t, []string{"blobs", "ls", "-h"})
	require.NoError(t, err)
	require.Contains(t, out, "--data-dir")
	require.Contains(t, out, "--log-level")
	require.NotContains(t, out, "--http.port")

	// Global flags reach the daemon config from either side of the command name.
	cfg, _, _, err := runSeedx(t, []string{"--log-level=debug", "daemon", "--data-dir=/tmp/x"})
	require.NoError(t, err)
	require.Equal(t, "debug", cfg.Base.LogLevel)
	require.Equal(t, "/tmp/x", cfg.Base.DataDir)

	_, out, _, err = runSeedx(t, []string{"daemon", "-h"})
	require.NoError(t, err)
	require.Contains(t, out, "--data-dir")
	require.Contains(t, out, "--http.port")
}

func TestReindexInheritsDaemonFlags(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "uninitialized")

	cases := map[string]struct {
		args []string
		env  string
	}{
		"after subcommand":  {args: []string{"db", "reindex", "--data-dir", dir}},
		"before subcommand": {args: []string{"--data-dir", dir, "db", "reindex"}},
		"SEED_DATA_DIR":     {args: []string{"db", "reindex"}, env: dir},
	}

	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			clearSeedEnv(t)

			if tc.env != "" {
				t.Setenv("SEED_DATA_DIR", tc.env)
			}

			cfg, _, _, err := runSeedx(t, tc.args)
			require.Nil(t, cfg, "reindex must not start the daemon")
			// An uninitialized data dir proves the subcommand got the right path without touching anything.
			require.ErrorContains(t, err, dir)
			require.ErrorContains(t, err, "not initialized")
			require.NoDirExists(t, dir)
		})
	}
}

func TestReindexRequiresExplicitDataDir(t *testing.T) {
	clearSeedEnv(t)

	cfg, _, _, err := runSeedx(t, []string{"db", "reindex"})
	require.Nil(t, cfg, "reindex must not start the daemon")
	require.ErrorContains(t, err, "data directory must be given explicitly")
}

func TestSQLDatabasePath(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "db"), 0o700))
	require.NoError(t, os.WriteFile(storage.SQLitePath(dir), nil, 0o600))

	base := config.Base{DataDir: dir}

	cases := map[string]struct {
		args       []string
		dataDirSet bool
		want       string
		wantErr    string
	}{
		"default is in-memory":           {want: ":memory:"},
		"explicit data dir":              {dataDirSet: true, want: storage.SQLitePath(dir)},
		"database argument":              {args: []string{"some.db"}, want: "some.db"},
		"explicit in-memory argument":    {args: []string{":memory:"}, want: ":memory:"},
		"argument and explicit data dir": {args: []string{"some.db"}, dataDirSet: true, wantErr: "not both"},
		"too many arguments":             {args: []string{"a.db", "b.db"}, wantErr: "at most one"},
	}

	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			got, err := sqlDatabasePath(tc.args, base, tc.dataDirSet)
			if tc.wantErr != "" {
				require.ErrorContains(t, err, tc.wantErr)
				return
			}

			require.NoError(t, err)
			require.Equal(t, tc.want, got)
		})
	}
}

func TestSQLDetectsExplicitDataDir(t *testing.T) {
	// A data dir without a database fails before the shell starts,
	// which proves the data dir was detected as explicit without running the REPL.
	dir := filepath.Join(t.TempDir(), "empty")

	cases := map[string]struct {
		args []string
		env  string
	}{
		"after subcommand":  {args: []string{"sql", "--data-dir", dir}},
		"before subcommand": {args: []string{"--data-dir", dir, "sql"}},
		"SEED_DATA_DIR":     {args: []string{"sql"}, env: dir},
	}

	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			clearSeedEnv(t)

			if tc.env != "" {
				t.Setenv("SEED_DATA_DIR", tc.env)
			}

			cfg, _, _, err := runSeedx(t, tc.args)
			require.Nil(t, cfg, "sql must not start the daemon")
			require.ErrorContains(t, err, "no database in data directory")
			require.ErrorContains(t, err, dir)
			require.NoDirExists(t, dir, "sql must not create anything in the data directory")
		})
	}
}
