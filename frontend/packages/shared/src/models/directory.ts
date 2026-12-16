import {
  HMDocumentInfo,
  HMQuery,
  HMQueryFilter,
  HMQueryResult,
  UnpackedHypermediaId,
  normalizeQuerySort,
} from '@seed-hypermedia/client/hm-types'
import {SortAttribute} from '../client/.generated/documents/v3alpha/documents_pb'
import {queryBlockSortedItems} from '../content'
import {GRPCClient} from '../grpc-client'
import {entityQueryPathToHmIdPath, hmId} from '../utils'
import {LIST_PAGE_SIZE, listAllPages} from '../list-all-pages'
import {hmIdPathToEntityQueryPath} from '../utils/path-api'
import {prepareHMDocumentInfo} from './entity'

function filterQueryResults(entries: HMDocumentInfo[], filters: HMQueryFilter[] | undefined): HMDocumentInfo[] {
  if (!filters?.length) return entries

  const authorUids = filters.map((filter) => filter.uid).filter(Boolean)
  if (!authorUids.length) return entries

  return entries.filter((entry) => authorUids.some((uid) => entry.authors.includes(uid)))
}

function createDirectoryResolver(client: GRPCClient) {
  async function getDirectory(
    id: UnpackedHypermediaId,
    mode: 'Children' | 'AllDescendants' = 'AllDescendants',
    sort?: Array<{term: string; reverse: boolean}>,
  ) {
    const term = sort?.length === 1 ? sort[0]?.term : undefined
    const reverse = sort?.length === 1 ? !!sort[0]?.reverse : false
    const sortOptions =
      term === 'activity'
        ? {attribute: SortAttribute.ACTIVITY_TIME, descending: reverse}
        : term === 'title'
          ? {attribute: SortAttribute.NAME, descending: reverse}
          : term === 'path'
            ? {attribute: SortAttribute.PATH, descending: reverse}
            : undefined

    const documents = await listAllPages(
      (pageToken) =>
        client.documents.listDirectory({
          account: id.uid,
          directoryPath: hmIdPathToEntityQueryPath(id.path),
          recursive: mode === 'AllDescendants',
          pageSize: LIST_PAGE_SIZE,
          pageToken,
          ...(sortOptions ? {sortOptions} : {}),
        }),
      (r) => ({items: r.documents, nextPageToken: r.nextPageToken}),
    )

    // Older daemons can return historical generations on subsequent pages.
    // Reconcile identities at the API boundary so lists receive one current entry per path.
    const currentDocuments = new Map<string, HMDocumentInfo>()
    for (const document of documents) {
      const doc = prepareHMDocumentInfo(document)
      const previous = currentDocuments.get(doc.id.id)
      if (!previous || doc.generationInfo.generation > previous.generationInfo.generation) {
        currentDocuments.set(doc.id.id, doc)
      }
    }

    return Array.from(currentDocuments.values()).filter((doc) => {
      if (doc.id.id === id.id) return false
      if (!doc.id.id.startsWith(id.id)) return false

      if (mode === 'Children') {
        return (doc.id.path?.length || 0) === (id.path?.length || 0) + 1
      }

      return true
    })
  }

  return getDirectory
}

export function createQueryResolver(client: GRPCClient) {
  const getDirectory = createDirectoryResolver(client)
  async function getQueryResults(query: HMQuery): Promise<HMQueryResult | null> {
    const {includes, filters} = query
    if (includes.length !== 1) return null // only support one include for now
    const {path, mode, space} = includes[0]!
    const inId = hmId(space, {
      path: entityQueryPathToHmIdPath(path),
    })
    if (!inId) return null

    const sort = normalizeQuerySort(query.sort)
    const effectiveSort = sort.length === 1 ? sort : [{term: 'updated', reverse: true}]

    const dir = await getDirectory(inId, mode, effectiveSort)
    const filteredDir = filterQueryResults(dir, filters)
    const sortedDir = queryBlockSortedItems({entries: filteredDir, sort: effectiveSort})
    return {in: inId, results: sortedDir, mode} satisfies HMQueryResult
  }

  return getQueryResults
}
