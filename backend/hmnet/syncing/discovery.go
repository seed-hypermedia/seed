// Package syncing provides functionality for P2P syncing and discovery of data.
package syncing

import (
	"context"
	"fmt"
	"seed/backend/blob"
	docspb "seed/backend/genproto/documents/v3alpha"
	"seed/backend/hmnet/netutil"
	"seed/backend/ipfs"
	"seed/backend/util/dqb"
	"seed/backend/util/sqlite"
	"seed/backend/util/sqlite/sqlitex"
	"seed/backend/util/syncperf"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"github.com/libp2p/go-libp2p/core/network"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/peerstore"
	"github.com/multiformats/go-multicodec"
	"go.uber.org/zap"
)

// DefaultDiscoveryTimeout is how long do we wait to discover a peer and sync with it.
const (
	DefaultDiscoveryTimeout = time.Second * 60 * 10 // 10 minutes
	DefaultSyncingTimeout   = 2 * DefaultDiscoveryTimeout / 3
	DefaultDHTTimeout       = 1 * DefaultDiscoveryTimeout / 3
)

// Progress is used to track the progress of the discovery process.
type Progress struct {
	PeersFound      atomic.Int32
	PeersSyncedOK   atomic.Int32
	PeersFailed     atomic.Int32
	BlobsDiscovered atomic.Int32
	BlobsDownloaded atomic.Int32
	BlobsFailed     atomic.Int32

	// BytesDownloaded is the wire size of the blobs this session pulled down.
	// Distinct from the daemon-wide persisted-bytes counter in syncperf: this
	// includes blobs that turn out to be duplicates of ones we already have,
	// because from the session's point of view they were still transferred.
	BytesDownloaded atomic.Int64

	// Diagnostic counters for attributing why a discovery is cut
	// before convergence. MaxReconciledWants is the largest single-peer reconciled
	// want-count seen this discovery — against a complete peer (the gateway) this
	// approximates the full set, so `MaxReconciledWants - BlobsDownloaded` is the
	// outstanding work at any moment. EmptyPeers/ReconciledPeers expose whether the
	// straggler quorum is being satisfied by content-less peers.
	MaxReconciledWants atomic.Int32
	EmptyPeers         atomic.Int32
	ReconciledPeers    atomic.Int32

	// resolved is the version the resource first resolved to locally during
	// this run. It is set as soon as the resource is readable, which is usually
	// long before the run ends: the run goes on to fetch comments and media and
	// to ask the remaining peers.
	resolved atomic.Pointer[blob.Version]
}

// Resolved returns the version the resource resolved to locally during this
// run, or an empty version if it has not resolved yet.
func (p *Progress) Resolved() blob.Version {
	if v := p.resolved.Load(); v != nil {
		return *v
	}

	return ""
}

func (p *Progress) setResolved(v blob.Version) {
	p.resolved.CompareAndSwap(nil, &v)
}

// recordReconcile folds one peer's reconciled want-count into the diagnostic
// tally. Safe for concurrent callers (one per peer goroutine).
func (p *Progress) recordReconcile(wants int) {
	p.ReconciledPeers.Add(1)
	if wants == 0 {
		p.EmptyPeers.Add(1)
	}
	w := int32(wants) //nolint:gosec
	for {
		cur := p.MaxReconciledWants.Load()
		if w <= cur || p.MaxReconciledWants.CompareAndSwap(cur, w) {
			return
		}
	}
}

// NewDiscoveryProgress creates a progress tracker with an initialized notification channel.
func NewDiscoveryProgress() *Progress {
	return &Progress{}
}

// DiscoverObject discovers an object in the network. If not found, then it returns an error
// If found, this function will store the object locally so that it can be gotten like any
// other local object. This function blocks until either success or fails to find providers.
//
// blobTypes is an optional allowlist of structural blob types to discover
// (e.g. ["Profile", "Ref", "Change"]). When nil/empty, all blob types are
// discovered (default). Filtering avoids pulling unrelated blobs (e.g.
// Capability/Comment/Contact) when the caller only needs a subset — useful
// for "render an avatar" use-cases. Authority and linked dependencies are
// included even when their types are not in the allowlist.
//
// recursive and depthOne are mutually exclusive: recursive walks the entire
// subtree below entityID, depthOne only its direct children.
func (s *Service) DiscoverObject(ctx context.Context, entityID blob.IRI, version blob.Version, recursive bool, depthOne bool, blobTypes []string) (blob.Version, error) {
	prog := NewDiscoveryProgress()
	return s.DiscoverObjectWithProgress(ctx, entityID, version, recursive, depthOne, blobTypes, prog)
}

