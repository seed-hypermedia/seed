import {
  HMBatchDocumentInfoRequest,
  HMDocumentInfoRequest,
  HMDocumentInfoResult,
  UnpackedHypermediaId,
} from '@seed-hypermedia/client/hm-types'
import {Code, ConnectError} from '@connectrpc/connect'
import {HMRequestImplementation, HMRequestParams} from './api-types'
import {GRPCClient} from './grpc-client'
import {createResourceFetcher} from './resource-loader'
import {prepareHMDocumentInfo} from './models/entity'
import {packHmId, unpackHmId} from './utils/entity-id-url'
import {hmIdPathToEntityQueryPath} from './utils/path-api'

/**
 * Loads indexed document info, including move redirects. When the index has no entry,
 * check whether the resource is a confirmed deletion so the sidebar can hide it.
 */
export const DocumentInfo: HMRequestImplementation<HMDocumentInfoRequest> = {
  async getData(grpcClient: GRPCClient, input: UnpackedHypermediaId): Promise<HMDocumentInfoResult> {
    try {
      const info = await grpcClient.documents.getDocumentInfo({
        account: input.uid,
        path: hmIdPathToEntityQueryPath(input.path),
      })
      return prepareHMDocumentInfo(info)
    } catch (e) {
      if (ConnectError.from(e).code !== Code.NotFound) {
        console.error(`Failed to load document info for ${input.id}:`, e)
        return null
      }
      const resource = await createResourceFetcher(grpcClient)(input)
      return resource.type === 'tombstone' ? resource : null
    }
  },
}

export const DocumentInfoParams: HMRequestParams<HMDocumentInfoRequest> = {
  inputToParams: (input: UnpackedHypermediaId) => ({id: packHmId(input)}),
  paramsToInput: (params: Record<string, string>) => unpackHmId(params.id!)!,
}

// A tuple key keeps account and path distinct even for malformed inputs (which the daemon should reject).
function documentKey(account: string, path: string) {
  return JSON.stringify([account, path])
}

export const BatchDocumentInfo: HMRequestImplementation<HMBatchDocumentInfoRequest> = {
  async getData(grpcClient, {ids}, _queryDaemon, options) {
    if (!ids.length) return []

    const requests = new Map<string, {account: string; path: string}>()
    const keys = ids.map(({uid: account, path: segments}) => {
      const path = hmIdPathToEntityQueryPath(segments)
      const key = documentKey(account, path)
      requests.set(key, {account, path})
      return key
    })

    const {documents, tombstones} = await grpcClient.documents.batchGetDocumentInfo(
      {requests: Array.from(requests.values()), skipUnavailable: true},
      options,
    )
    const byKey = new Map(documents.map((doc) => [documentKey(doc.account, doc.path), prepareHMDocumentInfo(doc)]))
    // The daemon reports confirmed plain deletions in the same batch. Neither
    // missing nor private targets trigger an additional browser request.
    const deleted = new Set(tombstones.map((doc) => documentKey(doc.account, doc.path)))
    const firstByKey = new Map(keys.map((key, i) => [key, ids[i]!]))
    return keys.map(
      (key) => byKey.get(key) ?? (deleted.has(key) ? {type: 'tombstone' as const, id: firstByKey.get(key)!} : null),
    )
  },
}
