package syncing

import (
	"context"
	"errors"
	"fmt"
	"seed/backend/blob"
	"seed/backend/config"
	"seed/backend/core"
	"seed/backend/ipfs"

	docspb "seed/backend/genproto/documents/v3alpha"
	p2p "seed/backend/genproto/p2p/v1alpha"
	"seed/backend/hmnet/syncing/rbsr"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"seed/backend/util/syncperf"

	"github.com/ipfs/boxo/exchange"
	blocks "github.com/ipfs/go-block-format"
	"github.com/ipfs/go-cid"
	"github.com/libp2p/go-libp2p/core/host"
	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/protocol"
	"github.com/multiformats/go-multiaddr"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
	"go.uber.org/zap"
	"golang.org/x/sync/errgroup"
)

// rbsrMsgSizeBytes caps each ReconcileBlobs response payload. RBSR splits
// ranges to fit; a smaller budget forces more rounds, each of which re-runs
// Server.loadStore on the server. 1 MiB matches the scale implied by
// MReconcileServerStoreSize buckets (up to 4 M items) and leaves 8× headroom
// below maxP2PMessageSize (8 MiB, see backend/hmnet/client.go). Both client
// (Service.syncWithPeer) and server (Server.ReconcileBlobs) MUST use the
// same value — the budget governs the response size on each side, and an
// asymmetric pair would risk a peer rejecting a too-large message.
const rbsrMsgSizeBytes = 1 * 1024 * 1024

// Metrics. This is exported as a temporary measure,
// because we have mostly the same code duplicated in groups and in syncing.
//
// TODO(burdiyan): refactor this to unify group syncing and normal periodic syncing.
var (
	MSyncingWantedBlobs = promauto.NewGaugeVec(prometheus.GaugeOpts{
		Name: "seed_syncing_wanted_blobs",
		Help: "Number of blobs we want to sync at this time. Same blob may be counted multiple times if it's wanted from multiple peers.",
	}, []string{"package"})

	mSyncsTotal = promauto.NewCounter(prometheus.CounterOpts{
		Name: "seed_syncing_periodic_operations_total",
		Help: "The total number of periodic sync operations performed with peers (groups don't count).",
	})

	mSyncsInFlight = promauto.NewGauge(prometheus.GaugeOpts{
		Name: "seed_syncing_operations_in_flight",
		Help: "The number of periodic sync operations currently in-flight with peers (groups don't count).",
	})

	mSyncErrorsTotal = promauto.NewCounter(prometheus.CounterOpts{
		Name: "seed_syncing_periodic_errors_total",
		Help: "The total number of errors encountered during periodic sync operations with peers (groups don't count).",
	})

	mWorkers = promauto.NewGauge(prometheus.GaugeOpts{
		Name: "seed_syncing_workers",
		Help: "The number of active syncing workers.",
	})

	mConnectsInFlight = promauto.NewGauge(prometheus.GaugeOpts{
		Name: "seed_syncing_connects_in_flight",
		Help: "Number of connection attempts in progress.",
	})

	mSyncingTickDuration = promauto.NewSummary(prometheus.SummaryOpts{
		Name: "seed_syncing_worker_tick_duration_seconds",
		Help: "Duration of a single worker tick.",
		Objectives: map[float64]float64{
			0.5:  0.05,
			0.75: 0.02,
			0.9:  0.01,
			0.99: 0.001,
		},
	})

	// Diagnostic histograms. Buckets span 1 ms → ~6 min with 50 exponential
	// bins to give useful p50/p95/p99 across the full dynamic range we see
	// in practice.
	diagBuckets = prometheus.ExponentialBuckets(0.001, 1.30, 50)

	// MDiscoverTotalSeconds is end-to-end DiscoverObject wall-clock, labeled by outcome.
	MDiscoverTotalSeconds = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "seed_discover_total_seconds",
		Help:    "End-to-end DiscoverObject wall-clock, bucketed by outcome (connected|dht|notfound|error).",
		Buckets: diagBuckets,
	}, []string{"outcome"})

	// MSyncMediaDeferred counts media blobs skipped because the daemon-wide
	// media slot was busy. They are re-driven next cycle. A large and growing
	// value means media is starved and the slot count should rise; near zero
	// means media never contends and the cap costs nothing.
	MSyncMediaDeferred = promauto.NewCounter(prometheus.CounterOpts{
		Name: "seed_sync_media_deferred_total",
		Help: "Media blobs skipped because another sync held the media slot.",
	})

	// MDiscoverPeersSampled is how many peers a wave actually fanned out to,
	// after the ceiling and the backoff filter. Read against
	// seed_syncpeer_phase_seconds{phase="dial"}: the fan-out is the multiplier
	// on every dial, so this is the dial that controls dial cost.
	//
	// Read it together with seed_discover_peers_source_total. A wave that
	// resolves its site server should now be small — site + gateways + 2 — and a
	// steady stream of 20s means we are searching for scopes we ought to know
	// the host of.
	MDiscoverPeersSampled = promauto.NewHistogram(prometheus.HistogramOpts{
		Name:    "seed_discover_peers_sampled",
		Help:    "Peers selected for one discovery wave, after ceiling and backoff.",
		Buckets: []float64{1, 2, 5, 10, 20, 30, 50, 100, 250, 500, 1000},
	})

	// MSyncTierRun counts how far each wave had to escalate. A healthy steady
	// state runs "authority" almost exclusively; a rising "cold" share means we
	// are paying 1-6s handshakes to strangers because the good peers could not
	// answer.
	MSyncTierRun = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "seed_sync_tier_run_total",
		Help: "Peer tiers a discovery wave actually had to run.",
	}, []string{"tier"})

	// MRBSRIndexStaleMarks counts blobs whose membership edges the incremental
	// oracle could not mirror, forcing a coarse stale-mark of every maintained
	// scope. Expected to sit at zero; any increment means MaintainRBSRIndex and
	// collectBlobs have drifted apart and re-materialization is carrying the
	// difference.
	MRBSRIndexStaleMarks = promauto.NewCounter(prometheus.CounterOpts{
		Name: "seed_rbsr_index_stale_marks_total",
		Help: "Incrementally indexed blobs that forced a full scope stale-mark.",
	})

	// MDiscoverExhaustiveWaves counts the rate-limited full-width probes that
	// bypass quiet-narrowing and the tier short-circuit. Expected steady state:
	// subscriptions/interval for "periodic" plus a trickle of "forced"; a spike
	// means the rate limiting broke and the search load narrowing removed is
	// back.
	MDiscoverExhaustiveWaves = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "seed_discover_exhaustive_waves_total",
		Help: "Full-width, all-tier discovery waves, by trigger.",
	}, []string{"trigger"})

	// MDiscoverPeersSource splits the wave's peer set by where each peer came
	// from. MDiscoverPeersSampled alone can't answer whether the always-include
	// path fires: it saturates at the ceiling either way, so "ceiling reached
	// with no gateways" and "gateways plus a short sample" both read as exactly
	// maxSampledPeers. The gateway count is the one that matters — it is zero
	// that turns a cold start into a blank page.
	MDiscoverPeersSource = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "seed_discover_peers_source_total",
		Help: "Peers added to a discovery wave, by selection path.",
	}, []string{"source"})

	// MDiscoverPeersBenched is how many peers are currently sitting out on
	// backoff. Climbing steadily means the peer set really is mostly dead;
	// pinned near zero means backoff never engages and dial waste is elsewhere.
	MDiscoverPeersBenched = promauto.NewGauge(prometheus.GaugeOpts{
		Name: "seed_discover_peers_benched",
		Help: "Peers currently excluded from sampling by dial backoff.",
	})

	// MDiscoverPhaseSeconds is per-phase wall-clock of DiscoverObject.
	MDiscoverPhaseSeconds = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "seed_discover_phase_seconds",
		Help:    "Per-phase wall-clock of DiscoverObject (peer_select|connected_sync|dht_discover|dht_sync).",
		Buckets: diagBuckets,
	}, []string{"phase"})

	// MSyncPeerPhaseSeconds is per-phase wall-clock of syncWithPeer.
	MSyncPeerPhaseSeconds = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "seed_syncpeer_phase_seconds",
		Help:    "Per-phase wall-clock of syncWithPeer (dial|reconcile_rpc|bitswap_fetch|putmany).",
		Buckets: diagBuckets,
	}, []string{"phase"})

	// MSyncOutcomeTotal counts per-sync-attempt categorized results.
	MSyncOutcomeTotal = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "seed_sync_outcome_total",
		Help: "Per-sync-attempt categorized result (ok|protocol_mismatch|dial_failed|rpc_error|preempted|putmany_failed).",
	}, []string{"outcome"})

	// MSyncBitswapOutcome counts how each bitswap fetch loop terminated:
	//   complete     - blocks channel closed and ctx was still alive (session ended naturally)
	//   idle_timeout - the 40s idle timer fired without a new block arriving
	//   ctx_done     - context canceled/expired while the loop was running
	// Distinguishes "we gave up" vs. "we finished slowly" in the bitswap tail.
	MSyncBitswapOutcome = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "seed_syncpeer_bitswap_outcome_total",
		Help: "How each bitswap fetch terminated (complete|idle_timeout|ctx_done).",
	}, []string{"outcome"})

	// MSyncBitswapCompleteness is downloaded/wanted per bitswap fetch. A value
	// of 1.0 means every requested blob arrived; low ratios on idle_timeout
	// calls indicate we're asking peers for blobs they don't actually have.
	MSyncBitswapCompleteness = promauto.NewHistogram(prometheus.HistogramOpts{
		Name:    "seed_syncpeer_bitswap_completeness_ratio",
		Help:    "Ratio of downloaded/wanted blobs per bitswap fetch, in [0,1].",
		Buckets: []float64{0.1, 0.25, 0.5, 0.75, 0.9, 0.99, 1.0},
	})

	// MSyncBitswapLastBlockAge is, per fetch, the wall-clock gap between the
	// most recent received block and the moment the download loop exited.
	// Interpretation by outcome:
	//   complete     - gap near 0 means channel closed right after the last
	//                  block (productive exit). Larger values mean bitswap
	//                  kept the channel open past the last useful arrival.
	//   idle_timeout - tautologically equals the idle-timer value; not
	//                  interesting on its own but included for consistency.
	//   ctx_done     - tells us how much time we had already spent idle
	//                  when cancellation landed.
	// Use this to decide whether shortening the idle timer would clip
	// legitimate late arrivals (spread across the 0-to-idleTimeout window)
	// or would only cut dead wait (cluster at idleTimeout).
	MSyncBitswapLastBlockAge = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "seed_syncpeer_bitswap_last_block_age_seconds",
		Help:    "Seconds between the last received block and the download loop exit, per outcome.",
		Buckets: diagBuckets,
	}, []string{"outcome"})

	// MSyncBitswapFetchSeconds is per-call wall-clock of the download loop,
	// labeled by outcome. Separates "happy path" latency from "idle timeout"
	// or "ctx cancellation" tails — MSyncPeerPhaseSeconds{phase="bitswap_fetch"}
	// aggregates them together.
	MSyncBitswapFetchSeconds = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "seed_syncpeer_bitswap_seconds",
		Help:    "Wall-clock of each bitswap fetch, per outcome.",
		Buckets: diagBuckets,
	}, []string{"outcome"})

	// MSyncDiscardedBlobs counts blocks that bitswap successfully delivered
	// but were thrown away because the per-peer sync ctx was already cancelled
	// by the time we reached the persist phase. Each one was paid for on the
	// wire and will be re-fetched on the next sync cycle. Surfaced on
	// /debug/network so the magnitude of "wasted bandwidth from late
	// cancellation" is visible.
	MSyncDiscardedBlobs = promauto.NewCounter(prometheus.CounterOpts{
		Name: "seed_syncpeer_discarded_blobs_total",
		Help: "Blocks downloaded by bitswap then discarded because sync ctx was cancelled before persist.",
	})

	// MSyncDiscardedEvents counts how many sync attempts ended in this
	// "downloaded then discarded" state. Lets us tell "many discards over a
	// few events" (one big sync got cut short) from "many events" (chronic
	// cancellation pattern).
	MSyncDiscardedEvents = promauto.NewCounter(prometheus.CounterOpts{
		Name: "seed_syncpeer_discarded_events_total",
		Help: "Sync attempts that downloaded blocks then discarded them due to ctx cancellation.",
	})

	// MSyncWantedBlobsPerPeer is the size of the bitswap wantlist RBSR
	// produces per peer-sync. A healthy distribution clusters near zero with
	// a long tail of small numbers — the diff is small because we already
	// have most of what the peer has. Persistent high values mean RBSR's
	// local-set query is undercounting what we actually have on disk, so
	// every sync re-fetches the same blobs.
	MSyncWantedBlobsPerPeer = promauto.NewHistogram(prometheus.HistogramOpts{
		Name:    "seed_syncpeer_wanted_blobs",
		Help:    "Number of blobs RBSR identified as missing from us per peer-sync.",
		Buckets: []float64{1, 10, 100, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000},
	})

	// MSyncPersistRollbackTotal counts streaming-persist batches that failed
	// PutMany — most often because indexBlob hit a cross-blob reference whose
	// referent hadn't arrived yet (e.g. a Change ahead of its genesis_blob).
	// Those blobs come back next sync cycle and converge once order doesn't
	// matter; a small steady value here is expected during big initial syncs,
	// while a sustained high value points at a real ordering / dependency bug.
	MSyncPersistRollbackTotal = promauto.NewCounter(prometheus.CounterOpts{
		Name: "seed_syncpeer_persist_rollback_total",
		Help: "Streaming-persist PutMany batch failures (likely ordering dependency).",
	})

	// MSyncPersistRollbackBlocks counts the number of individual blocks lost
	// to PutMany batch rollbacks. Useful alongside MSyncPersistRollbackTotal
	// to size the cost: 1 rollback × 10-blob batch = 10 lost blocks.
	MSyncPersistRollbackBlocks = promauto.NewCounter(prometheus.CounterOpts{
		Name: "seed_syncpeer_persist_rollback_blocks_total",
		Help: "Blocks lost to PutMany batch rollbacks during streaming persist.",
	})

	// MSyncPreflightSkipped counts CIDs that RBSR put on the wantlist but our
	// blockstore already has by multihash. RBSR identifies items by full CID
	// (codec + multihash); the blockstore is keyed by multihash alone, so the
	// same content tagged under a different codec on a peer (raw=85 vs
	// dag-pb=112 is the typical case) shows up as "they have, we don't" in
	// the diff and gets fetched, only to be dropped at putBlock with the
	// `exists` outcome. Filtering before bitswap saves the WANT_HAVE → HAVE →
	// WANT_BLOCK → BLOCK round-trip and the block delivery itself. Should
	// closely shadow the rate at which mPutBlockOutcome{outcome="exists"}
	// would have grown without the filter — a non-zero value here is direct
	// inbound bandwidth saved.
	MSyncPreflightSkipped = promauto.NewCounter(prometheus.CounterOpts{
		Name: "seed_syncpeer_preflight_skipped_total",
		Help: "Wantlist CIDs skipped because the blockstore already has the multihash.",
	})

	// MSyncPreflightWantsPerPeer is the post-filter wantlist size per
	// peer-sync. Compare against MSyncWantedBlobsPerPeer (pre-filter) to see
	// how much of the diff RBSR produced was wasted re-fetch and how much
	// was real new content.
	MSyncPreflightWantsPerPeer = promauto.NewHistogram(prometheus.HistogramOpts{
		Name:    "seed_syncpeer_preflight_wants",
		Help:    "Number of blobs we'll actually bitswap-fetch per peer-sync, after the local-Has pre-flight filter.",
		Buckets: []float64{1, 10, 100, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000},
	})

	// Server-side ReconcileBlobs handler sub-phase timing. Our daemon serves
	// reconcile requests from other peers; gateways run the same code so this
	// is a structural proxy for what they spend per-request when we're the
	// client paying the 19s p99 tail.
	MReconcileServerPhaseSeconds = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "seed_reconcile_server_phase_seconds",
		Help:    "Per sub-phase wall-clock of Server.ReconcileBlobs (auth_resolve|load_store|rbsr_session|rbsr_reconcile).",
		Buckets: diagBuckets,
	}, []string{"phase"})

	// MReconcileServerTotalSeconds is the whole handler wall-clock — directly
	// comparable to client-side reconcile_rpc to spot client-side stream/dial
	// latency that the server can't account for.
	//
	// Labels:
	//   ranges_bucket   — len(in.Ranges) bucketed. Round-1 RBSR requests
	//                     typically carry 1 range (the initial fingerprint
	//                     covering the full ID space); deeper rounds carry
	//                     more as the protocol narrows down divergence.
	//                     Splitting the histogram by ranges_bucket tells us
	//                     whether the bulk of handler work is initial-round
	//                     loadStore rebuilds (≈ candidates for session
	//                     reuse) or already-narrowing later rounds.
	//   filters_bucket  — len(in.Filters) bucketed. Tells us whether
	//                     incoming traffic is fanned-out (one filter per
	//                     call) or batched (many filters per call).
	MReconcileServerTotalSeconds = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "seed_reconcile_server_total_seconds",
		Help:    "Wall-clock of the full Server.ReconcileBlobs handler, labelled by input shape.",
		Buckets: diagBuckets,
	}, []string{"ranges_bucket", "filters_bucket"})

	// MReconcileServerStoreSize is store.Size() per request — tells us if the
	// scale factor on rbsr_reconcile is the corpus the filter pulls in.
	MReconcileServerStoreSize = promauto.NewHistogram(prometheus.HistogramOpts{
		Name:    "seed_reconcile_server_store_size",
		Help:    "Number of blobs in the RBSR store built per ReconcileBlobs request.",
		Buckets: prometheus.ExponentialBuckets(1, 4, 12), // 1, 4, 16, ..., ~4M
	})

	// MReconcileServerFilterSize is the caller-driven input size — useful for
	// normalizing store size to filter breadth ("recursive on a busy account
	// pulls a big store").
	MReconcileServerFilterSize = promauto.NewHistogram(prometheus.HistogramOpts{
		Name:    "seed_reconcile_server_filter_size",
		Help:    "Number of filters in each ReconcileBlobs request.",
		Buckets: []float64{1, 2, 4, 8, 16, 32, 64, 128, 256},
	})

	// MReconcileServerLimiterLimit is the configured concurrent inbound
	// ReconcileBlobs cap. -1 means unlimited.
	MReconcileServerLimiterLimit = promauto.NewGauge(prometheus.GaugeOpts{
		Name: "seed_reconcile_server_limiter_limit",
		Help: "Configured concurrent inbound ReconcileBlobs cap. -1 means unlimited.",
	})

	// MReconcileServerLimiterInFlight is the number of inbound ReconcileBlobs
	// RPCs currently running inside the expensive handler.
	MReconcileServerLimiterInFlight = promauto.NewGauge(prometheus.GaugeOpts{
		Name: "seed_reconcile_server_limiter_in_flight",
		Help: "Number of inbound ReconcileBlobs RPCs currently running inside the expensive handler.",
	})

	// MReconcileServerLimiterWaiting is the number of inbound ReconcileBlobs
	// RPCs currently waiting for capacity.
	MReconcileServerLimiterWaiting = promauto.NewGauge(prometheus.GaugeOpts{
		Name: "seed_reconcile_server_limiter_waiting",
		Help: "Number of inbound ReconcileBlobs RPCs currently waiting for capacity.",
	})

	// MReconcileServerLimiterWaitSeconds is the time an inbound ReconcileBlobs
	// RPC waited for capacity before running or being rejected.
	MReconcileServerLimiterWaitSeconds = promauto.NewHistogram(prometheus.HistogramOpts{
		Name:    "seed_reconcile_server_limiter_wait_seconds",
		Help:    "Seconds inbound ReconcileBlobs RPCs waited for capacity before running or being rejected.",
		Buckets: diagBuckets,
	})

	// MReconcileServerLimiterAcceptedTotal counts inbound ReconcileBlobs RPCs
	// that acquired capacity and were allowed to run.
	MReconcileServerLimiterAcceptedTotal = promauto.NewCounter(prometheus.CounterOpts{
		Name: "seed_reconcile_server_limiter_accepted_total",
		Help: "Total inbound ReconcileBlobs RPCs that acquired capacity and were allowed to run.",
	})

	// MReconcileServerLimiterRejectedTotal counts inbound ReconcileBlobs RPCs
	// rejected after waiting for capacity.
	MReconcileServerLimiterRejectedTotal = promauto.NewCounter(prometheus.CounterOpts{
		Name: "seed_reconcile_server_limiter_rejected_total",
		Help: "Total inbound ReconcileBlobs RPCs rejected after waiting for capacity.",
	})

	// MReconcileClientRoundSeconds splits the existing reconcile_rpc round
	// histogram by whether the gRPC/libp2p connection to this peer was
	// already in the client conn map when the round started (reused_conn)
	// or had to be established (new_conn). High p99 on new_conn with low
	// server total = stream setup tax, not server compute.
	MReconcileClientRoundSeconds = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "seed_reconcile_client_round_seconds",
		Help:    "Per-round client-side ReconcileBlobs wall-clock split by gRPC connection reuse (new_conn|reused_conn).",
		Buckets: diagBuckets,
	}, []string{"call"})
)

