import {blobVisibility, type HMResourceVisibility} from '@seed-hypermedia/client/hm-types'

/**
 * The CBOR visibility every Ref for a document must carry, so the document stays in its area: "Private" for a private
 * document, "Public" for one in the public area, nothing for one in the default area. A Ref of a private document
 * signed without it would make the document public and expose its history.
 */
export function refVisibilityFor(
  doc: {visibility?: HMResourceVisibility} | null | undefined,
): 'Private' | 'Public' | undefined {
  return blobVisibility(doc?.visibility) || undefined
}
