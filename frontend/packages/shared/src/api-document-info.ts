import {HMDocumentInfoRequest, HMDocumentInfoResult, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {Code, ConnectError} from '@connectrpc/connect'
import {HMRequestImplementation, HMRequestParams} from './api-types'
import {GRPCClient} from './grpc-client'
import {createResourceFetcher} from './resource-loader'
import {prepareHMDocumentInfo} from './models/entity'
import {packHmId, unpackHmId} from './utils/entity-id-url'
import {hmIdPathToEntityQueryPath} from './utils/path-api'

/**
 * Reads a published document's indexed information, including its navigation Cards, via the lightweight
 * GetDocumentInfo call. It never loads the document's content.
 *
 * GetDocumentInfo's query filters out generations with is_deleted=1, and a move redirect is a tombstone
 * generation, so it returns NotFound for both deleted and moved addresses. When that happens, fall back
 * to the resource fetcher: it returns the tombstone or redirect Ref left at the address, so the sidebar
 * can hide deleted pages and follow moves to a live target. The fallback only runs for addresses with
 * no indexed info, so live rows still never load a document.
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
      // GetDocumentInfo can't see a moved or deleted address; the resource fetcher can.
      const resource = await createResourceFetcher(grpcClient)(input)
      return resource.type === 'tombstone' || resource.type === 'redirect' ? resource : null
    }
  },
}

export const DocumentInfoParams: HMRequestParams<HMDocumentInfoRequest> = {
  inputToParams: (input: UnpackedHypermediaId) => ({id: packHmId(input)}),
  paramsToInput: (params: Record<string, string>) => unpackHmId(params.id!)!,
}
