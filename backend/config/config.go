// Package config provides global configuration.
package config

import (
	"flag"
	"fmt"
	"net/url"
	"os"
	"seed/backend/ipfs"
	"seed/backend/util/must"
	"strings"
	"time"

	"seed/backend/llm"

	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/multiformats/go-multiaddr"
)

// Base configuration.
type Base struct {
	DataDir  string
	LogLevel string
	// ServerMode trusts deployment networking for API access and filters private reads.
	ServerMode         bool
	KeystoreDir        string // If set, use file-based keystore instead of OS keychain (insecure, for testing)
	VaultMemorySecrets bool   // If set, the vault keeps its secrets in memory instead of the OS keychain (for testing)
	// APIAllowedOrigins adds exact browser origins for default-mode HTTP access.
	APIAllowedOrigins string
	// SiteServiceToken is a secret shared with the services deployed beside
	// this node, such as notify. A request that carries it as a bearer token
	// reads what this node reads as a site server. Server mode only.
	SiteServiceToken string
}

// MinSiteServiceTokenLen is the shortest SiteServiceToken a node accepts.
const MinSiteServiceTokenLen = 32

// Validate checks the values that flags alone can't.
func (c Base) Validate() error {
	if c.SiteServiceToken == "" {
		return nil
	}

	if !c.ServerMode {
		return fmt.Errorf("site-service-token needs server-mode: outside server mode local callers already read everything")
	}

	if len(c.SiteServiceToken) < MinSiteServiceTokenLen {
		return fmt.Errorf("site-service-token must be at least %d characters", MinSiteServiceTokenLen)
	}

	return nil
}

// Default returns the default configuration.
func (c Base) Default() Base {
	return Base{
		DataDir:    "~/.mtt",
		LogLevel:   "info",
		ServerMode: false,
	}
}

// BindFlags binds the flags to the given FlagSet.
func (c *Base) BindFlags(fs *flag.FlagSet) {
	fs.StringVar(&c.DataDir, "data-dir", c.DataDir, "Path to a directory where to store node data")
	fs.StringVar(&c.LogLevel, "log-level", c.LogLevel, "Log verbosity debug | info | warning | error")
	fs.BoolVar(&c.ServerMode, "server-mode", c.ServerMode, "Trust deployment networking for API access; restrict private reads to authorized callers")
	fs.StringVar(&c.APIAllowedOrigins, "api.allowed-origins", c.APIAllowedOrigins, "Trusted browser origins, comma-separated (default mode only)")
	fs.StringVar(&c.SiteServiceToken, "site-service-token", c.SiteServiceToken, "Secret shared with this deployment's own services (notify): a request bearing it reads as the site server (server mode only)")
	fs.StringVar(&c.KeystoreDir, "keystore-dir", c.KeystoreDir, "Directory for file-based keystore (insecure, for testing only)")
	fs.BoolVar(&c.VaultMemorySecrets, "vault-memory-secrets", c.VaultMemorySecrets, "Keep vault secrets in memory instead of the OS keychain, keys don't survive a restart (for testing only)")
}

// ExpandDataDir is used to expand the home directory in the data directory path.
func (c *Base) ExpandDataDir() error {
	// We allow homedir expansion in the repo path.
	if strings.HasPrefix(c.DataDir, "~") {
		homedir, err := os.UserHomeDir()
		if err != nil {
			return fmt.Errorf("failed to detect home directory: %w", err)
		}
		c.DataDir = strings.Replace(c.DataDir, "~", homedir, 1)
	}
	return nil
}

// Config for our daemon. When adding or removing fields,
// adjust the Default() and BindFlags() accordingly.
type Config struct {
	Base

	HTTP    HTTP
	GRPC    GRPC
	P2P     P2P
	LLM     LLM
	Lndhub  Lndhub
	Syncing Syncing
	Storage Storage
	Debug   Debug
}

// BindFlags configures the given FlagSet with the existing values from the given Config
// and prepares the FlagSet to parse the flags into the Config.
//
// This function is assumed to be called after some default values were set on the given config.
// These values will be used as default values in flags.
// See Default() for the default config values.
func (c *Config) BindFlags(fs *flag.FlagSet) {
	c.Base.BindFlags(fs)
	c.HTTP.BindFlags(fs)
	c.GRPC.BindFlags(fs)
	c.P2P.BindFlags(fs)
	c.LLM.BindFlags(fs)
	c.Lndhub.BindFlags(fs)
	c.Syncing.BindFlags(fs)
	c.Storage.BindFlags(fs)
	c.Debug.BindFlags(fs)
}

