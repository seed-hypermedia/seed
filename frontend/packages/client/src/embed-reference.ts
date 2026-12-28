import {packHmId, type UnpackedHypermediaId} from './hm-types'

/** Store a known version while preserving document-following intent; block embeds stay pinned. */
export function embedReferenceUrl(id: UnpackedHypermediaId, resolvedVersion: string): string {
  if (!id.version && !resolvedVersion) throw new Error('An embed requires a published document version')
  return packHmId({
    ...id,
    version: id.version || resolvedVersion,
    latest: id.blockRef ? false : !id.version || !!id.latest,
  })
}
