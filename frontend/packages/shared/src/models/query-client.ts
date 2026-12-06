import type {HMMetadataPayload} from '@seed-hypermedia/client/hm-types'
import {Query, QueryCache, QueryClient, type QueryKey} from '@tanstack/react-query'
import {queryKeys} from './query-keys'

// Re-export for consumers to avoid duplicate package instances
export {QueryClientProvider, useQueryClient} from '@tanstack/react-query'

const queryCacheErrorSubscriptions = new Set<(error: unknown, query: Query) => void>()

export function onQueryCacheError(handler: (error: unknown, query: Query) => void) {
  queryCacheErrorSubscriptions.add(handler)
}

export const queryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (err, query) => {
      if (query.meta?.handlesErrorLocally) return
      queryCacheErrorSubscriptions.forEach((handler) => handler(err, query))
    },
  }),
  defaultOptions: {
    mutations: {
      networkMode: 'always',
    },
    queries: {
      networkMode: 'always',
      useErrorBoundary: true,
      retryOnMount: false,
      staleTime: Infinity,
      refetchOnReconnect: false,
      onError: (err) => {
        console.log(`Query error: ${JSON.stringify(err)}`)
      },
      retry: 4,
      retryDelay: (attempt) => Math.min(attempt > 1 ? 2 ** attempt * 1000 : 1000, 30 * 1000),
      keepPreviousData: true,
    },
  },
})

const queryInvalidationSubscriptions = new Set<(queryKey: QueryKey) => void>()

export function onQueryInvalidation(handler: (queryKey: QueryKey) => void) {
  queryInvalidationSubscriptions.add(handler)
}

let registeredClient: QueryClient | null = null

export function registerQueryClient(client: QueryClient) {
  registeredClient = client
  seedAccountsFromListings(client)
}

// ─── Account cache ──────────────────────────────────────────────────────────
//
// `[ACCOUNT, uid]` is the one place an account's profile is read from. The value is the payload
// of the account that owns the profile, so for an alias its `id.uid` is the alias target.

/** Listings whose result carries an `authors` map of account payloads. */
const LISTINGS_WITH_AUTHORS = new Set<unknown>([
  queryKeys.COMMENTS,
  queryKeys.DOCUMENT_COMMENTS,
  queryKeys.DOCUMENT_DISCUSSION,
  queryKeys.BLOCK_DISCUSSIONS,
  queryKeys.AUTHORED_COMMENTS,
])

/**
 * Writes account payloads into the account cache, unless the cache already holds data that is as
 * recent as `updatedAt`. Returns the uids that were written.
 */
export function seedAccounts(
  client: QueryClient,
  accounts: Record<string, HMMetadataPayload | null | undefined>,
  updatedAt: number,
): string[] {
  const written: string[] = []
  for (const [uid, account] of Object.entries(accounts)) {
    if (!account) continue
    const queryKey = [queryKeys.ACCOUNT, uid]
    const cached = client.getQueryState(queryKey)
    if (cached?.data !== undefined && cached.dataUpdatedAt >= updatedAt) continue
    client.setQueryData(queryKey, account, {updatedAt})
    written.push(uid)
  }
  return written
}

const seededClients = new WeakSet<QueryClient>()

/**
 * Keeps the account cache filled from every listing that returns authors, however the listing got
 * its data: a fetch, hydration, or an optimistic write. Views can then read each author with
 * `useAccount` and never depend on which listing they happen to be rendered from.
 *
 * Only authors that are new or changed in the listing are copied. A write that touches the
 * listing for another reason, such as adding an optimistic comment, keeps the payloads of its
 * other authors as they were, and must not push those older copies over the account cache.
 */
function seedAccountsFromListings(client: QueryClient) {
  if (seededClients.has(client)) return
  seededClients.add(client)
  const cache = client.getQueryCache()
  const seen = new WeakMap<Query, Record<string, HMMetadataPayload>>()
  const seedFrom = (query: Query) => {
    if (!LISTINGS_WITH_AUTHORS.has(query.queryKey[0])) return
    const authors = (query.state.data as {authors?: Record<string, HMMetadataPayload>} | undefined)?.authors
    const previous = seen.get(query)
    if (!authors || authors === previous) return
    seen.set(query, authors)
    const changed = Object.fromEntries(Object.entries(authors).filter(([uid, author]) => previous?.[uid] !== author))
    seedAccounts(client, changed, query.state.dataUpdatedAt)
  }
  cache.getAll().forEach(seedFrom)
  cache.subscribe((event) => {
    if (event.type === 'added' || event.type === 'updated') seedFrom(event.query)
  })
}

