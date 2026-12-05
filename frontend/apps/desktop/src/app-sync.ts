/**
 * Sync Service - runs in the Electron main process
 *
 * Handles:
 * 1. Discovery: Syncing data from the P2P network for subscribed resources
 * 2. Activity Polling: Watching the activity feed for changes and invalidating React Query caches
 *
 * This runs once per app (not per window), and broadcasts invalidations to all windows.
 */

import {grpcClient} from '@/grpc-client'
import {
  AggregatedDiscoveryState,
  DiscoveryProgress,
  DiscoveryState,
  HMResource,
  UnpackedHypermediaId,
} from '@seed-hypermedia/client/hm-types'
import {createActivityCursor, extractResource} from '@shm/shared/activity-changes'
import {resourceChangeQueryKeys} from '@shm/shared/change-signal'
import type {Event} from '@shm/shared/client/.generated/activity/v1alpha/activity_pb'
import {DISCOVERY_DEBOUNCE_MS} from '@shm/shared/constants'
import {DiscoveryScope, discoveryUrl} from '@shm/shared/discovery'
import {getErrorMessage, HMRedirectError, HMResourceTombstoneError} from '@shm/shared/models/entity'
import {queryKeys} from '@shm/shared/models/query-keys'
import {MAX_REDIRECT_HOPS} from '@shm/shared/redirects'
import {createResourceFetcher} from '@shm/shared/resource-loader'
import {tryUntilSuccess} from '@shm/shared/try-until-success'
import {getParentPaths} from '@shm/shared/utils/breadcrumbs'
import {hmId, unpackHmId} from '@shm/shared/utils/entity-id-url'
import {StateStream, writeableStateStream} from '@shm/shared/utils/stream'
import {observable} from '@trpc/server/observable'
import z from 'zod'
import {readAccountActivityOrder} from './app-account-activity'
import {isAnyWindowFocused, onAppFocusChange} from './app-focus'
import {appInvalidateQueries, getInvalidationTargetWindowCount} from './app-invalidation'
import {t} from './app-trpc'

// ============ Profile instrumentation ============

const PROFILE_ENABLED = process.env.SEED_SYNC_PROFILE === '1'
const INVALIDATION_LOG_ENABLED = PROFILE_ENABLED || process.env.SEED_INVALIDATION_LOG === '1'
const PROFILE_FRAME_THRESHOLD_MS = 16

function profileLog(msg: string) {
  if (PROFILE_ENABLED) console.log(`[SyncProfile] ${msg}`)
}

function timeSync<T>(label: string, fn: () => T): T {
  if (!PROFILE_ENABLED) return fn()
  const start = performance.now()
  try {
    return fn()
  } finally {
    const dur = performance.now() - start
    if (dur >= PROFILE_FRAME_THRESHOLD_MS) {
      console.log(`[SyncProfile] ${label} took ${dur.toFixed(2)}ms`)
    }
  }
}

async function timeAsync<T>(label: string, fn: () => Promise<T>): Promise<T> {
  if (!PROFILE_ENABLED) return fn()
  const start = performance.now()
  try {
    return await fn()
  } finally {
    const dur = performance.now() - start
    if (dur >= PROFILE_FRAME_THRESHOLD_MS) {
      console.log(`[SyncProfile] ${label} took ${dur.toFixed(2)}ms`)
    }
  }
}

/**
 * Discovery diagnostics. Always logs key transitions/errors with a `[discovery]` prefix so an operator can
 * trace why a clicked hm:// resource does or doesn't resolve. These run in the desktop MAIN process, so the
 * output appears in the terminal running the app (e.g. `./dev run-desktop`), not the renderer DevTools console.
 * Set SEED_DEBUG_DISCOVERY=1 to also log every per-poll discoverEntity response (verbose).
 */
const DISCOVERY_VERBOSE = process.env.SEED_DEBUG_DISCOVERY === '1' || process.env.SEED_DEBUG_DISCOVERY === 'true'
// Generic per-resource discovery logging is OFF unless SEED_DEBUG_DISCOVERY is set — it fires for every
// subscribed resource on every poll and is far too noisy for normal use. Agent-referenced discovery has its
// own always-on `[agents-discovery]` log (see models/agents.ts).
function discoveryLog(message: string, fields?: Record<string, unknown>): void {
  if (!DISCOVERY_VERBOSE) return
  console.info(`[discovery] ${message}`, fields ?? {})
}
function discoveryWarn(message: string, fields?: Record<string, unknown>): void {
  if (!DISCOVERY_VERBOSE) return
  console.warn(`[discovery] ${message}`, fields ?? {})
}

// Polling intervals (base values, multiplied by getPollingMultiplier())
const DISCOVERY_POLL_INTERVAL_MS = 8_000
const ACTIVITY_POLL_INTERVAL_MS = 1_000
const DELETED_POLL_INTERVAL_MS = 60_000 // Slower polling for deleted/redirected resources

// Ceiling for the discovery poll delay after the background multiplier. Each
// poll re-touches the daemon's hot discovery task for the viewed resource, and
// the daemon drops that task when no touch arrives within its 40s heartbeat
// TTL. The base cadence tracks the daemon's ~10s hot re-sync cooldown; the
// ceiling keeps the task alive while no window is focused — reading the same
// document in a browser next to an unfocused app must not degrade fresh
// content (e.g. new comments) to background-subscription latency.
const DISCOVERY_POLL_MAX_MS = 30_000

/** Returns 1 when app is focused, 10 when backgrounded. */
function getPollingMultiplier(): number {
  return isAnyWindowFocused() ? 1 : 10
}

/** Apply adaptive multiplier to a base interval. */
function getAdaptiveInterval(baseMs: number): number {
  return baseMs * getPollingMultiplier()
}

/** Adaptive discovery poll delay, capped so the daemon-side hot task never lapses between polls. */
function getDiscoveryPollInterval(): number {
  return Math.min(getAdaptiveInterval(DISCOVERY_POLL_INTERVAL_MS), DISCOVERY_POLL_MAX_MS)
}

