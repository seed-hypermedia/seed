import type {CreateAgent} from '@seed-hypermedia/apps-protocol'
import {
  getAgentServerHealth,
  type AgentServerHealth,
  getAgentWebSocketUrl,
  isSafeAgentServerSecretTarget,
  normalizeAgentServerUrl,
  resolveCanonicalAgentServerUrl,
  sendAgentAction,
  signAgentAction,
  type AgentCollaboratorInfo,
  type AgentCollaboratorRole,
  type AgentDefinition,
  type AgentInfo,
  type AgentMessageBlock,
  type AgentToolInput,
  type AgentRunActivity,
  type AgentRunUsage,
  type AgentTriggerInfo,
  type AgentTriggerInput,
  type AgentTriggerPatch,
  type AgentWSEvent,
  type MessageSessionContentPart,
  type ModelProviderConfig,
  type ModelProviderInfo,
  type ProviderModelInfo,
  type AgentMemoryEntry,
  type FileUploadTarget,
  type McpServerConfig,
  type McpServerInfo,
  type McpServerTransport,
  type ModelProviderType,
  type RunInfo,
  type RunJournalEntryInfo,
  type RunStatus,
  type SessionAttachmentInfo,
  type SessionInfo,
  type SessionListCursor,
  type SessionModelOverride,
  type SigningIdentity,
  type SigningIdentityIcon,
} from './client'
import {recordServerClockSample} from './server-clock'
import {isOptimisticUserEcho} from './agent-session-rows'
import {moveAgentToServer, type MoveAgentOptions} from './move-agent'
import {getAgentsPlatform, type AgentsLocalServerState} from './platform'
import {useSiteAgentMounts} from '../site-agents'
import {unmountedOwnedAgents} from './orphan-agents'
import {
  APP_ENVIRONMENT_FEATURES,
  getToolReferencedUrls,
  type AgentActivity,
  type AppEnvironmentFeature,
  type Thoroughness,
} from '@seed-hypermedia/apps-protocol'
import * as cbor from '@shm/shared/cbor'
import {getQueryClient, invalidateQueries} from '@shm/shared/models/query-client'
import {UniversalAppContext} from '@shm/shared/routing'
import type {NavRoute} from '@shm/shared/routes'
import {AGENTS_LOCAL_SERVER_SETTING_KEY, LOCAL_APP_ENVIRONMENT_FEATURES_SETTING_KEY} from '@shm/shared/constants'
import {useNavRouteOrNull} from '@shm/shared/utils/navigation'
// Deep import, not the `@shm/shared` barrel: that barrel pulls in protobuf, connectrpc, cheerio,
// katex, lowlight and react-tweet, none of which belong in a React Native bundle. This module is
// otherwise platform-neutral and is consumed by the mobile app.
import {queryKeys} from '@shm/shared/models/query-keys'
import {unpackHmId} from '@shm/shared/utils/entity-id-url'
import {useInfiniteQuery, useMutation, useQueries, useQuery} from '@tanstack/react-query'
import {useContext, useEffect, useMemo, useRef, useState} from 'react'
import {randomUUID} from './random-id'

const AGENT_SERVER_URL_KEY = 'agent-server-url'
const AGENT_SERVER_URLS_KEY = 'agent-server-urls'
/** Returns the built-in default app environment URL for the host app's runtime, when it has one. */
export function getDefaultAgentServerUrl(): string | null {
  return getAgentsPlatform().defaultServerUrl()
}
/**
 * Poll-until-ready interval for the few queries with no event source: local-server startup and
 * transient state machines (a pending OAuth login, an in-flight run's safety net). Everything else
 * refreshes over the WebSocket — every server mutation emits a change event, so steady-state
 * polling was pure load (measured at ~17 signed actions/second against prod from idle clients).
 */
const AGENT_BACKGROUND_REFETCH_INTERVAL_MS = 5_000
/** Slow keep-alive for server health and HM-node peering, which have no change events. */
const AGENT_HEALTH_REFETCH_INTERVAL_MS = 60_000
/** Safety net for run state while a run is live, in case a WS event is dropped. Foreground only. */
const ACTIVE_RUN_SAFETY_REFETCH_INTERVAL_MS = 30_000

/**
 * Cancels in-flight fetches for the given keys, applies optimistic updates, and returns a rollback
 * for `onError`. The cancellation matters as much as the write: a refetch already in flight would
 * otherwise land on top of the optimistic value with older data — that race is what made
 * autosaving UIs flash back to stale state.
 */
async function applyOptimisticUpdates(
  updates: Array<{queryKey: unknown[]; update: (old: any) => any}>,
): Promise<() => void> {
  const client = getQueryClient()
  await Promise.all(updates.map(({queryKey}) => client.cancelQueries({queryKey})))
  const snapshots = updates.map(({queryKey}) => client.getQueriesData({queryKey}))
  for (const {queryKey, update} of updates) client.setQueriesData({queryKey}, update)
  return () => {
    for (const entries of snapshots) {
      for (const [key, data] of entries) client.setQueryData(key, data)
    }
  }
}

/** Writes a fresh agent snapshot into every cache that renders it (detail and lists). */
function applyAgentToCaches(serverUrl: string, accountUid: string, agent: AgentInfo): void {
  const client = getQueryClient()
  client.setQueriesData({queryKey: ['agents', 'detail', serverUrl, accountUid, agent.id]}, (old: any) => {
    if (!old || old._ !== 'GetAgentResponse') return old
    return {...old, agent}
  })
  client.setQueriesData({queryKey: ['agents', 'list', serverUrl, accountUid]}, (old: any) =>
    Array.isArray(old) ? old.map((entry: AgentInfo) => (entry.id === agent.id ? agent : entry)) : old,
  )
}

/** Writes an agent's fresh activity rollup into the cached agent list and detail. */
export function applyAgentActivityToCaches(
  serverUrl: string,
  accountUid: string,
  agentId: string,
  activity: AgentActivity,
): void {
  const client = getQueryClient()
  client.setQueriesData({queryKey: ['agents', 'list', serverUrl, accountUid]}, (old: any) =>
    Array.isArray(old) ? old.map((entry: AgentInfo) => (entry.id === agentId ? {...entry, activity} : entry)) : old,
  )
  client.setQueriesData({queryKey: ['agents', 'detail', serverUrl, accountUid, agentId]}, (old: any) => {
    if (!old || old._ !== 'GetAgentResponse' || !old.agent) return old
    return {...old, agent: {...old.agent, activity}}
  })
}

/**
 * Writes a fresh session snapshot into every cache that renders it: the session page, the
 * cross-server sidebar list (upserting a session the cache has not seen yet), and the owning
 * agent's cached session list.
 */
function applySessionToCaches(serverUrl: string, accountUid: string, session: SessionInfo): void {
  const client = getQueryClient()
  let modelChanged = false
  client.setQueriesData({queryKey: ['agents', 'session', serverUrl, accountUid, session.id]}, (old: any) => {
    if (!old || old._ !== 'GetSessionResponse') return old
    // GetSessionResponse carries model-derived fields beside the session (contextWindow); a model
    // override change makes them stale, and only a refetch recomputes them.
    if (JSON.stringify(old.session?.modelOverride ?? null) !== JSON.stringify(session.modelOverride ?? null)) {
      modelChanged = true
    }
    return {...old, session}
  })
  if (modelChanged) invalidateQueries(['agents', 'session', serverUrl, accountUid, session.id])
  client.setQueriesData({queryKey: ['agents', 'sessions', serverUrl, accountUid]}, (old: any) => {
    if (!Array.isArray(old)) return old
    if (!old.some((entry: AgentSessionListEntry) => entry.session.id === session.id)) {
      return [{serverUrl, session} satisfies AgentSessionListEntry, ...old]
    }
    return old.map((entry: AgentSessionListEntry) => (entry.session.id === session.id ? {...entry, session} : entry))
  })
  client.setQueriesData({queryKey: agentSessionsKey(serverUrl, accountUid, session.agentId)}, (old: any) =>
    patchSessionPages(old, (sessions) => {
      if (sessions.some((existing) => existing.id === session.id)) {
        return sessions.map((existing) => (existing.id === session.id ? session : existing))
      }
      return sessions
    }),
  )
}

/** Narrows a session listing on the server (see `ListSessions` in the protocol). */
export type SessionListFilter = {
  /**
   * Leave out sessions a trigger started. Filtered by the server before paging, so the first page
   * already holds person-started chats; older servers ignore it, so callers still filter the rows.
   */
  excludeTriggered?: boolean
}

/** Cache key of one agent's paginated top-level session list ({@link useAgentSessions}). */
function agentSessionsKey(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  agentId: string | undefined,
) {
  return ['agents', 'sessions', serverUrl, accountUid, 'agent', agentId] as const
}

/** One page of {@link useAgentSessions}; the sidebar's per-agent copy ({@link useSpaceAgents}) shares the shape. */
type AgentSessionsPage = {sessions: SessionInfo[]; nextCursor?: SessionListCursor}

/** Sessions per page of a per-agent list. The server clamps larger asks. */
const AGENT_SESSIONS_PAGE_SIZE = 50

/**
 * Sessions per server per page of the home list. Small, because the page asks every server at once
 * and scrolls in the rest well before the reader reaches the end (see useLoadMoreSentinel).
 */
const HOME_SESSIONS_PAGE_SIZE = 20

/**
 * Applies `fn` to the session rows of a cached per-agent list, whichever shape it is: the paginated
 * detail list (`{pages: [{sessions}]}`) or the sidebar's single page (`{sessions}`). Anything else
 * (the flat cross-server sidebar list, an unrelated query under the same prefix) is left alone.
 */
function patchSessionPages(old: any, fn: (sessions: SessionInfo[]) => SessionInfo[]): any {
  if (!old || typeof old !== 'object') return old
  if (Array.isArray(old.pages)) {
    return {
      ...old,
      pages: old.pages.map((page: any) =>
        page && Array.isArray(page.sessions) ? {...page, sessions: fn(page.sessions)} : page,
      ),
    }
  }
  if (Array.isArray(old.sessions)) return {...old, sessions: fn(old.sessions)}
  return old
}

/**
 * Refreshes exactly the queries one account-change can affect. The server names a reason on every
 * emit, so the client no longer refetches every agent query per event — that blanket invalidation
 * was most of the idle request load, and its refetch races flashed editing UIs to stale values.
 */
/**
 * Applies one `account/<uid>` change event to the query caches. Exported for tests: the refetch
 * policy per reason is what keeps unmounted lists honest on the web client.
 */
export function invalidateForAccountChange(
  serverUrl: string,
  accountUid: string,
  value: {reason?: string; agentId?: string; sessionId?: string; activity?: AgentActivity; session?: SessionInfo},
): void {
  const {reason, agentId, sessionId} = value
  // The hint carries the agent's fresh activity rollup: write it into the cached agent rows so
  // unread indicators move without refetching any list.
  if (agentId && value.activity) applyAgentActivityToCaches(serverUrl, accountUid, agentId, value.activity)
  // And the session's fresh snapshot: written into every list and detail that shows it, which is
  // what the ListSessions refetch below used to be for.
  if (value.session) applySessionToCaches(serverUrl, accountUid, value.session)
  switch (reason) {
    case 'agent-memory-changed':
      invalidateQueries(agentId ? ['agents', 'memory', serverUrl, accountUid, agentId] : ['agents', 'memory'])
      return
    case 'agent-tools-changed':
      invalidateQueries(agentId ? ['agents', 'tools', serverUrl, accountUid, agentId] : ['agents', 'tools'])
      return
    case 'trigger-created':
    case 'trigger-updated':
    case 'trigger-deleted':
      invalidateQueries(agentId ? ['agents', 'triggers', serverUrl, accountUid, agentId] : ['agents', 'triggers'])
      invalidateQueries(['agents', 'trigger', serverUrl, accountUid])
      return
    case 'agent-collaborators-changed':
      invalidateQueries(['agents', 'collaborators', serverUrl, accountUid])
      invalidateQueries(['agents', 'invites', serverUrl, accountUid])
      invalidateQueries(['agents', 'list', serverUrl, accountUid])
      return
    case 'agent-invites-changed':
      invalidateQueries(['agents', 'invites', serverUrl, accountUid])
      return
    case 'agent-created':
    case 'agent-deleted':
      invalidateQueries(['agents', 'list', serverUrl, accountUid])
      invalidateQueries(['agents', 'sessions', serverUrl, accountUid])
      if (agentId) invalidateQueries(['agents', 'detail', serverUrl, accountUid, agentId])
      return
    case 'agent-updated':
      invalidateQueries(['agents', 'list', serverUrl, accountUid])
      if (agentId) invalidateQueries(['agents', 'detail', serverUrl, accountUid, agentId])
      return
    case 'mcp-servers-changed':
      invalidateQueries(['agents', 'mcp-servers', serverUrl, accountUid])
      invalidateQueries(['agents', 'tools', serverUrl, accountUid])
      return
    case 'model-provider-changed':
      invalidateQueries(['agents', 'providers', serverUrl, accountUid])
      invalidateQueries(['agents', 'provider-models', serverUrl, accountUid])
      return
    case 'session-created':
    case 'session-deleted': {
      // A session the runtime created — a continuation successor, a trigger firing, start_session —
      // usually arrives while the agent page and the sessions list are unmounted (the user is in the
      // predecessor session). The web query client never refetches on mount, so an active-only
      // invalidation would leave those cached lists without the new session until a full reload.
      // Membership changes are rare enough to refetch even the inactive copies.
      const refetchType = 'all'
      invalidateQueries(['agents', 'sessions', serverUrl, accountUid], {refetchType})
      if (sessionId) {
        invalidateQueries(['agents', 'session', serverUrl, accountUid, sessionId])
        invalidateQueries(['agents', 'child-sessions', serverUrl, accountUid], {refetchType})
      }
      if (agentId) invalidateQueries(['agents', 'detail', serverUrl, accountUid, agentId], {refetchType})
      return
    }
    case 'session-updated':
    case 'user-title-wins':
    case 'session-event':
    case 'children':
    case 'budget-pause': {
      // A snapshot on the hint has already been written into the lists; only a hint without one
      // (an older server, or an emit that has no session to hand) still refetches the list.
      if (!value.session) invalidateQueries(['agents', 'sessions', serverUrl, accountUid])
      // The transcript and the agent page are marked stale so a remount refetches, but the mounted
      // copies are left alone: an open transcript streams its own events over `sessions/<id>`, and
      // an open agent page gets session snapshots over `agents/<id>`. Refetching them here was a
      // GetSession of the whole transcript plus a GetAgent of every session, per hint, per viewer.
      // Only a transcript event says nothing new about them; the other reasons may (a title, a
      // child count, a parked run), so those keep refetching what is on screen.
      const onScreen = reason === 'session-event' ? {refetchType: 'none' as const} : undefined
      if (sessionId) {
        invalidateQueries(['agents', 'session', serverUrl, accountUid, sessionId], onScreen)
        invalidateQueries(['agents', 'child-sessions', serverUrl, accountUid])
      }
      if (agentId) invalidateQueries(['agents', 'detail', serverUrl, accountUid, agentId], onScreen)
      if (reason === 'children' || reason === 'budget-pause') invalidateQueries(['agents', 'runs'])
      return
    }
    default:
      // Unknown reason — likely a newer server. Refresh everything rather than miss it.
      invalidateQueries(['agents'])
  }
}

// When an open agent session references hm:// content, keep that resource subscribed through the desktop's
// normal sync service. A one-shot discover is insufficient: it can race the peer connection or return a cached
// result from before the agent published. The live subscription keeps touching discovery until the new content
// arrives and stays active until the session closes.
const HM_REF_REGEX = /hm:\/\/[^\s)"'`\]<>]+/g

type AgentReferenceSubscription = {
  url: string
  recursive: boolean
  unsubscribe: () => void
}

type CanonicalAgentRef = {
  key: string
  url: string
}

/** Normalize an hm:// URL to its document while preserving a requested version. */
function canonicalAgentRef(raw: string): CanonicalAgentRef | null {
  if (!raw.startsWith('hm://')) return null
  const withoutFragment = raw.split('#')[0] ?? ''
  const queryIndex = withoutFragment.indexOf('?')
  const pathPart = queryIndex === -1 ? withoutFragment : withoutFragment.slice(0, queryIndex)
  const query = queryIndex === -1 ? '' : withoutFragment.slice(queryIndex)
  const segments = pathPart.slice('hm://'.length).split('/').filter(Boolean)
  const uid = segments[0]
  if (!uid) return null
  const pathSegments: string[] = []
  for (const segment of segments.slice(1)) {
    if (segment.startsWith(':')) break
    pathSegments.push(segment)
  }
  const key = `hm://${uid}${pathSegments.length ? `/${pathSegments.join('/')}` : ''}`
  return {key, url: `${key}${query}`}
}

/** Pull hm:// references out of free-form text (assistant prose / markdown links). */
function extractHmUrlsFromText(text: string): string[] {
  return (text.match(HM_REF_REGEX) ?? []).map((match) => match.replace(/[.,;]+$/, ''))
}

/**
 * Keeps agent-referenced resources synced for as long as their session is open.
 *
 * A comment URL (`hm://target/path/:comments/<author>/<tsid>`) canonicalizes to its target document, but a
 * comment is only synced as part of that document's subtree — so comment references subscribe
 * recursively, the same way the document page does. Plain document references stay non-recursive.
 *
 * Only a platform that runs a local HM node can sync; on the web this is a no-op.
 */
function subscribeToAgentReferences(
  urls: string[],
  activeSubscriptions: Map<string, AgentReferenceSubscription>,
): void {
  const subscribeToEntity = getAgentsPlatform().subscribeToEntity
  if (!subscribeToEntity) return
  const references = new Map<string, {url: string; recursive: boolean}>()
  for (const rawUrl of urls) {
    const canonical = canonicalAgentRef(rawUrl)
    if (!canonical) continue
    const recursive = rawUrl.includes('/:comments/') || (references.get(canonical.key)?.recursive ?? false)
    references.set(canonical.key, {url: canonical.url, recursive})
  }

  for (const [key, reference] of Array.from(references.entries())) {
    const existing = activeSubscriptions.get(key)
    if (existing?.recursive && !reference.recursive) continue
    if (existing?.recursive === reference.recursive && existing.url === reference.url) continue
    existing?.unsubscribe()

    const id = unpackHmId(reference.url)
    if (!id) continue
    const discoveryId = `${key}${reference.recursive ? '/**' : ''}`
    console.info('[agents-discovery] keeping agent-referenced content synced on local node', {id: discoveryId})
    const subscription = subscribeToEntity(
      {id, recursive: reference.recursive},
      {
        onError: (error) => {
          console.warn('[agents-discovery] agent reference sync failed', {
            id: discoveryId,
            error: error instanceof Error ? error.message : String(error),
          })
        },
      },
    )
    activeSubscriptions.set(key, {
      url: reference.url,
      recursive: reference.recursive,
      unsubscribe: () => subscription.unsubscribe(),
    })
  }
}

function tryNormalizeAgentServerUrl(input: string): string | null {
  try {
    return normalizeAgentServerUrl(input)
  } catch (error) {
    console.warn('Ignoring invalid app environment URL setting', {input, error})
    return null
  }
}