/**
 * Every cached account key that shows the same profile as `uid`: the account that owns the
 * profile and each alias of it. `uid` may be the owner or one of the aliases.
 */
function accountKeysSharingProfile(client: QueryClient, uid: string): QueryKey[] {
  const accounts = client.getQueryCache().findAll({queryKey: [queryKeys.ACCOUNT]})
  const ownerOf = (query: Query) => (query.state.data as HMMetadataPayload | null | undefined)?.id?.uid
  const self = accounts.find((query) => query.queryKey[1] === uid)
  const owner = (self && ownerOf(self)) || uid
  return accounts
    .filter((query) => query.queryKey.length === 2 && (query.queryKey[1] === owner || ownerOf(query) === owner))
    .map((query) => query.queryKey)
}

/**
 * Invalidates a key in one query client. Invalidating `[ACCOUNT, uid]` also invalidates every
 * cached account that shows the same profile: its aliases, or, when `uid` is itself an alias, the
 * account it points to and that account's other aliases.
 */
export function invalidateQueriesIn(client: QueryClient, queryKey: QueryKey, options?: InvalidateQueriesOptions) {
  client.invalidateQueries({queryKey, refetchType: options?.refetchType})
  if (queryKey[0] === queryKeys.ACCOUNT && queryKey.length === 2 && typeof queryKey[1] === 'string') {
    accountKeysSharingProfile(client, queryKey[1]).forEach((accountKey) => {
      if (accountKey[1] === queryKey[1]) return
      client.invalidateQueries({queryKey: accountKey, exact: true, refetchType: options?.refetchType})
    })
  }
}

/**
 * The query client the app actually renders with: the registered one, else the module singleton.
 *
 * Shared models that write to the cache directly (optimistic inserts, `setQueryData`) must go
 * through this rather than the `queryClient` export — the web app builds its own client and only
 * registers it, so writes to the singleton there land in a cache nothing reads.
 */
export function getQueryClient(): QueryClient {
  return registeredClient ?? queryClient
}

export type InvalidateQueriesOptions = {
  /**
   * Which matching queries to refetch (react-query `refetchType`, default 'active').
   * Pass 'all' when the affected view may be unmounted at invalidation time: the web
   * query client disables `refetchOnMount`, so an invalidated inactive query would
   * otherwise render its stale cache forever when it remounts.
   */
  refetchType?: 'active' | 'inactive' | 'all' | 'none'
}

export function invalidateQueries(queryKey: QueryKey, options?: InvalidateQueriesOptions) {
  if (queryKey[0] === queryKeys.RECENTS) {
    invalidateQueries([queryKeys.SEARCH, 'inlineMentions'], options)
  }
  // Always invalidate the registered client directly
  if (registeredClient) {
    invalidateQueriesIn(registeredClient, queryKey, options)
  }
  // Fire subscriptions for platform-specific behavior (IPC broadcast on desktop)
  queryInvalidationSubscriptions.forEach((handler) => handler(queryKey))
}

/**
 * Immediately set cached data for all queries matching a key prefix, or only those whose key passes filter.
 * Use after mutations to prevent stale-while-revalidate flashes.
 */
export function setQueriesDataByKey(queryKey: QueryKey, data: unknown, filter?: (key: QueryKey) => boolean) {
  if (registeredClient) {
    registeredClient.setQueriesData({queryKey, predicate: filter && ((query) => filter(query.queryKey))}, data)
  }
}

/** Update cached data for all queries matching a key prefix. */
export function updateQueriesDataByKey(queryKey: QueryKey, updater: (data: unknown) => unknown) {
  if (registeredClient) {
    registeredClient.setQueriesData({queryKey}, updater)
  }
}

/**
 * Force an immediate background refetch of all queries matching a key prefix.
 * Use after mutations when `invalidateQueries` alone doesn't trigger the
 * desired refetch (e.g. when callers depend on the freshest server state).
 */
export function refetchQueriesByKey(queryKey: QueryKey): Promise<void> {
  if (registeredClient) {
    return registeredClient.refetchQueries({queryKey}) as Promise<void>
  }
  return Promise.resolve()
}
