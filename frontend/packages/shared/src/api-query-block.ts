import {
  HMAccountsMetadata,
  HMDocumentInfo,
  HMQuery,
  HMQueryBlockItemSummary,
  HMQueryBlockRequest,
  UnpackedHypermediaId,
} from '@seed-hypermedia/client/hm-types'
import {GRPCClient} from './grpc-client'
import {hmIdPathToEntityQueryPath} from './utils/path-api'
import {entityQueryPathToHmIdPath, hmId} from './utils'
import {HMRequestImplementation} from './api-types'
import {queryToQueryDocumentsRequest} from './models/query-block-sort'
import {prepareHMDocumentInfo} from './models/entity'
import {loadAccount} from './api-account'
import {followRedirects} from './redirects'
import {createResourceFetcher} from './resource-loader'
import {
  filterQueryBlockDocuments,
  getQueryBlockFilterOptions,
  getQueryBlockRefKey,
  type QueryBlockRefLabels,
} from './models/query-block-filter'
import type {DocumentInfo} from './client/grpc-types'

function readMetadataStringField(
  metadata: {toJson: (opts: {emitDefaultValues: boolean; enumAsInteger: boolean}) => unknown} | undefined,
  field: 'name' | 'icon',
) {
  const metadataJson = (metadata?.toJson({emitDefaultValues: true, enumAsInteger: false}) || {}) as Record<
    string,
    unknown
  >
  const value = metadataJson[field]
  return typeof value === 'string' && value.trim() ? value : undefined
}

function nonEmptyString(value: string | undefined) {
  return value && value.trim() ? value : undefined
}

function now() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

function roundMs(value: number) {
  return Math.round(value * 10) / 10
}

function createInstrumentedGRPCClient(
  grpcClient: GRPCClient,
  grpcRequests: Record<string, {count: number; errorCount: number; totalMs: number}>,
): GRPCClient {
  return Object.fromEntries(
    Object.entries(grpcClient).map(([serviceName, serviceClient]) => [
      serviceName,
      new Proxy(serviceClient as object, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver)
          if (typeof value !== 'function') return value

          return async (...args: Array<unknown>) => {
            const methodName = `${serviceName}.${String(prop)}`
            const requestMetric =
              grpcRequests[methodName] ||
              (grpcRequests[methodName] = {
                count: 0,
                errorCount: 0,
                totalMs: 0,
              })
            requestMetric.count += 1
            const startedAt = now()

            try {
              return await value.apply(target, args)
            } catch (error) {
              requestMetric.errorCount += 1
              throw error
            } finally {
              requestMetric.totalMs += now() - startedAt
            }
          }
        },
      }),
    ]),
  ) as GRPCClient
}

/**
 * Resolves a query-block include target through MOVE redirects served by the
 * daemon. A moved document keeps its content but its old address becomes a
 * redirect Ref (a tombstone), and a Query block stores the include as an
 * absolute path — so after a move the stored path points at the redirect and
 * QueryDocuments returns nothing. Following the move redirect here re-targets
 * the query at the new address.
 *
 * The common path (no move) is unchanged: a single `getDocumentInfo` on the
 * stored path. That also covers republish addresses, which GetDocumentInfo
 * returns (republishes are not tombstones), so a republish keeps its own
 * children and the query stays put. Only when GetDocumentInfo throws — a moved
 * path is a tombstone and is filtered out of the documents list query — do we
 * fall back to a `followRedirects` walk via `resources.getResource`, which
 * reports the redirect through a FailedPrecondition error. The walk is bounded
 * by `MAX_REDIRECT_HOPS` and a seen-set, so a cyclic chain (A→B→A)
 * terminates; on a cycle/limit or a non-document terminal the original id is
 * returned with a null info so the query still runs against the stored path.
 */