// Force metric to appear even if there's no blobs to sync.
func init() {
	MSyncingWantedBlobs.WithLabelValues("syncing").Set(0)
	MSyncingWantedBlobs.WithLabelValues("groups").Set(0)
}

// netDialFunc is a function of the Seed P2P node that creates an instance
// of a Syncing RPC client for a given remote Device ID.
type netDialFunc func(context.Context, peer.ID, ...multiaddr.Multiaddr) (p2p.SyncingClient, error)

// entityScope describes how to scope reconciliation for a single entity.
// Recursive and DepthOne are mutually exclusive: Recursive walks the entire
// subtree below the entity, DepthOne only its direct children.
type entityScope struct {
	Recursive bool
	DepthOne  bool
	// StructureOnly makes the fetch skip the bulk media tier (file payloads), so
	// the root-first phases render the document and its directory without
	// dragging in file bodies — those arrive with the full recursive phase. It's
	// a local fetch-ordering hint only; it is never sent in the reconcile Filter.
	StructureOnly bool
}

// subscriptionMap is a map of peer IDs to an IRI and the recursion scope to apply.
type subscriptionMap map[peer.ID]map[string]entityScope

// bitswap is a subset of the bitswap that is used by syncing service.
type bitswap interface {
	NewSession(context.Context) exchange.Fetcher
	FindProvidersAsync(context.Context, cid.Cid, int) <-chan peer.AddrInfo
}

// Subscription represents a subscription entry from the database.
type Subscription struct {
	ID        int64
	IRI       blob.IRI
	Recursive bool
	Since     time.Time
}

// ResourceAPI is an interface to retrieve resources from the local database.
type ResourceAPI interface {
	GetResource(context.Context, *docspb.GetResourceRequest) (*docspb.Resource, error)
}

