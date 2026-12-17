/**
 * IPFS-backed image upload for the web editor.
 *
 * Mirrors the comment-editor's flow (`commenting.tsx:449`): chunk the file
 * with UnixFS, publish blobs via `client.publish`, return the root CID. The
 * editor's `fileUpload` prop expects a string CID for `ipfs://CID` links.
 */

import {filesToIpfsBlobs} from '@seed-hypermedia/client'
import type {HMArea} from '@seed-hypermedia/client/areas'
import type {UniversalClient} from '@shm/shared/universal-client'
import {CONTENT_IMAGE_POLICY, processImageIfSupported, type ImageProcessingPolicy} from '@shm/ui/image-processing'

/**
 * Build a `fileUpload(file)` function compatible with the editor's prop.
 * Returns the root CID of the uploaded file. Files go into the area `getArea`
 * names when the upload happens: the area of the document that links them.
 */
export function makeWebFileUpload(
  client: UniversalClient,
  imagePolicy: ImageProcessingPolicy = CONTENT_IMAGE_POLICY,
  getArea: () => HMArea | null,
): (file: File) => Promise<string> {
  return async (file: File) => {
    const area = getArea()
    if (!area) throw new Error('Sign in to upload files')
    const uploadFile = await processImageIfSupported(file, imagePolicy)
    const buffer = await uploadFile.arrayBuffer()
    const {resultCIDs, blobs} = await filesToIpfsBlobs([new Uint8Array(buffer)])
    if (!blobs.length || !resultCIDs[0]) {
      throw new Error('IPFS chunking produced no blobs')
    }
    await client.publish({space: area.space, area: area.area, blobs: blobs.map((b) => ({cid: b.cid, data: b.data}))})
    return resultCIDs[0]
  }
}