/**
 * Display name for the desktop-managed app environment.
 *
 * It is presented as a named place rather than a URL: its port is assigned at startup, so the
 * address is an implementation detail that changes between runs and means nothing to the user.
 */
export const LOCAL_AGENT_SERVER_LABEL = 'Local app environment'

/** True when `serverUrl` is the app environment this desktop app runs itself. */
export function isLocalAgentServer(serverUrl: string, localServerUrl: string | null | undefined): boolean {
  return !!localServerUrl && serverUrl === localServerUrl
}

/** The agents-server URL an agents route points at, or null for any other route. */
export function agentRouteServerUrl(route: {key: string; serverUrl?: string}): string | null {
  if (route.key !== 'agent' && route.key !== 'agent-session' && route.key !== 'agent-run') return null
  return route.serverUrl || getDefaultAgentServerUrl()
}

/** Human-readable name for an app environment: the fixed local label, or the remote host. */
export function describeAgentServer(serverUrl: string, localServerUrl: string | null | undefined): string {
  if (isLocalAgentServer(serverUrl, localServerUrl)) return LOCAL_AGENT_SERVER_LABEL
  try {
    return new URL(serverUrl).host
  } catch {
    return serverUrl
  }
}

/** Loads the URL of the app environment the host app runs locally, when there is one. */
export function useLocalAgentServerUrl() {
  const getLocalServerUrl = getAgentsPlatform().getLocalServerUrl
  return useQuery({
    queryKey: ['agents', 'local-server-url'],
    queryFn: async () => {
      if (!getLocalServerUrl) return null
      const url = await getLocalServerUrl()
      return url ? tryNormalizeAgentServerUrl(url) : null
    },
    // The local server boots asynchronously alongside the app, so an early render can legitimately
    // see null. Keep polling until it reports a URL, then stop.
    refetchInterval: (data) => (data ? false : AGENT_BACKGROUND_REFETCH_INTERVAL_MS),
    retry: false,
    useErrorBoundary: false,
  })
}

/** Lifecycle of the app-managed local app environment; `disabled` on platforms without one. */
export function useLocalAgentServerState() {
  const getLocalServerState = getAgentsPlatform().getLocalServerState
  return useQuery({
    queryKey: ['agents', 'local-server-state'],
    queryFn: async (): Promise<AgentsLocalServerState> =>
      getLocalServerState ? getLocalServerState() : {t: 'disabled', reason: 'env'},
    // Like the URL query: the server may still be booting, or attach later after an error. A
    // `disabled` without a reason is the main process's initial state while it is still probing
    // or spawning, so that one keeps polling too.
    refetchInterval: (data) =>
      data?.t === 'attached' || data?.t === 'spawned' || (data?.t === 'disabled' && !!data.reason)
        ? false
        : AGENT_BACKGROUND_REFETCH_INTERVAL_MS,
    retry: false,
    useErrorBoundary: false,
  })
}

/** The persisted choice about the local app environment: `'on'`, `'off'`, or null before one is made. */
export function useLocalAgentServerSetting() {
  return useQuery({
    queryKey: ['agents', 'settings', AGENTS_LOCAL_SERVER_SETTING_KEY],
    queryFn: async (): Promise<'on' | 'off' | null> => {
      const value = await getAgentsPlatform().getSetting(AGENTS_LOCAL_SERVER_SETTING_KEY)
      return value === 'on' || value === 'off' ? value : null
    },
    useErrorBoundary: false,
  })
}

/**
 * Whether the user has decided what the local app environment runs: the stored list, or null on a
 * build that has not settled it yet (see `useLocalAgentsServerMigration` in the desktop app).
 */
export function useLocalAgentServerFeaturesSetting() {
  return useQuery({
    queryKey: ['agents', 'settings', LOCAL_APP_ENVIRONMENT_FEATURES_SETTING_KEY],
    queryFn: async (): Promise<AppEnvironmentFeature[] | null> => {
      const value = await getAgentsPlatform().getSetting(LOCAL_APP_ENVIRONMENT_FEATURES_SETTING_KEY)
      return Array.isArray(value) ? APP_ENVIRONMENT_FEATURES.filter((feature) => value.includes(feature)) : null
    },
    useErrorBoundary: false,
  })
}

/**
 * What the user checked for the local app environment to run (desktop only): tools on their own,
 * apps, agents. This is the setting. What a running server offers is {@link useLocalServerFeatures}.
 */
export function useLocalAgentServerFeatures() {
  const getLocalServerFeatures = getAgentsPlatform().getLocalServerFeatures
  return useQuery({
    queryKey: ['agents', 'local-server-features'],
    queryFn: async (): Promise<AppEnvironmentFeature[]> => (getLocalServerFeatures ? getLocalServerFeatures() : []),
    useErrorBoundary: false,
  })
}

/** Sets what the local app environment runs (desktop only), persistently, and restarts it to apply it. */
export function useSetLocalAgentServerFeatures() {
  return useMutation({
    mutationFn: async (features: AppEnvironmentFeature[]) => {
      const setLocalServerFeatures = getAgentsPlatform().setLocalServerFeatures
      if (!setLocalServerFeatures) throw new Error('This app runs no local app environment')
      return setLocalServerFeatures(features)
    },
    onSettled() {
      invalidateQueries(['agents'])
    },
  })
}

/**
 * What a server runs, from its health: tools on their own, apps, agents. A server that lists
 * nothing is one from before the list existed, and runs all three.
 */
export function serverFeatures(
  health: Pick<AgentServerHealth, 'features'> | undefined,
): readonly AppEnvironmentFeature[] {
  return health?.features ?? APP_ENVIRONMENT_FEATURES
}

/**
 * What the local app environment offers right now, as the running server itself reports it: the
 * one the app started runs what the user checked, and a development server the app attached to
 * runs what its own flags say. Empty when no local server runs. `data` is undefined while that is
 * still being found out.
 */
export function useLocalServerFeatures(): {data: readonly AppEnvironmentFeature[] | undefined; canRunCode: boolean} {
  const local = useLocalAgentServerUrl()
  const health = useAgentServerHealth(local.data || undefined)
  if (local.isInitialLoading) return {data: undefined, canRunCode: false}
  if (!local.data) return {data: [], canRunCode: false}
  if (!health.data) return {data: health.isError ? [] : undefined, canRunCode: false}
  return {data: serverFeatures(health.data), canRunCode: health.data.codeExec !== false}
}

/** Turns the local app environment on or off (desktop only), persistently and right away. */
export function useSetLocalAgentServerEnabled() {
  return useMutation({
    mutationFn: async (enabled: boolean) => {
      const setLocalServerEnabled = getAgentsPlatform().setLocalServerEnabled
      if (!setLocalServerEnabled) throw new Error('This app runs no local app environment')
      return setLocalServerEnabled(enabled)
    },
    onSettled() {
      invalidateQueries(['agents'])
    },
  })
}

/**
 * The app environments this app remembers, read from its settings store.
 *
 * Nobody configures this list: a server joins it when the user creates an agent on it or moves one
 * to it (see {@link useRememberAgentServer}), and the list an earlier version let the user edit is
 * read as the same memory. The app's own local server is never in it: that URL is chosen at
 * startup, so persisting it would leave a dead entry the first time the port moves.
 */
async function readKnownAgentServerUrls(): Promise<string[]> {
  const platform = getAgentsPlatform()
  const storedList = await platform.getSetting(AGENT_SERVER_URLS_KEY)
  const storedLastUsed = await platform.getSetting(AGENT_SERVER_URL_KEY)
  const known = new Set<string>()
  if (Array.isArray(storedList)) {
    for (const value of storedList) {
      if (typeof value === 'string' && value) {
        const normalized = tryNormalizeAgentServerUrl(value)
        if (normalized) known.add(normalized)
      }
    }
  }
  if (typeof storedLastUsed === 'string' && storedLastUsed) {
    const normalized = tryNormalizeAgentServerUrl(storedLastUsed)
    if (normalized) known.add(normalized)
  }
  // Until anything has been remembered there is still a server to talk to out of the box: the
  // hosted `agentic.seed.hyper.media` in production, the local dev server in dev. A stored list,
  // even an empty one, is respected, so forgetting the last server sticks.
  const defaultServerUrl = getDefaultAgentServerUrl()
  if (known.size === 0 && !Array.isArray(storedList) && defaultServerUrl) {
    known.add(defaultServerUrl)
  }
  return Array.from(known)
}

/**
 * Loads the remembered app environments (see {@link readKnownAgentServerUrls}), without the local
 * one, and brings the memory down to one URL per server in the background (see
 * {@link canonicalizeKnownAgentServerUrls}). The list is returned as remembered, at once: nothing
 * waits on the servers answering.
 */
export function useKnownAgentServerUrls() {
  const known = useQuery({
    queryKey: ['agents', 'known-server-urls'],
    queryFn: readKnownAgentServerUrls,
    useErrorBoundary: false,
  })
  // Once per remembered list per app run: every caller shares the one query, and a rewrite
  // changes the list, which starts the check of the new list (a no-op).
  useQuery({
    // Outside the 'agents' keys on purpose: the many invalidations of those must not ask again.
    queryKey: ['agent-server-urls-canonical', known.data ?? null],
    queryFn: async () => {
      const rewritten = await canonicalizeKnownAgentServerUrls()
      if (rewritten) {
        invalidateQueries(['agents', 'known-server-urls'])
        invalidateQueries(['agents', 'server-url'])
      }
      return rewritten
    },
    enabled: !!known.data?.length,
    staleTime: Infinity,
    cacheTime: Infinity,
    retry: false,
    useErrorBoundary: false,
  })
  return known
}

/**
 * Rewrites the remembered app environments so each server is remembered under one URL: the one
 * the server itself names (see `resolveCanonicalAgentServerUrl`). Returns whether anything changed.
 *
 * A hosted server answers on its gateway path and on its own host names, and an app that had
 * remembered two of them listed that server's agents and chats twice and asked for them twice. A
 * server that does not answer keeps its URL, and so does the last-used choice unless its server
 * names another.
 */
export async function canonicalizeKnownAgentServerUrls(): Promise<boolean> {
  const platform = getAgentsPlatform()
  const storedList = await platform.getSetting(AGENT_SERVER_URLS_KEY)
  const storedLastUsed = await platform.getSetting(AGENT_SERVER_URL_KEY)
  const known = await readKnownAgentServerUrls()
  if (known.length === 0) return false
  const canonical = new Map<string, string>()
  await Promise.all(known.map(async (url) => canonical.set(url, await resolveCanonicalAgentServerUrl(url))))
  const next = Array.from(new Set(known.map((url) => canonical.get(url) ?? url)))
  // The memory may have changed while the servers were being asked (one remembered, one forgotten).
  const current = await readKnownAgentServerUrls()
  if (current.length !== known.length || current.some((url, index) => url !== known[index])) return false
  let changed = false
  const listChanged = next.length !== known.length || next.some((url, index) => url !== known[index])
  // A list that was never stored (the built-in default alone) stays unstored, unless it changed.
  if (listChanged) {
    await platform.setSetting(AGENT_SERVER_URLS_KEY, next)
    changed = true
  } else if (Array.isArray(storedList) && storedList.length !== next.length) {
    // The same servers, stored with spellings that normalize to one: store the clean list.
    await platform.setSetting(AGENT_SERVER_URLS_KEY, next)
    changed = true
  }
  if (typeof storedLastUsed === 'string' && storedLastUsed) {
    const normalized = tryNormalizeAgentServerUrl(storedLastUsed)
    const lastUsed = normalized ? canonical.get(normalized) : undefined
    if (normalized && lastUsed && lastUsed !== normalized) {
      await platform.setSetting(AGENT_SERVER_URL_KEY, lastUsed)
      changed = true
    }
  }
  return changed
}

/**
 * All app environments the app talks to: the locally spawned one first, then the remembered ones.
 *
 * The local server is always present (when running) and is never persisted, so every consumer —
 * the Agents page, the assistant sidebar — sees it without the user doing anything.
 */
export function useAgentServerUrls() {
  const localServerUrl = useLocalAgentServerUrl()
  const known = useKnownAgentServerUrls()

  // Order is meaning: the assistant panel's default agent context is the first agent of the first
  // server, and the app's own local server keeps that spot. The space on screen adds no server of
  // its own here: its agents are found through their mount documents (see useMountedSiteAgents).
  const data = useMemo(() => {
    if (!known.data) return undefined
    const urls = new Set<string>()
    if (localServerUrl.data) urls.add(localServerUrl.data)
    for (const url of known.data) urls.add(url)
    return Array.from(urls)
  }, [known.data, localServerUrl.data])

  return {...known, data}
}

/**
 * The app environments offered wherever a server is chosen (a new agent, a new app, a move): the
 * ones the app talks to, the ones the mount documents of the space on screen name, and the
 * built-in default. It is a list of suggestions, never a limit: the picker also takes a URL.
 * Undefined until the remembered list has loaded.
 */
export function useAgentServerOptions(
  /**
   * What is about to be put on the chosen server. The local app environment is offered only when
   * it runs that: out of the box it runs tools, and neither apps nor agents.
   */
  feature?: AppEnvironmentFeature,
): string[] | undefined {
  const own = useAgentServerUrls()
  const mounts = useSiteAgentMounts(useSiteUidInView())
  const localServerUrl = useLocalAgentServerUrl()
  const localFeatures = useLocalServerFeatures()
  const localOffers = !feature || !!localFeatures.data?.includes(feature)
  return useMemo(() => {
    if (!own.data) return undefined
    const urls = new Set(own.data)
    for (const mount of mounts.data ?? []) urls.add(mount.serverUrl)
    const defaultServerUrl = getDefaultAgentServerUrl()
    if (defaultServerUrl) urls.add(defaultServerUrl)
    if (!localOffers && localServerUrl.data) urls.delete(localServerUrl.data)
    return Array.from(urls)
  }, [own.data, mounts.data, localOffers, localServerUrl.data])
}

/** Account uid of the space whose document is on screen, or the space serving the app; null elsewhere. */
export function useSiteUidInView(): string | null {
  const route = useNavRouteOrNull()
  const originHomeId = useContext(UniversalAppContext).originHomeId
  return (route ? siteUidOfRoute(route) : undefined) ?? originHomeId?.uid ?? null
}

/** One agent mounted in the space on screen, paired with the server its document names. */
export type SpaceAgentOption = {serverUrl: string; agent: AgentInfo}

/**
 * The agents mounted in the space in view, in the order of their documents' paths.
 *
 * A space's agents are its mount documents (see `useSiteAgentMounts`): each one names the agent's
 * id and server, and nothing is asked of any server a document does not name. Each agent is then
 * fetched by id, which the server answers for the owner, a collaborator, or any signed account
 * once the agent is public-read. An agent the account cannot see is simply left out: a visitor
 * gets the agents that were opened to them, not an error where a chat belongs. The queries share
 * their cache key with {@link useAgentDetail}, so opening one in the full view renders from what
 * the panel already loaded.
 *
 * Each agent's sessions are fetched alongside with `ListSessions {agentId}` (first page, newest
 * first), because that is the only way a reader gets to see them: the account-wide `ListSessions`
 * the sidebar otherwise relies on covers agents the account owns or collaborates on, never public
 * ones. They are returned here as list entries (top level only; children nest under their
 * parent's disclosure) for the sidebar to merge into its session list.
 *
 * `isLoading` covers the document query as well as the agent fetches: until the mounts are known
 * there is no way to tell whether the space has agents, and callers that settle their selection
 * on "the agent lists are in" must not settle on that gap.
 */
export function useMountedSiteAgents(accountUid: string | null | undefined): {
  agents: SpaceAgentOption[]
  sessions: AgentSessionListEntry[]
  isLoading: boolean
} {
  const siteUid = useSiteUidInView()
  const mounts = useSiteAgentMounts(siteUid)
  const targets = useMemo(() => (accountUid ? mounts.data ?? [] : []), [accountUid, mounts.data])
  const queries = useQueries({
    queries: targets.map((mount) => ({
      queryKey: ['agents', 'detail', mount.serverUrl, accountUid, mount.agentId],
      queryFn: async () => {
        const res = await sendAgentAction({
          serverUrl: mount.serverUrl,
          accountUid: accountUid!,
          action: {_: 'GetAgent', agentId: mount.agentId},
        })
        if (res._ !== 'GetAgentResponse') throw new Error('Unexpected GetAgent response')
        return res
      },
      retry: false,
      useErrorBoundary: false,
    })),
  })
  const agents: SpaceAgentOption[] = targets.flatMap((mount, index) => {
    const agent = queries[index]?.data?.agent
    // The server must answer with the document's exact id: a server alias is not a mount here.
    return agent && agent.id === mount.agentId ? [{serverUrl: mount.serverUrl, agent}] : []
  })
  // The sidebar shows the newest page only; the agent page pages through the rest. Fetched in
  // parallel with the agents (one round trip, not two), keyed by the mount; an agent that failed
  // to load contributes no rows. The cache key extends the agent's paginated-list key so the same
  // invalidations and optimistic patches reach it, without colliding with the infinite query the
  // agent page owns.
  //
  // Trigger-started sessions are dropped on the server, before the page is cut: the panel hides
  // them anyway, and an agent whose triggers fire often has a newest page made only of them, which
  // left "All agents" saying "No chats yet" while the agent's own filter (already server-filtered)
  // listed its chats.
  const sessionQueries = useQueries({
    queries: targets.map((mount) => ({
      queryKey: [...agentSessionsKey(mount.serverUrl, accountUid, mount.agentId), 'chats', 'sidebar'],
      queryFn: async (): Promise<AgentSessionsPage> => {
        const res = await sendAgentAction({
          serverUrl: mount.serverUrl,
          accountUid: accountUid!,
          action: {
            _: 'ListSessions',
            agentId: mount.agentId,
            includeChildren: false,
            limit: AGENT_SESSIONS_PAGE_SIZE,
            excludeTriggered: true,
          },
        })
        if (res._ !== 'ListSessionsResponse') throw new Error('Unexpected ListSessions response')
        return {sessions: res.sessions.filter((session) => !session.parentSessionId), nextCursor: res.nextCursor}
      },
      retry: false,
      useErrorBoundary: false,
    })),
  })
  const sessions: AgentSessionListEntry[] = agents.flatMap(({serverUrl, agent}) => {
    const index = targets.findIndex((mount) => mount.agentId === agent.id && mount.serverUrl === serverUrl)
    return (sessionQueries[index]?.data?.sessions ?? []).map(
      (session): AgentSessionListEntry => ({serverUrl, session, agent}),
    )
  })
  return {
    agents,
    sessions,
    isLoading:
      (!!siteUid && mounts.isInitialLoading) ||
      queries.some((query) => query.isLoading) ||
      sessionQueries.some((query) => query.isLoading),
  }
}

/**
 * The account's orphan agents (see {@link unmountedOwnedAgents}), wherever they may be: on the
 * app's own servers (the local and remembered ones; on the web, the deployment default) and on
 * the servers the mount documents of the space on screen name. Those are the places an agent from
 * before agents were documents can sit unnoticed, and the one `ListAgents` a client makes beyond
 * the mounted agents, since nothing else can surface them: the agents entry point stays visible
 * and marked while any remain, and the panel's card offers to adopt them.
 */