// Debounce window for batching invalidations
const INVALIDATION_DEBOUNCE_MS = 100

// The least time between two refreshes of the account list. A sync delivers Refs and Comments for
// minutes on end, and each refresh lists every account the node knows.
const ACCOUNT_LIST_REFRESH_MIN_MS = 5_000

// Max entries for lastKnownVersions to prevent unbounded memory growth
const MAX_KNOWN_VERSIONS = 500

export type ResourceSubscription = {
  id: UnpackedHypermediaId
  recursive?: boolean
  scope?: DiscoveryScope
}

type SubscriptionState = {
  unsubscribe: () => void
  discoveryTimer: ReturnType<typeof setTimeout> | null
  isCovered: boolean
}

type SyncState = {
  // Activity polling state
  isPolling: boolean
  pendingInvalidations: Set<string>
  debounceTimer: ReturnType<typeof setTimeout> | null
  activityPollTimer: ReturnType<typeof setTimeout> | null

  // Resource subscriptions
  subscriptions: Map<string, SubscriptionState>
  subscriptionCounts: Map<string, number>
  recursiveSubscriptions: Set<string>

  // Discovery state streams
  discoveryStreams: Map<
    string,
    {
      write: (state: DiscoveryState | null) => void
      stream: StateStream<DiscoveryState | null>
    }
  >

  // Track last known versions to avoid unnecessary invalidations
  lastKnownVersions: Map<string, string>

  // Redirect targets of subscribed resources: target id -> (subscription key -> subscribed id).
  // A subscribed address that redirects shows its target's content, so a change to the target
  // makes the queries of the subscribed address stale.
  redirectSources: Map<string, Map<string, string>>
  // Where each redirecting subscription last ended up, to notice when that changes.
  redirectOutcomes: Map<string, string>
}

const state: SyncState = {
  isPolling: false,
  pendingInvalidations: new Set(),
  debounceTimer: null,
  activityPollTimer: null,
  subscriptions: new Map(),
  subscriptionCounts: new Map(),
  recursiveSubscriptions: new Set(),
  discoveryStreams: new Map(),
  lastKnownVersions: new Map(),
  redirectSources: new Map(),
  redirectOutcomes: new Map(),
}

// Aggregated discovery state
const [writeAggregatedDiscovery, aggregatedDiscoveryStream] = writeableStateStream<AggregatedDiscoveryState>({
  activeCount: 0,
  tombstoneCount: 0,
  notFoundCount: 0,
  blobsDiscovered: 0,
  blobsDownloaded: 0,
  blobsFailed: 0,
})

// Resource fetcher for checking tombstone/redirect status
const fetchResource = createResourceFetcher(grpcClient)

function resourceStatus(resource: HMResource): 'ok' | 'tombstone' | 'redirect' | 'not-found' {
  if (resource.type === 'tombstone') return 'tombstone'
  if (resource.type === 'redirect') return 'redirect'
  if (resource.type === 'not-found') return 'not-found'
  return 'ok'
}

// ============ Redirect Targets ============

/** Records the addresses a redirecting subscription leads to, replacing what it led to before. */
function setRedirectTargets(subscriptionKey: string, sourceId: string, targetIds: string[]) {
  clearRedirectTargets(subscriptionKey)
  for (const targetId of targetIds) {
    let sources = state.redirectSources.get(targetId)
    if (!sources) {
      sources = new Map()
      state.redirectSources.set(targetId, sources)
    }
    sources.set(subscriptionKey, sourceId)
  }
}

function clearRedirectTargets(subscriptionKey: string) {
  state.redirectSources.forEach((sources, targetId) => {
    sources.delete(subscriptionKey)
    if (sources.size === 0) state.redirectSources.delete(targetId)
  })
}

// ============ Discovery State Streams ============

function getOrCreateDiscoveryStream(entityId: string) {
  if (!state.discoveryStreams.has(entityId)) {
    const [write, stream] = writeableStateStream<DiscoveryState | null>(null)
    state.discoveryStreams.set(entityId, {write, stream})
  }
  return state.discoveryStreams.get(entityId)!
}

export function getDiscoveryStream(entityId: string): StateStream<DiscoveryState | null> {
  return getOrCreateDiscoveryStream(entityId).stream
}

export function getAggregatedDiscoveryStream(): StateStream<AggregatedDiscoveryState> {
  return aggregatedDiscoveryStream
}

function updateAggregatedDiscoveryState() {
  let activeCount = 0
  let tombstoneCount = 0
  let notFoundCount = 0
  let blobsDiscovered = 0
  let blobsDownloaded = 0
  let blobsFailed = 0

  state.discoveryStreams.forEach(({stream}) => {
    const discoveryState = stream.get()
    if (discoveryState?.isTombstone) {
      tombstoneCount++
    } else if (discoveryState?.isNotFound) {
      notFoundCount++
    } else if (discoveryState?.isDiscovering) {
      activeCount++
      if (discoveryState.progress) {
        blobsDiscovered += discoveryState.progress.blobsDiscovered
        blobsDownloaded += discoveryState.progress.blobsDownloaded
        blobsFailed += discoveryState.progress.blobsFailed
      }
    }
  })

  writeAggregatedDiscovery({
    activeCount,
    tombstoneCount,
    notFoundCount,
    blobsDiscovered,
    blobsDownloaded,
    blobsFailed,
  })
}

// ============ Invalidation ============

function invalidateResource(resource: string) {
  // Broadcast invalidations to all windows
  resourceChangeQueryKeys(resource).forEach((queryKey) => appInvalidateQueries(queryKey))
}