// Index is the subset of the larger indexed storage
// necessary for the syncing service.
type Index interface {
	Put(context.Context, blocks.Block) error
	PutMany(context.Context, []blocks.Block) error
	// Has must be a multihash-keyed lookup so the syncing pre-flight filter
	// can drop CIDs whose bytes we already have under a different codec —
	// see the preflight_has phase in syncResources.
	Has(context.Context, cid.Cid) (bool, error)
	GetAuthorizedSpacesForPeer(ctx context.Context, peerID peer.ID, requestedResources []blob.IRI) ([]core.Principal, error)
	GetSiteURL(ctx context.Context, space core.Principal) (string, error)
	ResolveSiteURL(ctx context.Context, siteURL string) (peer.AddrInfo, error)
	GetSpacesByAccount(ctx context.Context, accounts []core.Principal) (map[core.PrincipalUnsafeString][]core.Principal, error)
	// ReindexInfo lets the shadow-verify trickle pause while the derived
	// tables are being torn down and rebuilt by a full reindex.
	ReindexInfo() blob.ReindexInfo
}

type protocolChecker struct {
	checker func(context.Context, peer.ID, string, ...protocol.ID) error
	version string
}

// Service implements syncing content over the P2P network.
type Service struct {
	cfg          config.Syncing
	log          *zap.Logger
	db           *sqlitex.Pool
	index        Index
	bitswap      bitswap
	rbsrClient   netDialFunc
	resources    ResourceAPI
	p2pClient    func(context.Context, peer.ID, ...multiaddr.Multiaddr) (p2p.P2PClient, error)
	host         host.Host
	isConnCached func(peer.ID) bool
	pc           protocolChecker

	keyStore core.KeyStore

	// peerBackoff benches peers that fail to dial so waves stop re-picking the
	// dead ones. See peerbackoff.go for why this is in memory.
	peerBackoff *peerBackoff

	// quiet counts consecutive empty waves per recursive scope, so a settled
	// subscription stops paying for a speculative search. See scopeIsQuiet.
	// lastExhaustive and forcedExhaustive drive the rate-limited escape hatch
	// from that narrowing; see shouldRunExhaustive. All three share quietMu.
	quietMu          sync.Mutex
	quiet            map[quietKey]int
	lastExhaustive   map[blob.IRI]time.Time
	forcedExhaustive map[blob.IRI]struct{}
	// probeMisses counts consecutive empty exhaustive waves per IRI and widens
	// the user-interest probe interval exponentially; see noteUserInterest.
	probeMisses map[blob.IRI]uint8

	// exhaustiveEvery is how often a settled scope still runs one full-width,
	// all-tier wave. Zero means defaultExhaustiveWaveInterval.
	exhaustiveEvery time.Duration

	scheduler *scheduler

	// persistFeeder is the daemon-wide single-writer persist queue, shared by all
	// concurrent discoveries so block writes never contend on the SQLite write
	// connection. Started lazily via globalPersistFeeder; lives for the process.
	persistOnce   sync.Once
	persistFeeder *persistFeeder

	// inflight is a daemon-wide claim on blocks currently being fetched, keyed by
	// multihash. The per-task claimedBlocks dedups the shared session's fan-out
	// within one discovery; inflight extends that ACROSS concurrent discoveries so
	// two tasks don't each pull the same not-yet-persisted block over the network
	// (the dominant `exists` waste). A CID is claimed just before its tier fetch
	// and released when that fetch returns; anything skipped is persisted by the
	// owning task or re-driven next discovery cycle.
	inflight sync.Map
}

// authInfo holds pre-computed authentication information for syncing.
// It maps siteURL peer IDs to the keypairs that should authenticate with them.
type authInfo struct {
	// peerKeys maps peer IDs to keypairs that should authenticate with that peer.
	// A keypair is included only if the peer is a siteURL server for a space
	// that the keypair has access to.
	peerKeys  map[peer.ID][]*core.KeyPair
	addrInfos map[peer.ID]peer.AddrInfo
}

const peerRoutingConcurrency = 3 // how many concurrent requests for peer routing.

// P2PNode is a subset of the hmnet Node that is used by syncing service.
type P2PNode interface {
	Bitswap() *ipfs.Bitswap
	SyncingClient(context.Context, peer.ID, ...multiaddr.Multiaddr) (p2p.SyncingClient, error)
	Client(context.Context, peer.ID, ...multiaddr.Multiaddr) (p2p.P2PClient, error)
	Libp2p() *ipfs.Libp2p
	CheckHyperMediaProtocolVersion(ctx context.Context, pid peer.ID, desiredVersion string, protos ...protocol.ID) (err error)
	ProtocolVersion() string
	IsConnCached(peer.ID) bool
}

// NewService creates a new syncing service. Users should call Start() to start the periodic syncing.
func NewService(cfg config.Syncing, log *zap.Logger, db *sqlitex.Pool, indexer Index, net P2PNode, keyStore core.KeyStore) *Service {
	svc := &Service{
		cfg:          cfg,
		log:          log,
		db:           db,
		index:        indexer,
		bitswap:      net.Bitswap(),
		rbsrClient:   net.SyncingClient,
		p2pClient:    net.Client,
		host:         net.Libp2p().Host,
		isConnCached: net.IsConnCached,
		keyStore:     keyStore,
		peerBackoff:  newPeerBackoff(),

		exhaustiveEvery: cfg.ExhaustiveWaveInterval,
	}
	svc.pc = protocolChecker{
		checker: net.CheckHyperMediaProtocolVersion,
		version: net.ProtocolVersion(),
	}

	if cfg.MaxWorkers == 0 {
		panic("BUG: invalid config for syncing service")
	}

	svc.scheduler = newScheduler(svc, cfg)

	return svc
}

// SetDocGetter sets the local Doc getter when its ready.
func (s *Service) SetDocGetter(docGetter ResourceAPI) {
	s.resources = docGetter
}

// Run the syncing service which will periodically refresh subscriptions
// and ensure discovery tasks are running for each.
func (s *Service) Run(ctx context.Context) error {
	s.log.Debug("SyncingServiceStarted")

	// Load existing subscriptions from the database on startup.
	if err := s.loadSubscriptionsOnStart(ctx); err != nil {
		return err
	}

	go s.runShadowVerify(ctx)

	return s.scheduler.run(ctx)
}

// runShadowVerify drives the trickle sweep over the maintained RBSR index: each
// tick verifies one page of scopes against a fresh collectBlobs computation and
// heals any divergence in place (see shadow_verify.go for the design). Timer,
// not Ticker: a tick can run long on drifted pages; re-arming after each tick
// prevents runs from stacking.
func (s *Service) runShadowVerify(ctx context.Context) {
	timer := time.NewTimer(0)
	defer timer.Stop()

	var cursor int64
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}

		// While a reindex is tearing down / rebuilding the derived tables the
		// serve path falls back to legacy anyway; verifying would only fight
		// the reindexer for the writer. Skip the tick.
		if st := s.index.ReindexInfo().State; st == blob.ReindexStatePending || st == blob.ReindexStateInProgress {
			timer.Reset(shadowVerifyTick)
			continue
		}

		next, stats, err := shadowVerifySweep(ctx, s.db, s.log, cursor, shadowVerifyBatch, time.Now())
		cursor = next
		switch {
		case err != nil:
			if ctx.Err() == nil {
				s.log.Warn("ShadowVerifyFailed", zap.Error(err))
			}
		case stats.drifted > 0 || stats.failed > 0:
			s.log.Warn("ShadowVerifyDrift",
				zap.Int("checked", stats.checked),
				zap.Int("drifted", stats.drifted),
				zap.Int("healed", stats.healed),
				zap.Int("failed", stats.failed),
				zap.Int("skipped", stats.skipped),
				zap.Int("stale", stats.stale),
				zap.Int("evicted", stats.evicted))
		default:
			s.log.Debug("ShadowVerifyClean",
				zap.Int("checked", stats.checked),
				zap.Int("healed", stats.healed),
				zap.Int("skipped", stats.skipped),
				zap.Int("stale", stats.stale))
		}

		timer.Reset(shadowVerifyTick)
	}
}

// loadSubscriptionsOnStart loads all existing subscriptions from the database
// and enqueues them as discovery tasks.
func (s *Service) loadSubscriptionsOnStart(ctx context.Context) error {
	subs, err := s.listSubscriptionsFromDB(ctx)
	if err != nil {
		s.log.Warn("Failed to load subscriptions on start", zap.Error(err))
		return nil
	}

	s.log.Debug("Loading subscription tasks on startup", zap.Int("count", len(subs)))

	s.scheduler.loadSubscriptions(func(yield func(DiscoveryKey) bool) {
		for _, sub := range subs {
			if !yield(DiscoveryKey{IRI: sub.IRI, Recursive: sub.Recursive}) {
				return
			}
		}
	})

	return nil
}

// Subscribe adds a subscription to the database and scheduler.
func (s *Service) Subscribe(ctx context.Context, iri blob.IRI, recursive bool) error {
	if err := s.db.WithTx(ctx, func(conn *sqlite.Conn) error {
		const q = "INSERT OR REPLACE INTO subscriptions (iri, is_recursive) VALUES (?, ?);"
		return sqlitex.Exec(conn, q, nil, string(iri), recursive)
	}); err != nil {
		return err
	}

	// Add to scheduler.
	key := DiscoveryKey{IRI: iri, Recursive: recursive}
	s.scheduler.scheduleTask(key, time.Now(), schedOpts{forceSubscription: true})

	return nil
}

// Unsubscribe removes a subscription from the database and scheduler.
func (s *Service) Unsubscribe(ctx context.Context, iri blob.IRI) error {
	if err := s.db.WithTx(ctx, func(conn *sqlite.Conn) error {
		const q = "DELETE FROM subscriptions WHERE iri = ?;"
		return sqlitex.Exec(conn, q, nil, string(iri))
	}); err != nil {
		return err
	}

	// The scheduler tracks by DiscoveryKey which includes recursive flag,
	// but since we're unsubscribing by IRI, we need to remove both recursive and non-recursive variants.
	s.scheduler.removeSubscriptions(
		DiscoveryKey{IRI: iri, Recursive: true},
		DiscoveryKey{IRI: iri, Recursive: false},
	)

	return nil
}

// ListSubscriptions returns all subscriptions from the database.
func (s *Service) ListSubscriptions(ctx context.Context) ([]Subscription, error) {
	return s.listSubscriptionsFromDB(ctx)
}

func (s *Service) listSubscriptionsFromDB(ctx context.Context) ([]Subscription, error) {
	var subs []Subscription
	if err := s.db.WithSave(ctx, func(conn *sqlite.Conn) error {
		const q = `SELECT id, iri, is_recursive, insert_time FROM subscriptions ORDER BY id DESC;`
		return sqlitex.Exec(conn, q, func(stmt *sqlite.Stmt) error {
			subs = append(subs, Subscription{
				ID:        stmt.ColumnInt64(0),
				IRI:       blob.IRI(stmt.ColumnText(1)),
				Recursive: stmt.ColumnInt(2) != 0,
				Since:     time.Unix(stmt.ColumnInt64(3), 0),
			})
			return nil
		})
	}); err != nil {
		return nil, err
	}
	return subs, nil
}

