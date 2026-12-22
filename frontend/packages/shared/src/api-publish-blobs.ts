import {HMRequestImplementation} from './api-types'
import {HMPublishBlobsInput, HMPublishBlobsRequest} from '@seed-hypermedia/client/hm-types'
import {areaOfBlobs} from '@seed-hypermedia/client/areas'
import type {GRPCClient} from './grpc-client'
import {Code, ConnectError} from '@connectrpc/connect'
import type {HMPublishNewDocumentRequest} from '@seed-hypermedia/client/hm-types'

function normalizeBytes(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const normalized = new Uint8Array(data.byteLength)
  normalized.set(data)
  return normalized
}

/**
 * Stores blobs in the daemon, in the area the input names, or else the one
 * the claims among the blobs name. Files name no area, so a store of files
 * alone must say where they go.
 */
export async function storeBlobsInArea(grpcClient: GRPCClient, input: HMPublishBlobsInput) {
  const area = input.space && input.area ? {space: input.space, area: input.area} : areaOfBlobs(input.blobs)
  if (!area) throw new Error('Storing blobs needs a space and an area for blobs that name none')
  return grpcClient.daemon.storeBlobs({
    space: area.space,
    area: area.area,
    blobs: input.blobs.map((b) => ({
      cid: b.cid || '',
      data: normalizeBytes(b.data),
    })),
  })
}

export const PublishBlobs: HMRequestImplementation<HMPublishBlobsRequest> = {
  async getData(grpcClient, input) {
    const result = await storeBlobsInArea(grpcClient, input)
    return {cids: result.cids}
  },
}

/** Create-only ingress. Never fall back to StoreBlobs or per-blob /ipfs uploads. */
export const PublishNewDocument: HMRequestImplementation<HMPublishNewDocumentRequest> = {
  async getData(grpcClient, input) {
    if (typeof grpcClient.daemon.storeNewDocument !== 'function') {
      throw new ConnectError('StoreNewDocument RPC is unavailable', Code.Unimplemented)
    }
    const result = await grpcClient.daemon.storeNewDocument({
      blobs: input.blobs.map((b) => ({
        cid: b.cid || '',
        data: normalizeBytes(b.data),
      })),
    })
    return {cids: result.cids}
  },
}