// Default creates a new default config.
func Default() Config {
	return Config{
		Base:    Base{}.Default(),
		HTTP:    HTTP{}.Default(),
		GRPC:    GRPC{}.Default(),
		P2P:     P2P{}.Default(),
		LLM:     LLM{}.Default(),
		Lndhub:  Lndhub{}.Default(),
		Syncing: Syncing{}.Default(),
		Storage: Storage{}.Default(),
		Debug:   Debug{}.Default(),
	}
}

type addrsFlag []multiaddr.Multiaddr

func (al *addrsFlag) String() string {
	if al == nil {
		return ""
	}

	var sb strings.Builder
	last := len(*al) - 1
	for i, addr := range *al {
		if _, err := sb.WriteString(addr.String()); err != nil {
			panic(err)
		}

		if i < last {
			sb.WriteRune(',')
		}
	}

	return sb.String()
}

func (al *addrsFlag) Set(s string) error {
	ss := strings.Split(s, ",")
	out := make([]multiaddr.Multiaddr, len(ss))

	for i, as := range ss {
		addr, err := multiaddr.NewMultiaddr(as)
		if err != nil {
			return err
		}
		out[i] = addr
	}

	*al = out
	return nil
}

func newAddrsFlag(val []multiaddr.Multiaddr, p *[]multiaddr.Multiaddr) flag.Value {
	*p = val
	return (*addrsFlag)(p)
}

type urlFlag url.URL

func (al *urlFlag) String() string {
	if al == nil {
		return ""
	}

	return (*url.URL)(al).String()
}

func (al *urlFlag) Set(s string) error {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return fmt.Errorf("URL flag value cannot be empty")
	}
	parsedURL, err := url.Parse(trimmed)
	if err != nil {
		return err
	}

	*al = urlFlag(*parsedURL)
	return nil
}

func newURLFlag(val url.URL, p *url.URL) flag.Value {
	*p = val
	return (*urlFlag)(p)
}

// HTTP configuration.
type HTTP struct {
	Port int
}

func (c HTTP) Default() HTTP {
	return HTTP{
		Port: 55001,
	}
}

// BindFlags binds the flags to the given FlagSet.
func (c *HTTP) BindFlags(fs *flag.FlagSet) {
	fs.IntVar(&c.Port, "http.port", c.Port, "Port for the HTTP server (including grpc-web)")
}

// GRPC configuration.
type GRPC struct {
	Port int
}

func (c GRPC) Default() GRPC {
	return GRPC{
		Port: 55002,
	}
}

// BindFlags binds the flags to the given FlagSet.
func (c *GRPC) BindFlags(fs *flag.FlagSet) {
	fs.IntVar(&c.Port, "grpc.port", c.Port, "Port for the gRPC server")
}

// Embedder configures the embedding indexer.
type Embedder struct {
	// PeriodicInterval is the period between each indexing run. Default is 1 minute.
	PeriodicInterval time.Duration
	// SleepBetweenPasses is the time to sleep between passes when indexing.
	SleepBetweenPasses time.Duration
	// IndexPassSize is the number of FTS rows to keep in memory per pass. Default is 100.
	IndexPassSize int
	// Model is the LLM model to use for embeddings.
	Model string
	// DocumentPrefix is the prefix to add to document texts before embedding.
	DocumentPrefix string
	// QueryPrefix is the prefix to add to query texts before embedding.
	QueryPrefix string
	// Enabled indicates whether the embedder is enabled.
	Enabled bool
}

// BackendCfg configures the LLM backend connection.
type BackendCfg struct {
	// URL is the base URL of the Ollama server.
	// It could be an HTTP URL or a file URL depending on the backend.
	URL url.URL

	// SleepBetweenBatches is the time to wait between embedding batches.
	SleepBetweenBatches time.Duration

	// BatchSize is the number of inputs to process in a single batch.
	BatchSize int
}

