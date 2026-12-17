// Package daemoncmd runs the Seed daemon for the executables that start it: seed-daemon and seedx.
package daemoncmd

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	// The blank imports register debug handlers on http.DefaultServeMux, which the daemon's HTTP server exposes.
	_ "expvar"         // Runtime variables on /debug/vars.
	_ "net/http/pprof" //nolint:gosec // Exposing profiles is the point.

	_ "github.com/grafana/pyroscope-go/godeltaprof/http/pprof" // Delta profiles on /debug/pprof/delta_*.
	_ "golang.org/x/net/trace"                                 // Request traces on /debug/requests.

	"seed/backend/config"
	"seed/backend/core"
	"seed/backend/core/keystore"
	"seed/backend/daemon"
	"seed/backend/logging"
	"seed/backend/storage"
	"seed/backend/storage/vault"
	"seed/backend/util/grpcprom"
	"seed/backend/util/sqlite"

	"github.com/getsentry/sentry-go"
	"github.com/prometheus/client_golang/prometheus"
	"go.opentelemetry.io/contrib/instrumentation/google.golang.org/grpc/otelgrpc"
	"go.uber.org/zap"
	"google.golang.org/grpc"
)

var grpcServerMetrics = grpcprom.NewServerMetrics("seed", "daemon")

func init() {
	prometheus.MustRegister(grpcServerMetrics)
}

// CheckRemovedEnv fails if the environment sets SEED_DAEMON_FLAGS. The variable used to hold extra command-line
// flags, and is no longer read. Ignoring it silently would start the daemon with the defaults for those flags.
func CheckRemovedEnv() error {
	if _, ok := os.LookupEnv("SEED_DAEMON_FLAGS"); ok {
		return errors.New("SEED_DAEMON_FLAGS is no longer supported: pass the flags on the command line, " +
			"or set each one in its own SEED_* environment variable, such as SEED_DATA_DIR for -data-dir")
	}

	return nil
}

// Run runs the daemon until it fails or ctx is canceled.
func Run(ctx context.Context, cfg config.Config) error {
	if err := cfg.Base.ExpandDataDir(); err != nil {
		return err
	}

	log := logging.New("seed/daemon", cfg.LogLevel)
	if err := sentry.Init(sentry.ClientOptions{}); err != nil {
		log.Debug("SentryInitError", zap.Error(err))
	} else {
		defer sentry.Flush(2 * time.Second)
	}

	ks, err := OpenKeyStore(cfg, log)
	if err != nil {
		return err
	}

	// SQLite reads this once, when the first connection is opened.
	sqlite.MemoryStatistics = cfg.Storage.SQLiteMemoryStats || cfg.Storage.SQLiteSoftHeapLimit > 0

	dir, err := storage.Open(cfg.Base.DataDir, nil, ks, cfg.LogLevel)
	if err != nil {
		return err
	}
	defer dir.Close()

	app, err := daemon.Load(ctx, cfg, dir,
		daemon.WithGRPCServerOption(grpc.ChainUnaryInterceptor(
			otelgrpc.UnaryServerInterceptor(),
			grpcServerMetrics.UnaryServerInterceptor(),
		)),
		daemon.WithGRPCServerOption(grpc.ChainStreamInterceptor(
			otelgrpc.StreamServerInterceptor(),
			grpcServerMetrics.StreamServerInterceptor(),
		)),
		daemon.WithGRPCServerOption(grpc.StatsHandler(grpcServerMetrics)),
	)
	if err != nil {
		return err
	}

	err = app.Wait()
	if errors.Is(err, context.Canceled) {
		return nil
	}

	return err
}

// OpenKeyStore opens the key store the config names: a vault whose secrets
// live in memory, a directory of key files, or by default the vault in the
// data directory, whose secrets live in the OS keyring.
func OpenKeyStore(cfg config.Config, log *zap.Logger) (core.KeyStore, error) {
	var ks core.KeyStore

	if cfg.Base.VaultMemorySecrets {
		secrets, err := vault.NewMemorySecretStore()
		if err != nil {
			return nil, err
		}

		ks, err = vault.New(cfg.Base.DataDir, secrets)
		if err != nil {
			return nil, fmt.Errorf("failed to create vault keystore with memory secrets: %w", err)
		}

		log.Info("UsingLocalVaultKeyStoreWithMemorySecrets")
	} else if cfg.Base.KeystoreDir != "" {
		var err error

		ks, err = keystore.NewFile(cfg.Base.KeystoreDir)
		if err != nil {
			return nil, fmt.Errorf("failed to create file keystore: %w", err)
		}

		log.Info("UsingFileKeyStore", zap.String("dir", cfg.Base.KeystoreDir))
	} else {
		keyStoreEnvironment := cfg.P2P.TestnetName
		if keyStoreEnvironment == "" {
			keyStoreEnvironment = "main"
		}

		var err error

		ks, err = vault.NewProduction(cfg.Base.DataDir, keyStoreEnvironment)
		if err != nil {
			return nil, fmt.Errorf("failed to create production keystore: %w", err)
		}

		log.Info("UsingLocalVaultKeyStore", zap.String("path", filepath.Join(cfg.Base.DataDir, "vault.json")))
	}

	return ks, nil
}
