import {storeBlobsInArea} from '@shm/shared/api-publish-blobs'
import {grpcClient} from '@/client.server'
import {decode as cborDecode} from '@ipld/dag-cbor'
import {ActionFunction, json} from '@remix-run/node'

type BlobPayload = {
  data: Uint8Array
  cid: string
  serverSignature?: string
}

export type UpdateDocumentPayload = {
  change: BlobPayload
  ref: BlobPayload
  icon: BlobPayload | null
}

export const action: ActionFunction = async ({request}) => {
  if (request.method !== 'POST') {
    return json({message: 'Method not allowed'}, {status: 405})
  }
  const contentType = request.headers.get('Content-Type') || ''
  if (!contentType.includes('application/cbor')) {
    return json({message: 'Content-Type must be application/cbor'}, {status: 400})
  }

  const cborData = await request.arrayBuffer()
  const payload = cborDecode(new Uint8Array(cborData)) as UpdateDocumentPayload

  // One store, so the icon and the Change go into the area the Ref names.
  await storeBlobsInArea(grpcClient, {
    blobs: [
      ...(payload.icon ? [{cid: payload.icon.cid, data: payload.icon.data}] : []),
      {cid: payload.change.cid, data: payload.change.data},
      {cid: payload.ref.cid, data: payload.ref.data},
    ],
  })

  return json({
    message: 'Success',
  })
}