function flushInvalidations() {
  state.debounceTimer = null
  const resources = Array.from(state.pendingInvalidations)
  if (PROFILE_ENABLED) {
    profileLog(
      `flushInvalidations: pending=${resources.length} subs=${
        state.subscriptions.size
      } windows=${getInvalidationTargetWindowCount()}`,
    )
  }
  timeSync('flushInvalidations', () => {
    for (let i = 0; i < resources.length; i++) {
      invalidateResource(resources[i]!)
    }
  })
  state.pendingInvalidations.clear()
}

function scheduleInvalidation(resource: string) {
  state.pendingInvalidations.add(resource)

  if (!state.debounceTimer) {
    state.debounceTimer = setTimeout(flushInvalidations, INVALIDATION_DEBOUNCE_MS)
  }
}

// ============ Account List ============

let accountListTimer: ReturnType<typeof setTimeout> | null = null
let accountListPending = false

/**
 * Tells every window that the account list and its activity order changed. The first change
 * after a quiet stretch goes out at once; changes during a burst are merged into one refresh when
 * the interval ends, so the last change is never left unreported.
 */
function invalidateAccountList() {
  if (accountListTimer) {
    accountListPending = true
    return
  }
  appInvalidateQueries([queryKeys.LIST_ACCOUNTS])
  accountListTimer = setTimeout(() => {
    accountListTimer = null
    if (!accountListPending) return
    accountListPending = false
    invalidateAccountList()
  }, ACCOUNT_LIST_REFRESH_MIN_MS)
}

// ============ Activity Feed Polling ============

// Re-exported for testing.
export {extractResource}

function isResourceSubscribed(resource: string): boolean {
  const id = unpackHmId(resource)
  if (!id) return false

  const exactKey = id.id
  const recursiveKey = `${id.id}/*`

  if (state.subscriptionCounts.has(exactKey)) return true
  if (state.subscriptionCounts.has(recursiveKey)) return true

  // Check if covered by parent recursive subscription
  const subs = Array.from(state.recursiveSubscriptions)
  for (let i = 0; i < subs.length; i++) {
    const sub = subs[i]!
    const prefix = sub.slice(0, -2) // Remove /*
    if (resource === prefix || resource.startsWith(prefix + '/')) {
      return true
    }
  }
  return false
}

/** Above this many changed profiles in one batch, every cached account is invalidated at once. */
export const MAX_TARGETED_PROFILE_INVALIDATIONS = 20

/**
 * The accounts whose profile changed in these events. Exported for testing.
 *
 * A Profile blob's resource is the account it describes. That is not always its signer: a
 * delegated key can sign the profile of the account it acts for.
 */
export function getProfileTargetUids(events: Event[]): string[] {
  const uids = new Set<string>()
  for (const event of events) {
    if (event.data.case !== 'newBlob') continue
    if (event.data.value.blobType?.toLowerCase() !== 'profile') continue
    const id = unpackHmId(event.data.value.resource?.split('?')[0] || '')
    if (id) uids.add(id.uid)
  }
  return Array.from(uids)
}

/**
 * Returns the unconditional query key invalidations that should fire for a given event,
 * regardless of subscription status. Exported for testing.
 */
export function getUnconditionalInvalidations(event: Event): Array<string[]> {
  const invalidations: Array<string[]> = []
  if (event.data.case !== 'newBlob') return invalidations

  const blobType = event.data.value.blobType?.toLowerCase()
  const resource = event.data.value.resource

  // A profile event refreshes the account it describes. Each window also refreshes that account's
  // cached aliases when it receives the key (see `invalidateQueriesIn`). The lists below still embed
  // account names and avatars of their own, so they are refreshed whole.
  if (blobType === 'profile') {
    getProfileTargetUids([event]).forEach((uid) => invalidations.push([queryKeys.ACCOUNT, uid]))
    invalidations.push([queryKeys.LIST_ACCOUNTS])
    invalidations.push([queryKeys.DOCUMENT_COLLABORATORS])
    invalidations.push([queryKeys.SEARCH])
    invalidations.push([queryKeys.ACTIVITY_FEED])
    invalidations.push([queryKeys.FEED])
    invalidations.push([queryKeys.LIST_ROOT_DOCUMENTS])
    invalidations.push([queryKeys.ROOT_DOCUMENTS])
  }

  if (blobType === 'capability' && resource) {
    const id = unpackHmId(resource.split('?')[0] || '')
    if (id) {
      invalidations.push([queryKeys.CAPABILITIES, id.uid])
      invalidations.push([queryKeys.DOCUMENT_COLLABORATORS, id.uid])
    }
  }

  return invalidations
}

/** Processes activity events and fires invalidations. Exported for testing. */
export function processEvents(events: Event[]) {
  return timeSync(`processEvents(${events.length})`, () => processEventsInner(events))
}