export function useOrphanAgents(accountUid: string | null | undefined): {
  agents: SpaceAgentOption[]
  /** False while a server has not answered, so a card never flashes in and out. */
  settled: boolean
} {
  const own = useAgentServerUrls()
  const mounts = useSiteAgentMounts(useSiteUidInView())
  const serverUrls = useMemo(() => {
    if (!own.data) return undefined
    const urls = new Set(own.data)
    for (const mount of mounts.data ?? []) urls.add(mount.serverUrl)
    return Array.from(urls)
  }, [own.data, mounts.data])
  const lists = useAgentLists(serverUrls, accountUid)
  const agents = unmountedOwnedAgents(
    (serverUrls ?? []).flatMap((serverUrl, index) => (lists[index]?.data ?? []).map((agent) => ({serverUrl, agent}))),
  )
  const settled = !!accountUid && serverUrls !== undefined && lists.every((query) => query.isSuccess || query.isError)
  return {agents, settled}
}

/** Account uid of the site a route is looking at, when the route is about a document. */
export function siteUidOfRoute(route: NavRoute): string | undefined {
  if (route.key === 'draft') return route.editUid ?? undefined
  if ('id' in route && route.id && typeof route.id === 'object' && 'uid' in route.id) {
    return (route.id as {uid?: string}).uid || undefined
  }
  return undefined
}

/**
 * Remembers an app environment the user just put something on, so its agents keep showing up
 * outside the space they are mounted in, and offers it first the next time a server is chosen.
 * The app's own local server is not remembered: it is always listed while it runs.
 */
export function useRememberAgentServer() {
  return useMutation({
    mutationFn: async (serverUrl: string) => {
      const normalized = normalizeAgentServerUrl(serverUrl)
      const platform = getAgentsPlatform()
      const local = platform.getLocalServerUrl ? await platform.getLocalServerUrl().catch(() => null) : null
      if (local && tryNormalizeAgentServerUrl(local) === normalized) return normalized
      const known = await readKnownAgentServerUrls()
      if (!known.includes(normalized)) await platform.setSetting(AGENT_SERVER_URLS_KEY, [...known, normalized])
      await platform.setSetting(AGENT_SERVER_URL_KEY, normalized)
      return normalized
    },
    onSuccess() {
      invalidateQueries(['agents', 'known-server-urls'])
      invalidateQueries(['agents', 'server-url'])
    },
  })
}

/** Drops a remembered app environment, e.g. one that no longer answers. Its agents are untouched. */
export function useForgetAgentServer() {
  return useMutation({
    mutationFn: async (serverUrl: string) => {
      const platform = getAgentsPlatform()
      const remaining = (await readKnownAgentServerUrls()).filter((url) => url !== serverUrl)
      await platform.setSetting(AGENT_SERVER_URLS_KEY, remaining)
      const lastUsed = await platform.getSetting(AGENT_SERVER_URL_KEY)
      if (typeof lastUsed === 'string' && tryNormalizeAgentServerUrl(lastUsed) === serverUrl) {
        await platform.setSetting(AGENT_SERVER_URL_KEY, remaining[0] || null)
      }
      return remaining
    },
    onSuccess() {
      invalidateQueries(['agents'])
    },
  })
}

/** Loads the app environment used last (the one a new agent goes to by default), else the built-in default. */
export function useAgentServerUrl() {
  return useQuery({
    queryKey: ['agents', 'server-url'],
    queryFn: async () => {
      const stored = await getAgentsPlatform().getSetting(AGENT_SERVER_URL_KEY)
      if (typeof stored !== 'string' || !stored) return getDefaultAgentServerUrl()
      return tryNormalizeAgentServerUrl(stored) || getDefaultAgentServerUrl()
    },
    useErrorBoundary: false,
  })
}

/** Persists the app environment to use by default; the mobile app's single-server setting. */
export function useSetAgentServerUrl() {
  return useMutation({
    mutationFn: async (serverUrl: string) => {
      const normalized = normalizeAgentServerUrl(serverUrl)
      await getAgentsPlatform().setSetting(AGENT_SERVER_URL_KEY, normalized)
      return normalized
    },
    onSuccess() {
      invalidateQueries(['agents'])
    },
  })
}

/** Polls the configured app environment's status endpoint. */
export function useAgentServerHealth(serverUrl: string | undefined) {
  return useQuery({
    queryKey: ['agents', 'health', serverUrl],
    queryFn: () => getAgentServerHealth(serverUrl || getDefaultAgentServerUrl() || ''),
    enabled: !!serverUrl,
    // Health has no change events, so it keeps a slow foreground poll — it is both the
    // connectivity indicator and how a server coming back from a restart is noticed.
    refetchInterval: AGENT_HEALTH_REFETCH_INTERVAL_MS,
    retry: false,
    useErrorBoundary: false,
  })
}

/**
 * Ensures the desktop's local Seed node is peered with the app environment's HM node.
 *
 * Agents publish documents/comments to their configured `hmServerUrl` — a different node than the desktop's
 * local embedded daemon. Discovery only queries the node's current set of connected peers, so unless the
 * local node is peered with the HM node that actually holds the content, discovery has nowhere to fetch it
 * from and clicked links stay stuck on a loading spinner. Connecting the local node to the HM server adds it
 * to that peer set so discovery can sync agent-created content directly from it. Best-effort and periodic;
 * failures are non-fatal.
 */
export function useConnectLocalNodeToAgentHmServer(serverUrl: string | undefined) {
  const health = useAgentServerHealth(serverUrl)
  const hmServerUrl = health.data?.hmServerUrl
  const canConnect = !!getAgentsPlatform().connectToHmServer
  return useQuery({
    queryKey: ['agents', 'hm-server-connect', hmServerUrl],
    enabled: !!hmServerUrl && canConnect,
    // Peering is a keep-alive with no event source; a slow foreground poll re-pins it.
    refetchInterval: AGENT_HEALTH_REFETCH_INTERVAL_MS,
    retry: false,
    useErrorBoundary: false,
    queryFn: async () => {
      if (!hmServerUrl) return null
      return connectLocalNodeToAgentHmServer(hmServerUrl)
    },
  })
}

/** Peers the local node with an agent HM server so discovery can sync content directly from it. */
async function connectLocalNodeToAgentHmServer(hmServerUrl: string): Promise<{peerId: string; addrs: string[]} | null> {
  const connectToHmServer = getAgentsPlatform().connectToHmServer
  if (!connectToHmServer) return null
  return connectToHmServer(hmServerUrl)
}

/**
 * Syncs a newly created agent's HM account onto the local node so it can immediately be searched and
 * @mentioned. The agent account profile/home is published to the app environment's HM node, so we first peer the
 * local node with that HM node (same logic as {@link useConnectLocalNodeToAgentHmServer}) and then discover the
 * account recursively — its profile lives in the account subtree. Best-effort and fire-and-forget; failures
 * are non-fatal and logged under `[agents-discovery]`.
 */
export async function syncAgentAccountToLocalNode(serverUrl: string | undefined, accountUid: string): Promise<void> {
  const discoveryId = `hm://${accountUid}/**`
  const platform = getAgentsPlatform()
  const targetServerUrl = serverUrl || getDefaultAgentServerUrl()
  if (!platform.discoverEntity || !targetServerUrl) return
  try {
    const health = await getAgentServerHealth(targetServerUrl)
    if (health.hmServerUrl) await connectLocalNodeToAgentHmServer(health.hmServerUrl)
    console.info('[agents-discovery] syncing new agent account to local node', {id: discoveryId})
    const resp = await platform.discoverEntity(discoveryId)
    console.info('[agents-discovery] agent account discovery scheduled', {
      id: discoveryId,
      state: resp.state,
      version: resp.version || '(pending)',
    })
  } catch (error) {
    console.warn('[agents-discovery] failed to sync agent account to local node', {
      id: discoveryId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Peers the local node with every configured server's HM node — the multi-server counterpart of
 * {@link useConnectLocalNodeToAgentHmServer}, sharing its query keys so the two never double-connect.
 */
function useConnectLocalNodeToAgentHmServers(serverUrls: string[] | undefined) {
  const healthQueries = useAgentServerHealths(serverUrls)
  const canConnect = !!getAgentsPlatform().connectToHmServer
  const hmServerUrls = useMemo(() => {
    const urls = new Set<string>()
    for (const query of healthQueries) {
      const hmServerUrl = query.data?.hmServerUrl
      if (hmServerUrl) urls.add(hmServerUrl)
    }
    return Array.from(urls).sort()
  }, [healthQueries])
  return useQueries({
    queries: hmServerUrls.map((hmServerUrl) => ({
      queryKey: ['agents', 'hm-server-connect', hmServerUrl],
      enabled: canConnect,
      // Peering is a keep-alive with no event source; a slow foreground poll re-pins it.
      refetchInterval: AGENT_HEALTH_REFETCH_INTERVAL_MS,
      retry: false,
      useErrorBoundary: false,
      queryFn: async () => connectLocalNodeToAgentHmServer(hmServerUrl),
    })),
  })
}

/**
 * Lists the signed-in account's uploaded HM account keys on each configured server — the
 * multi-server counterpart of {@link useSigningIdentities}, sharing its query keys.
 */
function useSigningIdentityLists(serverUrls: string[] | undefined, accountUid: string | null | undefined) {
  return useQueries({
    queries: (serverUrls || []).map((serverUrl) => ({
      queryKey: ['agents', 'signing-identities', serverUrl, accountUid, undefined],
      queryFn: async (): Promise<SigningIdentity[]> => {
        if (!accountUid) return []
        const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'ListSigningIdentities'}})
        if (res._ !== 'ListSigningIdentitiesResponse') throw new Error('Unexpected ListSigningIdentities response')
        return res.identities
      },
      enabled: !!accountUid,
      retry: false,
      useErrorBoundary: false,
    })),
  })
}

/**
 * Keeps every account the agents surface can author as synced on the local HM node for as long as
 * an agents page is on screen.
 *
 * Mentions and hm:// navigation elsewhere in the app only resolve accounts the local node has
 * synced, but agent signing accounts live on the app environment's HM node (or a shared agent owner's
 * node) — so without this, the user could watch an agent publish as an account and still be unable
 * to @mention it or open its site. This extends the existing screen-driven sync used for session
 * references ({@link subscribeToAgentReferences}) and resource pages: `platform.subscribeToEntity`
 * holds a live discovery subscription while the page stays mounted, and the daemon's hot-task TTL
 * retires it after navigation. A one-shot discover ({@link syncAgentAccountToLocalNode}) is not
 * enough here — it can race the HM-server peering or settle before new content is published.
 *
 * Three account sets, gathered across every configured server:
 * - the signed-in account's own signing identities (the "App environment accounts" dialog set),
 *   subscribed recursively so their sites arrive whole;
 * - the granted signing identities of agents shared with this account (`ListSigningIdentities`
 *   scoped by agentId returns exactly the granted set for collaborators), also recursive;
 * - the owner accounts behind shared agents and pending invites, non-recursive — enough for their
 *   names and avatars to render.
 *
 * Only a platform with a local HM node participates; on the web every query stays disabled and
 * nothing subscribes.
 */
export function useAgentAccountsSync() {
  const platform = getAgentsPlatform()
  const canSync = !!platform.subscribeToEntity
  const accountUid = platform.useAccountUid()
  const serverUrlsQuery = useAgentServerUrls()
  const serverUrls = useMemo(() => (canSync ? serverUrlsQuery.data || [] : []), [canSync, serverUrlsQuery.data])

  // Discovery only fetches from connected peers, so keep the local node peered with every
  // configured server's HM node — not just the one an open session already peers with.
  useConnectLocalNodeToAgentHmServers(serverUrls)

  const agentQueries = useAgentLists(serverUrls, accountUid)
  const inviteQueries = useAgentInviteLists(serverUrls, accountUid)
  const ownIdentityQueries = useSigningIdentityLists(serverUrls, accountUid)

  // Owned agents can only be granted the account's own keys, which the unscoped lists already
  // cover — only shared agents need the per-agent granted set fetched.
  const sharedAgents = useMemo(
    () =>
      serverUrls.flatMap((serverUrl, index) =>
        (agentQueries[index]?.data || [])
          .filter((agent) => agent.accessRole && agent.accessRole !== 'owner')
          .map((agent) => ({serverUrl, agentId: agent.id, ownerAccountId: agent.account})),
      ),
    [agentQueries, serverUrls],
  )

  const sharedIdentityQueries = useQueries({
    queries: sharedAgents.map(({serverUrl, agentId}) => ({
      queryKey: ['agents', 'signing-identities', serverUrl, accountUid, agentId],
      queryFn: async (): Promise<SigningIdentity[]> => {
        if (!accountUid) return []
        const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'ListSigningIdentities', agentId}})
        if (res._ !== 'ListSigningIdentitiesResponse') throw new Error('Unexpected ListSigningIdentities response')
        return res.identities
      },
      enabled: !!accountUid,
      retry: false,
      useErrorBoundary: false,
    })),
  })

  const {authorUids, profileUids} = useMemo(() => {
    const authors = new Set<string>()
    for (const query of [...ownIdentityQueries, ...sharedIdentityQueries]) {
      for (const identity of query.data || []) {
        // Never derive a principal from identity.name — secret names only coincidentally embed a
        // uid prefix. accountId is the principal; identities without one cannot be synced.
        if (identity.accountId) authors.add(identity.accountId)
      }
    }
    const profiles = new Set<string>()
    for (const {ownerAccountId} of sharedAgents) {
      if (ownerAccountId) profiles.add(ownerAccountId)
    }
    for (const query of inviteQueries) {
      for (const invite of query.data || []) {
        if (invite.ownerAccountId) profiles.add(invite.ownerAccountId)
      }
    }
    for (const uid of Array.from(authors)) profiles.delete(uid)
    return {authorUids: Array.from(authors).sort(), profileUids: Array.from(profiles).sort()}
  }, [ownIdentityQueries, sharedIdentityQueries, sharedAgents, inviteQueries])

  // Re-subscribe only when the account sets actually change, not on every poll-driven render.
  const subscriptionsKey = `${authorUids.join(',')}|${profileUids.join(',')}`
  const targetsRef = useRef<{uid: string; recursive: boolean}[]>([])
  targetsRef.current = [
    ...authorUids.map((uid) => ({uid, recursive: true})),
    ...profileUids.map((uid) => ({uid, recursive: false})),
  ]

  useEffect(() => {
    const subscribeToEntity = getAgentsPlatform().subscribeToEntity
    if (!subscribeToEntity) return
    const targets = targetsRef.current
    if (targets.length === 0) return
    console.info('[agents-discovery] agents UI on screen — syncing signable accounts to local node', {
      authorAccounts: targets.filter(({recursive}) => recursive).map(({uid}) => uid),
      profileAccounts: targets.filter(({recursive}) => !recursive).map(({uid}) => uid),
    })
    const subscriptions = targets.flatMap(({uid, recursive}) => {
      const id = unpackHmId(`hm://${uid}`)
      if (!id) return []
      const discoveryId = `hm://${uid}${recursive ? '/**' : ''}`
      console.info('[agents-discovery] keeping agent account synced on local node', {id: discoveryId})
      return [
        subscribeToEntity(
          {id, recursive},
          {
            onError: (error) => {
              console.warn('[agents-discovery] agent account sync failed', {
                id: discoveryId,
                error: error instanceof Error ? error.message : String(error),
              })
            },
          },
        ),
      ]
    })
    return () => {
      console.info('[agents-discovery] agents UI left screen — releasing agent account subscriptions', {
        count: subscriptions.length,
      })
      subscriptions.forEach((subscription) => subscription.unsubscribe())
    }
  }, [subscriptionsKey])
}

/** Lists agents for the selected account on the configured server. */
export function useAgentList(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useQuery({
    queryKey: ['agents', 'list', serverUrl, accountUid],
    queryFn: async () => {
      if (!serverUrl || !accountUid) return []
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'ListAgents'}})
      if (res._ !== 'ListAgentsResponse') throw new Error('Unexpected ListAgents response')
      return res.agents
    },
    enabled: !!serverUrl && !!accountUid,
    retry: false,
    useErrorBoundary: false,
  })
}

/** Lists pending agent invitations on one configured server. */
export function useAgentInvites(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useQuery({
    queryKey: ['agents', 'invites', serverUrl, accountUid],
    queryFn: async () => {
      if (!serverUrl || !accountUid) return []
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'ListAgentInvites'}})
      if (res._ !== 'ListAgentInvitesResponse') throw new Error('Unexpected ListAgentInvites response')
      return res.invites
    },
    enabled: !!serverUrl && !!accountUid,
    retry: false,
    useErrorBoundary: false,
  })
}

/** Lists pending invitations for each configured server. */
export function useAgentInviteLists(serverUrls: string[] | undefined, accountUid: string | null | undefined) {
  return useQueries({
    queries: (serverUrls || []).map((serverUrl) => ({
      queryKey: ['agents', 'invites', serverUrl, accountUid],
      queryFn: async () => {
        if (!accountUid) return []
        const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'ListAgentInvites'}})
        if (res._ !== 'ListAgentInvitesResponse') throw new Error('Unexpected ListAgentInvites response')
        return res.invites
      },
      enabled: !!accountUid,
      retry: false,
      useErrorBoundary: false,
    })),
  })
}

/** Lists agents for each configured server. */
export function useAgentLists(serverUrls: string[] | undefined, accountUid: string | null | undefined) {
  return useQueries({
    queries: (serverUrls || []).map((serverUrl) => ({
      queryKey: ['agents', 'list', serverUrl, accountUid],
      queryFn: async () => {
        if (!accountUid) return []
        const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'ListAgents'}})
        if (res._ !== 'ListAgentsResponse') throw new Error('Unexpected ListAgents response')
        return res.agents
      },
      enabled: !!accountUid,
      retry: false,
      useErrorBoundary: false,
    })),
  })
}

/** Polls health for each configured server. */
export function useAgentServerHealths(serverUrls: string[] | undefined) {
  return useQueries({
    queries: (serverUrls || []).map((serverUrl) => ({
      queryKey: ['agents', 'health', serverUrl],
      queryFn: () => getAgentServerHealth(serverUrl),
      enabled: !!serverUrl,
      // Health has no change events; see useAgentServerHealth.
      refetchInterval: AGENT_HEALTH_REFETCH_INTERVAL_MS,
      retry: false,
      useErrorBoundary: false,
    })),
  })
}

/**
 * Whether the account has at least one agent to talk to, across every configured server.
 *
 * The assistant entry points key off this rather than off server availability: the desktop always
 * runs a local server, so "a server exists" is always true and says nothing about whether there is
 * anything to chat with. A server with no agents cannot start a session.
 *
 * The space in view counts too. A visitor owns no agents and collaborates on none, so every list
 * comes back empty for them — without this they would be told there is nothing to chat with while
 * standing in a space that publishes agents.
 */
export function useHasAnyAgent(serverUrls: string[] | undefined, accountUid: string | null | undefined) {
  const agentLists = useAgentLists(serverUrls, accountUid)
  const spaceAgents = useMountedSiteAgents(accountUid)
  const hasAgents = spaceAgents.agents.length > 0 || agentLists.some((query) => (query.data?.length || 0) > 0)
  // "No agents" is only meaningful once every server has answered. Treating the in-flight state as
  // empty would hide the assistant on each launch and discard the restored sidebar state.
  const isSettled =
    serverUrls !== undefined &&
    !spaceAgents.isLoading &&
    (agentLists.length === 0 || agentLists.every((query) => query.isSuccess || query.isError))
  return {hasAgents, isSettled}
}