// docStructureTypes is the blob-type allowlist for the root-first discovery
// phases: just the document itself (its version Refs and change history). It
// deliberately excludes Comment so the page text assembles fast without dragging
// in the thousands of comment blobs that share the dag-cbor structure tier; the
// doc's display media still arrives via the media link-walk, and comments come
// with the full recursive phase.
var docStructureTypes = []string{"Ref", "Change"}

// DiscoverObjectWithProgress is similar to DiscoverObject, but tracks the progress of the discovery process.
func (s *Service) DiscoverObjectWithProgress(ctx context.Context, entityID blob.IRI, version blob.Version, recursive bool, depthOne bool, blobTypes []string, prog *Progress) (resultVersion blob.Version, resultErr error) {
	if s.cfg.NoDiscovery {
		return "", fmt.Errorf("remote content discovery is disabled")
	}

	discoverStart := time.Now()
	// This is the single entry point for every sync session — scheduler tasks,
	// gRPC DiscoverEntity, and direct subscription calls all funnel here — so
	// it's the one place that has to mark the session in flight for throughput
	// accounting. Concurrent sessions are handled by the tracker: it unions
	// their intervals instead of summing them.
	sessionSite := ""
	if space, _, err := entityID.SpacePath(); err == nil {
		sessionSite = space.String()
	}
	endSession := syncperf.Default.SessionStart(sessionSite)
	outcome := "notfound"
	exhaustive := false
	defer func() {
		endSession()
		s.recordWaveYield(entityID, recursive, exhaustive, prog.BlobsDownloaded.Load())
		if resultErr != nil {
			outcome = "error"
		}
		dur := time.Since(discoverStart)
		MDiscoverTotalSeconds.WithLabelValues(outcome).Observe(dur.Seconds())
		s.log.Debug("DiscoverySessionDone",
			zap.String("iri", string(entityID)),
			zap.String("outcome", outcome),
			zap.Duration("took", dur),
			zap.Int32("blobsDownloaded", prog.BlobsDownloaded.Load()),
			zap.Int64("bytesDownloaded", prog.BytesDownloaded.Load()),
		)
	}()

	syncTimeout := s.cfg.DiscoveryTimeout
	if syncTimeout <= 0 {
		syncTimeout = DefaultSyncingTimeout
	}

	ctxLocalPeers, cancel := context.WithTimeout(ctx, syncTimeout)
	defer cancel()
	c, err := ipfs.NewCID(uint64(multicodec.Raw), uint64(multicodec.Identity), []byte(entityID))
	if err != nil {
		return "", fmt.Errorf("couldn't encode eid into CID: %w", err)
	}

	vstr := version.String()

	iri := string(entityID)
	if vstr != "" {
		iri += "?v=" + vstr
	}

	if version != "" && s.resources != nil {
		res, err := s.resources.GetResource(ctxLocalPeers, &docspb.GetResourceRequest{
			Iri: iri,
		})
		if err == nil && res.Version == vstr {
			s.log.Debug("It's your lucky day, the document was already in the db!. we avoided syncing with peers.")
			return blob.Version(res.Version), nil
		}
	}

	// Tell the caller the moment the resource becomes readable, not when the
	// run ends. The run only returns after every pass over every peer tier,
	// which for a user-triggered (exhaustive) wave includes dials to peers
	// that never answer. Measured on a desktop daemon: a document that was
	// already local, with nothing to download, reported its version after
	// 7.3 s. The scheduler serves prog.Resolved() while the run is in flight.
	//
	// A pinned version is reported the moment it is local: the caller named
	// what it wants. Without a version the caller wants the latest, which no
	// amount of waiting can prove in an open network; a peer that never answers
	// tells us nothing either way. So "latest" is reported once at least one
	// peer has fully reconciled with us. Tiers run in order, so that first peer
	// is the space's own server or a gateway whenever one is known, which is
	// where publishers push. Anything newer that a slower peer delivers later
	// is indexed by the same run and reaches readers as a normal update.
	//
	// Polling is a cheap local read. It stops on the first success, when the
	// function returns, or after 60 s.
	if s.resources != nil {
		pollerDone := make(chan struct{})
		defer close(pollerDone)
		go func() {
			const (
				every = 250 * time.Millisecond
				limit = 60 * time.Second
			)

			timer := time.NewTimer(0)
			defer timer.Stop()
			for {
				select {
				case <-pollerDone:
					return
				case <-ctx.Done():
					return
				case <-timer.C:
				}

				if version != "" || prog.PeersSyncedOK.Load() > 0 {
					res, gerr := s.resources.GetResource(ctx, &docspb.GetResourceRequest{Iri: iri})
					if gerr == nil && (version == "" || res.Version == vstr) {
						prog.setResolved(blob.Version(res.Version))
						s.log.Debug("DiscoveryResourceResolved",
							zap.String("iri", iri),
							zap.Duration("took", time.Since(discoverStart)),
						)

						return
					}
				}

				if time.Since(discoverStart) >= limit {
					return
				}

				timer.Reset(every)
			}
		}()
	}

	subsMap := make(subscriptionMap)
	allPeers := []peer.ID{} // TODO:(juligasa): Remove this when we have providers store
	seenPeers := make(map[peer.ID]struct{})
	addPeer := func(pid peer.ID) {
		if pid == "" {
			return
		}
		if _, ok := seenPeers[pid]; ok {
			return
		}
		seenPeers[pid] = struct{}{}
		allPeers = append(allPeers, pid)
	}
	// Auth info is computed before peer selection, not after, because whether we
	// know a host for this scope decides how wide the speculative sample needs
	// to be. Cheap: key list plus two indexed lookups per space.
	eidsMap := make(map[string]entityScope)
	eidsMap[string(entityID)] = entityScope{Recursive: recursive, DepthOne: depthOne}
	auth := s.computeAuthInfo(ctxLocalPeers, eidsMap)

	// Is this wave a liveness check ("has anyone published since?") or a real
	// search? Two independent signals, because either alone has a blind spot.
	//
	// The entity resolving locally is the direct evidence. But resolving means
	// "there is a document here", which is not the same as "we have this space's
	// content": an account that has only ever published a Profile and some
	// Capabilities has no Ref, so it never resolves, and gating on this alone
	// left every such space searching 20 peers every ~11s forever. That is most
	// of the long tail — measured at ~6 of the remaining speculative peers per
	// wave.
	//
	// So also: has this scope gone quiet? A scope whose last few waves fetched
	// nothing is settled whatever the index says about it. That signal cannot
	// lie the way the resolve check can, because it measures the thing we
	// actually care about.
	//
	// Both signals assume the peers a narrowed wave keeps advertise everything
	// that exists, which is why the exhaustive probe periodically (and on user
	// interest) overrides them — see shouldRunExhaustive.
	exhaustiveTrigger := s.shouldRunExhaustive(entityID, recursive, time.Now())
	exhaustive = exhaustiveTrigger != ""
	if exhaustive {
		// Tag the connected-phase context so syncWithManyPeers runs every peer
		// tier instead of stopping at a satisfied authority. The DHT phase
		// stays untagged: it is already the last resort and keeps draining.
		ctxLocalPeers = contextWithExhaustiveWave(ctxLocalPeers)
		MDiscoverExhaustiveWaves.WithLabelValues(exhaustiveTrigger).Inc()
	}
	haveLocally := false
	quiet := false
	if !exhaustive {
		// The quiet verdict is per scope shape: a one-shot or depth-one
		// discovery for the same IRI keeps its own counter and does not
		// inherit the subscription's narrowed peer set (or vice versa).
		quiet = s.scopeIsQuiet(entityID, recursive)
		haveLocally = quiet
		if !haveLocally && s.resources != nil {
			if _, gerr := s.resources.GetResource(ctxLocalPeers, &docspb.GetResourceRequest{
				Iri: string(entityID),
			}); gerr == nil {
				haveLocally = true
			}
		}
	}

	peerSelectStart := time.Now()
	// Sampling is a CEILING on the speculative fan-out, not a target.
	//
	// It used to be a floor: every connected peer supporting the protocol was
	// added uncapped, and the peers-table query only topped the list up to 30.
	// With connmgr holding hundreds of connections, one discovery fanned out to
	// hundreds of peers — times the worker pool, times four waves each. Measured
	// result: 77k dials produced 577 useful transfers, a 0.75% yield, with 57%
	// of dials failing outright.
	//
	// Capping the width alone did not fix the cost, because the fan-out ran on a
	// timer for every subscription regardless of whether anything had changed:
	// ~20 spaces × 20 peers ÷ the ~11s hot cadence is the ~36 dials/sec measured
	// in steady state, with an empty wantlist.
	//
	// The fix is width, NOT cadence. Checking every ~10s is the product promise —
	// a comment or an edit on something you have open has to show up in seconds,
	// so slowing the loop down is not on the table. What is negotiable is how
	// many peers each check asks.
	//
	// A random sample is a SEARCH, and a search is only worth paying for in
	// proportion to how lost we are:
	//
	//	content held           → 0. Pure liveness check: ask whoever is
	//	                       authoritative for this space and stop there. One
	//	                       RBSR round trip on an already-open stream.
	//	missing, host known    → 2. Ask the server, keep a little search in case
	//	                       its siteUrl is stale or it is down.
	//	missing, no host known → 20. We have no idea who has this.
	//
	// Holding the content is what removes the need to search, and that does not
	// depend on there being a site server. A space with no siteUrl — a plain
	// account, which is most of the long tail — still has an authority: the
	// gateways, which hold essentially everything and are already connected.
	//
	// Measured: gating this on the site server alone left the ~32% of waves with
	// no resolvable host on the full 20-peer search every ~11s forever, and that
	// was ~10 of the remaining 10.1 dials/sec on a completely idle daemon.
	//
	// But narrowing needs an authority to narrow TO. Dropping the sample without
	// one leaves an EMPTY peer set — a node that syncs with nobody, forever, and
	// silently. Production hides this: bootstrap means there are always gateways,
	// so "we hold the content" implies somebody can still answer. Two daemons
	// paired directly with no bootstrap and no site server have neither, and the
	// speculative sample is the only thing connecting them. Hence the peer
	// collection below runs FIRST, and the width is chosen from what actually
	// exists rather than from what we assume exists.
	//
	// The scope's own siteUrl servers and the gateways are added separately and
	// are never subject to this cap; it bounds only the speculative sample.
	livePeerSupportsProtocol := func(pid peer.ID) bool {
		if s.pc.checker == nil {
			return true
		}
		protos, err := s.host.Peerstore().GetProtocols(pid)
		if err != nil || len(protos) == 0 {
			return false
		}
		return s.pc.checker(ctxLocalPeers, pid, s.pc.version, protos...) == nil
	}
	// Live libp2p connections are the source of truth for immediate
	// discovery. The peers table is updated asynchronously by peerWriter after
	// Connect/Identify, so a caller can ForceConnect and then DiscoverEntity
	// before the row is committed. We still require already-known protocol
	// support before using a live peer: unsupported/unknown peers are skipped
	// here and can be retried by the hot-task scheduler once Identify catches
	// up or by the persisted peers-table path after the protocol hook stores
	// them.
	// Collect candidates rather than committing to them: connected peers are the
	// best-quality pool, but there can be hundreds, so they are sampled below
	// like everything else.
	//
	// Gateways are the exception and must never be sampled out. They hold
	// essentially everything, and on a cold start they are the ONLY peer that
	// can serve a space we have never seen — the siteUrl of such a space is
	// itself discovered from content we don't have yet, so the auth peer set is
	// empty exactly when we need it most. Sampling them away is what made a
	// fresh profile render nothing.
	//
	// PeriodicBootstrap protects them in the connection manager
	// (ipfs/bootstrap.go), so that tag identifies them without threading the
	// bootstrap config down here.
	//
	// Gateways are tested for protection BEFORE protocol support, and with a
	// weaker test. livePeerSupportsProtocol reads the peerstore, which is only
	// populated once Identify completes, so for the first moments of a
	// connection a gateway is indistinguishable from a peer that supports
	// nothing — and it gets dropped from both lists during exactly the cold
	// start where it is the only peer that can serve us. A protected peer is
	// therefore kept unless the peerstore positively says it is incompatible;
	// silence is not evidence.
	//
	// The weaker test still has to be a test, because the bootstrap list mixes
	// Seed gateways with the public IPFS DHT bootstrappers
	// (ipfs/bootstrap_peers.go). Those speak no Hypermedia protocol and can
	// never serve a blob, so force-dialing them every wave would be pure waste.
	knownIncompatible := func(pid peer.ID) bool {
		if s.pc.checker == nil {
			return false
		}
		protos, err := s.host.Peerstore().GetProtocols(pid)
		if err != nil || len(protos) == 0 {
			return false // Identify hasn't landed; withhold judgement.
		}
		return s.pc.checker(ctxLocalPeers, pid, s.pc.version, protos...) != nil
	}
	var connectedCandidates, gatewayPeers []peer.ID
	cm := s.host.ConnManager()
	for _, pid := range s.host.Network().Peers() {
		if cm != nil && cm.IsProtected(pid, ipfs.BootstrapSupportKey) {
			if !knownIncompatible(pid) {
				gatewayPeers = append(gatewayPeers, pid)
			}
			continue
		}
		if !livePeerSupportsProtocol(pid) {
			continue
		}
		connectedCandidates = append(connectedCandidates, pid)
	}

	// Now choose the width, knowing what is actually reachable.
	hasSite := len(auth.addrInfos) > 0
	maxSample := sampleWidth(haveLocally, hasSite, len(gatewayPeers) > 0)
	if exhaustive {
		// A probe is a search by definition: full width, and (because the
		// width is non-zero) the gateway drop below never fires, so the probe
		// asks site + gateways + the full sample.
		maxSample = maxSampledPeers
	}

	// Gateways drop out only when a site server can answer instead — it is
	// authoritative for its own space, so they are pure overhead on every 10s
	// check. Without one they ARE the authority and are the whole point of the
	// liveness check, and they always stay for the case they were added for:
	// content we do NOT have, the cold start that rendered blank.
	alwaysPeers := gatewayPeers
	if maxSample == 0 && hasSite {
		alwaysPeers = nil
	}
	MDiscoverPeersSource.WithLabelValues("site").Add(float64(len(auth.addrInfos)))
	MDiscoverPeersSource.WithLabelValues("gateway").Add(float64(len(alwaysPeers)))
	// Sample connected peers first: they need no dial and no address lookup.
	// Both pools are filtered by backoff and drawn at random, so a peer that
	// keeps failing rotates out instead of being re-picked every round.
	for _, pid := range samplePeers(alwaysPeers, connectedCandidates, maxSample, s.peerBackoff.Eligible) {
		addPeer(pid)
	}

	// Only reach into the peers table for the shortfall. A wave that wants no
	// sample (a liveness check on content we hold, the common case) or that
	// the live connections fill must not read it: the scan covers every known
	// peer, and running it on each wave was 18 full scans a second on a
	// desktop with 4,100 peers.
	beforeStored := len(allPeers)

	if need := maxSample - len(allPeers); need > 0 {
		var storedConnected, storedOther []peer.ID

		storedConnected, storedOther, err = loadStoredPeers(ctxLocalPeers, s.db, s.log, func(pid peer.ID) bool {
			return s.host.Network().Connectedness(pid) == network.Connected
		})
		if err != nil {
			MDiscoverPhaseSeconds.WithLabelValues("peer_select").Observe(time.Since(peerSelectStart).Seconds())
			return "", err
		}

		// Stored peers we are connected to come first. The live pass above
		// leaves out the ones whose protocols are not known yet.
		for _, pid := range samplePeers(nil, storedConnected, need, s.peerBackoff.Eligible) {
			addPeer(pid)
		}

		// Then fetch addresses for a random eligible subset of the rest (one
		// batched query, PK-indexed filter). The pids are sampled before
		// querying, so the IN list carries `need` placeholders instead of the
		// whole peers table.
		var picked []peer.ID

		if need := maxSample - len(allPeers); need > 0 {
			picked = samplePeers(nil, storedOther, need, s.peerBackoff.Eligible)
		}

		if len(picked) > 0 {
			args := make([]any, 0, len(picked))
			placeholders := make([]string, len(picked))
			for i, p := range picked {
				placeholders[i] = "?"
				args = append(args, p.String())
			}
			q := "SELECT addresses, pid FROM peers WHERE pid IN (" + strings.Join(placeholders, ",") + ");"
			if err = s.db.WithSave(ctxLocalPeers, func(conn *sqlite.Conn) error {
				return sqlitex.Exec(conn, q, func(stmt *sqlite.Stmt) error {
					addrsStr := stmt.ColumnText(0)
					pid := stmt.ColumnText(1)
					info, parseErr := netutil.AddrInfoFromStrings(strings.Split(addrsStr, ",")...)
					if parseErr != nil {
						s.log.Warn("Can't discover from peer since it has malformed addresses", zap.String("PID", pid), zap.Error(parseErr))
						return nil
					}
					s.host.Peerstore().AddAddrs(info.ID, info.Addrs, peerstore.TempAddrTTL)
					addPeer(info.ID)
					return nil
				}, args...)
			}); err != nil {
				MDiscoverPhaseSeconds.WithLabelValues("peer_select").Observe(time.Since(peerSelectStart).Seconds())
				return "", err
			}
		}
	}
	MDiscoverPeersSource.WithLabelValues("connected").Add(float64(max(0, beforeStored-len(alwaysPeers))))
	MDiscoverPeersSource.WithLabelValues("stored").Add(float64(len(allPeers) - beforeStored))
	MDiscoverPeersSampled.Observe(float64(len(allPeers)))
	MDiscoverPeersBenched.Set(float64(s.peerBackoff.Benched()))
	MDiscoverPhaseSeconds.WithLabelValues("peer_select").Observe(time.Since(peerSelectStart).Seconds())

	// syncConnected reconciles one scope against every connected + auth peer and
	// records the phase timing. Used for the root-first depthOne pass and the
	// full-scope pass below.
	syncConnected := func(ctx context.Context, phase string, scope entityScope, btypes []string) SyncResult {
		eids := map[string]entityScope{string(entityID): scope}
		peers := make(subscriptionMap, len(allPeers))
		for _, pid := range allPeers {
			// TODO(juligasa): look into the providers store who has each eid
			// instead of pasting all peers in all documents.
			peers[pid] = eids
		}
		// Include siteUrl peers into the set we sync.
		//
		// Keyed on addrInfos, not peerKeys: peerKeys only holds the servers we can
		// authenticate with, i.e. spaces we hold a key for. For everything we
		// merely follow, computeAuthInfo resolved the host and we then dropped it
		// — so for most subscriptions we never asked the one peer that certainly
		// has the content, and left 20 random peers to find it instead. A key is
		// needed to read PRIVATE content; public content needs none, and
		// syncWithPeer already authenticates only where peerKeys has an entry.
		for pid, info := range auth.addrInfos {
			if _, ok := peers[pid]; ok {
				continue
			}
			// ResolveSiteURL gives us addresses libp2p may not have yet — this is
			// often a peer we've never dialed.
			if len(info.Addrs) > 0 {
				s.host.Peerstore().AddAddrs(pid, info.Addrs, peerstore.TempAddrTTL)
			}
			peers[pid] = eids
		}
		start := time.Now()
		// The root-directory pass only needs to make the page renderable before
		// handing off to connected_sync (which fetches the full recursive closure),
		// so it drops stragglers at the grace instead of keep-draining a backlog the
		// next phase will fetch anyway.
		quickDrain := phase == "root_directory_sync"
		res := s.syncWithManyPeers(ctx, peers, prog, auth, btypes, quickDrain)
		MDiscoverPhaseSeconds.WithLabelValues(phase).Observe(time.Since(start).Seconds())
		return res
	}

	// auth.addrInfos counts too: a site server we've never dialed is still a peer
	// worth syncing with, and it is the best one. Gating on allPeers alone would
	// skip straight to the DHT for a space whose host we already know.
	if len(allPeers) != 0 || len(auth.addrInfos) != 0 {
		s.log.Debug("Discovering via already-connected peers first")

		// Root-first directory pass: for a recursive discovery, first sync the
		// documents of the subtree (docStructureTypes leaves out the comment.1
		// index) with no bulk media (StructureOnly). Children have no range of
		// their own, so the subtree's doc.1 range stands in for them. The home
		// AND its directory of cards (the actual home view) assemble first,
		// while comments and GiBs of media stream in behind them. Excluding
		// comments matters: a busy home page carries 2k+ of them, which would
		// otherwise bury the directory's writes.
		//
		// We deliberately do NOT run a separate non-recursive pass before this:
		// depthOne is a superset of the home, so a serial non-recursive phase only
		// delayed the directory (the view the user is waiting for) by its own
		// completion wait without making the page appear any sooner.
		//
		// Skipped when the caller already narrowed blobTypes (e.g. an avatar
		// fetch); that path goes straight to its single scoped sync below.
		//
		// Also skipped once the scope has gone quiet — its last waves fetched
		// nothing, so there is no directory left to assemble. Structure-first
		// ordering only buys anything while the view is still catching up; on
		// a converged scope the directory pass reconciles a subset of what the
		// full pass reconciles again a moment later, and each pass is its own
		// dial, auth resolve and round of Summarize calls against every peer.
		// That doubled the steady-state cost of every subscription wave for
		// nothing. Deliberately gated on quiet, not on the resource resolving
		// locally: a home fetched on its own still needs its children fast when
		// the subscription arrives. Exhaustive waves are never quiet, so they
		// still run both passes.
		if len(blobTypes) == 0 && recursive && !quiet {
			dirScope := entityScope{DepthOne: true, StructureOnly: true}
			syncConnected(ctxLocalPeers, "root_directory_sync", dirScope, docStructureTypes)
		}

		// Full requested scope (all types: comments, comment counts, all media, bulk).
		res := syncConnected(ctxLocalPeers, "connected_sync", entityScope{Recursive: recursive, DepthOne: depthOne}, blobTypes)
		if res.NumSyncOK > 0 && s.resources != nil {
			doc, err := s.resources.GetResource(ctxLocalPeers, &docspb.GetResourceRequest{
				Iri: iri,
			})
			if err == nil && (version == "" || doc.Version == vstr) {
				s.log.Debug("Discovered content via an already-connected peer, we avoided hitting the DHT!")
				outcome = "connected"
				return blob.Version(doc.Version), nil
			}
		}
	}

	if s.bitswap == nil {
		return "", nil
	}

	s.log.Debug("None of the connected peers have the document, hitting the DHT :(")
	// Arbitrary number of maximum providers
	maxProviders := 15

	// If we are looking for a specific version, we don't need to limit the number of providers,
	// because we will short-circuit as soon as we found the desired version.
	if version != "" {
		maxProviders = 0
	}
	ctxDHT, cancelDHTCtx := context.WithTimeout(ctx, DefaultDHTTimeout)
	defer cancelDHTCtx()
	dhtDiscoverStart := time.Now()
	peers := s.bitswap.FindProvidersAsync(ctxDHT, c, maxProviders)
	if len(peers) == 0 {
		MDiscoverPhaseSeconds.WithLabelValues("dht_discover").Observe(time.Since(dhtDiscoverStart).Seconds())
		return "", nil
	}

	eidsMap = make(map[string]entityScope)
	eidsMap[string(entityID)] = entityScope{Recursive: recursive, DepthOne: depthOne}
	subsMap = make(subscriptionMap)
	for p := range peers {
		p := p
		// TODO(juligasa): look into the providers store who has each eid
		// instead of pasting all peers in all documents.
		subsMap[p.ID] = eidsMap
	}
	MDiscoverPhaseSeconds.WithLabelValues("dht_discover").Observe(time.Since(dhtDiscoverStart).Seconds())

	dhtSyncStart := time.Now()
	// DHT sync is the last-resort bulk phase (no follow-up), so it keeps draining.
	res := s.syncWithManyPeers(ctxDHT, subsMap, prog, auth, blobTypes, false)
	MDiscoverPhaseSeconds.WithLabelValues("dht_sync").Observe(time.Since(dhtSyncStart).Seconds())
	if res.NumSyncOK > 0 && s.resources != nil {
		doc, err := s.resources.GetResource(ctxDHT, &docspb.GetResourceRequest{
			Iri: iri,
		})
		if err == nil && (version == "" || doc.Version == vstr) {
			s.log.Debug("Discovered content via DHT")
			outcome = "dht"
			return blob.Version(doc.Version), nil
		}
	}
	return "", fmt.Errorf("found some DHT providers but could not get document from them %s", c.String())
}