function processEventsInner(events: Event[]) {
  // ── First pass: collect event data for batched invalidation ──
  const seenBlobTypes = new Set<string>()
  const commentTargetIRIs: string[] = []
  const commentTargetIds = new Set<string>()
  const commentAuthorRootIds = new Set<string>()
  const capabilityData: {id: UnpackedHypermediaId; extraAttrs: string}[] = []
  const contactData: {author: string; extraAttrs: string}[] = []
  const refIds: UnpackedHypermediaId[] = []
  // Tombstone Refs (deletes and moves) invalidate the search cache. Regular Refs do
  // not — they arrive continuously during sync and hybrid search is expensive.
  let hasTombstoneRef = false

  for (const event of events) {
    if (event.data.case !== 'newBlob') continue

    const resource = extractResource(event)
    if (resource && isResourceSubscribed(resource)) {
      scheduleInvalidation(resource)
    }
    // A subscribed address that redirects here shows this content under its own id.
    if (resource) {
      state.redirectSources.get(resource)?.forEach((sourceId) => scheduleInvalidation(sourceId))
    }

    const blobType = event.data.value.blobType?.toLowerCase()
    if (blobType) seenBlobTypes.add(blobType)

    if (blobType === 'comment') {
      const author = event.data.value.author
      if (author) commentAuthorRootIds.add(hmId(author).id)
      try {
        const attrs = JSON.parse(event.data.value.extraAttrs) as {target?: string}
        if (attrs.target) {
          commentTargetIRIs.push(attrs.target)
          const targetId = unpackHmId(attrs.target.split('?')[0] || '')
          if (targetId) commentTargetIds.add(targetId.id)
        }
      } catch {
        // extraAttrs missing or unparseable
      }
    }

    if (blobType === 'capability') {
      const res = event.data.value.resource
      if (res) {
        const id = unpackHmId(res.split('?')[0] || '')
        if (id) capabilityData.push({id, extraAttrs: event.data.value.extraAttrs})
      }
    }

    if (blobType === 'ref' && resource) {
      const id = unpackHmId(resource)
      if (id) refIds.push(id)
      if (!hasTombstoneRef) {
        try {
          const attrs = JSON.parse(event.data.value.extraAttrs) as {tombstone?: boolean}
          if (attrs.tombstone === true) hasTombstoneRef = true
        } catch {
          // extraAttrs missing or unparseable
        }
      }
    }

    if (blobType === 'contact') {
      const author = event.data.value.author
      if (author) contactData.push({author, extraAttrs: event.data.value.extraAttrs})
    }
  }

  if (INVALIDATION_LOG_ENABLED && events.length > 0) {
    const typeCounts = Array.from(seenBlobTypes).map((blobType) => [
      blobType,
      events.filter((event) => event.data.case === 'newBlob' && event.data.value.blobType?.toLowerCase() === blobType)
        .length,
    ])
    console.log(
      `[SyncInvalidation] processEvents events=${events.length} types=${JSON.stringify(
        Object.fromEntries(typeCounts),
      )} subscribedPending=${state.pendingInvalidations.size} commentTargets=${commentTargetIRIs.length}`,
    )
  }

  // ── Second pass: batched invalidations by event type ──

  // Profile changes: refresh only the accounts whose profile changed. An alias (A→B) caches B's
  // profile under [ACCOUNT, A]; each window finds those entries in its own cache when it receives
  // [ACCOUNT, B] (see `invalidateQueriesIn`), so no blanket [ACCOUNT] invalidation is needed.
  // The surfaces below embed account names and avatars in their own data and are refreshed whole.
  if (seenBlobTypes.has('profile')) {
    // A large sync batch can carry thousands of profiles. Past a handful, one blanket invalidation
    // is cheaper than a message and a cache scan per account in every window.
    const profileUids = getProfileTargetUids(events)
    if (profileUids.length > MAX_TARGETED_PROFILE_INVALIDATIONS) appInvalidateQueries([queryKeys.ACCOUNT])
    else profileUids.forEach((uid) => appInvalidateQueries([queryKeys.ACCOUNT, uid]))
    appInvalidateQueries([queryKeys.LIST_ACCOUNTS])
    appInvalidateQueries([queryKeys.DOCUMENT_COLLABORATORS])
    appInvalidateQueries([queryKeys.SEARCH])
    appInvalidateQueries([queryKeys.ACTIVITY_FEED])
    appInvalidateQueries([queryKeys.FEED])
    appInvalidateQueries([queryKeys.LIST_ROOT_DOCUMENTS])
    appInvalidateQueries([queryKeys.ROOT_DOCUMENTS])
  }

  // Comment changes: keep object-shaped comment view keys broad, but target
  // string-keyed comment indexes when the activity event carries enough data.
  if (seenBlobTypes.has('comment')) {
    appInvalidateQueries([queryKeys.QUERY_BLOCK])
    appInvalidateQueries([queryKeys.DOCUMENT_COMMENTS])
    appInvalidateQueries([queryKeys.DOCUMENT_DISCUSSION])
    appInvalidateQueries([queryKeys.BLOCK_DISCUSSIONS])
    // Reply counts are what the discussions list shows per thread; without
    // this, "Reply (N)" stays stale until remount when a comment syncs in.
    appInvalidateQueries([queryKeys.COMMENT_REPLY_COUNT])
    if (commentTargetIds.size > 0) {
      commentTargetIds.forEach((id) => appInvalidateQueries([queryKeys.COMMENTS, id]))
    } else {
      appInvalidateQueries([queryKeys.COMMENTS])
    }
    if (commentAuthorRootIds.size > 0) {
      commentAuthorRootIds.forEach((id) => appInvalidateQueries([queryKeys.AUTHORED_COMMENTS, id]))
    } else {
      appInvalidateQueries([queryKeys.AUTHORED_COMMENTS])
    }
    appInvalidateQueries([queryKeys.COMMENT_VERSIONS])

    // Targeted DOCUMENT_INTERACTION_SUMMARY invalidation using `target` from extraAttrs.
    commentTargetIds.forEach((id) => {
      appInvalidateQueries([queryKeys.DOCUMENT_INTERACTION_SUMMARY, id])
    })
  }

  // Capability changes: invalidate target + ancestor capabilities/collaborators
  if (seenBlobTypes.has('capability')) {
    for (const {id, extraAttrs} of capabilityData) {
      appInvalidateQueries([queryKeys.CAPABILITIES, id.uid, ...(id.path || [])])
      appInvalidateQueries([queryKeys.DOCUMENT_COLLABORATORS, id.uid, ...(id.path || [])])
      getParentPaths(id.path).forEach((parentPath) => {
        appInvalidateQueries([queryKeys.CAPABILITIES, id.uid, ...parentPath])
        appInvalidateQueries([queryKeys.DOCUMENT_COLLABORATORS, id.uid, ...parentPath])
      })
      appInvalidateQueries([queryKeys.CAPABILITIES, id.uid])
      appInvalidateQueries([queryKeys.DOCUMENT_COLLABORATORS, id.uid])

      if (extraAttrs) {
        try {
          const attrs = JSON.parse(extraAttrs) as {del?: string}
          if (attrs.del) {
            appInvalidateQueries([queryKeys.ACCOUNT_CAPABILITIES, attrs.del])
          }
        } catch {
          // Ignore JSON parse errors
        }
      }
    }
  }

  // Contact changes: invalidate contact caches + search/library (contacts carry
  // display-name aliases shown in mention pickers and library author columns) +
  // async subject lookup. Feed is already invalidated via `feedTypes` below.
  // Also blanket-invalidate collaborator lists because site membership is derived from contacts.
  //
  // Blanket [CONTACTS_SUBJECT] covers site members (useSiteMembers reads
  // useContactListOfSubject(siteUid)) and follower lists (useContactListOfSubject(accountUid))
  // without depending on the async getContact below — extraAttrs carries the subject as
  // an internal pubkey row ID, not a usable uid, so we can't target sync.
  if (seenBlobTypes.has('contact')) {
    appInvalidateQueries([queryKeys.DOCUMENT_COLLABORATORS])
    appInvalidateQueries([queryKeys.SEARCH])
    appInvalidateQueries([queryKeys.CONTACTS_SUBJECT])
    for (const {author, extraAttrs} of contactData) {
      appInvalidateQueries([queryKeys.CONTACTS_ACCOUNT, author])

      if (extraAttrs) {
        try {
          const parsed = JSON.parse(extraAttrs) as {tsid?: string}
          if (parsed.tsid) {
            const contactId = `${author}/${parsed.tsid}`
            grpcClient.documents
              .getContact({id: contactId})
              .then((contact) => {
                if (contact.subject) {
                  appInvalidateQueries([queryKeys.CONTACTS_SUBJECT, contact.subject])
                  appInvalidateQueries([queryKeys.DOCUMENT_COLLABORATORS, contact.subject])
                }
              })
              .catch(() => {})
          }
        } catch {
          // Ignore JSON parse errors
        }
      }
    }
  }

  // Document update changes: refresh the root-document caches when a root Ref
  // arrives. A batch whose Ref resources could not be parsed counts as one, so
  // a malformed event errs on refreshing rather than going stale.
  if (seenBlobTypes.has('ref')) {
    // QueryBlock powers collection tables. This main-process invalidation is
    // broadcast to every renderer window, keeping a collection current when a
    // child was published elsewhere.
    appInvalidateQueries([queryKeys.QUERY_BLOCK])

    let hasRootRef = refIds.length === 0
    for (const id of refIds) {
      if ((id.path || []).length === 0) hasRootRef = true
    }

    if (hasRootRef) {
      appInvalidateQueries([queryKeys.LIST_ROOT_DOCUMENTS])
      appInvalidateQueries([queryKeys.ROOT_DOCUMENTS])
    }

    // A tombstone Ref removes a document from search results. The daemon already
    // filters deleted documents in SearchEntities, so a plain refetch is enough.
    // A move Ref (redirect without republish) is also a tombstone at the old path.
    if (hasTombstoneRef) {
      appInvalidateQueries([queryKeys.SEARCH])
    }
  }

  // Citation invalidation: comments and refs can introduce new mentions/citations
  if (seenBlobTypes.has('comment') || seenBlobTypes.has('ref')) {
    appInvalidateQueries([queryKeys.CITATIONS])
    appInvalidateQueries([queryKeys.DOC_CITATIONS])
  }

  // Nothing polls the account list, so every blob that changes what it returns must be named
  // here. Its order is each space's latest document change or comment (`spaces.last_change_time`
  // and `last_comment_time` in the daemon), which Ref and Comment blobs move, tombstones included.
  // A Ref also brings a new space into the list and changes the home document an account is shown
  // by. A Capability counts too: the daemon holds back a Ref whose signer is not a writer yet and
  // indexes it when the Capability arrives, under its old blob id, so the feed never reports that
  // Ref by itself. Profile blobs are handled above.
  if (seenBlobTypes.has('comment') || seenBlobTypes.has('ref') || seenBlobTypes.has('capability')) {
    invalidateAccountList()
  }

  // Any feed-visible event type → invalidate feed caches once for the whole batch
  const feedTypes = ['comment', 'ref', 'capability', 'contact']
  if (feedTypes.some((t) => seenBlobTypes.has(t))) {
    appInvalidateQueries([queryKeys.ACTIVITY_FEED])
    appInvalidateQueries([queryKeys.FEED])
  }
}

