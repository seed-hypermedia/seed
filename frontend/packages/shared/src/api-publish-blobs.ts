import {HMRequestImplementation} from './api-types'
import {Code, ConnectError} from '@connectrpc/connect'
import {HMCreateRootIfAbsentRequest, HMPublishBlobsInput, HMPublishBlobsRequest} from '@seed-hypermedia/client/hm-types'
import {areaOfBlobs} from '@seed-hypermedia/client/areas'
import type {GRPCClient} from './grpc-client'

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

export const CreateRootIfAbsent: HMRequestImplementation<HMCreateRootIfAbsentRequest> = {
  async getData(grpcClient, input) {
    try {
      const {version} = await grpcClient.daemon.createRootIfAbsent({
        space: input.space,
        blobs: input.blobs.map((b) => ({cid: b.cid, data: normalizeBytes(b.data)})),
      })
      return {kind: 'created', version}
    } catch (error) {
      if (ConnectError.from(error).code === Code.AlreadyExists) return {kind: 'exists'}
      throw error
    }
  },
}
