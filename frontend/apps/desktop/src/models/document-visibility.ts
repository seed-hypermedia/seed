import type {HMResourceVisibility} from '@seed-hypermedia/client/hm-types'

/**
 * The CBOR visibility every Ref for a document must carry: "Private" for a private document,
 * nothing for a public one. A Ref of a private document signed without it would make the
 * document public and expose its history.
 */
export function refVisibilityFor(doc: {visibility?: HMResourceVisibility} | null | undefined): 'Private' | undefined {
  return doc?.visibility === 'PRIVATE' ? 'Private' : undefined
}