// Follows the feed for the life of the process: the watermark survives the monitor stopping and
// starting, so changes that arrive while no resource is subscribed are still seen afterwards.
const activityCursor = createActivityCursor((request) => grpcClient.activityFeed.listEvents(request))

const startTime = Date.now()
async function pollActivity() {
  if (state.isPolling) return
  state.isPolling = true

  try {
    await timeAsync('pollActivity', async () => {
      const {events: newEvents} = await activityCursor.poll()
      if (newEvents.length > 0) {
        if (PROFILE_ENABLED) {
          profileLog(`pollActivity: ${newEvents.length} new events`)
        }
        processEvents(newEvents)
      }
    })
  } catch (error) {
    console.error('Sync poll error:', error)
  } finally {
    state.isPolling = false
  }
}

function scheduleNextActivityPoll() {
  if (state.activityPollTimer) {
    clearTimeout(state.activityPollTimer)
  }
  state.activityPollTimer = setTimeout(() => {
    pollActivity().finally(() => {
      if (state.activityPollTimer !== null) {
        scheduleNextActivityPoll()
      }
    })
  }, getAdaptiveInterval(ACTIVITY_POLL_INTERVAL_MS))
}

function ensureActivityPolling() {
  if (state.activityPollTimer) return
  // Set a placeholder before starting the async poll so concurrent subscriptions
  // in the same tick cannot double-start the monitor.
  state.activityPollTimer = setTimeout(() => {}, 0)
  ensureFocusListener()
  // console.log('[Sync] Starting activity monitor', {
  //   filterEventType: ACTIVITY_BLOB_TYPES,
  //   pageSize: ACTIVITY_PAGE_SIZE,
  //   intervalMs: getAdaptiveInterval(ACTIVITY_POLL_INTERVAL_MS),
  // })
  pollActivity().finally(() => {
    if (state.activityPollTimer !== null || state.subscriptions.size > 0) {
      scheduleNextActivityPoll()
    }
  })
}