/** Lists configured model providers for the selected account or a shared agent's owner. */
export function useModelProviders(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  agentId?: string,
) {
  return useQuery({
    queryKey: ['agents', 'providers', serverUrl, accountUid, agentId],
    queryFn: async () => {
      if (!serverUrl || !accountUid) return []
      const res = await sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'ListModelProviders', ...(agentId ? {agentId} : {})},
      })
      if (res._ !== 'ListModelProvidersResponse') throw new Error('Unexpected ListModelProviders response')
      return res.providers
    },
    enabled: !!serverUrl && !!accountUid,
    retry: false,
    useErrorBoundary: false,
  })
}

/** Lists remote models available from one configured provider. */
export function useProviderModels(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  provider: string | undefined,
  agentId?: string,
) {
  return useQuery({
    queryKey: ['agents', 'provider-models', serverUrl, accountUid, provider, agentId],
    queryFn: async () => {
      if (!serverUrl || !accountUid || !provider) return []
      const res = await sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'ListProviderModels', provider, ...(agentId ? {agentId} : {})},
      })
      if (res._ !== 'ListProviderModelsResponse') throw new Error('Unexpected ListProviderModels response')
      return res.models
    },
    enabled: !!serverUrl && !!accountUid && !!provider,
    // Provider model catalogs change rarely, so keep them fresh for a while and
    // retain them in cache across dialog open/close so reopening a model
    // dropdown is instant instead of re-fetching the full list every time.
    staleTime: 60 * 60 * 1000,
    cacheTime: 24 * 60 * 60 * 1000,
    retry: false,
    useErrorBoundary: false,
  })
}

/**
 * Re-lists a provider's models, asking the server to skip its own caches too, and
 * replaces the cached catalog so every model dropdown sees the fresh list.
 */
export function useRefreshProviderModels(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (provider: string) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const res = await sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'ListProviderModels', provider, refresh: true},
      })
      if (res._ !== 'ListProviderModelsResponse') throw new Error('Unexpected ListProviderModels response')
      return res.models
    },
    onSuccess(models, provider) {
      getQueryClient().setQueryData(['agents', 'provider-models', serverUrl, accountUid, provider, undefined], models)
      // Agent-scoped copies of this catalog refetch against the server's refreshed state.
      invalidateQueries(['agents', 'provider-models', serverUrl, accountUid, provider])
    },
  })
}

/**
 * Fetches the model catalogs of several providers at once, keyed by provider
 * name. Shares query keys (and therefore cache) with {@link useProviderModels}.
 * A provider whose catalog has not loaded (or failed) maps to undefined so
 * callers can treat it as "unknown" rather than "empty".
 */
export function useProviderModelCatalogs(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  providerNames: string[],
  agentId?: string,
): Record<string, ProviderModelInfo[] | undefined> {
  const results = useQueries({
    queries: providerNames.map((provider) => ({
      queryKey: ['agents', 'provider-models', serverUrl, accountUid, provider, agentId],
      queryFn: async (): Promise<ProviderModelInfo[]> => {
        if (!serverUrl || !accountUid || !provider) return []
        const res = await sendAgentAction({
          serverUrl,
          accountUid,
          action: {_: 'ListProviderModels', provider, ...(agentId ? {agentId} : {})},
        })
        if (res._ !== 'ListProviderModelsResponse') throw new Error('Unexpected ListProviderModels response')
        return res.models
      },
      enabled: !!serverUrl && !!accountUid && !!provider,
      staleTime: 60 * 60 * 1000,
      cacheTime: 24 * 60 * 60 * 1000,
      retry: false,
      useErrorBoundary: false,
    })),
  })
  const catalogs: Record<string, ProviderModelInfo[] | undefined> = {}
  providerNames.forEach((name, index) => {
    catalogs[name] = results[index]?.data
  })
  return catalogs
}

/** Lists uploaded HM account keys for the selected account or a shared agent's owner. */
export function useSigningIdentities(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  agentId?: string,
) {
  return useQuery({
    queryKey: ['agents', 'signing-identities', serverUrl, accountUid, agentId],
    queryFn: async (): Promise<SigningIdentity[]> => {
      if (!serverUrl || !accountUid) return []
      const res = await sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'ListSigningIdentities', ...(agentId ? {agentId} : {})},
      })
      if (res._ !== 'ListSigningIdentitiesResponse') throw new Error('Unexpected ListSigningIdentities response')
      return res.identities
    },
    enabled: !!serverUrl && !!accountUid,
    retry: false,
    useErrorBoundary: false,
  })
}

/** Generates a server-side HM account key for future signing tools. */
export function useCreateSigningIdentity(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (label?: string) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'CreateSigningIdentity', label, clientRequestId: randomUUID()},
      })
    },
    onSuccess(result) {
      invalidateQueries(['agents', 'signing-identities'])
      // The new agent account profile/home was just published to the server's HM node. Sync it onto the
      // local node so it can be searched and @mentioned right away (covers both the create-agent flow and
      // the Tools-tab "New account" workflow).
      if (result._ === 'CreateSigningIdentityResponse' && result.identity.accountId) {
        void syncAgentAccountToLocalNode(serverUrl, result.identity.accountId)
      }
    },
  })
}

/**
 * Imports an existing HM account key (a decrypted `.hmkey.json` seed) for the server to sign with.
 *
 * The seed travels inside the signed action envelope to the app environment, which stores it in its
 * own encrypted secrets store — callers are responsible for warning the user when that server is
 * not their local machine. Unlike creation, the server publishes nothing for imported keys.
 */
export function useImportSigningIdentity(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({seed, label}: {seed: Uint8Array; label?: string}) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const res = await sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'ImportSigningIdentity', seed, ...(label ? {label} : {}), clientRequestId: randomUUID()},
      })
      if (res._ !== 'ImportSigningIdentityResponse') throw new Error('Unexpected ImportSigningIdentity response')
      return res.identity
    },
    onSuccess(identity) {
      invalidateQueries(['agents', 'signing-identities'])
      // The imported account usually already exists on the network; make sure the local node can
      // resolve it (search, @mentions) the same way created agent accounts are synced.
      if (identity.accountId) void syncAgentAccountToLocalNode(serverUrl, identity.accountId)
    },
  })
}

/** Renames a server-side HM account key and republishes its profile, optionally setting a new avatar. */
export function useUpdateSigningIdentity(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({name, label, icon}: {name: string; label: string; icon?: SigningIdentityIcon}) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({serverUrl, accountUid, action: {_: 'UpdateSigningIdentity', name, label, icon}})
    },
    onSuccess(result) {
      invalidateQueries(['agents', 'signing-identities'])
      // The profile (name/avatar) was republished to the app environment's HM node. Re-sync it onto the local
      // node and refresh the account metadata so the new icon/name shows in the UI without a manual reload.
      if (result._ === 'UpdateSigningIdentityResponse' && result.identity.accountId) {
        const updatedAccountId = result.identity.accountId
        void syncAgentAccountToLocalNode(serverUrl, updatedAccountId)
        invalidateQueries([queryKeys.ACCOUNT, updatedAccountId])
      }
    },
  })
}

/** Deletes a server-side HM account key. */
export function useDeleteSigningIdentity(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (name: string) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({serverUrl, accountUid, action: {_: 'DeleteSigningIdentity', name}})
    },
    async onMutate(name) {
      if (!serverUrl || !accountUid) return undefined
      return applyOptimisticUpdates([
        {
          queryKey: ['agents', 'signing-identities', serverUrl, accountUid],
          update: (old: any) =>
            Array.isArray(old) ? old.filter((identity: SigningIdentity) => identity.name !== name) : old,
        },
      ])
    },
    onError(_error, _name, rollback) {
      rollback?.()
    },
    onSettled() {
      invalidateQueries(['agents', 'signing-identities'])
    },
  })
}

/** Lists configured model providers for each configured server. */
export function useModelProviderLists(serverUrls: string[] | undefined, accountUid: string | null | undefined) {
  return useQueries({
    queries: (serverUrls || []).map((serverUrl) => ({
      queryKey: ['agents', 'providers', serverUrl, accountUid],
      queryFn: async (): Promise<ModelProviderInfo[]> => {
        if (!accountUid) return []
        const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'ListModelProviders'}})
        if (res._ !== 'ListModelProvidersResponse') throw new Error('Unexpected ListModelProviders response')
        return res.providers
      },
      enabled: !!accountUid,
      retry: false,
      useErrorBoundary: false,
    })),
  })
}

/** Deletes a configured model provider and its API key secret. */
export function useDeleteModelProvider(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (name: string) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({serverUrl, accountUid, action: {_: 'DeleteModelProvider', name}})
    },
    async onMutate(name) {
      if (!serverUrl || !accountUid) return undefined
      return applyOptimisticUpdates([
        {
          queryKey: ['agents', 'providers', serverUrl, accountUid],
          update: (old: any) =>
            Array.isArray(old) ? old.filter((provider: ModelProviderInfo) => provider.name !== name) : old,
        },
      ])
    },
    onError(_error, _name, rollback) {
      rollback?.()
    },
    onSettled() {
      invalidateQueries(['agents', 'providers'])
      invalidateQueries(['agents', 'provider-models'])
    },
  })
}

/** Stores an API key (or references OAuth credentials) and configures a model provider. */
export function useSaveModelProvider(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({
      type,
      name,
      apiKey,
      baseUrl,
      oauthSecretName,
    }: {
      type: ModelProviderType
      name: string
      apiKey: string
      /** Custom endpoint for self-hosted/custom providers (e.g. Ollama). */
      baseUrl?: string
      /**
       * Server-side OAuth credentials secret from a completed subscription
       * sign-in (`useStartProviderOAuth`). When set, the provider is saved in
       * subscription auth mode and no API key secret is written.
       */
      oauthSecretName?: string
    }) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const providerName = name.trim()
      if (!providerName) throw new Error('Provider name is required')
      if (oauthSecretName) {
        // The OAuth credentials already live server-side; just reference them.
        return sendAgentAction({
          serverUrl,
          accountUid,
          action: {
            _: 'SetModelProvider',
            name: providerName,
            provider: {type, authMode: 'subscription', secretRefs: {oauth: oauthSecretName}},
          },
        })
      }
      const trimmed = apiKey.trim()
      // Only guard the secret transport when a key is actually being sent; local
      // providers (Ollama/custom) can be saved without one.
      if (trimmed && !isSafeAgentServerSecretTarget(serverUrl)) {
        throw new Error('Refusing to send API key to a non-local HTTP app environment. Use HTTPS for remote servers.')
      }
      const trimmedBaseUrl = baseUrl?.trim() || undefined
      const provider: ModelProviderConfig = {type}
      if (trimmedBaseUrl) provider.baseUrl = trimmedBaseUrl
      if (trimmed) {
        const secretName = `${providerName}-api-key`
        await sendAgentAction({
          serverUrl,
          accountUid,
          action: {
            _: 'SetSecret',
            name: secretName,
            value: new TextEncoder().encode(trimmed),
            metadata: {provider: type},
          },
        })
        provider.secretRefs = {apiKey: secretName}
      }
      return sendAgentAction({
        serverUrl,
        accountUid,
        action: {
          _: 'SetModelProvider',
          name: providerName,
          provider,
        },
      })
    },
    onSuccess() {
      invalidateQueries(['agents', 'providers'])
      invalidateQueries(['agents', 'provider-models'])
    },
  })
}

/**
 * Starts a subscription OAuth sign-in (OpenAI: “Sign in with ChatGPT”) on the
 * app environment. Returns the browser URL to open; completion is observed with
 * `useProviderOAuthStatus`, and `useSubmitProviderOAuthCode` covers servers the
 * browser redirect cannot reach (the user pastes the redirect URL instead).
 */
export function useStartProviderOAuth(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (providerType: ModelProviderType) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'StartProviderOAuth', providerType}})
      if (res._ !== 'StartProviderOAuthResponse') throw new Error('Unexpected StartProviderOAuth response')
      return res
    },
  })
}

/** Polls a pending subscription sign-in until it completes or fails. */
export function useProviderOAuthStatus(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  loginId: string | undefined,
) {
  return useQuery({
    queryKey: ['agents', 'provider-oauth', serverUrl, accountUid, loginId],
    queryFn: async () => {
      if (!serverUrl || !accountUid || !loginId) return undefined
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'GetProviderOAuthStatus', loginId}})
      if (res._ !== 'ProviderOAuthStatusResponse') throw new Error('Unexpected GetProviderOAuthStatus response')
      return res
    },
    enabled: !!serverUrl && !!accountUid && !!loginId,
    refetchInterval: (data) => (data?.status === 'pending' ? 1500 : false),
    retry: false,
    useErrorBoundary: false,
  })
}

/** Submits a manually pasted authorization code (or redirect URL) to a pending sign-in. */
export function useSubmitProviderOAuthCode(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({loginId, code}: {loginId: string; code: string}) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const trimmed = code.trim()
      if (!trimmed) throw new Error('Paste the authorization code or redirect URL first')
      return sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'SubmitProviderOAuthCode', loginId, code: trimmed},
      })
    },
    onSuccess(_res, {loginId}) {
      invalidateQueries(['agents', 'provider-oauth', serverUrl, accountUid, loginId])
    },
  })
}

/** Cancels a pending subscription sign-in. */
export function useCancelProviderOAuth(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (loginId: string) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({serverUrl, accountUid, action: {_: 'CancelProviderOAuth', loginId}})
    },
    onSuccess(_res, loginId) {
      invalidateQueries(['agents', 'provider-oauth', serverUrl, accountUid, loginId])
    },
  })
}

/** Stores an OpenAI API key and configures the default desktop-test provider. */
export function useSaveOpenAIProvider(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (apiKey: string) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      if (!isSafeAgentServerSecretTarget(serverUrl)) {
        throw new Error('Refusing to send API key to a non-local HTTP app environment. Use HTTPS for remote servers.')
      }
      const trimmed = apiKey.trim()
      if (!trimmed) throw new Error('OpenAI API key is required')
      await sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'SetSecret', name: 'openai-api-key', value: new TextEncoder().encode(trimmed)},
      })
      return sendAgentAction({
        serverUrl,
        accountUid,
        action: {
          _: 'SetModelProvider',
          name: 'desktop-test',
          provider: {type: 'openai', secretRefs: {apiKey: 'openai-api-key'}},
        },
      })
    },
    onSuccess() {
      invalidateQueries(['agents', 'providers'])
      invalidateQueries(['agents', 'provider-models'])
    },
  })
}

/** Ensures a simple provider exists for manual desktop testing. */
export function useEnsureAgentProvider(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async () => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({
        serverUrl,
        accountUid,
        action: {
          _: 'SetModelProvider',
          name: 'desktop-test',
          provider: {type: 'openai', secretRefs: {apiKey: 'openai-api-key'}, modelDefaults: {source: 'desktop'}},
        },
      })
    },
  })
}

/** Creates a testable server-hosted agent from the desktop GUI. */
export function useCreateAgent(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (input: Omit<CreateAgent, '_'>) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'CreateAgent', ...input, clientRequestId: input.clientRequestId ?? randomUUID()},
      })
    },
    onSuccess() {
      invalidateQueries(['agents', 'list'])
    },
  })
}

/** Lists everyone with access to one agent, including pending invitations, plus its public-access flags. */
export function useAgentCollaborators(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  agentId: string | undefined,
) {
  return useQuery({
    queryKey: ['agents', 'collaborators', serverUrl, accountUid, agentId],
    queryFn: async (): Promise<{
      collaborators: AgentCollaboratorInfo[]
      publicRead: boolean
      publicChat: boolean
    }> => {
      if (!serverUrl || !accountUid || !agentId) return {collaborators: [], publicRead: false, publicChat: false}
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'ListAgentCollaborators', agentId}})
      if (res._ !== 'ListAgentCollaboratorsResponse') throw new Error('Unexpected collaborator list response')
      return {
        collaborators: res.collaborators,
        publicRead: res.publicRead === true,
        publicChat: res.publicChat === true,
      }
    },
    enabled: !!serverUrl && !!accountUid && !!agentId,
    retry: false,
    useErrorBoundary: false,
  })
}

/** Invites an account or updates an existing collaborator's role. */
export function useInviteAgentCollaborator(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({
      agentId,
      collaboratorAccountId,
      role,
    }: {
      agentId: string
      collaboratorAccountId: string
      role: AgentCollaboratorRole
    }) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'InviteAgentCollaborator', agentId, accountId: collaboratorAccountId, role},
      })
    },
    onSuccess(result, {agentId}) {
      // The response carries the collaborator row — place it directly so the list shows the
      // invite without waiting for a refetch.
      if (result._ === 'InviteAgentCollaboratorResponse') {
        getQueryClient().setQueriesData(
          {queryKey: ['agents', 'collaborators', serverUrl, accountUid, agentId]},
          (old: any) => {
            if (!old || !Array.isArray(old.collaborators)) return old
            const others = old.collaborators.filter(
              (entry: AgentCollaboratorInfo) => entry.accountId !== result.collaborator.accountId,
            )
            return {...old, collaborators: [...others, result.collaborator]}
          },
        )
      }
      invalidateQueries(['agents', 'collaborators', serverUrl, accountUid, agentId])
      invalidateQueries(['agents', 'invites'])
    },
  })
}

/**
 * Optimistically flips one public-access flag everywhere it renders (the agent snapshot and the
 * sharing panel), so the toggle switch settles instantly instead of bouncing while caches refetch.
 */
function optimisticPublicFlagUpdates(
  serverUrl: string,
  accountUid: string,
  agentId: string,
  flag: 'publicRead' | 'publicChat',
  value: boolean,
): Array<{queryKey: unknown[]; update: (old: any) => any}> {
  return [
    {
      queryKey: ['agents', 'detail', serverUrl, accountUid, agentId],
      update: (old: any) => {
        if (!old || old._ !== 'GetAgentResponse') return old
        return {...old, agent: {...old.agent, [flag]: value}}
      },
    },
    {
      queryKey: ['agents', 'collaborators', serverUrl, accountUid, agentId],
      update: (old: any) => (old && typeof old === 'object' ? {...old, [flag]: value} : old),
    },
  ]
}

/** Owner-only: lets every signed account read the agent by id (or makes it private again). */
export function useSetAgentPublicRead(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({agentId, publicRead}: {agentId: string; publicRead: boolean}) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({serverUrl, accountUid, action: {_: 'SetAgentPublicRead', agentId, publicRead}})
    },
    async onMutate({agentId, publicRead}) {
      if (!serverUrl || !accountUid) return undefined
      return applyOptimisticUpdates(
        optimisticPublicFlagUpdates(serverUrl, accountUid, agentId, 'publicRead', publicRead),
      )
    },
    onError(_error, _variables, rollback) {
      rollback?.()
    },
    onSuccess(result) {
      if (result._ === 'SetAgentPublicReadResponse' && serverUrl && accountUid) {
        applyAgentToCaches(serverUrl, accountUid, result.agent)
      }
    },
  })
}