// DiscoveryKey is used to identify resources to discover.
type DiscoveryKey struct {
	// IRI is the identifier of the resource.
	IRI blob.IRI

	// Version is the specific version of the resource to discover.
	Version blob.Version

	// Recursive indicates whether to discover the entire subtree below the IRI.
	// Mutually exclusive with DepthOne.
	Recursive bool

	// DepthOne indicates whether to discover only the direct children of the IRI
	// (one level deep, no further descent). Mutually exclusive with Recursive.
	DepthOne bool

	// BlobTypes is a sorted, comma-joined allowlist of structural blob types
	// to include during discovery (e.g. "Change,Profile,Ref"). Empty means
	// no filter — all blob types are discovered (default behavior).
	// Stored as a string (not a slice) so DiscoveryKey remains hashable for use as a map key.
	// Use [BlobTypesString] to construct it from a slice.
	BlobTypes string
}

// BlobTypesString canonicalizes a list of blob-type names for storage in
// [DiscoveryKey.BlobTypes]: it deduplicates, sorts, and comma-joins them.
// Returns the empty string for a nil or empty slice (i.e. "no filter").
func BlobTypesString(types []string) string {
	if len(types) == 0 {
		return ""
	}
	seen := make(map[string]struct{}, len(types))
	out := make([]string, 0, len(types))
	for _, t := range types {
		if t == "" {
			continue
		}
		if _, ok := seen[t]; ok {
			continue
		}
		seen[t] = struct{}{}
		out = append(out, t)
	}
	if len(out) == 0 {
		return ""
	}
	sort.Strings(out)
	return strings.Join(out, ",")
}