// Backend wraps the backend configuration.
type Backend struct {
	Cfg BackendCfg
}

// LLM configuration.
type LLM struct {
	Backend   Backend
	Embedding Embedder
}

// Default returns the default LLM configuration.
func (c LLM) Default() LLM {
	return LLM{
		Backend: Backend{
			Cfg: BackendCfg{
				URL:                 url.URL{}, // empty = use embedded llamacpp model
				SleepBetweenBatches: 750 * time.Millisecond,
				BatchSize:           16,
			},
		},
		Embedding: Embedder{
			PeriodicInterval:   llm.DefaultEmbeddingRunInterval,
			SleepBetweenPasses: llm.DefaultEmbeddingSleepBetweenPasses,
			IndexPassSize:      llm.DefaultEmbeddingIndexPassSize,
			Model:              llm.DefaultEmbeddingModel,
			DocumentPrefix:     "",
			QueryPrefix:        "",
			Enabled:            false,
		},
	}
}

// BindFlags binds the flags to the given FlagSet.
func (c *LLM) BindFlags(fs *flag.FlagSet) {
	fs.Var(newURLFlag(c.Backend.Cfg.URL, &c.Backend.Cfg.URL), "llm.backend.url", "Empty = embedded model, or Ollama URL (http://localhost:11434), or file URL (file:///path/to.gguf)")
	fs.DurationVar(&c.Backend.Cfg.SleepBetweenBatches, "llm.backend.sleep-between-batches", c.Backend.Cfg.SleepBetweenBatches, "Wait time between embedding batches")
	fs.IntVar(&c.Backend.Cfg.BatchSize, "llm.backend.batch-size", c.Backend.Cfg.BatchSize, "How many FTS rows to scan at once")
	fs.DurationVar(&c.Embedding.PeriodicInterval, "llm.embedding.periodic-interval", c.Embedding.PeriodicInterval, "Interval between embedding runs")
	fs.DurationVar(&c.Embedding.SleepBetweenPasses, "llm.embedding.sleep-between-pass", c.Embedding.SleepBetweenPasses, "Wait time between embedding passes")
	fs.IntVar(&c.Embedding.IndexPassSize, "llm.embedding.index-pass-size", c.Embedding.IndexPassSize, "How many FTS rows to scan at once")
	fs.StringVar(&c.Embedding.Model, "llm.embedding.model", c.Embedding.Model, "Embedding model to use. Only applicable for Ollama backend")
	fs.StringVar(&c.Embedding.DocumentPrefix, "llm.embedding.document-prefix", c.Embedding.DocumentPrefix, "Prefix to add to document texts before embedding")
	fs.StringVar(&c.Embedding.QueryPrefix, "llm.embedding.query-prefix", c.Embedding.QueryPrefix, "Prefix to add to query texts before embedding")
	fs.BoolVar(&c.Embedding.Enabled, "llm.embedding.enabled", c.Embedding.Enabled, "Whether the embedding indexer is enabled")
}

// Lndhub related config.
type Lndhub struct {
	Mainnet bool
	// Disabled turns the lndhub integration off: no startup account check and
	// payment RPCs fail with FailedPrecondition.
	Disabled bool
}

func (c Lndhub) Default() Lndhub {
	return Lndhub{}
}

// BindFlags binds the flags to the given FlagSet.
func (c *Lndhub) BindFlags(fs *flag.FlagSet) {
	fs.BoolVar(&c.Mainnet, "lndhub.mainnet", c.Mainnet, "Connect to the mainnet lndhub.go server")
	fs.BoolVar(&c.Disabled, "lndhub.disabled", c.Disabled, "Disable the lndhub wallet integration: no startup account check, payment RPCs fail with FailedPrecondition")
}

// Syncing configuration.
type Syncing struct {
	WarmupDuration  time.Duration
	Interval        time.Duration
	TimeoutPerPeer  time.Duration
	RefreshInterval time.Duration
	MaxWorkers      int
	NoPull          bool
	NoDiscovery     bool
	AllowPush       bool

	// ExhaustiveWaveInterval is how often a settled subscription still runs one
	// full-width, all-tier discovery wave, bounding how long an
	// under-advertising peer can go undetected. Zero means the built-in
	// default.
	ExhaustiveWaveInterval time.Duration

	// DiscoveryTimeout bounds how long one discovery syncs with the peers it
	// picked. Zero means the built-in default. No flag sets it: the daemon
	// keeps the default, and seedx pull, which syncs until it's done, raises it.
	DiscoveryTimeout time.Duration
}