// TouchHotTask returns an existing task or creates a new ephemeral one.
// If a subscription task already exists, it wakes it up and returns its info.
//
// blobTypes is an optional allowlist of structural blob types to discover
// (e.g. ["Profile", "Ref", "Change"]); nil/empty disables filtering.
// recursive and depthOne are mutually exclusive: recursive walks the entire
// subtree below iri, depthOne only its direct children. Tasks with different
// recursion or blobTypes settings are tracked independently, so each is part
// of the task identity.
func (s *Service) TouchHotTask(iri blob.IRI, version blob.Version, recursive bool, depthOne bool, blobTypes []string) TaskInfo {
	// A user is looking at this resource right now: arm one forced exhaustive
	// wave so content the narrowed steady-state can no longer reach (an
	// under-advertising authority, a holder outside the authority set) is
	// recovered on demand instead of waiting out the periodic probe.
	// noteUserInterest self-rate-limits, so the heartbeat re-touching the task
	// every few seconds is safe.
	s.noteUserInterest(iri, time.Now())

	key := DiscoveryKey{
		IRI:       iri,
		Version:   version,
		Recursive: recursive,
		DepthOne:  depthOne,
		BlobTypes: BlobTypesString(blobTypes),
	}
	return s.scheduler.scheduleTask(key, time.Now(), schedOpts{isHot: true})
}

// SyncResult is a summary of one Sync loop iteration.
type SyncResult struct {
	NumSyncOK     int64
	NumSyncFailed int64
	Peers         []peer.ID
	Errs          []error
}

// maxPeerConcurrency bounds the number of peers a single TIER of a discovery
// task syncs with simultaneously (see errgroup.SetLimit usage in
// syncWithManyPeers). With MaxWorkers=6 tasks the system-wide concurrent peer
// syncs are bounded at 120.
//
// Note this is a concurrency cap, not a gate: it only orders anything when a
// tier holds more peers than the cap. Ordering peers within one errgroup — as
// this function used to, dispatching gateways "first" — therefore did nothing
// at all, because waves carry ~11 peers against a cap of 20 and every peer
// started at once. Priority now comes from running tiers in sequence.
const maxPeerConcurrency = 20

// Peer tiers, ordered by what a sync with them costs us.
//
// The distinction that matters is the dial. Measured on a live daemon: dial
// latency is bimodal — 54% of dials finish under 8ms because the connection is
// already open, and the other 46% take 1-6 seconds because they are not. That
// slow half consumed 4,753 peer-seconds against 657s of actual transfer, i.e.
// we spent 7x longer opening connections than moving bytes.
//
// So a stranger has to be worth it. A tier only runs if the one before it left
// something owed.
// Named with a peerTier prefix to stay clear of the scheduler's queue tiers
// (tierHot/tierCold in scheduler.go), which are a different axis entirely.
const (
	// peerTierAuthority: the space's own site server, and the gateways. Already
	// connected, and between them they hold essentially everything.
	peerTierAuthority = iota
	// peerTierConnected: any other peer we already have a live connection to.
	// Costs a reconcile RTT and no dial.
	peerTierConnected
	// peerTierCold: peers from the peers table we are not connected to. Every
	// one is a full handshake to a node that may have been gone for months.
	peerTierCold

	numPeerTiers
)

// peerTierNames labels the tier metric; index must mirror the constants above.
var peerTierNames = [numPeerTiers]string{"authority", "connected", "cold"}

// peerTier classifies a peer by what syncing with it will cost.
func (s *Service) peerTier(pid peer.ID, auth *authInfo) int {
	if auth != nil {
		if _, ok := auth.addrInfos[pid]; ok {
			return peerTierAuthority
		}
	}
	if gatewayPIDs[pid] {
		return peerTierAuthority
	}
	if cm := s.host.ConnManager(); cm != nil && cm.IsProtected(pid, ipfs.BootstrapSupportKey) {
		return peerTierAuthority
	}
	if s.host.Network().Connectedness(pid) == network.Connected {
		return peerTierConnected
	}
	return peerTierCold
}

// tierSatisfied reports whether a finished tier answered the wave, so the next
// one can be skipped.
//
// Two conditions, and the first is the one that is easy to get wrong: if every
// peer in the tier failed, nothing was reconciled, so nothing is outstanding —
// which looks identical to "we are fully in sync". Requiring that we actually
// reached somebody keeps an all-failed tier escalating instead of silently
// ending the wave.
//
// The outstanding test is deliberately the same expression shouldDropStragglers
// uses for its warm fast-path cut, so the two notions of "nothing left owed"
// cannot drift apart.
func tierSatisfied(res *SyncResult, prog *Progress) bool {
	if atomic.LoadInt64(&res.NumSyncOK) == 0 {
		return false
	}
	outstanding := int64(prog.MaxReconciledWants.Load()) - int64(prog.BlobsDownloaded.Load())
	return outstanding <= 0
}

// gatewayPIDs is the set of well-known gateway peer IDs. Gateways are
// well-connected infrastructure peers that are most likely to have content,
// so we sync with them first.
var gatewayPIDs = func() map[peer.ID]bool {
	m := make(map[peer.ID]bool, 3)
	for _, s := range []string{
		ipfs.ProductionGatewayPID,
		ipfs.StagingGatewayPID,
		ipfs.DevGatewayPID,
	} {
		pid, err := peer.Decode(s)
		if err == nil {
			m[pid] = true
		}
	}
	return m
}()

// dialTimeout bounds how long one peer-sync may sit in StageConnecting.
//
// Was 10s, which is well past useful: measured over 3,998 dials, 99.6% complete
// within 5.8s and the mass is at 1-3s, so the last four seconds only ever bought
// stragglers. It matters most for peerTierCold, where a peer gone for
// months would otherwise hold a slot for the full ten.
const dialTimeout = 6 * time.Second

const (
	// stragglerGrace is how long downloads must be idle before the straggler
	// watcher considers cancelling the wave's remaining peers.
	stragglerGrace = 5 * time.Second
	// stragglerStallBackstop is the idle window after which the wave is cancelled
	// even if a large reconciled backlog remains — at that point the outstanding
	// content clearly isn't arriving from the connected peers, so re-run.
	stragglerStallBackstop = 30 * time.Second
	// stragglerNearDoneAbs is the absolute outstanding-want count below which a
	// wave counts as "near done" (a genuine straggler tail) and is safe to cut on
	// the short grace. Above it (or above maxReconciled/20) the bulk is still owed.
	stragglerNearDoneAbs = 256

	// stragglerHotGrace is the download-idle window after which an interactive
	// (hot-task) wave is cut once hotWaveQuorumOK peers have synced OK with
	// nothing reconciled still owed. Shorter than stragglerGrace because hot
	// waves re-run on the ~10s cooldown — a premature cut costs one cycle, while
	// waiting costs on-screen latency.
	stragglerHotGrace = 2 * time.Second
	// hotWaveQuorumOK is how many successfully-synced peers an interactive wave
	// needs (capped by the wave size) before the hot cut applies.
	hotWaveQuorumOK = 3

	// maxIdleStrikes is how many consecutive idle windows a fetch tier tolerates
	// while it still has a large backlog before abandoning it (each strike is one
	// idleTimeout). Bounds the wait for a delivery gap without hanging forever on a
	// genuinely undeliverable tail.
	maxIdleStrikes = 3
	// tierIdleNearDone is the tier-backlog count at/below which an idle tier is
	// abandoned immediately (a genuine tail) instead of waited on.
	tierIdleNearDone = 64
)

// shouldDropStragglers reports whether a connected-sync wave should cancel its
// remaining peers. Once a quorum has finished, it cuts when either nothing
// reconciled is still owed (the warm fast-path) or downloads have been idle for
// stragglerGrace — but NOT while a complete peer still owes a large reconciled
// backlog. Even with the persist feeder removing the old persist-backpressure
// false-idle, real-app delivery is bursty: a >grace gap with a big backlog still
// occurs (measured: cutting there loses ~11-15k blobs and forces refetch over
// ~10min of cycles). So the wave keeps draining until the backlog is nearly gone
// (a true straggler tail) or it has been idle for stragglerStallBackstop (the
// content clearly isn't coming from these peers).
//
// quickDrain relaxes this for the root-directory render-handoff phase: that phase
// only needs to make the page renderable and then hand off to connected_sync,
// which fetches the full recursive closure regardless. So once a quorum is done
// and downloads have been idle for the grace, cut immediately rather than burning
// the keep-draining backstop on a straggler's backlog the next phase will fetch
// anyway (measured: a ~30s dead wait at the very start of a cold sync).
//
// maxReconciled is the largest single-peer reconciled want-count seen this
// discovery (≈ a complete peer's full set); downloaded is the discovery-wide
// fetched count.
func shouldDropStragglers(completed, quorum int64, idle time.Duration, maxReconciled, downloaded int32, quickDrain bool) bool {
	if completed < quorum {
		return false
	}
	// Warm fast-path: quorum done and nothing reconciled still owed (everything
	// found is already fetched) — cut now, no grace. The common "check for updates"
	// discovery reconciles 0-few wants and fetches them instantly, so this avoids
	// burning the full grace confirming silence.
	outstanding := int64(maxReconciled) - int64(downloaded)
	if outstanding <= 0 {
		return true
	}
	if idle < stragglerGrace {
		return false
	}
	// Render-handoff phase: quorum done and idle past the grace — cut now; the
	// follow-up connected_sync fetches whatever this straggler still owes.
	if quickDrain {
		return true
	}
	if idle >= stragglerStallBackstop {
		return true
	}
	nearDoneBand := max(int64(stragglerNearDoneAbs), int64(maxReconciled)/20)
	return outstanding <= nearDoneBand
}

// hotDiscoveryCtxKey marks a discovery context as backing a hot (interactive)
// scheduler task — a resource someone is looking at right now. Set by the
// scheduler at dispatch; read by syncWithManyPeers to pick the wave-cut policy.
type hotDiscoveryCtxKey struct{}

// contextWithHotDiscovery tags ctx as an interactive discovery run.
func contextWithHotDiscovery(ctx context.Context) context.Context {
	return context.WithValue(ctx, hotDiscoveryCtxKey{}, true)
}

// isHotDiscovery reports whether ctx belongs to an interactive discovery run.
func isHotDiscovery(ctx context.Context) bool {
	on, _ := ctx.Value(hotDiscoveryCtxKey{}).(bool)
	return on
}

// exhaustiveWaveCtxKey marks a discovery context as an exhaustive wave: the
// rate-limited full-width probe that must ask every peer tier instead of
// stopping at a satisfied authority. Set in DiscoverObjectWithProgress when
// shouldRunExhaustive fires; read by syncWithManyPeers.
type exhaustiveWaveCtxKey struct{}

// contextWithExhaustiveWave tags ctx as an exhaustive-wave discovery run.
func contextWithExhaustiveWave(ctx context.Context) context.Context {
	return context.WithValue(ctx, exhaustiveWaveCtxKey{}, true)
}

// isExhaustiveWave reports whether ctx belongs to an exhaustive-wave run.
func isExhaustiveWave(ctx context.Context) bool {
	on, _ := ctx.Value(exhaustiveWaveCtxKey{}).(bool)
	return on
}

// shouldCutHotWave reports whether an interactive (hot-task) wave should cancel
// its remaining peers ahead of the completion quorum. Hot waves back a document
// on screen and re-run on the ~10s cooldown, so they trade tail-thoroughness
// for latency: once a few live peers have fully synced and downloads have been
// idle past the short hot grace with nothing reconciled still owed, the round
// has converged as far as the responsive peers can take it. Waiting further
// only waits out dead peers' dial timeouts — the completion quorum counts
// failures, so with many stale known peers it is reached at the pace of their
// timeouts (observed: 34 unreachable peers of 60 stretched every wave to ~60s,
// turning a fresh comment on an open document into a minute of latency).
// Unreachable stragglers lose nothing here: the next cooldown round and the
// cold subscription sweep remain the completeness backstop.
//
// syncedOK must be this wave's own success count (not the cumulative discovery
// progress, which spans the root-directory and full-scope phases).
func shouldCutHotWave(syncedOK int64, total int, idle time.Duration, outstanding int64) bool {
	if syncedOK < min(int64(hotWaveQuorumOK), int64(total)) {
		return false
	}
	if outstanding > 0 {
		return false
	}
	return idle >= stragglerHotGrace
}

