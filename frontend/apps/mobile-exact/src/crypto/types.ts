/** Seed signer interface; public key means the 34-byte principal. */
export type HMSigner = {getPublicKey(): Promise<Uint8Array>; sign(data: Uint8Array): Promise<Uint8Array>}
/** PublishBlobs HTTP payload before base64 transport encoding. */
export type HMPublishBlobsInput = {blobs: Array<{data: Uint8Array; cid?: string}>}
/** Block annotation using Unicode codepoint ranges. */
export type HMAnnotation = {
  type: string
  starts: number[]
  ends: number[]
  link?: string
  attributes?: Record<string, unknown>
}
/** Editor content node accepted by the comment builder. */
export type HMBlockNode = {
  block: {
    id: string
    type: string
    text?: string
    link?: string
    attributes?: Record<string, unknown>
    annotations?: HMAnnotation[]
  }
  children?: HMBlockNode[]
}
/** Flat annotation representation in a signed block. */
export type HMPublishableAnnotation = HMAnnotation
/** Flat block representation in a signed blob. */
export type HMPublishableBlock = Record<string, unknown>
/** Document identity fields consumed by the comment builder. */
export type UnpackedHypermediaId = {
  uid: string
  path?: string[] | null
  version?: string | null
  latest?: boolean | null
  blockRef?: string | null
  blockRange?: {start?: number; end?: number; expanded?: boolean} | null
}
/** Convert document path segments to the daemon path. */
export function hmIdPathToEntityQueryPath(path?: string[] | null): string {
  const filtered = path?.filter(Boolean)
  return filtered?.length ? `/${filtered.join('/')}` : ''
}
/** Encode the pinned hm link used by a quoted comment. */
export function packHmId(id: UnpackedHypermediaId): string {
  let result = `hm://${id.uid}${hmIdPathToEntityQueryPath(id.path)}`
  if (id.version) result += `?v=${id.version}${id.latest ? '&l' : ''}`
  if (id.blockRef) {
    result += `#${id.blockRef}`
    if (id.blockRange?.expanded) result += '+'
    else if (id.blockRange?.start !== undefined && id.blockRange.end !== undefined)
      result += `[${id.blockRange.start}:${id.blockRange.end}]`
  }
  return result
}