/** Owner-only: lets every signed account chat with a public agent (create and message sessions). */
export function useSetAgentPublicChat(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({agentId, publicChat}: {agentId: string; publicChat: boolean}) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({serverUrl, accountUid, action: {_: 'SetAgentPublicChat', agentId, publicChat}})
    },
    async onMutate({agentId, publicChat}) {
      if (!serverUrl || !accountUid) return undefined
      return applyOptimisticUpdates(
        optimisticPublicFlagUpdates(serverUrl, accountUid, agentId, 'publicChat', publicChat),
      )
    },
    onError(_error, _variables, rollback) {
      rollback?.()
    },
    onSuccess(result) {
      if (result._ === 'SetAgentPublicChatResponse' && serverUrl && accountUid) {
        applyAgentToCaches(serverUrl, accountUid, result.agent)
      }
    },
  })
}

/** Revokes a collaborator or cancels their pending invitation. */
export function useRemoveAgentCollaborator(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({agentId, collaboratorAccountId}: {agentId: string; collaboratorAccountId: string}) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'RemoveAgentCollaborator', agentId, accountId: collaboratorAccountId},
      })
    },
    async onMutate({agentId, collaboratorAccountId}) {
      if (!serverUrl || !accountUid) return undefined
      return applyOptimisticUpdates([
        {
          queryKey: ['agents', 'collaborators', serverUrl, accountUid, agentId],
          update: (old: any) => {
            if (!old || !Array.isArray(old.collaborators)) return old
            return {
              ...old,
              collaborators: old.collaborators.filter(
                (entry: AgentCollaboratorInfo) => entry.accountId !== collaboratorAccountId,
              ),
            }
          },
        },
      ])
    },
    onError(_error, _variables, rollback) {
      rollback?.()
    },
    onSettled(_result, _error, {agentId}) {
      invalidateQueries(['agents', 'collaborators', serverUrl, accountUid, agentId])
      invalidateQueries(['agents', 'invites'])
    },
  })
}

/** Optimistically drops one pending invite row, shared by the accept and decline flows. */
function optimisticInviteRemoval(serverUrl: string, accountUid: string, agentId: string) {
  return applyOptimisticUpdates([
    {
      queryKey: ['agents', 'invites', serverUrl, accountUid],
      update: (old: any) => (Array.isArray(old) ? old.filter((invite: any) => invite.agentId !== agentId) : old),
    },
  ])
}

/** Accepts one pending agent invitation. */
export function useAcceptAgentInvite(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (agentId: string) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({serverUrl, accountUid, action: {_: 'AcceptAgentInvite', agentId}})
    },
    async onMutate(agentId) {
      if (!serverUrl || !accountUid) return undefined
      return optimisticInviteRemoval(serverUrl, accountUid, agentId)
    },
    onError(_error, _agentId, rollback) {
      rollback?.()
    },
    onSettled() {
      invalidateQueries(['agents', 'invites'])
      invalidateQueries(['agents', 'list'])
      invalidateQueries(['agents', 'sessions'])
    },
  })
}

/** Declines one pending agent invitation. */
export function useDeclineAgentInvite(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (agentId: string) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({serverUrl, accountUid, action: {_: 'DeclineAgentInvite', agentId}})
    },
    async onMutate(agentId) {
      if (!serverUrl || !accountUid) return undefined
      return optimisticInviteRemoval(serverUrl, accountUid, agentId)
    },
    onError(_error, _agentId, rollback) {
      rollback?.()
    },
    onSettled() {
      invalidateQueries(['agents', 'invites'])
    },
  })
}

/** Deletes an existing server-hosted agent, dropping it from the cached lists immediately. */
/** Developer tool: takes a mounted agent out of its document on the server; the agent's new id comes back. */
export function useUnmountAgent(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (agentId: string) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'UnmountAgent', agentId}})
      if (res._ !== 'GetAgentResponse') throw new Error('Unexpected UnmountAgent response')
      return res
    },
    onSuccess() {
      invalidateQueries(['agents'])
    },
  })
}

export function useDeleteAgent(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (agentId: string) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({serverUrl, accountUid, action: {_: 'DeleteAgent', agentId}})
    },
    async onMutate(agentId) {
      if (!serverUrl || !accountUid) return undefined
      return applyOptimisticUpdates([
        {
          queryKey: ['agents', 'list', serverUrl, accountUid],
          update: (old: any) => (Array.isArray(old) ? old.filter((agent: AgentInfo) => agent.id !== agentId) : old),
        },
        {
          queryKey: ['agents', 'sessions', serverUrl, accountUid],
          update: (old: any) =>
            Array.isArray(old) ? old.filter((entry: AgentSessionListEntry) => entry.session.agentId !== agentId) : old,
        },
      ])
    },
    onError(_error, _agentId, rollback) {
      rollback?.()
    },
    onSuccess(_result, agentId) {
      getQueryClient().removeQueries(['agents', 'detail', serverUrl, accountUid, agentId])
    },
    onSettled() {
      invalidateQueries(['agents', 'list'])
      invalidateQueries(['agents', 'sessions'])
    },
  })
}

/**
 * Moves one agent to another configured app environment: copies its portable state (definition,
 * memory, authored tools, triggers) to the target, then deletes the original. See
 * {@link moveAgentToServer} for what moves and what each server keeps.
 */
export function useMoveAgent(accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (input: Omit<MoveAgentOptions, 'accountUid' | 'send'>) => {
      if (!accountUid) throw new Error('Select an account first')
      return moveAgentToServer({...input, accountUid})
    },
    onSettled() {
      // The copy may exist even when the mutation errored (e.g. the source delete failed), so
      // refresh agent state on both servers regardless of outcome.
      invalidateQueries(['agents'])
    },
  })
}

/**
 * Fetches one agent's detail and primes the react-query cache so the agent page
 * renders immediately after navigation instead of flashing a loading state.
 */
export async function prefetchAgentDetail(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  agentId: string | undefined,
) {
  if (!serverUrl || !accountUid || !agentId) return
  const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'GetAgent', agentId}})
  if (res._ !== 'GetAgentResponse') throw new Error('Unexpected GetAgent response')
  getQueryClient().setQueryData(['agents', 'detail', serverUrl, accountUid, agentId], res)
  return res
}

/** Loads one agent from the configured server. Its sessions: {@link useAgentSessions}. */
export function useAgentDetail(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  agentId: string | undefined,
) {
  return useQuery({
    queryKey: ['agents', 'detail', serverUrl, accountUid, agentId],
    queryFn: async () => {
      if (!serverUrl || !accountUid || !agentId) return null
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'GetAgent', agentId}})
      if (res._ !== 'GetAgentResponse') throw new Error('Unexpected GetAgent response')
      return res
    },
    enabled: !!serverUrl && !!accountUid && !!agentId,
    retry: false,
    useErrorBoundary: false,
    // Any invalidation that landed while the page was away (a WebSocket gap) must be honored when
    // it comes back, even on the web client, whose defaults never refetch on mount.
    refetchOnMount: true,
  })
}

/**
 * One agent's top-level sessions, newest first, a page at a time (`fetchNextPage` for more).
 *
 * `GetAgent` used to carry every session of the agent. Agents accumulate hundreds, every open
 * client refetched them all on every session event, and the per-row work on the server's single
 * thread was most of its CPU. Children are not listed here: rows nest them under their parent's
 * disclosure ({@link useChildSessions}). The cache key sits under the account-wide sessions prefix,
 * so the WebSocket invalidations and optimistic patches that keep the sidebar current reach this
 * list too.
 */
export function useAgentSessions(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  agentId: string | undefined,
  {excludeTriggered = false}: SessionListFilter = {},
) {
  return useInfiniteQuery({
    // The filtered list is its own cache entry, still under agentSessionsKey so patches reach it.
    queryKey: excludeTriggered
      ? [...agentSessionsKey(serverUrl, accountUid, agentId), 'chats']
      : agentSessionsKey(serverUrl, accountUid, agentId),
    queryFn: async ({pageParam}: {pageParam?: SessionListCursor}): Promise<AgentSessionsPage> => {
      if (!serverUrl || !accountUid || !agentId) return {sessions: []}
      const res = await sendAgentAction({
        serverUrl,
        accountUid,
        action: {
          _: 'ListSessions',
          agentId,
          includeChildren: false,
          limit: AGENT_SESSIONS_PAGE_SIZE,
          ...(excludeTriggered ? {excludeTriggered} : {}),
          ...(pageParam ? {cursor: pageParam} : {}),
        },
      })
      if (res._ !== 'ListSessionsResponse') throw new Error('Unexpected ListSessions response')
      // Filter defensively so a server that ignores includeChildren (older build) never shows a
      // child twice.
      return {sessions: res.sessions.filter((session) => !session.parentSessionId), nextCursor: res.nextCursor}
    },
    getNextPageParam: (last) => last.nextCursor,
    enabled: !!serverUrl && !!accountUid && !!agentId,
    retry: false,
    useErrorBoundary: false,
    // A membership list: a session the runtime created while the page was away must show when it
    // comes back, even on the web client, whose defaults never refetch on mount.
    refetchOnMount: true,
  })
}

/** Lists triggers saved for one agent. */
export function useAgentTriggers(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  agentId: string | undefined,
) {
  return useQuery({
    queryKey: ['agents', 'triggers', serverUrl, accountUid, agentId],
    queryFn: async () => {
      if (!serverUrl || !accountUid || !agentId) return []
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'ListAgentTriggers', agentId}})
      if (res._ !== 'ListAgentTriggersResponse') throw new Error('Unexpected ListAgentTriggers response')
      return res.triggers
    },
    enabled: !!serverUrl && !!accountUid && !!agentId,
    retry: false,
    useErrorBoundary: false,
  })
}

/** Loads one trigger and its created sessions from the configured server. */
export function useAgentTrigger(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  triggerId: string | undefined,
) {
  return useQuery({
    queryKey: ['agents', 'trigger', serverUrl, accountUid, triggerId],
    queryFn: async () => {
      if (!serverUrl || !accountUid || !triggerId) return null
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'GetAgentTrigger', triggerId}})
      if (res._ !== 'GetAgentTriggerResponse') throw new Error('Unexpected GetAgentTrigger response')
      return res
    },
    enabled: !!serverUrl && !!accountUid && !!triggerId,
    retry: false,
    useErrorBoundary: false,
  })
}

/**
 * Lists directory levels of one agent's memory — one query per path, so the Memory tab
 * loads the tree lazily as directories are expanded and a huge memory never forces a full
 * recursive walk on the server (one agent's imported 192k-file tree used to freeze it).
 *
 * No polling: every memory mutation — user actions and agent `memory_*`/upload writes alike —
 * emits an account-change over the WebSocket, and that already invalidates the `['agents']`
 * queries (see {@link useAgentWebSocketSubscription}), so listings refresh the moment memory
 * actually changes.
 */
export function useAgentMemoryDirs(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  agentId: string | undefined,
  paths: string[],
) {
  return useQueries({
    queries: paths.map((path) => ({
      queryKey: ['agents', 'memory', serverUrl, accountUid, agentId, path],
      queryFn: async () => {
        if (!serverUrl || !accountUid || !agentId) return null
        const res = await sendAgentAction({
          serverUrl,
          accountUid,
          action: {_: 'ListAgentMemoryDir', agentId, ...(path ? {path} : {})},
        })
        if (res._ !== 'ListAgentMemoryDirResponse') throw new Error('Unexpected ListAgentMemoryDir response')
        return res
      },
      enabled: !!serverUrl && !!accountUid && !!agentId,
      retry: false,
      useErrorBoundary: false,
    })),
  })
}

/** Lists the tool documents in an agent's ~/tools — authored lambdas with their source, and builtins. */
export function useAgentTools(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  agentId: string | undefined,
) {
  return useQuery({
    queryKey: ['agents', 'tools', serverUrl, accountUid, agentId],
    queryFn: async () => {
      if (!serverUrl || !accountUid || !agentId) return null
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'ListAgentTools', agentId}})
      if (res._ !== 'ListAgentToolsResponse') throw new Error('Unexpected ListAgentTools response')
      return res
    },
    enabled: !!serverUrl && !!accountUid && !!agentId,
    retry: false,
    useErrorBoundary: false,
  })
}

/** Creates, edits, or atomically renames an authored tool document. */
export function useSaveAgentTool(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({
      agentId,
      tool,
      previousName,
    }: {
      agentId: string
      tool: AgentToolInput
      previousName?: string
    }) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const res = await sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'SaveAgentTool', agentId, tool, ...(previousName ? {previousName} : {})},
      })
      if (res._ !== 'SaveAgentToolResponse') throw new Error('Unexpected SaveAgentTool response')
      return res
    },
    onSuccess() {
      invalidateQueries(['agents', 'tools'])
    },
  })
}

/** Permanently deletes an authored tool document. */
export function useDeleteAgentTool(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({agentId, name}: {agentId: string; name: string}) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'DeleteAgentTool', agentId, name}})
      if (res._ !== 'DeleteAgentToolResponse') throw new Error('Unexpected DeleteAgentTool response')
      return res
    },
    async onMutate({agentId, name}) {
      if (!serverUrl || !accountUid) return undefined
      return applyOptimisticUpdates([
        {
          queryKey: ['agents', 'tools', serverUrl, accountUid, agentId],
          update: (old: any) => {
            if (!old || !Array.isArray(old.tools)) return old
            return {...old, tools: old.tools.filter((tool: {name: string}) => tool.name !== name)}
          },
        },
      ])
    },
    onError(_error, _variables, rollback) {
      rollback?.()
    },
    onSettled() {
      invalidateQueries(['agents', 'tools'])
    },
  })
}

/** The account's MCP servers, with the tools each advertised at its last discovery. */
export function useMcpServers(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useQuery({
    queryKey: ['agents', 'mcp-servers', serverUrl, accountUid],
    queryFn: async (): Promise<McpServerInfo[]> => {
      if (!serverUrl || !accountUid) return []
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'ListMcpServers'}})
      if (res._ !== 'ListMcpServersResponse') throw new Error('Unexpected ListMcpServers response')
      return res.servers
    },
    enabled: !!serverUrl && !!accountUid,
    retry: false,
    useErrorBoundary: false,
  })
}

/** Input for connecting or editing an MCP server; the auth header value travels as an encrypted secret. */
export type SaveMcpServerInput = {
  name: string
  url: string
  transport?: McpServerTransport
  authHeaderName?: string
  authHeaderValue?: string
}

/**
 * Saves an MCP server. The server connects to it immediately and the response carries what it
 * found, so callers can show "connected, N tools" or the exact failure without another request.
 */
export function useSaveMcpServer(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({name, url, transport, authHeaderName, authHeaderValue}: SaveMcpServerInput) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const serverName = name.trim()
      if (!serverName) throw new Error('Server name is required')
      const trimmedUrl = url.trim()
      if (!trimmedUrl) throw new Error('Server URL is required')
      const config: McpServerConfig = {url: trimmedUrl}
      if (transport) config.transport = transport
      const headerName = authHeaderName?.trim() || 'Authorization'
      const headerValue = authHeaderValue?.trim()
      if (headerValue) {
        if (!isSafeAgentServerSecretTarget(serverUrl)) {
          throw new Error(
            'Refusing to send a secret header to a non-local HTTP app environment. Use HTTPS for remote servers.',
          )
        }
        const secretName = `mcp-${serverName}-${headerName.toLowerCase()}`
        await sendAgentAction({
          serverUrl,
          accountUid,
          action: {
            _: 'SetSecret',
            name: secretName,
            value: new TextEncoder().encode(headerValue),
            metadata: {kind: 'mcp-header', server: serverName, header: headerName},
          },
        })
        config.secretRefs = {[headerName]: secretName}
      }
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'SetMcpServer', name: serverName, config}})
      if (res._ !== 'SetMcpServerResponse') throw new Error('Unexpected SetMcpServer response')
      return res.server
    },
    onSuccess(server) {
      upsertMcpServerInCaches(serverUrl, accountUid, server)
      invalidateQueries(['agents', 'tools'])
    },
  })
}

/** Places a fresh MCP server row into the cached list (replacing its previous entry, if any). */
function upsertMcpServerInCaches(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  server: McpServerInfo,
): void {
  if (!serverUrl || !accountUid) return
  getQueryClient().setQueriesData({queryKey: ['agents', 'mcp-servers', serverUrl, accountUid]}, (old: any) => {
    if (!Array.isArray(old)) return old
    const others = old.filter((entry: McpServerInfo) => entry.name !== server.name)
    return [...others, server]
  })
}

/** Reconnects to an MCP server and re-discovers its tools. */
export function useRefreshMcpServer(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (name: string) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'RefreshMcpServer', name}})
      if (res._ !== 'SetMcpServerResponse') throw new Error('Unexpected RefreshMcpServer response')
      return res.server
    },
    onSuccess(server) {
      upsertMcpServerInCaches(serverUrl, accountUid, server)
      invalidateQueries(['agents', 'tools'])
    },
  })
}

/** Deletes an MCP server, its header secrets, and every agent's projection of it. */
export function useDeleteMcpServer(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (name: string) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'DeleteMcpServer', name}})
      if (res._ !== 'DeleteMcpServerResponse') throw new Error('Unexpected DeleteMcpServer response')
      return res
    },
    async onMutate(name) {
      if (!serverUrl || !accountUid) return undefined
      return applyOptimisticUpdates([
        {
          queryKey: ['agents', 'mcp-servers', serverUrl, accountUid],
          update: (old: any) => (Array.isArray(old) ? old.filter((entry: McpServerInfo) => entry.name !== name) : old),
        },
      ])
    },
    onError(_error, _name, rollback) {
      rollback?.()
    },
    onSettled() {
      invalidateQueries(['agents', 'mcp-servers'])
      invalidateQueries(['agents', 'tools'])
    },
  })
}

/** Reads one file from an agent's memory. */
export function useAgentMemoryFile(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  agentId: string | undefined,
  filePath: string | undefined,
) {
  return useQuery({
    queryKey: ['agents', 'memory', serverUrl, accountUid, agentId, 'file', filePath],
    queryFn: async () => {
      if (!serverUrl || !accountUid || !agentId || !filePath) return null
      const res = await sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'ReadAgentMemoryFile', agentId, path: filePath},
      })
      if (res._ !== 'ReadAgentMemoryFileResponse') throw new Error('Unexpected ReadAgentMemoryFile response')
      return res.file
    },
    enabled: !!serverUrl && !!accountUid && !!agentId && !!filePath,
    retry: false,
    useErrorBoundary: false,
  })
}

/** Writes one file (UTF-8 text or binary bytes) into an agent's memory. */
export function useWriteAgentMemoryFile(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({agentId, path, content}: {agentId: string; path: string; content: string | Uint8Array}) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({serverUrl, accountUid, action: {_: 'WriteAgentMemoryFile', agentId, path, content}})
    },
    async onMutate({agentId, path, content}) {
      if (!serverUrl || !accountUid || typeof content !== 'string') return undefined
      // The saved text is the cache's new truth immediately, so the editor never renders the
      // previous revision between clearing its draft and the listing refetch landing.
      return applyOptimisticUpdates([
        {
          queryKey: ['agents', 'memory', serverUrl, accountUid, agentId, 'file', path],
          update: (old: any) => {
            if (!old || old.encoding !== 'utf8') return old
            return {
              ...old,
              content,
              size: new TextEncoder().encode(content).byteLength,
              updatedAt: Date.now(),
            }
          },
        },
      ])
    },
    onError(_error, _variables, rollback) {
      rollback?.()
    },
    onSettled(_result, _error, {agentId}) {
      invalidateQueries(['agents', 'memory', serverUrl, accountUid, agentId])
    },
  })
}

