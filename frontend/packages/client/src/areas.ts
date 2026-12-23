/**
 * Areas say who reads a blob. Every space has three: `public`, read by everyone;
 * `default`, read by everyone while the space is public and by its private
 * members once it's private; and `private`, read only by the space's private
 * members and its server.
 *
 * Every store call names the area its blobs go into. Claims (Refs, Comments,
 * Profiles, Contacts and Capabilities) name their own area, so a publish of
 * claims can derive it with {@link areaOfBlobs}. Files name none: their
 * uploader must say which area they're for.
 */

import {base58btc} from 'multiformats/bases/base58'
import * as cbor from './cbor'

/** The kind of a space's area. */
export type HMAreaKind = 'public' | 'default' | 'private'

/** An area of a space, as the store calls name it. */
export type HMArea = {space: string; area: HMAreaKind}

/** The area a Ref or a Comment names with its visibility. */
export function areaForVisibility(space: string, visibility?: string | null): HMArea {
  if (visibility === 'Private' || visibility === 'private') return {space, area: 'private'}
  if (visibility === 'Public' || visibility === 'public') return {space, area: 'public'}
  return {space, area: 'default'}
}

function accountId(bytes: unknown): string | null {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return null
  return base58btc.encode(bytes)
}

/** The area one blob's claim names, and whether the claim is always public. Null for files. */
export function claimArea(data: Uint8Array): {area: HMArea; public: boolean} | null {
  let obj: any
  try {
    obj = cbor.decode(data)
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object' || typeof obj.type !== 'string') return null

  const signer = accountId(obj.signer)
  switch (obj.type) {
    case 'Ref':
    case 'Comment': {
      const space = accountId(obj.space) || signer
      if (!space) return null
      return {area: areaForVisibility(space, obj.visibility), public: false}
    }
    case 'Profile':
      if (!signer) return null
      return {area: {space: signer, area: 'public'}, public: true}
    case 'Contact': {
      const account = accountId(obj.account) || signer
      if (!account) return null
      return {area: {space: account, area: 'public'}, public: true}
    }
    case 'Capability':
      if (!signer) return null
      if (obj.role === 'AGENT') return {area: {space: signer, area: 'public'}, public: true}
      return {area: {space: signer, area: 'default'}, public: false}
    case 'InviteGrant': {
      // The invitee signs it, so the space is a field, not the signer.
      const space = accountId(obj.space)
      if (!space) return null
      return {area: {space, area: 'default'}, public: false}
    }
    default:
      return null
  }
}

/**
 * The area the claims among the blobs name, as the daemon would place them.
 * Claims that are always public count only when no other claim names an area.
 * Null when no blob is a claim. Throws when claims name different areas.
 */
export function areaOfBlobs(blobs: {data: Uint8Array}[]): HMArea | null {
  let area: HMArea | null = null
  let publicArea: HMArea | null = null
  for (const blob of blobs) {
    const claim = claimArea(blob.data)
    if (!claim) continue
    if (claim.public) {
      publicArea = claim.area
      continue
    }
    if (!area) {
      area = claim.area
      continue
    }
    if (area.space !== claim.area.space || area.area !== claim.area.area) {
      throw new Error(
        `Claims name both ${area.space}/${area.area} and ${claim.area.space}/${claim.area.area}; publish them separately`,
      )
    }
  }
  return area || publicArea
}