// loadStoredPeers reads every peer in the peers table and splits them by
// whether isConnected says we hold a connection to them. It walks the whole
// table, so callers must only use it when they need peers the live
// connections could not supply.
func loadStoredPeers(ctx context.Context, db *sqlitex.Pool, log *zap.Logger, isConnected func(peer.ID) bool) (connected, other []peer.ID, err error) {
	err = db.WithSave(ctx, func(conn *sqlite.Conn) error {
		return sqlitex.Exec(conn, qListPeerIDs(), func(stmt *sqlite.Stmt) error {
			pid := stmt.ColumnText(0)

			peerID, decodeErr := peer.Decode(pid)
			if decodeErr != nil {
				log.Warn("Malformed peer ID in peers table", zap.String("PID", pid), zap.Error(decodeErr))
				return nil
			}

			if isConnected(peerID) {
				connected = append(connected, peerID)
			} else {
				other = append(other, peerID)
			}

			return nil
		})
	})

	return connected, other, err
}

// qListPeerIDs returns every known peer's PID. Stays on the unique pid
// auto-index (SCAN peers USING COVERING INDEX sqlite_autoindex_peers_1) —
// confirmed via EXPLAIN — so it never touches the main rowid btree or the
// addresses overflow pages.
var qListPeerIDs = dqb.Str(`
	SELECT pid FROM peers;
`)