/** Downloads a web URL into an agent's memory on the server. */
export function useDownloadAgentMemoryFile(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({agentId, url, path}: {agentId: string; url: string; path?: string}) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const res = await sendAgentAction({
        serverUrl,
        accountUid,
        action: path
          ? {_: 'DownloadAgentMemoryFile', agentId, url, path}
          : {_: 'DownloadAgentMemoryFile', agentId, url},
      })
      if (res._ !== 'DownloadAgentMemoryFileResponse') throw new Error('Unexpected DownloadAgentMemoryFile response')
      return res
    },
    onSuccess(_result, {agentId}) {
      invalidateQueries(['agents', 'memory', serverUrl, accountUid, agentId])
    },
  })
}

/** Uploads one agent memory file to IPFS via the HM server, returning its ipfs:// URL. */
export function useUploadAgentMemoryFileToIpfs(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({agentId, path}: {agentId: string; path: string}) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const res = await sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'UploadAgentMemoryFileToIpfs', agentId, path},
      })
      if (res._ !== 'UploadAgentMemoryFileToIpfsResponse')
        throw new Error('Unexpected UploadAgentMemoryFileToIpfs response')
      return res
    },
  })
}

/** Deletes one file or directory from an agent's memory, dropping its rows immediately. */
export function useDeleteAgentMemoryFile(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({agentId, path}: {agentId: string; path: string}) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({serverUrl, accountUid, action: {_: 'DeleteAgentMemoryFile', agentId, path}})
    },
    async onMutate({agentId, path}) {
      if (!serverUrl || !accountUid) return undefined
      // Filter the deleted path (and anything under it, for directories) out of every cached
      // directory level, so the tree row disappears on click instead of after the refetch.
      return applyOptimisticUpdates([
        {
          queryKey: ['agents', 'memory', serverUrl, accountUid, agentId],
          update: (old: any) => {
            if (!old || !Array.isArray(old.entries)) return old
            const entries = old.entries.filter(
              (entry: {path: string}) => entry.path !== path && !entry.path.startsWith(`${path}/`),
            )
            return entries.length === old.entries.length ? old : {...old, entries}
          },
        },
      ])
    },
    onError(_error, _variables, rollback) {
      rollback?.()
    },
    onSettled(_result, _error, {agentId}) {
      invalidateQueries(['agents', 'memory', serverUrl, accountUid, agentId])
    },
  })
}

/** Combines activity triggers and refreshes both active configuration and retained history. */
export function useCombineAgentTriggers(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (input: Omit<import('@seed-hypermedia/apps-protocol').CombineAgentTriggers, '_'>) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({serverUrl, accountUid, action: {_: 'CombineAgentTriggers', ...input}})
    },
    onSuccess() {
      invalidateQueries(['agents', 'triggers', serverUrl, accountUid])
      invalidateQueries(['agents', 'trigger', serverUrl, accountUid])
    },
  })
}

/** Creates an activity trigger for one agent. */
export function useCreateAgentTrigger(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({
      agentId,
      trigger,
      clientRequestId,
    }: {
      agentId: string
      trigger: AgentTriggerInput
      clientRequestId?: string
    }) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      if (trigger.source.type === 'webhook' && !isSafeAgentServerSecretTarget(serverUrl)) {
        throw new Error(
          'Refusing to create a webhook over a non-local HTTP app environment. Use HTTPS for remote servers.',
        )
      }
      return sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'CreateAgentTrigger', agentId, trigger, clientRequestId: clientRequestId ?? randomUUID()},
      })
    },
    onSuccess(result, {agentId}) {
      // The response carries the created trigger — place it so the list shows it immediately.
      if (result._ === 'CreateAgentTriggerResponse') {
        getQueryClient().setQueriesData(
          {queryKey: ['agents', 'triggers', serverUrl, accountUid, agentId]},
          (old: any) => (Array.isArray(old) ? [...old, result.trigger] : old),
        )
      }
      invalidateQueries(['agents', 'triggers', serverUrl, accountUid, agentId])
    },
  })
}

/**
 * Runs one verb (read/write/call) AS THE USER on a session's shared log. No optimistic rows: the
 * durable actor-'user' events arrive over the session WS subscription — the log is the truth.
 */
export function useInvokeSessionTool(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({
      sessionId,
      verb,
      input,
    }: {
      sessionId: string
      verb: 'read' | 'write' | 'call'
      input: unknown
    }) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({serverUrl, accountUid, action: {_: 'InvokeSessionTool', sessionId, verb, input}})
    },
    onSuccess(_result, {sessionId}) {
      // The WS append is primary, but a stale socket must never hide a durable action.
      invalidateQueries(['agents', 'session', serverUrl, accountUid, sessionId])
    },
  })
}

/**
 * Updates an existing activity trigger, optimistically: the patch merges into the cached rows
 * before the round trip, so an enable/disable toggle settles instantly instead of bouncing.
 */
export function useUpdateAgentTrigger(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({
      triggerId,
      patch,
      expectedUpdatedAt,
    }: {
      triggerId: string
      patch: AgentTriggerPatch
      expectedUpdatedAt?: number
    }) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'UpdateAgentTrigger', triggerId, patch, expectedUpdatedAt},
      })
    },
    async onMutate({triggerId, patch}) {
      if (!serverUrl || !accountUid) return undefined
      return applyOptimisticUpdates([
        {
          queryKey: ['agents', 'triggers', serverUrl, accountUid],
          update: (old: any) =>
            Array.isArray(old)
              ? old.map((trigger: AgentTriggerInfo) => (trigger.id === triggerId ? {...trigger, ...patch} : trigger))
              : old,
        },
        {
          queryKey: ['agents', 'trigger', serverUrl, accountUid, triggerId],
          update: (old: any) => {
            if (!old || old._ !== 'GetAgentTriggerResponse') return old
            return {...old, trigger: {...old.trigger, ...patch}}
          },
        },
      ])
    },
    onError(_error, _variables, rollback) {
      rollback?.()
    },
    onSuccess(result, {triggerId}) {
      if (result._ !== 'UpdateAgentTriggerResponse') return
      getQueryClient().setQueriesData({queryKey: ['agents', 'triggers', serverUrl, accountUid]}, (old: any) =>
        Array.isArray(old)
          ? old.map((trigger: AgentTriggerInfo) => (trigger.id === triggerId ? result.trigger : trigger))
          : old,
      )
      getQueryClient().setQueriesData(
        {queryKey: ['agents', 'trigger', serverUrl, accountUid, triggerId]},
        (old: any) => {
          if (!old || old._ !== 'GetAgentTriggerResponse') return old
          return {...old, trigger: result.trigger}
        },
      )
    },
  })
}

/** Deletes an existing activity trigger, dropping its cached rows immediately. */
export function useDeleteAgentTrigger(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (triggerId: string) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({serverUrl, accountUid, action: {_: 'DeleteAgentTrigger', triggerId}})
    },
    async onMutate(triggerId) {
      if (!serverUrl || !accountUid) return undefined
      return applyOptimisticUpdates([
        {
          queryKey: ['agents', 'triggers', serverUrl, accountUid],
          update: (old: any) =>
            Array.isArray(old) ? old.filter((trigger: AgentTriggerInfo) => trigger.id !== triggerId) : old,
        },
      ])
    },
    onError(_error, _triggerId, rollback) {
      rollback?.()
    },
    onSettled(_result, _error, triggerId) {
      invalidateQueries(['agents', 'triggers'])
      getQueryClient().removeQueries(['agents', 'trigger', serverUrl, accountUid, triggerId])
    },
  })
}

/** Loads one agent session and durable events from the configured server. */
export function useAgentSession(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  sessionId: string | undefined,
) {
  return useQuery({
    queryKey: ['agents', 'session', serverUrl, accountUid, sessionId],
    queryFn: async () => {
      if (!serverUrl || !accountUid || !sessionId) return null
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'GetSession', sessionId}})
      if (res._ !== 'GetSessionResponse') throw new Error('Unexpected GetSession response')
      return res
    },
    enabled: !!serverUrl && !!accountUid && !!sessionId,
    retry: false,
    useErrorBoundary: false,
  })
}

/**
 * Fetches one durable session event in full. Session loads wire-truncate giant payloads (a
 * multi-megabyte tool output would make every open slow); this is the on-demand path for the
 * rare click that actually wants all of it.
 */
export function useFullAgentSessionEvent(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  sessionId: string | undefined,
  seq: number | undefined,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ['agents', 'session-event', serverUrl, accountUid, sessionId, seq],
    queryFn: async () => {
      const res = await sendAgentAction({
        serverUrl: serverUrl!,
        accountUid: accountUid!,
        action: {_: 'GetSessionEvent', sessionId: sessionId!, seq: seq!},
      })
      if (res._ !== 'GetSessionEventResponse') throw new Error('Unexpected GetSessionEvent response')
      return res.event
    },
    enabled: enabled && !!serverUrl && !!accountUid && !!sessionId && seq !== undefined,
    staleTime: Infinity,
    retry: false,
    useErrorBoundary: false,
  })
}

/** One session row in the merged, cross-server sidebar list. */
export type AgentSessionListEntry = {
  /** Server the session lives on. Part of its identity — session ids are only unique per server. */
  serverUrl: string
  session: SessionInfo
  /** The agent that owns the session, when the server reported it. */
  agent?: AgentInfo
}

/**
 * Lists sessions from every configured server, merged and sorted newest-first.
 *
 * The sidebar shows one list spanning all agents on all servers, so this fans out a single
 * `ListSessions` per server rather than walking `ListAgents` -> `GetAgent` per agent. Servers are
 * queried independently and failures are isolated: an unreachable remote server yields an empty
 * contribution instead of emptying the whole list, which matters because the local server is
 * reachable far more often than a hosted one.
 */
export function useAllAgentSessions(serverUrls: string[] | undefined, accountUid: string | null | undefined) {
  const queries = useQueries({
    queries: (serverUrls || []).map((serverUrl) => ({
      queryKey: ['agents', 'sessions', serverUrl, accountUid],
      queryFn: async (): Promise<AgentSessionListEntry[]> => {
        if (!accountUid) return []
        // This client nests children under parents itself, so exclude them from the top level.
        const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'ListSessions', includeChildren: false}})
        if (res._ !== 'ListSessionsResponse') throw new Error('Unexpected ListSessions response')
        const agentsById = new Map(res.agents.map((agent) => [agent.id, agent]))
        return (
          res.sessions
            // Children render nested under their parent's disclosure; filter defensively so a
            // server that ignores includeChildren (older build) can never duplicate them here.
            .filter((session) => !session.parentSessionId)
            .map((session) => ({
              serverUrl,
              session,
              agent: agentsById.get(session.agentId),
            }))
        )
      },
      enabled: !!accountUid,
      retry: false,
      useErrorBoundary: false,
    })),
  })

  const entries = queries.flatMap((query) => query.data ?? []).sort((a, b) => b.session.updatedAt - a.session.updatedAt)

  return {
    entries,
    // Loading only while nothing has arrived yet, so one slow server does not blank an already
    // rendered list.
    isLoading: queries.length > 0 && queries.every((query) => query.isLoading),
    isError: queries.length > 0 && queries.every((query) => query.isError),
  }
}

/** One page of the account-wide list on one server: a cursor of `undefined` is that server's first page. */
type AllSessionsPageRef = {serverUrl: string; cursor?: SessionListCursor}

/**
 * The account's sessions across every configured server, paged, merged newest-first: the Agents
 * home page. Each server is queried with the account-wide `ListSessions` (top level only; rows nest
 * their children), and "load more" advances every server that still has a `nextCursor`, so the
 * merged order stays honest — a page boundary on one server never hides a newer session on
 * another. Pages are separate queries under the per-server sessions prefix, so the WebSocket
 * invalidations that keep the sidebar current refetch these too; rows are de-duplicated by id
 * because a refetch can shift a session across a page boundary.
 */
export function useAllAgentSessionPages(
  serverUrls: string[] | undefined,
  accountUid: string | null | undefined,
  {excludeTriggered = false}: SessionListFilter = {},
) {
  const [extraPages, setExtraPages] = useState<AllSessionsPageRef[]>([])
  const listing = excludeTriggered ? 'chats' : 'all'
  // A different account or server set starts over: cursors from the old list mean nothing here.
  const scope = `${accountUid ?? ''}|${(serverUrls || []).join(' ')}|${listing}`
  const scopeRef = useRef(scope)
  if (scopeRef.current !== scope) {
    scopeRef.current = scope
    if (extraPages.length) setExtraPages([])
  }
  const pageRefs = useMemo<AllSessionsPageRef[]>(
    () => [
      ...(serverUrls || []).map((serverUrl) => ({serverUrl})),
      ...extraPages.filter((page) => (serverUrls || []).includes(page.serverUrl)),
    ],
    [serverUrls, extraPages],
  )
  const queries = useQueries({
    queries: pageRefs.map(({serverUrl, cursor}) => ({
      queryKey: ['agents', 'sessions', serverUrl, accountUid, listing, cursor ?? 'first'],
      queryFn: async (): Promise<{entries: AgentSessionListEntry[]; nextCursor?: SessionListCursor}> => {
        if (!accountUid) return {entries: []}
        const res = await sendAgentAction({
          serverUrl,
          accountUid,
          action: {
            _: 'ListSessions',
            includeChildren: false,
            limit: HOME_SESSIONS_PAGE_SIZE,
            ...(excludeTriggered ? {excludeTriggered} : {}),
            ...(cursor ? {cursor} : {}),
          },
        })
        if (res._ !== 'ListSessionsResponse') throw new Error('Unexpected ListSessions response')
        const agentsById = new Map(res.agents.map((agent) => [agent.id, agent]))
        return {
          entries: res.sessions
            .filter((session) => !session.parentSessionId)
            .map((session) => ({serverUrl, session, agent: agentsById.get(session.agentId)})),
          nextCursor: res.nextCursor,
        }
      },
      enabled: !!accountUid,
      retry: false,
      useErrorBoundary: false,
      // A membership list: sessions the runtime created while this page was away must show when
      // it comes back, even on the web client, whose defaults never refetch on mount.
      refetchOnMount: true,
    })),
  })

  const entries = useMemo(() => {
    const seen = new Set<string>()
    const merged: AgentSessionListEntry[] = []
    queries.forEach((query) => {
      for (const entry of query.data?.entries ?? []) {
        const key = `${entry.serverUrl}:${entry.session.id}`
        if (seen.has(key)) continue
        seen.add(key)
        merged.push(entry)
      }
    })
    return merged.sort((a, b) => b.session.updatedAt - a.session.updatedAt)
  }, [queries])

  // The frontier: for each server, the cursor its last loaded page handed back, if any.
  const nextByServer = new Map<string, SessionListCursor>()
  pageRefs.forEach((page, index) => {
    const next = queries[index]?.data?.nextCursor
    if (next) nextByServer.set(page.serverUrl, next)
    else if (queries[index]?.data) nextByServer.delete(page.serverUrl)
  })
  const hasNextPage = nextByServer.size > 0
  const isFetchingNextPage = extraPages.some((_page, index) => {
    const query = queries[(serverUrls || []).length + index]
    return !!query && query.isLoading
  })
  const fetchNextPage = () => {
    if (!nextByServer.size) return
    setExtraPages((current) => {
      const additions = Array.from(nextByServer.entries())
        .filter(
          ([serverUrl, cursor]) => !current.some((page) => page.serverUrl === serverUrl && page.cursor === cursor),
        )
        .map(([serverUrl, cursor]) => ({serverUrl, cursor}))
      return additions.length ? [...current, ...additions] : current
    })
  }

  const firstPages = queries.slice(0, (serverUrls || []).length)
  return {
    entries,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
    // Loading only while nothing has arrived yet, so one slow server does not blank the list.
    isLoading: firstPages.length > 0 && firstPages.every((query) => query.isLoading),
    /** One entry per server whose first page failed, so the page can name it without hiding the rest. */
    serverErrors: (serverUrls || []).flatMap((serverUrl, index) => {
      const query = firstPages[index]
      if (!query?.isError) return []
      return [{serverUrl, error: query.error, refetch: () => void query.refetch(), isFetching: query.isFetching}]
    }),
  }
}

/**
 * Lists the sub-sessions spawned under one parent session.
 *
 * Top-level session lists exclude children, so a parent row shows only a count until the user opens
 * its disclosure — `enabled` keeps the request lazy. Cached results stay fresh through the same
 * `['agents']` invalidation the WebSocket already fires, so child statuses update live once loaded.
 */
export function useChildSessions(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  parentSessionId: string | undefined,
  options?: {enabled?: boolean},
) {
  const enabled = options?.enabled !== false && !!serverUrl && !!accountUid && !!parentSessionId
  return useQuery({
    queryKey: ['agents', 'child-sessions', serverUrl, accountUid, parentSessionId],
    queryFn: async (): Promise<SessionInfo[]> => {
      if (!serverUrl || !accountUid || !parentSessionId) return []
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'ListSessions', parentSessionId}})
      if (res._ !== 'ListSessionsResponse') throw new Error('Unexpected ListSessions response')
      return res.sessions
    },
    enabled,
    // Only while a disclosure is open, matching how the top-level session lists stay current.    retry: false,
    useErrorBoundary: false,
  })
}

/**
 * Loads one run by id.
 *
 * A sub-session's own run is a child in its parent's tree, not a root, so `ListRuns {sessionId}`
 * (roots only) never returns it — `SessionInfo.runId` plus this is how a child page reads its status.
 */
export function useRun(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  runId: string | undefined,
) {
  return useQuery({
    queryKey: ['agents', 'runs', 'run', serverUrl, accountUid, runId],
    queryFn: async (): Promise<RunInfo | null> => {
      if (!serverUrl || !accountUid || !runId) return null
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'GetRun', runId}})
      if (res._ !== 'GetRunResponse') throw new Error('Unexpected GetRun response')
      return res.run
    },
    enabled: !!serverUrl && !!accountUid && !!runId,
    // Run changes stream over the WebSocket; this slow poll is only a safety net while the run is
    // live, in case an event is dropped. A finished run never changes again, so it stops entirely.
    refetchInterval: (data) =>
      data && TERMINAL_RUN_STATUSES.includes(data.status) ? false : ACTIVE_RUN_SAFETY_REFETCH_INTERVAL_MS,
    retry: false,
    useErrorBoundary: false,
  })
}

/** Run statuses that never change again. */
const TERMINAL_RUN_STATUSES: RunStatus[] = ['succeeded', 'failed', 'canceled']