func (c Syncing) Default() Syncing {
	return Syncing{
		WarmupDuration:  time.Second * 20,
		Interval:        time.Minute,
		TimeoutPerPeer:  time.Minute * 2,
		RefreshInterval: time.Second * 50,
		MaxWorkers:      6,

		ExhaustiveWaveInterval: time.Minute * 10,
	}
}

// BindFlags binds the flags to the given FlagSet.
func (c *Syncing) BindFlags(fs *flag.FlagSet) {
	fs.DurationVar(&c.WarmupDuration, "syncing.warmup-duration", c.WarmupDuration, "Time to wait before the first sync loop iteration")
	fs.DurationVar(&c.Interval, "syncing.interval", c.Interval, "Periodic interval at which sync loop is triggered")
	fs.DurationVar(&c.TimeoutPerPeer, "syncing.timeout-per-peer", c.TimeoutPerPeer, "Maximum duration for syncing with a single peer")
	fs.DurationVar(&c.RefreshInterval, "syncing.refresh-interval", c.RefreshInterval, "Periodic interval at which list of subscriptions is refreshed")
	fs.IntVar(&c.MaxWorkers, "syncing.max-workers", c.MaxWorkers, "Maximum number of workers for syncing")
	fs.BoolVar(&c.AllowPush, "syncing.allow-push", c.AllowPush, "Allows direct content push. Anyone could force push content")
	fs.BoolVar(&c.NoPull, "syncing.no-pull", c.NoPull, "Disables periodic content pulling.")
	fs.BoolVar(&c.NoDiscovery, "syncing.no-discovery", c.NoDiscovery, "Disables the ability to discover content from other peers")
	fs.DurationVar(&c.ExhaustiveWaveInterval, "syncing.exhaustive-wave-interval", c.ExhaustiveWaveInterval, "How often a settled subscription still runs one full-width, all-tier discovery wave")

	// Deprecated flags. Still defined here to avoid errors if these flags are passed.
	fs.Bool("syncing.smart", true, "Deprecated (doesn't do anything): Enables subscription-based syncing and deactivates dumb syncing")
	fs.Bool("syncing.no-sync-back", true, "Deprecated (doesn't do anything): Disables syncing back all the content when a peer connects to us")
}

var customBootstrapPeers = []string{

	// Seed Dev Gateway.
	"/dns4/dev.hyper.media/udp/56001/quic-v1/p2p/" + ipfs.DevGatewayPID,
	"/dns4/dev.hyper.media/tcp/56001/p2p/" + ipfs.DevGatewayPID,
	"/dns4/dev.hyper.media/tcp/143/p2p/" + ipfs.DevGatewayPID,

	// Seed Staging Gateway.
	"/dns4/staging.hyper.media/udp/55001/quic-v1/p2p/" + ipfs.StagingGatewayPID,
	"/dns4/staging.hyper.media/tcp/55001/p2p/" + ipfs.StagingGatewayPID,

	// Seed Production Gateway.
	"/dns4/hyper.media/udp/56001/quic-v1/p2p/" + ipfs.ProductionGatewayPID,
	"/dns4/hyper.media/tcp/56001/p2p/" + ipfs.ProductionGatewayPID,
	"/dns4/hyper.media/tcp/143/p2p/" + ipfs.ProductionGatewayPID,

	// gabo.es Gateway — production server pinned to the main branch rather
	// than :latest, so the bootstrap list has an anchor on a slower cadence.
	"/dns4/gabo.es/tcp/56000/p2p/" + ipfs.GaboEsGatewayPID,
}

func bootstrapPeers() []peer.AddrInfo {
	all := ipfs.DefaultBootstrapPeers()

	for _, addr := range customBootstrapPeers {
		all = append(all, must.Do2(multiaddr.NewMultiaddr(addr)))
	}

	infos, err := peer.AddrInfosFromP2pAddrs(all...)
	if err != nil {
		panic(err)
	}

	return infos
}