function stopActivityPolling() {
  if (state.activityPollTimer) {
    clearTimeout(state.activityPollTimer)
    state.activityPollTimer = null
  }
  if (state.debounceTimer) {
    clearTimeout(state.debounceTimer)
    state.debounceTimer = null
  }
}

// When app focus changes, restart polling timer with new interval
let _focusCleanup: (() => void) | null = null
function ensureFocusListener() {
  if (_focusCleanup) return
  _focusCleanup = onAppFocusChange(() => {
    if (state.activityPollTimer && !state.isPolling) {
      clearTimeout(state.activityPollTimer)
      scheduleNextActivityPoll()
    }
  })
}

// ============ Discovery ============

export async function discoverDocument(
  uid: string,
  path: string[] | null,
  version?: string | null,
  recursive?: boolean,
  onProgress?: (progress: DiscoveryProgress) => void,
  scope: DiscoveryScope = 'all',
) {
  const discoverRequest = {
    id: discoveryUrl({
      uid,
      path,
      recursion: recursive ? 'descendants' : 'none',
      scope,
    }),
    version: version || undefined,
  } as const

  function checkDiscoverySuccess(discoverResp: {version: string}) {
    if (!version && discoverResp.version) return true
    if (version && version === discoverResp.version) return true
    return false
  }

  if (DISCOVERY_VERBOSE) {
    discoveryLog('discoverDocument start', {id: discoverRequest.id, version: version || undefined, recursive, scope})
  }

  return await tryUntilSuccess(
    async () => {
      const discoverResp = await grpcClient.entities.discoverEntity(discoverRequest)
      const progress = discoverResp.progress
      if (DISCOVERY_VERBOSE || discoverResp.lastError) {
        discoveryLog('discoverEntity response', {
          id: discoverRequest.id,
          state: discoverResp.state,
          version: discoverResp.version || '(empty)',
          lastError: discoverResp.lastError || undefined,
          peersFound: progress?.peersFound,
          peersSyncedOk: progress?.peersSyncedOk,
          peersFailed: progress?.peersFailed,
          blobsDiscovered: progress?.blobsDiscovered,
          blobsDownloaded: progress?.blobsDownloaded,
          blobsFailed: progress?.blobsFailed,
        })
      }
      if (discoverResp.progress && onProgress) {
        onProgress({
          blobsDiscovered: discoverResp.progress.blobsDiscovered,
          blobsDownloaded: discoverResp.progress.blobsDownloaded,
          blobsFailed: discoverResp.progress.blobsFailed,
        })
      }
      if (checkDiscoverySuccess(discoverResp)) return {version: discoverResp.version}
      return null
    },
    {
      maxRetryMs: DISCOVERY_POLL_INTERVAL_MS,
      retryDelayMs: 2_000,
      immediateCatch: (e) => {
        const error = getErrorMessage(e)
        return error instanceof HMRedirectError || error instanceof HMResourceTombstoneError
      },
    },
  )
}

type DiscoveryResult = {
  version?: string
  isTombstone?: boolean
  isRedirect?: boolean
  isNotFound?: boolean
}

async function runDiscovery(sub: ResourceSubscription): Promise<DiscoveryResult | null> {
  const {id, recursive, scope} = sub
  const subscriptionKey = getSubscriptionKey(sub)
  const discoveryStream = getOrCreateDiscoveryStream(id.id)

  // Use effective recursive value - if any recursive subscription exists, report as recursive
  const getEffectiveRecursive = () => recursive || hasRecursiveSubscription(id.id)

  // Syncs one address from the network, reporting progress on the subscribed resource's stream.
  async function discover(target: UnpackedHypermediaId): Promise<{version: string} | null> {
    try {
      return await discoverDocument(
        target.uid,
        target.path,
        undefined,
        recursive,
        (progress) => {
          // Don't overwrite settled state (not-found/tombstone) with discovering
          const currentState = discoveryStream.stream.get()
          if (currentState?.isNotFound || currentState?.isTombstone) return

          discoveryStream.write({
            isDiscovering: true,
            startedAt: Date.now(),
            entityId: id.id,
            recursive: getEffectiveRecursive(),
            progress,
          })
        },
        scope,
      )
    } catch (e) {
      // Discovery failed (timeout, network error, etc.)
      // Check resource status anyway - data may have been synced.
      discoveryWarn('discoverDocument failed (will still check resource status)', {
        id: target.id,
        recursive: getEffectiveRecursive(),
        error: getErrorMessage(e),
      })
      return null
    }
  }

  // Run discovery first (syncs data from network)
  let discoveryResult = await discover(id)

  updateAggregatedDiscoveryState()

  // After discovery, check resource status via GetResource
  let resource = await fetchResource(id)

  // A redirect is only the pointer: the content lives at its target, which may be in a space this
  // node has never synced. Discover each target in turn, or the reader waits forever on a document
  // nothing is fetching. The chain is daemon-served data, so the walk is bounded and stops on a cycle.
  const redirectTargets: string[] = []
  const seen = new Set([id.id])
  while (resource.type === 'redirect' && redirectTargets.length < MAX_REDIRECT_HOPS) {
    const target: UnpackedHypermediaId = {...resource.redirectTarget, version: null, latest: true}
    if (seen.has(target.id)) break
    seen.add(target.id)
    redirectTargets.push(target.id)
    // Registered before discovering, so blobs that arrive meanwhile refresh the subscribed address.
    setRedirectTargets(subscriptionKey, id.id, redirectTargets)
    discoveryResult = await discover(target)
    resource = await fetchResource(target)
  }
  if (redirectTargets.length === 0) {
    clearRedirectTargets(subscriptionKey)
    state.redirectOutcomes.delete(subscriptionKey)
  } else {
    updateAggregatedDiscoveryState()
    // The subscribed address is read through the redirect, so its queries go stale whenever
    // the end of the chain changes: the target arrives, gets a new version, or is deleted.
    const version = resource.type === 'document' ? resource.document.version : ''
    const outcome = `${redirectTargets[redirectTargets.length - 1]} ${resource.type} ${version}`
    const previousOutcome = state.redirectOutcomes.get(subscriptionKey)
    state.redirectOutcomes.set(subscriptionKey, outcome)
    const isFirstMiss = previousOutcome === undefined && resource.type === 'not-found'
    if (outcome !== previousOutcome && !isFirstMiss) {
      scheduleInvalidation(id.id)
    }
  }

  const status = resourceStatus(resource)
  discoveryLog('resource status after discovery', {
    id: id.id,
    status,
    redirectTargets: redirectTargets.length ? redirectTargets : undefined,
    discoveredVersion: discoveryResult?.version || undefined,
  })

  // Get current stream state to detect transitions
  const currentState = discoveryStream.stream.get()
  const {isNotFound, isTombstone, isDiscovering} = currentState ?? {}

  if (status === 'tombstone') {
    // Resource is deleted - update stream
    discoveryStream.write({
      isDiscovering: false,
      isTombstone: true,
      startedAt: Date.now(),
      entityId: id.id,
      recursive: getEffectiveRecursive(),
    })
    return {isTombstone: true}
  }

  if (status === 'redirect') {
    // A redirect chain that never ends at a resource (a cycle, or too long) - clear stream
    discoveryStream.write(null)
    return {isRedirect: true}
  }

  if (status === 'not-found') {
    // Resource not found - update stream (no loading spinner)
    discoveryStream.write({
      isDiscovering: false,
      isNotFound: true,
      startedAt: Date.now(),
      entityId: id.id,
      recursive: getEffectiveRecursive(),
    })
    return {isNotFound: true}
  }

  // Resource exists - clear stream
  if (isNotFound || isTombstone || isDiscovering) {
    discoveryStream.write(null)
  }

  return discoveryResult
}