async function resolveMovedQueryTarget(
  grpcClient: GRPCClient,
  id: UnpackedHypermediaId,
): Promise<{id: UnpackedHypermediaId; info: DocumentInfo | null}> {
  // Common path: the stored path is a live document (or a republish, which keeps
  // its own children). GetDocumentInfo returns it, so the query stays put.
  try {
    const info = await grpcClient.documents.getDocumentInfo({
      account: id.uid,
      path: hmIdPathToEntityQueryPath(id.path),
    })
    return {id, info}
  } catch {
    // A moved path is a tombstone: GetDocumentInfo throws NotFound. Walk the
    // redirect chain via the resource fetcher to find the live target.
  }
  const walk = await followRedirects(createResourceFetcher(grpcClient), id)
  if (walk.stopped || walk.resource.type !== 'document') {
    return {id, info: null}
  }
  // A republish keeps its own address; only a move redirect re-targets the query.
  const resolvedId = walk.republishSourceId ?? walk.resource.id
  const targetId = hmId(resolvedId.uid, {path: resolvedId.path})
  let info: DocumentInfo | null = null
  try {
    info = await grpcClient.documents.getDocumentInfo({
      account: targetId.uid,
      path: hmIdPathToEntityQueryPath(targetId.path),
    })
  } catch {
    info = null
  }
  return {id: targetId, info}
}

function getQueryBlockItemSummary(item: {
  activitySummary?: {commentCount?: number; childrenCount?: number}
}): HMQueryBlockItemSummary {
  return {
    comments: item.activitySummary?.commentCount ?? 0,
    children: item.activitySummary?.childrenCount ?? 0,
    authorUids: [],
  }
}

/**
 * Collects bare account references (e.g. an `Owner: hm://<uid>` attribute) from
 * a result's metadata, so the table can render them without a client round trip.
 */
function getMetadataAccountUids(metadata: HMDocumentInfo['metadata']): string[] {
  const uids: string[] = []
  for (const value of Object.values(metadata ?? {})) {
    for (const candidate of Array.isArray(value) ? value : [value]) {
      const key = getQueryBlockRefKey(candidate)
      // Bare account refs have no path segment after the uid.
      if (key && !key.slice('hm://'.length).includes('/')) uids.push(key.slice('hm://'.length))
    }
  }
  return uids
}

/**
 * Resolves display names for every Hypermedia reference stored in the
 * collection's metadata (accounts via batchGetAccounts, documents via
 * batchGetDocumentInfo) so search, filters, and filter options can match names
 * instead of raw `hm://` links. Runs over ALL resolved results, before the
 * limit is applied.
 */
async function resolveMetadataRefLabels(
  grpcClient: GRPCClient,
  results: HMDocumentInfo[],
): Promise<{labels: QueryBlockRefLabels; accountsMetadata: HMAccountsMetadata; fallbackCount: number}> {
  const labels: QueryBlockRefLabels = new Map()
  const accountUids = new Set<string>()
  const docRefs = new Map<string, {uid: string; path: string}>()
  for (const item of results) {
    for (const value of Object.values(item.metadata ?? {})) {
      for (const candidate of Array.isArray(value) ? value : [value]) {
        const key = getQueryBlockRefKey(candidate)
        if (!key) continue
        const rest = key.slice('hm://'.length)
        const slash = rest.indexOf('/')
        if (slash === -1) {
          accountUids.add(rest)
        } else if (!docRefs.has(key)) {
          docRefs.set(key, {uid: rest.slice(0, slash), path: rest.slice(slash)})
        }
      }
    }
  }

  const {accountsMetadata, fallbackCount} = await loadVisibleAccountsMetadata(grpcClient, Array.from(accountUids))
  for (const [uid, account] of Object.entries(accountsMetadata)) {
    const name = account.metadata?.name
    if (name) labels.set(`hm://${uid}`, name)
  }

  if (docRefs.size) {
    const requests = Array.from(docRefs, ([key, ref]) => ({key, account: ref.uid, path: ref.path}))
    const collectLabel = (key: string | undefined, metadata: Parameters<typeof readMetadataStringField>[0]) => {
      if (!key) return
      const name = readMetadataStringField(metadata, 'name')
      if (name) labels.set(key, name)
    }
    try {
      const response = await grpcClient.documents.batchGetDocumentInfo({
        requests: requests.map(({account, path}) => ({account, path})),
      })
      // The server answers in request order and fails the whole batch when any
      // single document is missing, so fall back to per-document lookups.
      ;(response.documents ?? []).forEach((doc, index) => collectLabel(requests[index]?.key, doc?.metadata))
    } catch {
      await Promise.allSettled(
        requests.map(async (request) => {
          const doc = await grpcClient.documents.getDocumentInfo({account: request.account, path: request.path})
          collectLabel(request.key, doc.metadata)
        }),
      )
    }
  }

  return {labels, accountsMetadata, fallbackCount}
}