// P2P networking configuration.
type P2P struct {
	TestnetName             string
	Port                    int
	NoRelay                 bool
	BootstrapPeers          []peer.AddrInfo
	ListenAddrs             []multiaddr.Multiaddr
	AnnounceAddrs           []multiaddr.Multiaddr
	DelegatedDHTURL         string
	ForceReachabilityPublic bool
	NoPeerSharing           bool
	NoPrivateIps            bool
	NoMetrics               bool
	RelayBackoff            time.Duration
	// MaxInboundReconciles caps concurrent inbound ReconcileBlobs RPCs; 0 means auto and negative means unlimited.
	MaxInboundReconciles int
	// InboundReconcileWait is how long an inbound ReconcileBlobs RPC waits for capacity before failing; 0 means default.
	InboundReconcileWait time.Duration
	// Isolated makes the node talk to no other node: every libp2p connection is denied,
	// and bootstrap, peer exchange, relay and NAT services are off. Implies NoBootstrap().
	Isolated bool
}

func (p2p P2P) Default() P2P {
	return P2P{
		BootstrapPeers: bootstrapPeers(),
		Port:           55000,
		RelayBackoff:   time.Minute * 3,
	}
}

// BindFlags binds the flags to the given FlagSet.
func (p2p *P2P) BindFlags(fs *flag.FlagSet) {
	fs.StringVar(&p2p.TestnetName, "p2p.testnet-name", p2p.TestnetName, "Name of the testnet to use (empty for mainnet)")
	fs.IntVar(&p2p.Port, "p2p.port", p2p.Port, "Port to listen for incoming P2P connections")
	fs.BoolVar(&p2p.NoRelay, "p2p.no-relay", p2p.NoRelay, "Disable libp2p circuit relay")
	fs.Func("p2p.bootstrap-peers", "Comma-separated multiaddrs for bootstrap nodes; 'none' or empty disables bootstrapping (default see config/config.go)", func(in string) error {
		peers, err := parseBootstrapPeers(in)
		if err != nil {
			return err
		}
		p2p.BootstrapPeers = peers
		return nil
	})
	fs.Var(newAddrsFlag(p2p.ListenAddrs, &p2p.ListenAddrs), "p2p.listen-addrs", "Addresses to be listen at (comma separated multiaddresses format)")
	fs.Var(newAddrsFlag(p2p.AnnounceAddrs, &p2p.AnnounceAddrs), "p2p.announce-addrs", "Multiaddrs this node will announce as being reachable at (comma separated)")
	fs.StringVar(&p2p.DelegatedDHTURL, "p2p.delegated-dht", p2p.DelegatedDHTURL, "URL of the remote DHT delegated server (if not provided, then a local dht client is created)")
	fs.BoolVar(&p2p.ForceReachabilityPublic, "p2p.force-reachability-public", p2p.ForceReachabilityPublic, "Force the node into thinking it's publicly reachable")
	fs.BoolVar(&p2p.NoPrivateIps, "p2p.no-private-ips", p2p.NoPrivateIps, "Avoid announcing private IP addresses (ignored when using -p2p.announce-addrs)")
	fs.BoolVar(&p2p.NoMetrics, "p2p.no-metrics", p2p.NoMetrics, "Disable Prometheus metrics collection")
	fs.BoolVar(&p2p.NoPeerSharing, "syncing.no-peer-sharing", p2p.NoPeerSharing, "We don't share our peer list whenever we connect to another seed peer")
	fs.DurationVar(&p2p.RelayBackoff, "p2p.relay-backoff", p2p.RelayBackoff, "The time the autorelay waits to reconnect after failing to obtain a reservation with a candidate")
	fs.IntVar(&p2p.MaxInboundReconciles, "p2p.max-inbound-reconciles", p2p.MaxInboundReconciles, "Max concurrent inbound ReconcileBlobs RPCs; 0 = auto (2*GOMAXPROCS, minimum 2), negative = unlimited")
	fs.DurationVar(&p2p.InboundReconcileWait, "p2p.inbound-reconcile-wait", p2p.InboundReconcileWait, "How long inbound ReconcileBlobs waits for capacity before ResourceExhausted; 0 = 3s")
	fs.BoolVar(&p2p.Isolated, "p2p.isolated", p2p.Isolated, "Talk to no other node: deny every libp2p connection and skip bootstrap, peer exchange, relay and NAT services (implies -p2p.bootstrap-peers=none and -lndhub.disabled)")
}