/** Lists the root runs of one session, newest first. Root runs only — a sub-session's run is not one. */
export function useSessionRuns(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  sessionId: string | undefined,
) {
  return useQuery({
    queryKey: ['agents', 'runs', 'session', serverUrl, accountUid, sessionId],
    queryFn: async (): Promise<RunInfo[]> => {
      if (!serverUrl || !accountUid || !sessionId) return []
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'ListRuns', sessionId}})
      if (res._ !== 'ListRunsResponse') throw new Error('Unexpected ListRuns response')
      return res.runs
    },
    enabled: !!serverUrl && !!accountUid && !!sessionId,
    // Run changes publish on `runs/<rootRunId>` and reach the session page through its
    // account-wide subscription (which invalidates the runs queries). The slow poll is only a
    // safety net while a run is live — this is what tells a sub-session page its parent has let
    // go of it, so a dropped event must not strand that state.
    refetchInterval: (data) =>
      data?.some((run) => !TERMINAL_RUN_STATUSES.includes(run.status)) ? ACTIVE_RUN_SAFETY_REFETCH_INTERVAL_MS : false,
    retry: false,
    useErrorBoundary: false,
  })
}

/** Lists every run in one root's tree, oldest first (the order the run card renders them in). */
export function useRunTree(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  rootRunId: string | undefined,
) {
  return useQuery({
    queryKey: ['agents', 'runs', 'tree', serverUrl, accountUid, rootRunId],
    queryFn: async (): Promise<RunInfo[]> => {
      if (!serverUrl || !accountUid || !rootRunId) return []
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'ListRuns', rootRunId}})
      if (res._ !== 'ListRunsResponse') throw new Error('Unexpected ListRuns response')
      return res.runs
    },
    enabled: !!serverUrl && !!accountUid && !!rootRunId,
    retry: false,
    useErrorBoundary: false,
  })
}

/** Cancels a run and every non-terminal descendant. */
export function useCancelRun(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (runId: string) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'CancelRun', runId}})
      if (res._ !== 'CancelRunResponse') throw new Error('Unexpected CancelRun response')
      return res
    },
    onSuccess() {
      invalidateQueries(['agents', 'runs'])
      invalidateQueries(['agents', 'session'])
    },
  })
}

/**
 * Answers a run that is parked on `ctx.waitForEvent`, or releases one paused on its budget.
 *
 * Both are the same action: a budget pause is not listening for a payload, it is waiting for
 * permission, and any signal is that permission. `delivered: false` is a normal outcome — the run
 * finished, timed out, or was listening for something else — so callers report it rather than
 * treating it as a failure.
 */
export function useSignalRun(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({runId, signal, payload}: {runId: string; signal: string; payload?: unknown}) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const res = await sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'SignalRun', runId, signal, ...(payload === undefined ? {} : {payload})},
      })
      if (res._ !== 'SignalRunResponse') throw new Error('Unexpected SignalRun response')
      return res
    },
    onSuccess() {
      invalidateQueries(['agents', 'runs'])
      invalidateQueries(['agents', 'session'])
    },
  })
}

/**
 * Updates an existing server-hosted agent, optimistically: the submitted definition lands in the
 * caches before the round trip, so an autosaving editor never watches its own change flash back to
 * the old value. No broad invalidation afterwards — the response (and the WS agent-change it
 * triggers) carries the fresh snapshot, and refetching the just-written queries only reopens the
 * stale-response race the optimistic write closed.
 */
export function useUpdateAgent(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({agentId, definition}: {agentId: string; definition: AgentDefinition}) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({serverUrl, accountUid, action: {_: 'UpdateAgent', agentId, definition}})
    },
    async onMutate({agentId, definition}) {
      if (!serverUrl || !accountUid) return undefined
      return applyOptimisticUpdates([
        {
          queryKey: ['agents', 'detail', serverUrl, accountUid, agentId],
          update: (old: any) => {
            if (!old || old._ !== 'GetAgentResponse') return old
            return {...old, agent: {...old.agent, definition}}
          },
        },
        {
          queryKey: ['agents', 'list', serverUrl, accountUid],
          update: (old: any) =>
            Array.isArray(old)
              ? old.map((agent: AgentInfo) => (agent.id === agentId ? {...agent, definition} : agent))
              : old,
        },
      ])
    },
    onError(_error, _variables, rollback) {
      rollback?.()
    },
    onSuccess(result) {
      if (result._ === 'GetAgentResponse' && serverUrl && accountUid) {
        applyAgentToCaches(serverUrl, accountUid, result.agent)
      }
    },
  })
}

export type AgentSessionDraftMessage = {
  text: string
  blocks?: AgentMessageBlock[]
  /** Ambient client context (e.g. the sidebar's current window), sent as a `context` part. */
  contextLines?: string[]
  /** Session attachments (already uploaded) referenced by this message. */
  attachments?: SessionAttachmentInfo[]
  /**
   * Identity shared between the optimistic transcript row and the sent message, echoed back on the
   * durable event so the pending row is replaced by its echo instead of rendering next to it.
   * Stamped by {@link addOptimisticSessionMessage}; callers pass its returned drafts to the send.
   */
  clientMessageId?: string
}

export type FileUploadProgress = {sent: number; total: number}

/** Below this size an upload goes as one signed action; above it, in chunks with progress. */
const SINGLE_SHOT_UPLOAD_BYTES = 2 * 1024 * 1024
/**
 * Client-side chunk size; the server may cap it lower via BeginFileUploadResponse.maxChunkBytes.
 * Signing sends the whole CBOR-encoded action to the local daemon over gRPC, whose default max
 * message size is 4 MiB — chunks must stay comfortably under that including envelope overhead.
 */
const UPLOAD_CHUNK_BYTES = 3 * 1024 * 1024

/**
 * Uploads a file to the app environment (agent memory or session attachment). Large files go in
 * bounded chunks so each signed action stays small — signing hashes the whole payload, and a
 * single 300MB action freezes the renderer for many seconds — and `onProgress` fires per chunk.
 */
export async function uploadFileToAgentServer({
  serverUrl,
  accountUid,
  target,
  data,
  onProgress,
}: {
  serverUrl: string
  accountUid: string
  target: FileUploadTarget
  data: Uint8Array
  onProgress?: (progress: FileUploadProgress) => void
}): Promise<{entry?: AgentMemoryEntry; attachment?: SessionAttachmentInfo}> {
  const total = data.byteLength
  onProgress?.({sent: 0, total})
  if (total <= SINGLE_SHOT_UPLOAD_BYTES) {
    if (target.kind === 'memory') {
      const res = await sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'WriteAgentMemoryFile', agentId: target.agentId, path: target.path, content: data},
      })
      if (res._ !== 'WriteAgentMemoryFileResponse') throw new Error('Unexpected WriteAgentMemoryFile response')
      onProgress?.({sent: total, total})
      return {entry: res.entry}
    }
    const res = await sendAgentAction({
      serverUrl,
      accountUid,
      action: target.mimeType
        ? {
            _: 'UploadSessionAttachment',
            sessionId: target.sessionId,
            name: target.name,
            mimeType: target.mimeType,
            content: data,
          }
        : {_: 'UploadSessionAttachment', sessionId: target.sessionId, name: target.name, content: data},
    })
    if (res._ !== 'UploadSessionAttachmentResponse') throw new Error('Unexpected UploadSessionAttachment response')
    onProgress?.({sent: total, total})
    return {attachment: res.attachment}
  }

  const begin = await sendAgentAction({serverUrl, accountUid, action: {_: 'BeginFileUpload', target, size: total}})
  if (begin._ !== 'BeginFileUploadResponse') throw new Error('Unexpected BeginFileUpload response')
  const chunkSize = Math.min(begin.maxChunkBytes, UPLOAD_CHUNK_BYTES)
  try {
    let sent = 0
    while (sent < total) {
      const chunk = data.subarray(sent, Math.min(sent + chunkSize, total))
      const appended = await sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'AppendFileUploadChunk', uploadId: begin.uploadId, offset: sent, content: chunk},
      })
      if (appended._ !== 'AppendFileUploadChunkResponse') throw new Error('Unexpected AppendFileUploadChunk response')
      sent += chunk.byteLength
      onProgress?.({sent, total})
    }
    const commit = await sendAgentAction({
      serverUrl,
      accountUid,
      action: {_: 'CommitFileUpload', uploadId: begin.uploadId},
    })
    if (commit._ !== 'CommitFileUploadResponse') throw new Error('Unexpected CommitFileUpload response')
    return {entry: commit.entry, attachment: commit.attachment}
  } catch (error) {
    // Free the server-side staging eagerly; the TTL sweep is only a fallback.
    void sendAgentAction({serverUrl, accountUid, action: {_: 'AbortFileUpload', uploadId: begin.uploadId}}).catch(
      () => {},
    )
    throw error
  }
}

/** Uploads one session-private attachment; the returned id is referenced from a later message. */
export function useUploadSessionAttachment(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({
      sessionId,
      name,
      mimeType,
      content,
    }: {
      sessionId: string
      name: string
      mimeType?: string
      content: Uint8Array
    }) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const res = await sendAgentAction({
        serverUrl,
        accountUid,
        action: mimeType
          ? {_: 'UploadSessionAttachment', sessionId, name, mimeType, content}
          : {_: 'UploadSessionAttachment', sessionId, name, content},
      })
      if (res._ !== 'UploadSessionAttachmentResponse') throw new Error('Unexpected UploadSessionAttachment response')
      return res.attachment
    },
  })
}

/**
 * Resolves session attachment ids to `data:` URLs for rendering attached images in the chat
 * thread. Each id is fetched once and cached; unknown ids resolve to nothing (the block keeps its
 * unrenderable `attachment://` URL).
 */
export function useSessionAttachmentDataUrls(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  sessionId: string | undefined,
  attachmentIds: string[],
): Record<string, string> {
  const results = useQueries({
    queries: attachmentIds.map((attachmentId) => ({
      queryKey: ['agents', 'session-attachment', serverUrl, sessionId, attachmentId],
      enabled: !!serverUrl && !!accountUid && !!sessionId,
      staleTime: Infinity,
      retry: false,
      queryFn: async () => {
        const res = await sendAgentAction({
          serverUrl: serverUrl!,
          accountUid: accountUid!,
          action: {_: 'ReadSessionAttachment', sessionId: sessionId!, attachmentId},
        })
        if (res._ !== 'ReadSessionAttachmentResponse') throw new Error('Unexpected ReadSessionAttachment response')
        return {
          id: attachmentId,
          dataUrl: `data:${res.attachment.mimeType || 'application/octet-stream'};base64,${uint8ToBase64(res.data)}`,
        }
      },
    })),
  })
  return useMemo(() => {
    const byId: Record<string, string> = {}
    for (const result of results) {
      if (result.data) byId[result.data.id] = result.data.dataUrl
    }
    return byId
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [results.map((result) => (result.data ? result.data.id : '')).join('|')])
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary)
}

/** Sends a user message and asks the server-hosted agent to respond. */
export function useMessageAgentSession(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({
      sessionId,
      message,
    }: {
      sessionId: string
      message: AgentSessionDraftMessage | AgentSessionDraftMessage[]
    }) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const messages = Array.isArray(message) ? message : [message]
      // Context describes the sending window as a whole, so all lines collapse into one part.
      const contextLines = messages.flatMap((message) => message.contextLines ?? [])
      const attachmentIds = Array.from(new Set(messages.flatMap((m) => (m.attachments ?? []).map((a) => a.id))))
      const content: MessageSessionContentPart[] = [
        ...(contextLines.length > 0 ? [{type: 'context', lines: contextLines} as const] : []),
        ...attachmentIds.map((id): MessageSessionContentPart => ({type: 'attachment', id})),
        ...messages.map(
          (message): MessageSessionContentPart => ({
            type: 'text',
            text: message.text,
            ...(message.blocks ? {blocks: message.blocks} : {}),
            ...(message.clientMessageId ? {clientMessageId: message.clientMessageId} : {}),
          }),
        ),
      ]
      return sendAgentAction({
        serverUrl,
        accountUid,
        action: {
          _: 'MessageSession',
          sessionId,
          content,
          // Doubles as the action's idempotency key; unique per send since drafts are stamped
          // fresh by addOptimisticSessionMessage.
          clientMessageId: messages[0]?.clientMessageId ?? randomUUID(),
          // The agent reads times the person names in their own zone.
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
      })
    },
    onSuccess(_result, {sessionId}) {
      // The durable events stream over the session's WS subscription; refetch only this session
      // (a safety net for a stale socket) and the list (ordering/title may have changed).
      invalidateQueries(['agents', 'session', serverUrl, accountUid, sessionId])
      invalidateQueries(['agents', 'sessions', serverUrl, accountUid])
    },
  })
}

/** Stops an in-flight server-hosted agent response. */
export function useStopAgentSession(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (sessionId: string) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'StopSession', sessionId}})
      if (res._ !== 'StopSessionResponse') throw new Error('Unexpected StopSession response')
      return res
    },
    onSuccess(_result, sessionId) {
      invalidateQueries(['agents', 'session', serverUrl, accountUid, sessionId])
      invalidateQueries(['agents', 'sessions', serverUrl, accountUid])
      invalidateQueries(['agents', 'runs'])
    },
  })
}

/**
 * Re-runs a session whose last turn failed, with no new user message.
 *
 * The server re-enters the turn from the durable transcript, so the retried run streams into the
 * session exactly like the original — nothing here has to reconcile the transcript, the usual
 * WebSocket append and invalidation carry it.
 */
export function useRetrySession(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (sessionId: string) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'RetrySession', sessionId}})
      if (res._ !== 'RetrySessionResponse') throw new Error('Unexpected RetrySession response')
      return res
    },
    onSuccess(_result, sessionId) {
      invalidateQueries(['agents', 'session', serverUrl, accountUid, sessionId])
      invalidateQueries(['agents', 'runs'])
    },
  })
}

/** Live, in-flight state for one agent session streamed over the WebSocket. */
export type AgentSessionLiveState = {
  /** Assistant text streamed so far for the current (uncommitted) partial. */
  text: string
  /** Cumulative token usage for the current run, if reported. */
  usage?: AgentRunUsage
  /** What the agent is doing right now, if reported. */
  activity?: AgentRunActivity
}

const EMPTY_SESSION_LIVE_STATE: AgentSessionLiveState = {text: ''}

/** Everything a signed subscription can watch. */
export type AgentSubscriptionKey = `account/${string}` | `agents/${string}` | `sessions/${string}` | `runs/${string}`

/**
 * Opens one signed agent-server WebSocket for `key` and hands every event to `onEvent`.
 *
 * Shared by the session and run subscriptions: the lifecycle (sign the Subscribe action, reconnect
 * with backoff, tear down on unmount) is identical, only the event handling differs. `onEvent` is
 * held in a ref so a handler closing over render-scoped state never forces a reconnect.
 */
/**
 * Every message carries a server stamp of some kind; the clock module turns them into the offset
 * every live timer counts against. See `server-clock.ts`.
 */
function recordServerClock(serverUrl: string, event: AgentWSEvent): void {
  if (event._ === 'connected') recordServerClockSample(serverUrl, event.connectedAt, 'handshake')
  else if (event._ === 'append' && 'event' in event) recordServerClockSample(serverUrl, event.event.createdAt, 'event')
  else if (event._ === 'append') recordServerClockSample(serverUrl, event.createdAt, 'event')
}

function useSignedAgentSocket(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  key: AgentSubscriptionKey | undefined,
  afterSeq: number | undefined,
  onEvent: (event: AgentWSEvent) => void,
) {
  const handlerRef = useRef(onEvent)
  handlerRef.current = onEvent
  // Read at subscribe time rather than captured per effect, so a reconnect resumes from the newest
  // durable sequence instead of replaying everything since the page opened.
  const afterSeqRef = useRef(afterSeq)
  afterSeqRef.current = afterSeq

  useEffect(() => {
    if (!serverUrl || !accountUid || !key) return
    let cancelled = false
    let ws: WebSocket | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let retry = 0

    const parseMessage = async (data: MessageEvent['data']): Promise<AgentWSEvent> => {
      if (typeof data === 'string') return JSON.parse(data) as AgentWSEvent
      if (data instanceof Blob) return JSON.parse(await data.text()) as AgentWSEvent
      if (data instanceof ArrayBuffer) return JSON.parse(new TextDecoder().decode(data)) as AgentWSEvent
      return JSON.parse(String(data)) as AgentWSEvent
    }

    const connect = () => {
      const wsUrl = getAgentWebSocketUrl(serverUrl)
      ws = new WebSocket(wsUrl)
      ws.binaryType = 'arraybuffer'
      ws.addEventListener('open', () => {
        // Refreshing is event-driven, so a reconnect must assume events were missed while the
        // socket was down and refetch once. (`afterSeq` replays session appends, but change
        // events for lists, agents, and runs have no replay.)
        if (retry > 0) invalidateQueries(['agents'])
        retry = 0
        const afterSeq = afterSeqRef.current
        const action =
          afterSeq === undefined ? ({_: 'Subscribe', key} as const) : ({_: 'Subscribe', key, afterSeq} as const)
        void signAgentAction({accountUid, action})
          .then((envelope) => {
            if (!cancelled && ws?.readyState === WebSocket.OPEN) {
              ws.send(cbor.encode(envelope) as Uint8Array)
            }
          })
          .catch(() => {
            // The socket's close handler schedules the reconnect; nothing to do here.
          })
      })
      ws.addEventListener('message', (message) => {
        void (async () => {
          try {
            const event = await parseMessage(message.data)
            if (serverUrl) recordServerClock(serverUrl, event)
            handlerRef.current(event)
          } catch (error) {
            console.warn('[agents/ws] ignored malformed message', {
              serverUrl,
              accountUid,
              key,
              dataType: Object.prototype.toString.call(message.data),
              error: error instanceof Error ? error.message : String(error),
            })
          }
        })()
      })
      ws.addEventListener('close', () => {
        if (cancelled) return
        retry += 1
        reconnectTimer = setTimeout(connect, Math.min(10_000, 500 * 2 ** retry))
      })
    }

    connect()
    return () => {
      cancelled = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      ws?.close()
    }
  }, [serverUrl, accountUid, key])
}

/**
 * Applies one streamed assistant-state patch only to the directly subscribed session.
 *
 * Account subscriptions also receive every session partial, but their callers only need durable
 * cache invalidations. Ignoring those partials prevents an account socket from retaining live state
 * for every session it observes and from duplicating the selected session's streaming work.
 */
export function applyAgentSessionPartial(
  current: Record<string, AgentSessionLiveState>,
  subscribedKey: AgentSubscriptionKey | undefined,
  eventKey: string,
  patch: {textDelta?: string; done?: boolean; usage?: AgentRunUsage; activity?: AgentRunActivity},
): Record<string, AgentSessionLiveState> {
  if (!subscribedKey?.startsWith('sessions/') || eventKey !== subscribedKey) return current
  const sessionId = eventKey.slice('sessions/'.length)
  const existing = current[sessionId] ?? EMPTY_SESSION_LIVE_STATE
  const next: AgentSessionLiveState = {
    ...existing,
    ...(patch.usage ? {usage: patch.usage} : {}),
    ...(patch.activity ? {activity: patch.activity} : {}),
  }
  if (!patch.done) next.text = existing.text + (patch.textDelta || '')
  return {...current, [sessionId]: next}
}