// ============ Resource Subscriptions ============

function getSubscriptionKey(sub: ResourceSubscription): string {
  const scopeKey = sub.scope === 'profile' ? ':profile' : ''
  return sub.id.id + (sub.recursive ? '/*' : '') + scopeKey
}

// Check if there's a recursive subscription for this entity (used for stream writes)
function hasRecursiveSubscription(entityId: string): boolean {
  return state.recursiveSubscriptions.has(`${entityId}/*`)
}

function isEntityCoveredByRecursive(id: UnpackedHypermediaId): boolean {
  if (!id.path?.length) return false

  const basePath = `hm://${id.uid}`
  for (let i = 0; i <= id.path.length; i++) {
    const parentPath = i === 0 ? `${basePath}/*` : `${basePath}/${id.path.slice(0, i).join('/')}/*`
    if (state.recursiveSubscriptions.has(parentPath)) {
      return true
    }
  }
  return false
}

function createSubscription(sub: ResourceSubscription): SubscriptionState {
  const {id, recursive} = sub
  const key = getSubscriptionKey(sub)
  discoveryLog('subscribe', {id: id.id, recursive: !!recursive, scope: sub.scope ?? 'all'})

  // Track recursive subscriptions
  if (recursive) {
    state.recursiveSubscriptions.add(key)
  }

  // Check if covered by parent recursive subscription OR same entity has recursive subscription
  const sameEntityRecursiveKey = `${id.id}/*`
  const isCovered =
    !recursive && (isEntityCoveredByRecursive(id) || state.recursiveSubscriptions.has(sameEntityRecursiveKey))

  // Check current stream state - if already settled, preserve that state
  const discoveryStream = getOrCreateDiscoveryStream(id.id)
  const currentState = discoveryStream.stream.get()
  const isSettled = currentState?.isNotFound || currentState?.isTombstone

  if (!isCovered && !isSettled) {
    // Unknown resource - start discovery
    discoveryStream.write({
      isDiscovering: true,
      startedAt: Date.now(),
      entityId: id.id,
      recursive: recursive || hasRecursiveSubscription(id.id),
    })
  }
  // If already settled (isNotFound or isTombstone), keep existing state - no need to rewrite

  let cancelled = false
  let discoveryTimer: ReturnType<typeof setTimeout> | null = null

  function discoveryLoop() {
    if (cancelled) return

    // Re-check if now covered (a recursive subscription may have been added after we started)
    const sameEntityRecursiveKey = `${id.id}/*`
    const nowCovered =
      !recursive && (isEntityCoveredByRecursive(id) || state.recursiveSubscriptions.has(sameEntityRecursiveKey))

    if (nowCovered) {
      // Defer to the recursive subscription
      discoveryTimer = setTimeout(discoveryLoop, getDiscoveryPollInterval())
      return
    }

    runDiscovery(sub)
      .then((result) => {
        if (cancelled) return

        // For settled resources (tombstone/redirect/not-found), use slower polling
        // (the stream state is already set by runDiscovery)
        if (result?.isTombstone || result?.isRedirect || result?.isNotFound) {
          discoveryTimer = setTimeout(discoveryLoop, getAdaptiveInterval(DELETED_POLL_INTERVAL_MS))
          return
        }

        // Normal resource - clear discovering state
        discoveryStream.write(null)
        updateAggregatedDiscoveryState()
        discoveryTimer = setTimeout(discoveryLoop, getDiscoveryPollInterval())
      })
      .catch((error) => {
        if (cancelled) return
        // Keep discovering state and retry on errors — this is the path that keeps a resource stuck on a
        // loading spinner indefinitely, so surface it loudly.
        discoveryWarn('runDiscovery threw — keeping discovering state and retrying', {
          id: id.id,
          error: getErrorMessage(error),
        })
        discoveryTimer = setTimeout(discoveryLoop, getDiscoveryPollInterval())
      })
  }

  // Debounce initial discovery
  discoveryTimer = setTimeout(discoveryLoop, DISCOVERY_DEBOUNCE_MS + Math.random() * 100)

  function unsubscribe() {
    cancelled = true
    if (discoveryTimer) clearTimeout(discoveryTimer)
    if (recursive) {
      state.recursiveSubscriptions.delete(key)
    }
    // Clean up version tracking (discovery stream state persists for settled resources)
    state.lastKnownVersions.delete(id.id)
    clearRedirectTargets(key)
    state.redirectOutcomes.delete(key)
  }

  return {unsubscribe, discoveryTimer, isCovered}
}