// NoBootstrapPeers is the -p2p.bootstrap-peers value that disables bootstrapping.
const NoBootstrapPeers = "none"

// parseBootstrapPeers parses the -p2p.bootstrap-peers flag value.
// An empty string or NoBootstrapPeers yields nil, which NoBootstrap() reports as true.
func parseBootstrapPeers(in string) ([]peer.AddrInfo, error) {
	in = strings.TrimSpace(in)
	if in == "" || in == NoBootstrapPeers {
		return nil, nil
	}

	addrs := strings.Split(in, ",")
	out := make([]multiaddr.Multiaddr, len(addrs))
	for i, addr := range addrs {
		maddr, err := multiaddr.NewMultiaddr(strings.TrimSpace(addr))
		if err != nil {
			return nil, fmt.Errorf("invalid bootstrap peer %q: %w", addr, err)
		}

		out[i] = maddr
	}

	return peer.AddrInfosFromP2pAddrs(out...)
}

// NoBootstrap indicates whether bootstrap nodes are configured.
// An isolated node never bootstraps, whatever the peer list says.
func (p2p P2P) NoBootstrap() bool {
	return p2p.Isolated || len(p2p.BootstrapPeers) == 0
}

// IsBootstrap returns true if the passed peerID is part of bootstrapped nodes.
func (p2p P2P) IsBootstrap(p peer.ID) bool {
	for _, bootstrapAddrs := range p2p.BootstrapPeers {
		if p.String() == bootstrapAddrs.ID.String() {
			return true
		}
	}
	return false
}

// Debug configuration.
// Storage configures the on-disk store.
type Storage struct {
	// SQLiteSoftHeapLimit caps the heap memory SQLite holds across every
	// connection of the process, in bytes. Above it page caches recycle
	// their oldest pages instead of growing. Zero means no limit.
	SQLiteSoftHeapLimit int64

	// SQLiteMemoryStats makes SQLite keep the total of the heap memory it
	// holds, for /debug/sqlite. It costs a process-wide lock on every SQLite
	// allocation, so it is off unless asked for. A soft heap limit needs the
	// total and turns it on by itself.
	SQLiteMemoryStats bool
}

// Default storage configuration.
func (s Storage) Default() Storage {
	return Storage{}
}

// BindFlags binds the storage configuration flags.
func (s *Storage) BindFlags(fs *flag.FlagSet) {
	fs.Int64Var(&s.SQLiteSoftHeapLimit, "storage.sqlite-soft-heap-limit", s.SQLiteSoftHeapLimit, "Bytes of heap memory SQLite may hold across all connections before page caches recycle instead of growing (0 = no limit; turns on storage.sqlite-memory-stats)")
	fs.BoolVar(&s.SQLiteMemoryStats, "storage.sqlite-memory-stats", s.SQLiteMemoryStats, "Make SQLite keep the total of its heap memory for /debug/sqlite; every SQLite allocation then takes a process-wide lock, which slows concurrent queries")
}

// Debug configures debugging aids.
type Debug struct {
	DBReindexProfileDir string
	// PerfDebugThreshold is how long a database scope has to last before
	// the daemon starts performance debugging: it records statement
	// counters for two minutes and writes a capture file into the data
	// directory. Zero turns all of that off.
	PerfDebugThreshold time.Duration
}

// Default debug configuration.
func (d Debug) Default() Debug {
	return Debug{
		PerfDebugThreshold: 5 * time.Second,
	}
}

// BindFlags binds the debug configuration flags.
func (d *Debug) BindFlags(fs *flag.FlagSet) {
	fs.StringVar(&d.DBReindexProfileDir, "debug.db-reindex-profile-dir", d.DBReindexProfileDir, "Directory to write profiling data for the initial database reindexing process (this flag will force reindexing)")
	fs.DurationVar(&d.PerfDebugThreshold, "debug.perf-debug-threshold", d.PerfDebugThreshold, "Duration of a database scope that starts performance debugging: statement counters are recorded for two minutes and a capture is written into <data-dir>/debug/perf_debug (0 = off)")
}