async function loadVisibleAccountsMetadata(
  grpcClient: GRPCClient,
  visibleContributorUids: string[],
): Promise<{accountsMetadata: HMAccountsMetadata; fallbackCount: number}> {
  if (!visibleContributorUids.length) return {accountsMetadata: {}, fallbackCount: 0}

  const batch = await grpcClient.documents.batchGetAccounts({ids: visibleContributorUids})
  const accountsMetadata: HMAccountsMetadata = {}
  const fallbackUids: string[] = []

  visibleContributorUids.forEach((uid) => {
    const account = batch.accounts[uid]
    if (!account || account.aliasAccount) {
      fallbackUids.push(uid)
      return
    }

    const name = nonEmptyString(account.profile?.name)
    const icon = nonEmptyString(account.profile?.icon)

    accountsMetadata[uid] = {
      id: hmId(uid, {
        version: account.homeDocumentInfo?.version,
      }),
      metadata: {
        ...(name ? {name} : {}),
        ...(icon ? {icon} : {}),
      },
    }
  })

  for (const uid of fallbackUids) {
    const account = await loadAccount(grpcClient, uid)
    if (account.type === 'account') {
      accountsMetadata[uid] = {
        id: account.id,
        metadata: {
          ...(account.metadata?.name ? {name: account.metadata.name} : {}),
          ...(account.metadata?.icon ? {icon: account.metadata.icon} : {}),
        },
      }
    }
  }

  return {accountsMetadata, fallbackCount: fallbackUids.length}
}

/**
 * Resolves query-block results through the QueryDocuments API, preserving the
 * previous resolver's semantics: the target document itself is excluded and, in
 * "Children" mode, only direct children are kept.
 *
 * The include target is first resolved through move redirects (see
 * {@link resolveMovedQueryTarget}) so a moved collection still lists its
 * children. The resolved {@link DocumentInfo} is returned so the caller can
 * derive the target name without a second GetDocumentInfo call.
 */
async function resolveQueryDocuments(
  grpcClient: GRPCClient,
  query: HMQuery,
): Promise<{
  in: UnpackedHypermediaId
  results: HMDocumentInfo[]
  mode: 'Children' | 'AllDescendants'
  targetInfo: DocumentInfo | null
} | null> {
  const include = query.includes[0]!
  const initialId = hmId(include.space, {path: entityQueryPathToHmIdPath(include.path)})
  if (!initialId) return null
  const resolved = await resolveMovedQueryTarget(grpcClient, initialId)

  const resolvedQuery: HMQuery = {
    ...query,
    includes: [{...include, space: resolved.id.uid, path: hmIdPathToEntityQueryPath(resolved.id.path)}],
  }
  const request = queryToQueryDocumentsRequest(resolvedQuery)
  if (!request) return null
  const inId = hmId(resolved.id.uid, {path: resolved.id.path})

  const documents: HMDocumentInfo[] = []
  let pageToken = ''
  do {
    request.pageToken = pageToken
    const response = await grpcClient.documents.queryDocuments(request)
    documents.push(...response.documents.map((doc) => prepareHMDocumentInfo(doc)))
    pageToken = response.nextPageToken || ''
  } while (pageToken)

  const mode = include.mode
  const results = documents.filter((doc: HMDocumentInfo) => {
    if (doc.id.id === inId.id) return false
    if (doc.id.uid !== inId.uid || !(inId.path ?? []).every((segment, index) => doc.path[index] === segment))
      return false
    if (mode === 'Children') return (doc.id.path?.length || 0) === (inId.path?.length || 0) + 1
    return true
  })

  return {in: inId, results, mode, targetInfo: resolved.info}
}

