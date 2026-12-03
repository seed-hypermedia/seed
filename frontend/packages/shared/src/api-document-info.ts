import {HMDocumentInfoRequest, HMDocumentInfoResult, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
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