// shouldKeepDrainingTier reports whether a fetch tier that just hit its idle
// timeout should keep waiting rather than abandon its remaining wants. A large
// still-owed backlog within maxIdleStrikes consecutive idle windows is treated as
// a transient delivery gap (the peer/swarm paused but is still serving) — keep
// waiting. A small tail (absolute or relative to the tier), or too many idle
// windows with no block, is a genuine end and is abandoned.
//
// "Small tail" is max(tierIdleNearDone, 5% of the tier): a complete peer that
// pauses on a few-percent tail is almost always done, so abandon on the first
// idle window instead of burning all maxIdleStrikes (which otherwise costs a
// ~30s dead zone on the structure phase's ~3%-of-tier tail).
func shouldKeepDrainingTier(tierOutstanding, tierWants int64, idleStrikes int) bool {
	nearDoneBand := max(int64(tierIdleNearDone), tierWants/20)
	if tierOutstanding <= nearDoneBand {
		return false
	}
	return idleStrikes < maxIdleStrikes
}

// syncWithManyPeers syncs with many peers in parallel, bounded by maxPeerConcurrency.
// Gateways are synced first because they are better-connected and more likely to
// have the requested content. blobTypes is an optional allowlist of structural
// blob types to reconcile; nil/empty disables the filter (all types). The same
// filter is applied uniformly to every peer in this call.
// persistFeederCap bounds the shared persist queue. Peer goroutines block on a
// full queue — natural backpressure to the single writer — rather than spawning
// unbounded in-flight batches.
const persistFeederCap = 16

// commonSpace returns the space shared by every entity in scope, or "" if they
// don't all belong to one. A recursive discovery walks a single space's subtree,
// so in the common case this resolves; a multi-space wave deliberately does not.
func commonSpace(eids map[string]entityScope) string {
	var out string
	for iri := range eids {
		space, _, err := blob.IRI(iri).SpacePath()
		if err != nil {
			return ""
		}
		s := space.String()
		if out == "" {
			out = s
			continue
		}
		if out != s {
			return ""
		}
	}
	return out
}

// persistJob is one batch of fetched blocks handed to the shared persist feeder,
// together with the WaitGroup the submitting tier blocks on for its barrier.
type persistJob struct {
	blocks []blocks.Block
	wg     *sync.WaitGroup
	pid    peer.ID
	// site is the space whose sync pulled this batch, used to attribute media
	// bytes that carry no space of their own. Empty when the batch spans more
	// than one space.
	site string
}

// persistFeeder serializes ALL synced-block persistence — across every concurrent
// discovery — through a single goroutine, and therefore a single SQLite writer.
// Without it, each peer goroutine AND each concurrent discovery called
// Index.PutMany independently and fought over the one daemon write connection;
// under fan-out that lock thrash made each write ~7x slower (measured ~3ms/blob
// uncontended vs ~20ms/blob contended) and backed receive loops up until bitswap
// idle-timeouts abandoned already-downloaded blocks. Blocks are deduped across
// peers via claimedBlocks, so funneling them through one daemon-wide feeder
// removes the contention without changing what gets written. A single instance
// lives on the Service for the process lifetime (see globalPersistFeeder); the
// per-tier WaitGroup barriers handle each discovery's completion, so it is never
// stopped.
type persistFeeder struct {
	ch chan persistJob
}

// startPersistFeeder launches the feeder goroutine. persistCtx is the daemon-wide
// background context; it must carry unreads tracking so synced comments still
// count as unread, and it outlives every discovery.
func startPersistFeeder(persistCtx context.Context, idx Index, log *zap.Logger) *persistFeeder {
	pf := &persistFeeder{ch: make(chan persistJob, persistFeederCap)}
	go func() {
		for job := range pf.ch {
			putmanyStart := time.Now()
			leaveStage := syncperf.Default.EnterStage(syncperf.StageTransfer, job.site)
			perr := idx.PutMany(blob.ContextWithSyncSite(persistCtx, job.site), job.blocks)
			leaveStage()
			MSyncPeerPhaseSeconds.WithLabelValues("putmany").Observe(time.Since(putmanyStart).Seconds())
			if perr != nil {
				MSyncPersistRollbackTotal.Inc()
				MSyncPersistRollbackBlocks.Add(float64(len(job.blocks)))
				log.Warn("PutManyBatchRolledBack",
					zap.String("peerID", job.pid.String()),
					zap.Int("batchSize", len(job.blocks)),
					zap.Error(perr),
				)
			}
			job.wg.Done()
		}
	}()
	return pf
}

// submit queues a batch and registers it on wg (the caller's per-tier barrier).
// It blocks while the queue is full; the feeder drains continuously, so this is
// backpressure, not a deadlock.
func (pf *persistFeeder) submit(wg *sync.WaitGroup, pid peer.ID, site string, batch []blocks.Block) {
	wg.Add(1)
	pf.ch <- persistJob{blocks: batch, wg: wg, pid: pid, site: site}
}

// globalPersistFeeder returns the daemon-wide persist feeder, starting it on first
// use. One feeder serializes every discovery's writes through a single SQLite
// writer; see persistFeeder.
func (s *Service) globalPersistFeeder() *persistFeeder {
	s.persistOnce.Do(func() {
		s.persistFeeder = startPersistFeeder(blob.ContextWithNetworkOrigin(blob.ContextWithUnreadsTracking(context.Background())), s.index, s.log)
	})
	return s.persistFeeder
}

func (s *Service) syncWithManyPeers(ctx context.Context, subsMap subscriptionMap, store *authorizedStore, prog *Progress, auth *authInfo, blobTypes []string, quickDrain bool) (res SyncResult) {
	res.Peers = make([]peer.ID, len(subsMap))
	res.Errs = make([]error, len(subsMap))

	// Straggler cancellation. Otherwise connected_sync blocks on g.Wait() for
	// EVERY peer, so a single slow-reconciling laggard (observed: 11 RBSR rounds
	// at 3-11s each ≈ 50s) dictates the whole attempt even when the fast peers
	// already converged in ~2s with nothing left to download. Once a quorum of
	// the dispatched peers has finished AND no blob has been downloaded for a
	// grace window, we cancel the rest. The grace keeps this cold-safe: a cold
	// sync's fast peers begin downloading within a couple seconds, and any
	// download resets the idle timer (see the watcher below), so an actively
	// downloading bulk fetch is never cut — we only drop stragglers when no new
	// content is arriving (the warm case). Discovery is best-effort and reruns,
	// so a straggler's unique content (if any) is picked up next cycle.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	// One bitswap session for the entire discovery task instead of one per
	// peer-sync. boxo bitswap allocates a session goroutine plus a handful
	// of messagequeue / donthave-timeout goroutines per session, so with
	// maxPeerConcurrency=20 the prior per-peer-sync model spun up O(20)
	// sessions per task. Sharing within a task drops that to 1.
	bswap := s.bitswap.NewSession(ctx)

	// claimedBlocks dedups the persist side across peer goroutines. The shared
	// bitswap session above hands each fetched block to EVERY peer goroutine
	// whose reconcile wanted it, so without this each block is PutMany'd once
	// per peer that wanted it (observed ~90% of writes landing as "exists",
	// saturating the single daemon-wide SQLite writer). Keyed by multihash (the
	// blockstore's key): the first goroutine to claim a block persists it, the
	// rest skip — each block is written exactly once per discovery task.
	var claimedBlocks sync.Map

	// Daemon-wide single-writer persist feeder, shared across every concurrent
	// discovery so block writes never contend on the SQLite write connection.
	// Per-tier WaitGroup barriers (in fetchTier) guarantee this discovery's blocks
	// are persisted before it returns, so the shared feeder is never stopped here.
	pf := s.globalPersistFeeder()

	// Partition into tiers up front. res.Peers/res.Errs stay indexed over the
	// whole wave so each peer keeps a stable slot regardless of which tier runs.
	//
	// A tier we never reach therefore leaves its slots zeroed: an empty peer ID
	// and a nil error. Callers today only read NumSyncOK, but anyone who starts
	// reading Errs must not take nil to mean success — it also means "never
	// attempted, because the good peers already answered".
	type tieredPeer struct {
		idx  int
		pid  peer.ID
		eids map[string]entityScope
	}
	tiers := make([][]tieredPeer, numPeerTiers)
	{
		var i int
		for pid, eids := range subsMap {
			t := s.peerTier(pid, auth)
			tiers[t] = append(tiers[t], tieredPeer{idx: i, pid: pid, eids: eids})
			i++
		}
	}

	// An exhaustive wave exists to reach peers the normal policy skips, so it
	// opts out of both early exits: the hot-wave cut (which would cancel the
	// connected tier before a slower non-authority holder finishes its
	// reconcile) and the tier short-circuit below. It is rare and rate-limited,
	// so the standard straggler policy bounds its cost.
	exhaustive := isExhaustiveWave(ctx)
	hot := isHotDiscovery(ctx) && !exhaustive

	// runTier syncs one tier to completion. Each tier gets its own cancellable
	// context and its own straggler watcher, so cutting a tier's slow tail
	// doesn't tear down the wave — the next tier may still need to run.
	runTier := func(peers []tieredPeer) {
		tierCtx, tierCancel := context.WithCancel(ctx)
		defer tierCancel()

		var g errgroup.Group
		g.SetLimit(maxPeerConcurrency)

		total := len(peers)
		var completed atomic.Int64

		for _, p := range peers {
			res.Peers[p.idx] = p.pid
			g.Go(func() error {
				defer completed.Add(1)
				var err error
				s.log.Debug("Syncing with peer", zap.String("PID", p.pid.String()))
				if xerr := s.syncWithPeer(tierCtx, p.pid, p.eids, store, prog, auth, blobTypes, bswap, &claimedBlocks, pf); xerr != nil {
					s.log.Debug("Could not sync with content", zap.String("PID", p.pid.String()), zap.Error(xerr))
					err = fmt.Errorf("failed to sync objects: %w", xerr)
				}

				res.Errs[p.idx] = err
				if err == nil {
					atomic.AddInt64(&res.NumSyncOK, 1)
					prog.PeersSyncedOK.Add(1)
				} else {
					atomic.AddInt64(&res.NumSyncFailed, 1)
					prog.PeersFailed.Add(1)
				}
				return nil
			})
		}

		// Straggler watcher (see the rationale at the top of the function). Drops
		// the slow tail once a quorum has finished and downloads have gone idle for
		// the grace window; the download-idle check makes it cold-safe. Interactive
		// (hot-task) waves additionally cut on a success quorum (shouldCutHotWave):
		// the completion quorum counts failures, so it is otherwise reached at the
		// pace of dead peers' dial timeouts.
		watcherDone := make(chan struct{})
		go func() {
			const (
				quorumNum = 7
				quorumDen = 10
			)
			quorum := max(int64(total)*quorumNum/quorumDen, 1)
			ticker := time.NewTicker(500 * time.Millisecond)
			defer ticker.Stop()
			lastDownloaded := int32(-1)
			var idleSince time.Time
			for {
				select {
				case <-watcherDone:
					return
				case <-tierCtx.Done():
					return
				case now := <-ticker.C:
					if dl := prog.BlobsDownloaded.Load(); dl != lastDownloaded {
						// New content arriving (or first sample) — reset idle timer
						// so an actively-downloading (cold) sync is never cut.
						lastDownloaded = dl
						idleSince = now
						continue
					}
					if idleSince.IsZero() {
						continue
					}
					idle := now.Sub(idleSince)
					maxRec := prog.MaxReconciledWants.Load()
					outstanding := int64(maxRec) - int64(lastDownloaded)
					if hot && shouldCutHotWave(atomic.LoadInt64(&res.NumSyncOK), total, idle, outstanding) {
						tierCancel()
						return
					}
					// Keep the wave draining while a peer still owes us a large
					// reconciled backlog (the bulk still streaming from a complete
					// peer, gapped under load — not a straggler tail). Cut only when
					// the backlog is nearly gone or the wave has genuinely stalled.
					//
					// Keeping this ungated on tier size, deliberately. Gating it
					// (minStragglerTier) was tried to cut ctx_done waste and made
					// things worse on both counts: ctx_done rose 46% -> 53%, because
					// the real canceller is preemption, and page load got slower,
					// because a small tier with one slow peer then had nothing to cut
					// it — shouldCutHotWave needs min(3,total) successes, which a
					// 2-peer tier can only reach when both are already done.
					if !shouldDropStragglers(completed.Load(), quorum, idle, maxRec, lastDownloaded, quickDrain) {
						continue
					}
					tierCancel()
					return
				}
			}
		}()

		_ = g.Wait()
		close(watcherDone)
	}

	for t, peers := range tiers {
		if len(peers) == 0 {
			continue
		}
		runTier(peers)
		MSyncTierRun.WithLabelValues(peerTierNames[t]).Inc()
		if !exhaustive && tierSatisfied(&res, prog) {
			// The good peers answered. Opening connections to strangers now
			// cannot produce anything, and would hold worker slots for seconds
			// doing it.
			break
		}
		if ctx.Err() != nil {
			break
		}
	}

	// No feeder teardown here: it's the shared daemon-wide feeder. Each peer's
	// per-tier WaitGroup barrier already waited for its batches to be persisted
	// before the peer goroutine returned, so by now this discovery's blocks
	// are all on disk.

	return res
}