/**
 * Loads everything needed to render a query block in one API request.
 */
export const QueryBlock: HMRequestImplementation<HMQueryBlockRequest> = {
  async getData(grpcClient: GRPCClient, input): Promise<HMQueryBlockRequest['output']> {
    const startedAt = now()
    const perf = {
      status: 'success' as 'success' | 'empty' | 'error',
      resolvedItemCount: 0,
      returnedItemCount: 0,
      visibleContributorCount: 0,
      fallbackAccountCount: 0,
      phaseDurationsMs: {
        queryResolver: 0,
        metadataRefLabels: 0,
        queryTargetName: 0,
        itemSummaries: 0,
        accountsMetadata: 0,
      },
      grpcRequests: {} as Record<string, {count: number; errorCount: number; totalMs: number}>,
      error: undefined as string | undefined,
    }
    const instrumentedGrpcClient = createInstrumentedGRPCClient(grpcClient, perf.grpcRequests)

    try {
      const queryResolverStartedAt = now()
      const queryResult = await resolveQueryDocuments(instrumentedGrpcClient, input.query)
      perf.phaseDurationsMs.queryResolver += now() - queryResolverStartedAt
      if (!queryResult) {
        perf.status = 'empty'
        return null
      }

      perf.resolvedItemCount = queryResult.results.length

      const metadataRefLabelsStartedAt = now()
      const refLabelsResult = await resolveMetadataRefLabels(instrumentedGrpcClient, queryResult.results)
      perf.phaseDurationsMs.metadataRefLabels += now() - metadataRefLabelsStartedAt
      perf.fallbackAccountCount += refLabelsResult.fallbackCount

      const filterOptions = getQueryBlockFilterOptions(queryResult.results, refLabelsResult.labels)
      const matchingResults = filterQueryBlockDocuments(queryResult.results, input.viewer, refLabelsResult.labels)
      const limit = input.query.limit
      const results = limit && limit > 0 ? matchingResults.slice(0, limit) : matchingResults
      perf.returnedItemCount = results.length

      const queryTargetNameStartedAt = now()
      const queryTargetName =
        readMetadataStringField(queryResult.targetInfo?.metadata, 'name') ??
        queryResult.in.path?.[queryResult.in.path.length - 1] ??
        queryResult.in.uid
      perf.phaseDurationsMs.queryTargetName += now() - queryTargetNameStartedAt

      const interactionSummaries: Record<string, HMQueryBlockItemSummary> = {}
      const visibleContributorUids = new Set<string>()

      const itemSummariesStartedAt = now()
      for (const item of results) {
        const summary = getQueryBlockItemSummary(item)
        interactionSummaries[item.id.id] = summary

        const contributorUids = Array.from(new Set(item.authors))
        contributorUids.slice(0, 3).forEach((uid) => visibleContributorUids.add(uid))
        getMetadataAccountUids(item.metadata).forEach((uid) => visibleContributorUids.add(uid))
      }
      perf.phaseDurationsMs.itemSummaries += now() - itemSummariesStartedAt
      perf.visibleContributorCount = visibleContributorUids.size

      const accountsMetadataStartedAt = now()
      const missingUids = Array.from(visibleContributorUids).filter((uid) => !refLabelsResult.accountsMetadata[uid])
      const {accountsMetadata: extraAccountsMetadata, fallbackCount} = await loadVisibleAccountsMetadata(
        instrumentedGrpcClient,
        missingUids,
      )
      const mergedAccountsMetadata = {...refLabelsResult.accountsMetadata, ...extraAccountsMetadata}
      const accountsMetadata: HMAccountsMetadata = {}
      for (const uid of Array.from(visibleContributorUids)) {
        const account = mergedAccountsMetadata[uid]
        if (account) accountsMetadata[uid] = account
      }
      perf.phaseDurationsMs.accountsMetadata += now() - accountsMetadataStartedAt
      perf.fallbackAccountCount += fallbackCount

      return {
        queryTargetName,
        in: queryResult.in,
        mode: queryResult.mode,
        results,
        totalMatches: matchingResults.length,
        filterOptions,
        interactionSummaries,
        accountsMetadata,
      }
    } catch (error) {
      perf.status = 'error'
      perf.error = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      const grpcRequestEntries = Object.entries(perf.grpcRequests).sort((a, b) => b[1].totalMs - a[1].totalMs)
      const totalGrpcRequestCount = grpcRequestEntries.reduce((sum, [, request]) => sum + request.count, 0)
      const phaseEntries = Object.entries(perf.phaseDurationsMs).sort((a, b) => b[1] - a[1])
      const totalMs = now() - startedAt

      console.info(
        '[QueryBlock perf]',
        JSON.stringify({
          status: perf.status,
          query: {
            includes: input.query.includes.map(({space, path, mode}) => ({space, path, mode})),
            limit: input.query.limit ?? null,
            sortCount: input.query.sort?.length ?? 0,
            filterCount: input.query.filters?.length ?? 0,
          },
          resolvedItemCount: perf.resolvedItemCount,
          returnedItemCount: perf.returnedItemCount,
          visibleContributorCount: perf.visibleContributorCount,
          fallbackAccountCount: perf.fallbackAccountCount,
          phaseDurationsMs: {
            total: roundMs(totalMs),
            queryResolver: roundMs(perf.phaseDurationsMs.queryResolver),
            metadataRefLabels: roundMs(perf.phaseDurationsMs.metadataRefLabels),
            queryTargetName: roundMs(perf.phaseDurationsMs.queryTargetName),
            itemSummaries: roundMs(perf.phaseDurationsMs.itemSummaries),
            accountsMetadata: roundMs(perf.phaseDurationsMs.accountsMetadata),
          },
          itemSummaryMetrics: {
            count: perf.returnedItemCount,
            totalMs: roundMs(perf.phaseDurationsMs.itemSummaries),
            avgMs: perf.returnedItemCount ? roundMs(perf.phaseDurationsMs.itemSummaries / perf.returnedItemCount) : 0,
          },
          grpcRequests: {
            totalCount: totalGrpcRequestCount,
            byMethod: Object.fromEntries(
              grpcRequestEntries.map(([methodName, request]) => [
                methodName,
                {
                  count: request.count,
                  errorCount: request.errorCount,
                  totalMs: roundMs(request.totalMs),
                  avgMs: request.count ? roundMs(request.totalMs / request.count) : 0,
                },
              ]),
            ),
          },
          topGrpcMethodsByTime: grpcRequestEntries.slice(0, 5).map(([methodName, request]) => ({
            method: methodName,
            count: request.count,
            totalMs: roundMs(request.totalMs),
          })),
          topPhasesByTime: phaseEntries.map(([phase, durationMs]) => ({
            phase,
            totalMs: roundMs(durationMs),
            percentOfTotal: totalMs > 0 ? roundMs((durationMs / totalMs) * 100) : 0,
          })),
          ...(perf.error ? {error: perf.error} : {}),
        }),
      )
    }
  },
}