function logSubscriptions() {
  // console.log('[Sync] Subscribed entities:', Array.from(state.subscriptions.keys()))
}

export function subscribe(sub: ResourceSubscription): () => void {
  const key = getSubscriptionKey(sub)
  const currentCount = state.subscriptionCounts.get(key) || 0

  if (currentCount === 0) {
    // Clean up any existing subscription to prevent stacking
    const existing = state.subscriptions.get(key)
    if (existing) existing.unsubscribe()

    state.subscriptions.set(key, createSubscription(sub))
    ensureActivityPolling()
    logSubscriptions()
  }

  state.subscriptionCounts.set(key, currentCount + 1)

  return function unsubscribe() {
    const count = state.subscriptionCounts.get(key) || 0
    if (count <= 1) {
      state.subscriptionCounts.delete(key)
      const subState = state.subscriptions.get(key)
      subState?.unsubscribe()
      state.subscriptions.delete(key)

      // Clean up discovery stream to prevent memory leak
      state.discoveryStreams.delete(sub.id.id)

      if (state.subscriptions.size === 0) {
        stopActivityPolling()
      }
      logSubscriptions()
    } else {
      state.subscriptionCounts.set(key, count - 1)
    }
  }
}

export function getSubscriptionCount(): number {
  return state.subscriptions.size
}

export function getDiscoveryStreamCount(): number {
  return state.discoveryStreams.size
}

// Memory monitor stats
export function getSyncStats() {
  return {
    subscriptions: state.subscriptions.size,
    subscriptionCounts: state.subscriptionCounts.size,
    recursiveSubscriptions: state.recursiveSubscriptions.size,
    discoveryStreams: state.discoveryStreams.size,
    lastKnownVersions: state.lastKnownVersions.size,
    redirectSources: state.redirectSources.size,
    pendingInvalidations: state.pendingInvalidations.size,
    hasActivityPollTimer: state.activityPollTimer !== null,
    hasDebounceTimer: state.debounceTimer !== null,
  }
}

// ============ tRPC API ============

// Schema for UnpackedHypermediaId - matches the one in hm-types.ts
const blockRangeSchema = z.object({
  start: z.number().optional(),
  end: z.number().optional(),
  expanded: z.boolean().optional(),
})

const unpackedHmIdSchema = z.object({
  id: z.string(),
  uid: z.string(),
  path: z.array(z.string()).nullable(),
  version: z.string().nullable(),
  blockRef: z.string().nullable(),
  blockRange: blockRangeSchema.nullable(),
  hostname: z.string().nullable(),
  scheme: z.string().nullable(),
  latest: z.boolean().nullable().optional(),
  targetDocUid: z.string().nullable().optional(),
  targetDocPath: z.array(z.string()).nullable().optional(),
})

export const syncApi = t.router({
  // Every space the node knows, most recently active first, read once for all windows.
  accountActivityOrder: t.procedure.query(() => readAccountActivityOrder()),

  // Subscribe to a resource - starts discovery and activity polling
  subscribe: t.procedure
    .input(
      z.object({
        id: unpackedHmIdSchema,
        recursive: z.boolean().optional(),
        scope: z.enum(['all', 'profile']).optional(),
      }),
    )
    .subscription(({input}) => {
      return observable<{status: 'subscribed' | 'unsubscribed'}>((emit) => {
        const unsubscribe = subscribe({
          id: input.id as UnpackedHypermediaId,
          recursive: input.recursive,
          scope: input.scope,
        })

        emit.next({status: 'subscribed'})

        return () => {
          unsubscribe()
          emit.next({status: 'unsubscribed'})
        }
      })
    }),

  // Subscribe to discovery state changes
  discoveryState: t.procedure.input(z.string()).subscription(({input: entityId}) => {
    return observable<DiscoveryState | null>((emit) => {
      const stream = getDiscoveryStream(entityId)
      const unsubscribe = stream.subscribe((state) => {
        emit.next(state)
      })
      // Emit initial state
      emit.next(stream.get())
      return unsubscribe
    })
  }),

  // Get aggregated discovery state
  getAggregatedState: t.procedure.query(() => {
    return aggregatedDiscoveryStream.get()
  }),

  // Subscribe to aggregated discovery state changes
  aggregatedState: t.procedure.subscription(() => {
    return observable<AggregatedDiscoveryState>((emit) => {
      const unsubscribe = aggregatedDiscoveryStream.subscribe((state) => {
        emit.next(state)
      })
      // Emit initial state
      emit.next(aggregatedDiscoveryStream.get())
      return unsubscribe
    })
  }),

  // Subscribe to list of active discoveries
  activeDiscoveries: t.procedure.subscription(() => {
    return observable<DiscoveryState[]>((emit) => {
      function emitActiveDiscoveries() {
        const active: DiscoveryState[] = []
        state.discoveryStreams.forEach(({stream}) => {
          const discoveryState = stream.get()
          if (discoveryState?.isDiscovering) {
            active.push(discoveryState)
          }
        })
        emit.next(active)
      }

      // Subscribe to aggregated state changes to know when to re-emit
      const unsubscribe = aggregatedDiscoveryStream.subscribe(() => {
        emitActiveDiscoveries()
      })

      // Emit initial state
      emitActiveDiscoveries()

      return unsubscribe
    })
  }),
})