func (s *Service) syncWithPeer(ctx context.Context, pid peer.ID, eids map[string]entityScope, store *authorizedStore, prog *Progress, auth *authInfo, blobTypes []string, bswap exchange.Fetcher, claimedBlocks *sync.Map, pf *persistFeeder) (err error) {
	// lastPhase tracks the most recent phase we entered. On error it's used to
	// classify the failure into an outcome counter label.
	lastPhase := "dial"
	defer func() {
		MSyncOutcomeTotal.WithLabelValues(classifySyncOutcome(lastPhase, err)).Inc()
	}()

	// Can't sync with self.
	if s.host.Network().LocalPeer() == pid {
		s.log.Debug("Sync with self attempted")
		return fmt.Errorf("can't sync with self")
	}
	prog.PeersFound.Add(1)
	fetchCtx := ctx
	{
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, s.cfg.TimeoutPerPeer)
		defer cancel()
	}

	dialStart := time.Now()
	// Auto-authenticate if this peer is a siteURL server for a space we have access to.
	// We only authenticate with keys that have access to spaces where this peer is the siteURL server.
	if auth != nil {
		if keys, ok := auth.peerKeys[pid]; ok {
			for _, kp := range keys {
				if err := s.authenticateWithPeer(ctx, auth.addrInfos[pid], kp); err != nil {
					s.log.Debug("Auto-authentication failed", zap.String("account", kp.Principal().String()), zap.Error(err))
				}
			}
		}
	}

	// Snapshot connection-cache state BEFORE dialing so the first reconcile
	// round can be labeled new_conn when we paid the dial cost vs.
	// reused_conn when the gRPC conn was already cached.
	connCachedBefore := s.isConnCached != nil && s.isConnCached(pid)

	c, err := func() (p2p.SyncingClient, error) {
		leaveStage := syncperf.Default.EnterStage(syncperf.StageConnecting, commonSpace(eids))
		defer leaveStage()
		dialCtx, dialCancel := context.WithTimeout(ctx, dialTimeout)
		defer dialCancel()
		return s.rbsrClient(dialCtx, pid)
	}()
	MSyncPeerPhaseSeconds.WithLabelValues("dial").Observe(time.Since(dialStart).Seconds())
	if err != nil {
		// Only a genuine dial failure benches a peer. A cancelled context means
		// we tore the wave down, which says nothing about the peer.
		if !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded) {
			s.peerBackoff.Fail(pid)
		}
		return err
	}
	// The dial succeeded, so anything that fails from here on is our side or the
	// RPC, not reachability. Clearing here (rather than at the end of the sync)
	// keeps a peer that reconciles fine but returns an RPC error in the pool.
	s.peerBackoff.Succeed(pid)
	lastPhase = "auth"

	// Get authorized spaces for the remote peer and filter the store accordingly.
	requestedIRIs := make([]blob.IRI, 0, len(eids))
	for eid := range eids {
		requestedIRIs = append(requestedIRIs, blob.IRI(eid))
	}
	authorizedSpaces, err := s.index.GetAuthorizedSpacesForPeer(ctx, pid, requestedIRIs)
	if err != nil {
		return err
	}
	filteredStore := store.WithFilter(authorizedSpaces)

	return syncResources(ctx, fetchCtx, s.cfg.TimeoutPerPeer, pid, c, s.index, s.classifyMediaTiers, bswap, s.log, eids, blobTypes, filteredStore, prog, claimedBlocks, &s.inflight, &lastPhase, connCachedBefore, pf)
}

// classifySyncOutcome maps a (phase, err) pair to a counter label.
// Phase is the most recent phase syncWithPeer entered; it's used when err
// has no other identifying marker.
func classifySyncOutcome(phase string, err error) string {
	if err == nil {
		return "ok"
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return "preempted"
	}
	msg := err.Error()
	if strings.Contains(msg, "Hypermedia protocol") || strings.Contains(msg, "not a Hypermedia peer") {
		return "protocol_mismatch"
	}
	switch phase {
	case "dial":
		return "dial_failed"
	case "auth":
		// The dial succeeded and we failed resolving authorized spaces — a
		// local SQLite error, not a reachability problem. This used to fall
		// through to dial_failed because lastPhase stayed "dial" until
		// syncResources wrote its first phase, which inflated the dial failure
		// rate with our own errors.
		return "auth_failed"
	case "putmany":
		return "putmany_failed"
	default:
		return "rpc_error"
	}
}