/** Subscribes to signed agent-server WebSocket updates and refreshes cached data. */
export function useAgentWebSocketSubscription(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  key: AgentSubscriptionKey | undefined,
  afterSeq?: number,
): AgentSessionLiveState {
  const [partials, setPartials] = useState<Record<string, AgentSessionLiveState>>({})
  const referenceSubscriptionsRef = useRef(new Map<string, AgentReferenceSubscription>())

  // Keep the local node peered with this server's HM node so agent-created content can be discovered locally.
  useConnectLocalNodeToAgentHmServer(serverUrl)

  useEffect(() => {
    const subscriptions = referenceSubscriptionsRef.current
    return () => {
      for (const subscription of Array.from(subscriptions.values())) subscription.unsubscribe()
      subscriptions.clear()
    }
  }, [serverUrl, accountUid, key])

  useSignedAgentSocket(serverUrl, accountUid, key, afterSeq, (event) => {
    if (event._ === 'append') {
      // Run-journal appends (runs/<id> keys) are handled by the run-tree hook, not here.
      if (!('event' in event)) return
      const eventPayload = event.event.event as {
        type?: string
        role?: string
        content?: string
        name?: string
        output?: unknown
      }
      // Central detection point: sync any hm:// content this agent event references onto the local
      // node — tool-result URLs come from the registry's structured reference metadata, message URLs
      // from the markdown prose.
      if (key?.startsWith('sessions/') && event.key === key) {
        if (eventPayload.type === 'tool_result' && typeof eventPayload.name === 'string') {
          subscribeToAgentReferences(
            getToolReferencedUrls(eventPayload.name, {output: eventPayload.output}),
            referenceSubscriptionsRef.current,
          )
        } else if (eventPayload.type === 'message' && typeof eventPayload.content === 'string') {
          subscribeToAgentReferences(extractHmUrlsFromText(eventPayload.content), referenceSubscriptionsRef.current)
        }
      }
      if (eventPayload.type === 'message' && eventPayload.role === 'assistant') {
        // The streamed text is now a durable message, but the run may continue
        // (more turns after tool calls), so keep usage/activity until idle.
        setPartials((current) => {
          const existing = current[event.event.sessionId]
          if (!existing) return current
          return {...current, [event.event.sessionId]: {...existing, text: ''}}
        })
      }
      const sessionId = event.event.sessionId
      getQueryClient().setQueriesData(
        {queryKey: ['agents', 'session', serverUrl, accountUid, sessionId]},
        (old: any) => {
          if (!old || old._ !== 'GetSessionResponse') return old
          if (old.events.some((existing: any) => existing.id === event.event.id)) return old
          const events = old.events.filter((existing: any) => {
            if (typeof existing.id !== 'string' || !existing.id.startsWith('optimistic-')) return true
            // Only a message the USER wrote can be the echo of a message the user is waiting on. The
            // runtime writes as `role: 'user'` too, mid-run, over this same stream.
            return !isOptimisticUserEcho(event.event.event, existing.event)
          })
          return {...old, events: [...events, event.event]}
        },
      )
      // No agent-detail invalidation here: GetAgent returns the agent with every one of its
      // sessions (two lookups per row on the server), and nothing in a transcript event changes
      // the agent. The account hints refresh agent detail for the reasons that do.
    } else if (event._ === 'appendPartial') {
      // Account subscriptions also receive every session partial, but their callers only need
      // durable cache invalidations. Ignore those updates before scheduling React state.
      if (!key?.startsWith('sessions/') || event.key !== key) return
      const patch = event.patch as {
        textDelta?: string
        done?: boolean
        usage?: AgentRunUsage
        activity?: AgentRunActivity
      }
      setPartials((current) => applyAgentSessionPartial(current, key, event.key, patch))
    } else if (event._ === 'change') {
      // Run rows tick often while a workflow executes; refreshing only the runs queries keeps
      // that from re-fetching every session and agent list on each step.
      if (event.key.startsWith('runs/')) {
        invalidateQueries(['agents', 'runs'])
      } else if (event.key.startsWith('agents/') && serverUrl && accountUid) {
        // The event carries the fresh agent snapshot — write it straight into the caches
        // instead of refetching it back from the server.
        applyAgentToCaches(serverUrl, accountUid, event.value as AgentInfo)
      } else if (event.key.startsWith('sessions/') && serverUrl && accountUid) {
        applySessionToCaches(serverUrl, accountUid, event.value as SessionInfo)
      } else if (event.key.startsWith('account/') && serverUrl && accountUid) {
        invalidateForAccountChange(serverUrl, accountUid, (event.value ?? {}) as {reason?: string; agentId?: string})
      } else {
        invalidateQueries(['agents'])
      }
    }
  })

  if (!key?.startsWith('sessions/')) return EMPTY_SESSION_LIVE_STATE
  return partials[key.slice('sessions/'.length)] ?? EMPTY_SESSION_LIVE_STATE
}

/** Live, durable-first state for one run tree streamed over the WebSocket. */
export type AgentRunTreeLiveState = {
  /** Every run in the tree, keyed by run id, newest snapshot wins. */
  runs: Record<string, RunInfo>
  /** In-flight progress per run, from `appendPartial` — never persisted, purely animation. */
  progress: Record<string, {fraction?: number; label?: string}>
  /** What each run is doing right now, when reported. */
  activity: Record<string, AgentRunActivity>
  /** Journal entries received so far, oldest first (replayed durably on every (re)connect). */
  journal: RunJournalEntryInfo[]
}

const EMPTY_RUN_TREE_LIVE_STATE: AgentRunTreeLiveState = {runs: {}, progress: {}, activity: {}, journal: []}

/** Journal entries kept in memory per RUN of a tree. Well above what the activity drawer renders. */
export const RUN_JOURNAL_BUFFER_LIMIT = 500

/**
 * Appends one journal entry to a tree's buffered journal, bounding the buffer per run.
 *
 * The bound is per run, not per tree: a run page or card reads only its own run's entries (and its
 * descendants'), while the socket replays every run of the tree in creation order. A tree-wide
 * tail let a long-running sibling evict an earlier run's entire journal — its page then showed no
 * tool calls, no error inspector, nothing — even though the server had replayed all of it.
 * Duplicates (same run and seq) are dropped; the replay and the live stream can overlap.
 */
export function appendRunJournalEntry(
  journal: RunJournalEntryInfo[],
  entry: RunJournalEntryInfo,
  limit = RUN_JOURNAL_BUFFER_LIMIT,
): RunJournalEntryInfo[] {
  let ownCount = 0
  let oldestOwnIndex = -1
  for (let index = 0; index < journal.length; index += 1) {
    const existing = journal[index]!
    if (existing.runId !== entry.runId) continue
    // Keyed on (runId, seq): seq is per-run, so it repeats across a tree's runs.
    if (existing.seq === entry.seq) return journal
    ownCount += 1
    if (oldestOwnIndex === -1) oldestOwnIndex = index
  }
  // A long workflow journals without bound; the drawer only ever shows the tail of each run.
  if (ownCount >= limit && oldestOwnIndex !== -1) {
    return [...journal.slice(0, oldestOwnIndex), ...journal.slice(oldestOwnIndex + 1), entry]
  }
  return [...journal, entry]
}

/**
 * Subscribes to one run tree (`runs/<rootRunId>`).
 *
 * Durable-first by construction: subscribing replays the current `RunInfo` of every run in the tree
 * plus its journal, so a reload rebuilds the whole progress card from the socket alone. Partials
 * only animate what the durable snapshots already say.
 */
export function useAgentRunTreeSubscription(
  serverUrl: string | undefined,
  accountUid: string | null | undefined,
  rootRunId: string | undefined,
): AgentRunTreeLiveState {
  const [state, setState] = useState<AgentRunTreeLiveState>(() => ({runs: {}, progress: {}, activity: {}, journal: []}))
  const key = rootRunId ? (`runs/${rootRunId}` as const) : undefined

  // A different root means a different card; drop the previous tree rather than merging two.
  useEffect(() => {
    setState({runs: {}, progress: {}, activity: {}, journal: []})
  }, [key])

  useSignedAgentSocket(serverUrl, accountUid, key, undefined, (event) => {
    if (event._ === 'change' && event.key.startsWith('runs/')) {
      const run = event.value as RunInfo
      setState((current) => ({...current, runs: {...current.runs, [run.id]: run}}))
      // Keep the durable queries (and anything else reading runs) in step with the stream.
      invalidateQueries(['agents', 'runs'])
    } else if (event._ === 'append' && !('event' in event)) {
      const entry: RunJournalEntryInfo = {
        runId: event.runId,
        seq: event.seq,
        entry: event.entry,
        createdAt: event.createdAt,
      }
      setState((current) => {
        const journal = appendRunJournalEntry(current.journal, entry)
        return journal === current.journal ? current : {...current, journal}
      })
    } else if (event._ === 'appendPartial' && event.key.startsWith('runs/')) {
      const {runId, patch} = event as {runId: string; patch: AgentWSRunPatch}
      setState((current) => ({
        ...current,
        progress: patch.progress ? {...current.progress, [runId]: patch.progress} : current.progress,
        activity: patch.activity ? {...current.activity, [runId]: patch.activity} : current.activity,
      }))
    }
  })

  return rootRunId ? state : EMPTY_RUN_TREE_LIVE_STATE
}

/** Patch shape of a `runs/` appendPartial. */
type AgentWSRunPatch = {progress?: {fraction?: number; label?: string}; activity?: AgentRunActivity}

/** Adds an optimistic user message to the cached session while the signed request is in flight. */
/**
 * Optimistically drops a session from the cached cross-server session lists.
 *
 * Deletion flows call this before the DeleteSession round trip: anything that re-derives its
 * selection from the list (the sidebar picks "the agent's newest session" when none is selected)
 * would otherwise re-select the session that is being deleted from the still-stale cache.
 */
export function removeOptimisticSessionFromLists(serverUrl: string, accountUid: string, sessionId: string) {
  getQueryClient().setQueriesData({queryKey: ['agents', 'sessions', serverUrl, accountUid]}, (old: any) => {
    if (!Array.isArray(old)) return old
    return old.filter((entry: AgentSessionListEntry) => entry.session.id !== sessionId)
  })
  // The per-agent lists (the agent page's paginated one, and a space agent's sidebar copy, see
  // useSpaceAgents) live under the same prefix in their own shapes; they must forget it too.
  getQueryClient().setQueriesData({queryKey: ['agents', 'sessions', serverUrl, accountUid]}, (old: any) =>
    patchSessionPages(old, (sessions) => sessions.filter((session) => session.id !== sessionId)),
  )
  // So does the paged cross-server feed (useAllAgentSessionPages), which keeps entries per page.
  getQueryClient().setQueriesData({queryKey: ['agents', 'sessions', serverUrl, accountUid]}, (old: any) =>
    old && Array.isArray(old.entries)
      ? {...old, entries: old.entries.filter((entry: AgentSessionListEntry) => entry.session.id !== sessionId)}
      : old,
  )
}

/**
 * Optimistically seeds the caches with a session that was just created.
 *
 * The mirror of {@link removeOptimisticSessionFromLists}, for the same reason on the other side:
 * `CreateSession` only returns an id, and until the list refetch lands the sidebar's selection
 * resolver cannot attribute the new session to its agent — so it would fall back to the agent's
 * newest *old* session and the sync-back effect would make that wrong selection sticky. Seeding the
 * list entry and an empty `GetSession` response makes the new session attributable immediately (and
 * lets the optimistic first message render, which needs a cached session to attach to). Real
 * fetches replace both seeds as they land.
 */
export function addOptimisticSessionToCaches(serverUrl: string, accountUid: string, session: SessionInfo) {
  getQueryClient().setQueryData(['agents', 'sessions', serverUrl, accountUid], (old: any) => {
    const list = Array.isArray(old) ? old : []
    if (list.some((entry: AgentSessionListEntry) => entry.session.id === session.id)) return old
    return [{serverUrl, session} satisfies AgentSessionListEntry, ...list]
  })
  getQueryClient().setQueryData(['agents', 'session', serverUrl, accountUid, session.id], (old: any) => {
    if (old) return old
    return {_: 'GetSessionResponse', session, events: [], systemPromptMarkdown: ''}
  })
}

export function addOptimisticSessionMessage(
  serverUrl: string,
  accountUid: string,
  sessionId: string,
  message: AgentSessionDraftMessage | AgentSessionDraftMessage[],
): AgentSessionDraftMessage[] {
  // Every pending row gets an identity the server echoes back on the durable event. Callers send
  // the returned drafts, so the row and the message on the wire share one id and the echo replaces
  // exactly this row — text comparison can't do that, since the server re-serializes `content`.
  const messages = (Array.isArray(message) ? message : [message]).map((message) => ({
    ...message,
    clientMessageId: message.clientMessageId ?? randomUUID(),
  }))
  getQueryClient().setQueriesData({queryKey: ['agents', 'session', serverUrl, accountUid, sessionId]}, (old: any) => {
    if (!old || old._ !== 'GetSessionResponse') return old
    const now = Date.now()
    return {
      ...old,
      events: [
        ...old.events,
        ...messages.map((message) => ({
          id: `optimistic-${message.clientMessageId}`,
          sessionId,
          seq: Number.MAX_SAFE_INTEGER,
          event: {
            type: 'message',
            role: 'user',
            // Stamped rather than inferred: `role: 'user'` is a shape the runtime writes too, and
            // this row is the one case where the app knows for certain a person typed it.
            actor: 'user',
            // The exact signer arrives with the durable echo; the acting account is already known
            // locally, so its profile icon can render without waiting for the round trip.
            meta: {accountId: accountUid},
            content: message.text,
            rawMarkdown: message.text,
            clientMessageId: message.clientMessageId,
            ...(message.blocks ? {blocks: message.blocks} : {}),
            // Mirrors the durable event shape so the context info chip shows without waiting for
            // the server round trip.
            ...(message.contextLines?.length ? {contextLines: message.contextLines} : {}),
            ...(message.attachments?.length ? {attachments: message.attachments} : {}),
          },
          createdAt: now,
        })),
      ],
    }
  })
  return messages
}

/** Creates a session for an existing server-hosted agent from the desktop GUI. */
export function useCreateAgentSession(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    // No title by default: the agent names its session, with a server-side fallback from the first
    // user message. Sending a display placeholder as a real title defeats both.
    mutationFn: async ({agentId, title}: {agentId: string; title?: string}) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      return sendAgentAction({
        serverUrl,
        accountUid,
        action: {_: 'CreateSession', agentId, ...(title ? {title} : {}), clientRequestId: randomUUID()},
      })
    },
    onSuccess() {
      invalidateQueries(['agents', 'sessions', serverUrl, accountUid])
      invalidateQueries(['agents', 'detail', serverUrl, accountUid])
    },
  })
}

/** Creates a session on the server associated with a listed agent. */
export function useCreateAgentSessionOnServer(accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({
      serverUrl,
      agentId,
      title,
      modelOverride,
      thoroughness,
    }: {
      serverUrl: string
      agentId: string
      title?: string
      /** Model the session starts pinned to (a draft composer's choice); absent follows the agent. */
      modelOverride?: SessionModelOverride
      /** Delegation budget the session starts with; absent follows the agent. */
      thoroughness?: Thoroughness
    }) => {
      if (!accountUid) throw new Error('Select an account first')
      return sendAgentAction({
        serverUrl,
        accountUid,
        action: {
          _: 'CreateSession',
          agentId,
          ...(title ? {title} : {}),
          ...(modelOverride ? {modelOverride} : {}),
          ...(thoroughness ? {thoroughness} : {}),
          clientRequestId: randomUUID(),
        },
      })
    },
    onSuccess(_result, {serverUrl}) {
      invalidateQueries(['agents', 'sessions', serverUrl, accountUid])
      invalidateQueries(['agents', 'detail', serverUrl, accountUid])
    },
  })
}

/** Updates editable session metadata from the desktop GUI. */
export function useUpdateAgentSession(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async ({
      sessionId,
      title,
      modelOverride,
      thoroughness,
    }: {
      sessionId: string
      title?: string
      /** Pins the session to a provider/model pair; null returns it to the agent's own model. */
      modelOverride?: SessionModelOverride | null
      /** Pins the session's delegation budget; null returns it to the agent's own thoroughness. */
      thoroughness?: Thoroughness | null
    }) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const res = await sendAgentAction({
        serverUrl,
        accountUid,
        action: {
          _: 'UpdateSession',
          sessionId,
          ...(title !== undefined ? {title} : {}),
          ...(modelOverride !== undefined ? {modelOverride} : {}),
          ...(thoroughness !== undefined ? {thoroughness} : {}),
        },
      })
      if (res._ !== 'UpdateSessionResponse') throw new Error('Unexpected UpdateSession response')
      return res.session
    },
    async onMutate({sessionId, title, modelOverride, thoroughness}) {
      if (!serverUrl || !accountUid) return undefined
      // Merge the edited fields into every cached copy immediately, so a rename never flashes
      // back to the old title while the round trip is in flight.
      const patchSession = (session: SessionInfo): SessionInfo => ({
        ...session,
        ...(title !== undefined ? {title} : {}),
        ...(modelOverride !== undefined ? {modelOverride: modelOverride ?? undefined} : {}),
        ...(thoroughness !== undefined ? {thoroughness: thoroughness ?? undefined} : {}),
      })
      return applyOptimisticUpdates([
        {
          queryKey: ['agents', 'session', serverUrl, accountUid, sessionId],
          update: (old: any) => {
            if (!old || old._ !== 'GetSessionResponse') return old
            return {...old, session: patchSession(old.session)}
          },
        },
        {
          // The flat cross-server sidebar list and, under the same prefix, the per-agent lists.
          queryKey: ['agents', 'sessions', serverUrl, accountUid],
          update: (old: any) =>
            Array.isArray(old)
              ? old.map((entry: AgentSessionListEntry) =>
                  entry.session.id === sessionId ? {...entry, session: patchSession(entry.session)} : entry,
                )
              : patchSessionPages(old, (sessions) =>
                  sessions.map((session) => (session.id === sessionId ? patchSession(session) : session)),
                ),
        },
      ])
    },
    onError(_error, _variables, rollback) {
      rollback?.()
    },
    onSuccess(updatedSession) {
      if (serverUrl && accountUid) applySessionToCaches(serverUrl, accountUid, updatedSession)
    },
  })
}

/** Deletes an existing agent session from the desktop GUI. */
export function useDeleteAgentSession(serverUrl: string | undefined, accountUid: string | null | undefined) {
  return useMutation({
    mutationFn: async (sessionId: string) => {
      if (!serverUrl || !accountUid) throw new Error('Select an account and app environment first')
      const res = await sendAgentAction({serverUrl, accountUid, action: {_: 'DeleteSession', sessionId}})
      if (res._ !== 'DeleteSessionResponse') throw new Error('Unexpected DeleteSession response')
      return res
    },
    onMutate(sessionId) {
      // Drop the session from the cached lists right away, so selection resolvers cannot
      // re-select the row that is being deleted (see removeOptimisticSessionFromLists).
      if (serverUrl && accountUid) removeOptimisticSessionFromLists(serverUrl, accountUid, sessionId)
    },
    onSuccess(deletedSession) {
      getQueryClient().removeQueries(['agents', 'session', serverUrl, accountUid, deletedSession.sessionId])
    },
    onSettled() {
      invalidateQueries(['agents', 'sessions', serverUrl, accountUid])
      invalidateQueries(['agents', 'detail', serverUrl, accountUid])
    },
  })
}