func syncResources(
	ctx context.Context,
	fetchCtx context.Context,
	fetchTimeout time.Duration,
	pid peer.ID,
	c p2p.SyncingClient,
	idx Index,
	classifyMedia mediaTierFunc,
	sess exchange.Fetcher,
	log *zap.Logger,
	eids map[string]entityScope,
	blobTypes []string,
	store rbsr.Store,
	prog *Progress,
	claimedBlocks *sync.Map,
	inflight *sync.Map,
	phase *string,
	connCachedAtStart bool,
	pf *persistFeeder,
) (err error) {
	ctx = blob.ContextWithUnreadsTracking(ctx)

	if len(eids) == 0 {
		return fmt.Errorf("syncEntities: must specify entities to sync")
	}

	// The space this peer-sync is pulling for. Used to attribute media bytes,
	// which carry no space of their own, and to break the stage timings down
	// per space. Empty when the scope spans more than one space, in which case
	// both stay unattributed rather than being credited to an arbitrary one.
	syncSite := commonSpace(eids)

	mSyncsInFlight.Inc()
	defer func() {
		mSyncsInFlight.Dec()
		mSyncsTotal.Inc()
		if err != nil {
			mSyncErrorsTotal.Inc()
		}
	}()
	log = log.With(
		zap.String("peer", pid.String()),
	)
	if _, ok := ctx.Deadline(); !ok {
		return fmt.Errorf("BUG: syncEntity must have timeout")
	}

	ne, err := rbsr.NewSession(store, rbsrMsgSizeBytes)
	if err != nil {
		return fmt.Errorf("failed to Init Syncing Session: %w", err)
	}

	msg, err := ne.Initiate()
	if err != nil {
		return err
	}

	filters := make([]*p2p.Filter, 0, len(eids))
	skipBulk := false
	for eid, sc := range eids {
		filters = append(filters, &p2p.Filter{Resource: eid, Recursive: sc.Recursive, DepthOne: sc.DepthOne, Types: blobTypes})
		if sc.StructureOnly {
			skipBulk = true
		}
	}

	var (
		allWants []cid.Cid
		wantsIdx = make(map[cid.Cid]int)
		rounds   int

		// We'll be reusing the slices for haves and wants on each round trip to reduce allocations.
		haves [][]byte
		wants [][]byte
	)
	*phase = "reconcile_rpc"
	for msg != nil {
		rounds++
		if rounds > 1000 {
			return fmt.Errorf("too many rounds of interactive syncing")
		}
		// One observation per ReconcileBlobs RPC call. The prior once-per-sync
		// timing hid cases where many cheap rounds accumulated vs. a single
		// slow round; per-round data makes that distinction visible.
		// Round 1 carries the new_conn/reused_conn label captured before the
		// dial; later rounds reuse the (now cached) gRPC conn by definition.
		connReuse := "reused_conn"
		if rounds == 1 && !connCachedAtStart {
			connReuse = "new_conn"
		}
		// reconcileRoundTimeout caps a single ReconcileBlobs RPC. Resets between
		// rounds so a multi-round sync isn't punished cumulatively. Sized with
		// ~3x headroom over the observed reused_conn p99 (4.79s) — generous
		// enough that healthy round-1 reconciles against gateways with big
		// filters complete, tight enough that a hung server doesn't dominate
		// the user-visible discovery wall-clock.
		const reconcileRoundTimeout = 15 * time.Second
		rpcStart := time.Now()
		leaveStage := syncperf.Default.EnterStage(syncperf.StageExchange, syncSite)
		roundCtx, roundCancel := context.WithTimeout(ctx, reconcileRoundTimeout)
		res, rerr := c.ReconcileBlobs(roundCtx, &p2p.ReconcileBlobsRequest{
			Ranges:  msg,
			Filters: filters,
		})
		roundCancel()
		leaveStage()
		rpcDur := time.Since(rpcStart)
		rpcElapsed := rpcDur.Seconds()
		MSyncPeerPhaseSeconds.WithLabelValues("reconcile_rpc").Observe(rpcElapsed)
		MReconcileClientRoundSeconds.WithLabelValues(connReuse).Observe(rpcElapsed)
		if rerr != nil {
			return rerr
		}
		msg = res.Ranges

		// Clear the haves and wants from the previous round-trip.
		haves = haves[:0]
		wants = wants[:0]
		msg, err = ne.ReconcileWithIDs(msg, &haves, &wants)
		if err != nil {
			return err
		}

		for _, want := range wants {
			blockCid, werr := cid.Cast(want)
			if werr != nil {
				return werr
			}
			prog.BlobsDiscovered.Add(1)
			wantsIdx[blockCid] = len(allWants)
			allWants = append(allWants, blockCid)
		}
	}

	if err := ctx.Err(); err != nil {
		return err
	}

	ctx = blob.ContextWithUnreadsTracking(fetchCtx)

	MSyncWantedBlobsPerPeer.Observe(float64(len(allWants)))
	// Diagnostic tally: record this peer's reconciled want-count (raw, pre-preflight
	// = "what this peer has that we lack"). The straggler watcher reads the
	// max/empties to decide when to drop stragglers.
	prog.recordReconcile(len(allWants))

	if len(allWants) == 0 {
		log.Debug("Peer does not have new content")
		return nil
	}

	// Pre-flight Has filter. RBSR identifies items by full CID
	// (codec + multihash); the blockstore is keyed by multihash. Same
	// content tagged under different codecs across nodes (raw=85 vs
	// dag-pb=112 is the typical case) shows up as "they have, we don't"
	// in the diff. Without this filter the spurious wants pay full
	// network cost and get dropped at putBlock with the `exists`
	// outcome. We mirror what blockservice.GetBlock does upstream of
	// bitswap in the standard IPFS stack — bitswap.Session.GetBlocks
	// itself does NOT consult the local blockstore, so the filter has
	// to live here.
	*phase = "preflight_has"
	preflightStart := time.Now()
	filtered := allWants[:0]
	var preflightSkipped int
	for _, wc := range allWants {
		has, herr := idx.Has(ctx, wc)
		if herr != nil {
			// Don't silently drop on lookup error — better to fetch and
			// have putBlock bounce a duplicate than to skip a block we
			// genuinely need.
			filtered = append(filtered, wc)
			continue
		}
		if has {
			preflightSkipped++
			continue
		}
		filtered = append(filtered, wc)
	}
	allWants = filtered
	preflightDur := time.Since(preflightStart)
	MSyncPeerPhaseSeconds.WithLabelValues("preflight_has").Observe(preflightDur.Seconds())
	if preflightSkipped > 0 {
		MSyncPreflightSkipped.Add(float64(preflightSkipped))
		log.Debug("PreflightSkipped",
			zap.Int("skipped", preflightSkipped),
			zap.Int("remaining", len(allWants)),
		)
	}
	MSyncPreflightWantsPerPeer.Observe(float64(len(allWants)))

	if len(allWants) == 0 {
		log.Debug("Peer does not have new content (all wants filtered by preflight Has)")
		return nil
	}

	MSyncingWantedBlobs.WithLabelValues("syncing").Add(float64(len(allWants)))
	defer MSyncingWantedBlobs.WithLabelValues("syncing").Sub(float64(len(allWants)))

	*phase = "bitswap_fetch"
	bitswapStart := time.Now()

	// Transfer stage: the window in which bytes actually move, and the honest
	// denominator for throughput — see syncperf.Stage. Closed explicitly where
	// fetchElapsed is computed so the stage window is exactly the bitswap_fetch
	// phase window; the defer is only a guard for early returns (leave is
	// idempotent).
	leaveTransfer := syncperf.Default.EnterStage(syncperf.StageTransfer, syncSite)
	defer leaveTransfer()

	// Bitswap is IO-bound (network); persistence is CPU/disk-bound (SQLite write
	// tx + indexBlob). Each tier streams batches as they arrive to the discovery's
	// shared persist feeder (pf), which serializes all peers' writes through a
	// single writer — see persistFeeder. Batch size matches PutMany's internal
	// chunk so each submitted batch is one transaction (amortizing commit +
	// visibility-CTE overhead across 100 blobs; safe now that the feeder is the
	// only heavy writer).
	const persistBatchSize = 100

	// Shared across the per-tier fetches and consumed by the metrics afterwards:
	// the moment of the most recent block, the running download total, and the
	// terminal bitswap outcome.
	lastBlockAt := bitswapStart
	var downloadedTotal int64
	var bitswapOutcome string

	// Each slice releases its claims and persists received blocks before a
	// continuation re-checks Has or the next tier classifies media links.
	fetchSlice := func(ctx context.Context, wants []cid.Cid, idleTimeout time.Duration, tier *fetchTierState) (remaining []cid.Cid, progressed, keepGoing bool) {
		if len(wants) == 0 {
			return nil, false, true
		}
		// Two guards right before we pull a tier over the network — this is what
		// closes the re-fetch (`exists`) waste. The single up-front preflight Has
		// (see above) is a stale snapshot by the time a tier runs: tiers fetch
		// sequentially over seconds while other discovery tasks persist the same
		// blocks, so blocks that landed since preflight are still in our wantlist.
		//   1. Fresh Has re-check — skip anything already on disk now (persisted
		//      since preflight, by us or a concurrent task). This is the dominant
		//      win; the up-front preflight alone can't catch these.
		//   2. Daemon-wide in-flight claim — skip blocks another task is fetching
		//      right now, so two tasks don't both pull the same not-yet-persisted
		//      block. Claims release when this tier returns; a skipped CID is
		//      persisted by its owner or re-driven next discovery cycle.
		claimed := tier.claimWants(ctx, idx, inflight, wants)
		defer func() {
			for _, w := range claimed {
				inflight.Delete(string(w.Hash()))
			}
		}()
		if len(claimed) == 0 {
			return nil, false, true
		}
		wants = claimed
		pending := make(map[cid.Cid]struct{}, len(wants))
		for _, w := range wants {
			pending[w] = struct{}{}
		}

		defer func() {
			for _, w := range wants {
				if _, ok := pending[w]; ok {
					remaining = append(remaining, w)
				}
			}
		}()
		ch, gerr := sess.GetBlocks(ctx, wants)
		if gerr != nil {
			bitswapOutcome = "ctx_done"
			return nil, false, false
		}

		// This tier's barrier: persistWG counts the batches we hand to the shared
		// feeder; we Wait on it before returning so the next tier's media
		// classification sees this tier's indexed blob_links.
		var persistWG sync.WaitGroup

		batch := make([]blocks.Block, 0, persistBatchSize)
		flush := func() {
			if len(batch) == 0 {
				return
			}
			pf.submit(&persistWG, pid, syncSite, batch)
			batch = make([]blocks.Block, 0, persistBatchSize)
		}

		keepGoing = true

		tier.startSlice(idleTimeout)

	drain:
		for {
			select {
			case <-ctx.Done():
				bitswapOutcome = "ctx_done"
				keepGoing = false
				break drain
			case blk, ok := <-ch:
				if !ok {
					// Channel closed: ctx cancellation tore down the session, or
					// bitswap delivered everything available for this tier.
					if ctx.Err() != nil {
						bitswapOutcome = "ctx_done"
						keepGoing = false
					}
					break drain
				}
				tier.idle.Reset(idleTimeout)
				tier.idleStrikes = 0

				if _, ok := pending[blk.Cid()]; ok {
					delete(pending, blk.Cid())
					progressed = true
				}

				if _, dup := claimedBlocks.LoadOrStore(string(blk.Cid().Hash()), struct{}{}); dup {
					// Another peer goroutine already claimed this block for this
					// task and owns its single PutMany. A block did arrive (real
					// progress) so reset the idle timer, but skip re-persisting:
					// the shared bitswap session hands the same block to every
					// peer that wanted it, and re-writing it across them is the
					// ~90% "exists" churn that saturates the single SQLite writer.
					continue
				}
				lastBlockAt = time.Now()
				prog.BlobsDownloaded.Add(1)
				prog.BytesDownloaded.Add(int64(len(blk.RawData())))
				downloadedTotal++
				tier.downloaded++
				batch = append(batch, blk)
				if len(batch) >= persistBatchSize {
					flush()
				}
			case <-tier.idle.C:
				// No block arrived for idleTimeout. A gap with a large tier backlog
				// still owed is a transient delivery gap (real-app delivery is bursty),
				// not the end of the data — keep waiting for our blocks; abandon only
				// when the tier is nearly drained or it's been idle for maxIdleStrikes
				// windows (a genuine stall). The persist feeder removed persist-induced
				// false-idles, but network gaps remain, so this gate still earns its
				// keep (without it, a >grace gap loses ~11-15k blobs to refetch cycles).
				tier.idleStrikes++
				if shouldKeepDrainingTier(tier.wants-tier.downloaded, tier.wants, tier.idleStrikes) {
					tier.idle.Reset(idleTimeout)
					continue
				}
				bitswapOutcome = "idle_timeout"
				keepGoing = false
				break drain
			}
		}

		flush()
		persistWG.Wait() // barrier: the shared feeder has persisted this tier before the next

		return nil, progressed, keepGoing
	}

	fetchTier := func(wants []cid.Cid, idleTimeout time.Duration) bool {
		tier := fetchTierState{wants: int64(len(wants))}

		defer func() {
			if tier.idle != nil {
				tier.idle.Stop()
			}
		}()
		for len(wants) > 0 {
			if ctx.Err() != nil {
				bitswapOutcome = "ctx_done"
				return false
			}

			// Boxo servers truncate wantlists at 1024 entries. Leave room for
			// other sessions without discarding any of this tier's wants.
			batchEnd := min(512, len(wants))
			sliceCtx, cancel := context.WithTimeout(ctx, fetchTimeout)
			remaining, progressed, keepGoing := fetchSlice(sliceCtx, wants[:batchEnd], idleTimeout, &tier)
			expired := errors.Is(sliceCtx.Err(), context.DeadlineExceeded)
			cancel()

			if bitswapOutcome == "ctx_done" && expired && progressed && ctx.Err() == nil {
				bitswapOutcome = ""
				wants = append(remaining, wants[batchEnd:]...)

				continue
			}

			if !keepGoing {
				return false
			}

			wants = wants[batchEnd:]
		}

		return true
	}

	// Fetch in render-priority order. Structure (dag-cbor) carries the document
	// tree, titles and comment threads — index it first so the page can render.
	// Media (raw / dag-pb) is then split by how the structure links to it:
	// chrome (covers, icons, profile pictures) and inline body images make the
	// page look complete, while bulk file payloads (video / PDF / hi-res chunks)
	// are ~99% of the bytes and stream last under a tighter idle budget so a slow
	// tail can't burn the foreground window. This only reorders the fetch of the
	// same blocks; the reconcile set is unchanged.
	var structural, media []cid.Cid
	for _, wc := range allWants {
		if wc.Type() == cid.DagCBOR {
			structural = append(structural, wc)
		} else {
			media = append(media, wc)
		}
	}

	const (
		renderCriticalIdle = 10 * time.Second
		bulkIdle           = 5 * time.Second
	)

	keepGoing := fetchTier(structural, renderCriticalIdle)

	if keepGoing && len(media) > 0 {
		var chrome, inline, bulk []cid.Cid
		if classifyMedia != nil {
			mtiers, cerr := classifyMedia(ctx, media)
			if cerr != nil {
				bulk = media
			} else {
				for _, wc := range media {
					switch mtiers[wc] {
					case 2:
						chrome = append(chrome, wc)
					case 3:
						inline = append(inline, wc)
					default:
						bulk = append(bulk, wc)
					}
				}
			}
		} else {
			bulk = media
		}
		if keepGoing {
			keepGoing = fetchTier(chrome, renderCriticalIdle)
		}
		if keepGoing {
			keepGoing = fetchTier(inline, renderCriticalIdle)
		}
		// The daemon-wide slot gates BULK only. Chrome (covers, icons, avatars)
		// and inline images are small and render-critical — gating those was
		// making fresh spaces come up blank, which is the opposite of the point.
		// Bulk file payloads are what dominate the byte count and what must not
		// hold a worker while other spaces still need their Refs and Changes.
		//
		// Try-acquire and skip rather than queue: waiting would hold the very
		// worker slot this exists to free. Skipped bulk is re-driven next cycle,
		// by which point the CIDs are already blob_links placeholders.
		if len(bulk) > 0 {
			if mediaSlot.tryAcquire() {
				defer mediaSlot.release()
			} else {
				MSyncMediaDeferred.Add(float64(len(bulk)))
				bulk = nil
			}
		}
		switch {
		case skipBulk:
			// Root-first (structure-only) phase: defer file payloads to the full
			// recursive phase so the doc/cards render without waiting on them.
		case keepGoing:
			keepGoing = fetchTier(bulk, bulkIdle)
		}
	}

	leaveTransfer()
	fetchDur := time.Since(bitswapStart)
	fetchElapsed := fetchDur.Seconds()
	if bitswapOutcome == "" {
		bitswapOutcome = "complete"
	}
	MSyncPeerPhaseSeconds.WithLabelValues("bitswap_fetch").Observe(fetchElapsed)
	MSyncBitswapFetchSeconds.WithLabelValues(bitswapOutcome).Observe(fetchElapsed)
	MSyncBitswapOutcome.WithLabelValues(bitswapOutcome).Inc()
	MSyncBitswapLastBlockAge.WithLabelValues(bitswapOutcome).Observe(time.Since(lastBlockAt).Seconds())
	if len(allWants) > 0 {
		MSyncBitswapCompleteness.Observe(float64(downloadedTotal) / float64(len(allWants)))
	}
	// Per-peer unfulfilled wants. Uses this peer's own downloadedTotal — not the
	// discovery-wide prog.BlobsDownloaded, which other peers also advance and
	// which produced negative / inflated counts here before.
	if int64(len(allWants)) > downloadedTotal {
		prog.BlobsFailed.Add(int32(int64(len(allWants)) - downloadedTotal)) //nolint:gosec
	}
	return nil
}

// mediaSlot bounds how many peer-syncs may fetch bulk media at once,
// daemon-wide. Callers try-acquire and skip on failure rather than queueing,
// since waiting would hold the worker slot that this exists to free.
//
// This was 1, which was far too tight. Media is ~99% of synced bytes, so a
// single slot serialises essentially the entire payload: measured over one
// cold start, 17,826 media blobs were deferred against 3,047 fetched — we
// refused media 6x more often than we took it — and bulk fetching was active
// for only ~190s of the 531s to convergence, a 36% duty cycle. Convergence was
// gate-bound, not link-bound.
//
// Raising this to 2 was tried and reverted. It did what it was meant to —
// convergence 531s -> 431s, deferrals 17,826 -> 2,965, completeness 0.24 ->
// 0.50 — but page load got slower in the same build, and bulk media competing
// for bandwidth and worker slots with the fetch a user is waiting on is the
// obvious way that happens. Background convergence is not worth interactive
// latency.
//
// If this is revisited, the way to get both is to make the cap conditional on
// there being no interactive work in flight, rather than a bigger fixed number.
const mediaSlots = 1

var mediaSlot = newTrySem(mediaSlots)

// trySem is a counting semaphore with no blocking acquire — the only operation
// we want here is "take it if it's free, otherwise carry on".
type trySem struct {
	ch chan struct{}
}

func newTrySem(n int) *trySem {
	return &trySem{ch: make(chan struct{}, n)}
}

func (s *trySem) tryAcquire() bool {
	select {
	case s.ch <- struct{}{}:
		return true
	default:
		return false
	}
}

func (s *trySem) release() {
	select {
	case <-s.ch:
	default:
	}
}

// mediaTierFunc classifies media want CIDs into render-priority tiers by their
// incoming blob_link types: 2 = chrome (covers / icons / profile pictures),
// 3 = inline content images, 4 = bulk file payloads (the default). It may be
// nil (e.g. in tests), in which case the caller fetches media as one tier.
type mediaTierFunc func(ctx context.Context, cids []cid.Cid) (map[cid.Cid]int, error)

type fetchTierState struct {
	wants, downloaded int64
	idleStrikes       int
	idle              *time.Timer
}

func (tier *fetchTierState) startSlice(idleTimeout time.Duration) {
	if tier.idle == nil {
		tier.idle = time.NewTimer(idleTimeout)
	} else {
		tier.idle.Reset(idleTimeout)
	}
}

func (tier *fetchTierState) claimWants(ctx context.Context, idx Index, inflight *sync.Map, wants []cid.Cid) []cid.Cid {
	claimed := make([]cid.Cid, 0, len(wants))
	for _, w := range wants {
		if has, herr := idx.Has(ctx, w); herr == nil && has {
			continue
		}

		if _, dup := inflight.LoadOrStore(string(w.Hash()), struct{}{}); !dup {
			claimed = append(claimed, w)
		}
	}

	tier.wants -= int64(len(wants) - len(claimed))

	return claimed
}

// mediaTierQueryHead/Tail bucket blobs by the highest-priority (lowest-numbered)
// tier among their incoming blob_links. A blob with no known incoming link (or
// only bulk links such as dagpb/chunk) falls through to tier 4. The IN list of
// multihash parameters is appended by classifyMediaTiers.
const mediaTierQueryHead = `SELECT b.multihash, MIN(CASE
	WHEN bl.type LIKE 'metadata/%' OR bl.type = 'profile/icon' THEN 2
	WHEN bl.type IN ('doc/Image', 'comment/Image') THEN 3
	ELSE 4
END) AS tier
FROM blobs b
LEFT JOIN blob_links bl ON bl.target = b.id
WHERE b.multihash IN (`

const mediaTierQueryTail = `)
GROUP BY b.id;`

// classifyMediaTiers buckets media blobs into render-priority tiers based on how
// the already-indexed structural blobs link to them, so a sync can fetch the
// small render-critical media (document covers, icons, profile pictures, then
// inline body images) ahead of the bulk file payloads that dominate the byte
// count. Blobs with no known incoming link default to the bulk tier.
//
// It must run after the structural (dag-cbor) blobs of the synced resources are
// indexed; otherwise blob_links is not yet populated and everything classifies
// as bulk. indexBlob creates size<0 placeholder rows for not-yet-downloaded
// link targets (ensureBlob), so they are queryable by multihash here even
// before their bytes arrive.
func (s *Service) classifyMediaTiers(ctx context.Context, cids []cid.Cid) (map[cid.Cid]int, error) {
	tiers := make(map[cid.Cid]int, len(cids))
	if len(cids) == 0 {
		return tiers, nil
	}

	// blobs are keyed by multihash; map it back to the full CID for the result.
	byHash := make(map[string]cid.Cid, len(cids))
	for _, c := range cids {
		byHash[string(c.Hash())] = c
	}

	conn, release, err := s.db.ReadConn(ctx)
	if err != nil {
		return nil, err
	}
	defer release()

	// SQLite caps bound parameters per statement (~999), so classify in chunks.
	const chunkSize = 800
	for start := 0; start < len(cids); start += chunkSize {
		end := min(start+chunkSize, len(cids))
		batch := cids[start:end]

		var q strings.Builder
		q.WriteString(mediaTierQueryHead)
		args := make([]any, len(batch))
		for i, c := range batch {
			if i > 0 {
				q.WriteByte(',')
			}
			q.WriteByte('?')
			args[i] = []byte(c.Hash())
		}
		q.WriteString(mediaTierQueryTail)

		if err := sqlitex.Exec(conn, q.String(), func(stmt *sqlite.Stmt) error {
			if c, ok := byHash[string(stmt.ColumnBytes(0))]; ok {
				tiers[c] = stmt.ColumnInt(1)
			}
			return nil
		}, args...); err != nil {
			return nil, err
		}
	}

	return tiers, nil
}

// computeAuthInfo resolves, for each space being synced, who hosts it and
// whether we can authenticate with that host.
//
// The two halves are deliberately independent. addrInfos — where a space lives —
// is resolved for every space regardless of what keys we hold, because it drives
// peer SELECTION: the host is the authoritative source for its own space whether
// or not we can authenticate with it, and public content needs no key at all.
// peerKeys — how to authenticate — is the part that needs keys, and it only
// unlocks private content on top.
//
// Keeping the key checks in front of the host resolution (as this used to) meant
// a node with no local keys resolved no hosts, so every scope fell back to a
// 20-peer random search forever. Measured: source="site" was 0 across 465 waves
// on a converged daemon.
func (s *Service) computeAuthInfo(ctx context.Context, eids map[string]entityScope) *authInfo {
	info := &authInfo{
		peerKeys:  make(map[peer.ID][]*core.KeyPair),
		addrInfos: make(map[peer.ID]peer.AddrInfo),
	}

	// Collect unique spaces from entities being synced.
	spaces := make(map[core.PrincipalUnsafeString]core.Principal)
	for eid := range eids {
		iri := blob.IRI(eid)
		space, _, err := iri.SpacePath()
		if err != nil {
			continue
		}
		spaces[space.UnsafeString()] = space
	}

	if len(spaces) == 0 {
		return info
	}

	// Where does each space live? No keys involved.
	var self peer.ID
	if s.host != nil {
		self = s.host.ID()
	}
	hosts := make(map[core.PrincipalUnsafeString]peer.ID, len(spaces))
	for key, space := range spaces {
		siteURL, err := s.index.GetSiteURL(ctx, space)
		if err != nil || siteURL == "" {
			// No siteURL known locally, skip.
			continue
		}

		addrInfo, err := s.index.ResolveSiteURL(ctx, siteURL)
		if err != nil {
			continue
		}

		// We are the site server for this space. Syncing with ourselves is a
		// no-op, and worse, counting it as an authority narrows the speculative
		// sample away — so a site daemon would stop syncing its own space and
		// never see anyone else's contributions to it.
		if addrInfo.ID == self {
			continue
		}

		info.addrInfos[addrInfo.ID] = addrInfo
		hosts[key] = addrInfo.ID
	}

	if len(hosts) == 0 {
		return info
	}

	// Which of those hosts can we authenticate with? This part needs keys, and
	// its absence must not cost us the hosts resolved above.
	if s.keyStore == nil {
		return info
	}

	keyPairs, err := s.keyStore.ListKeyPairs(ctx)
	if err != nil || len(keyPairs) == 0 {
		return info
	}

	localAccounts := make([]core.Principal, 0, len(keyPairs))
	for _, kp := range keyPairs {
		if kp.KeyPair == nil {
			continue
		}
		localAccounts = append(localAccounts, kp.Principal())
	}
	if len(localAccounts) == 0 {
		return info
	}

	spacesByAccount, err := s.index.GetSpacesByAccount(ctx, localAccounts)
	if err != nil {
		return info
	}

	for key, space := range spaces {
		host, ok := hosts[key]
		if !ok {
			continue
		}
		for _, kp := range keyPairs {
			if kp.KeyPair == nil {
				continue
			}
			for _, authSpace := range spacesByAccount[kp.Principal().UnsafeString()] {
				if authSpace.Equal(space) {
					// This key has access to the space. Add to peerKeys.
					info.peerKeys[host] = append(info.peerKeys[host], kp.KeyPair)
					break
				}
			}
		}
	}

	return info
}

// authenticateWithPeer authenticates with a remote peer using the given keypair.
func (s *Service) authenticateWithPeer(ctx context.Context, pinfo peer.AddrInfo, kp *core.KeyPair) error {
	client, err := s.p2pClient(ctx, pinfo.ID, pinfo.Addrs...)
	if err != nil {
		return err
	}

	localPeerID := s.host.ID()
	now := time.Now().Round(blob.ClockPrecision)

	// Create ephemeral capability for authentication.
	cpb, err := blob.NewEphemeralCapability(localPeerID, kp.Principal(), pinfo.ID, now, nil)
	if err != nil {
		return err
	}

	if err := blob.Sign(kp, cpb, &cpb.Sig); err != nil {
		return err
	}

	_, err = client.Authenticate(ctx, &p2p.AuthenticateRequest{
		Account:   []byte(kp.Principal()),
		Timestamp: now.UnixMilli(),
		Signature: cpb.Sig,
	})
	return err
}
