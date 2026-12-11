import type {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {writeableStateStream} from '@shm/shared/utils/stream'

/** Pending invitation in this window, retained across document navigation. */
export const [setDomainPublishingInvitation, domainPublishingInvitation] =
  writeableStateStream<UnpackedHypermediaId | null>(null)

const invitedSpaces = new Set<string>()

/** Spaces whose invitation wait for the owner's own publish. */
const heldInvitations = new Map<string, UnpackedHypermediaId | null>()

/** Invite once per space in this window after its first successful public publication. */
export function inviteToPublishDomain(id: UnpackedHypermediaId) {
  if (invitedSpaces.has(id.uid)) return
  if (heldInvitations.has(id.uid)) {
    heldInvitations.set(id.uid, id)
    return
  }
  invitedSpaces.add(id.uid)
  setDomainPublishingInvitation(id)
}

/**
 * Keeps the invitation of `uid`'s first publication back, for a publish the app makes on its own.
 * Shows on the owner's next publish of home doc instead.
 */
export function holdDomainPublishingInvitation(uid: string) {
  if (!invitedSpaces.has(uid)) heldInvitations.set(uid, null)
}

/** Shows an invitation kept back after a later publish of the space's Home. */
export function releaseDomainPublishingInvitation(uid: string) {
  const id = heldInvitations.get(uid)
  if (!id) return
  heldInvitations.delete(uid)
  inviteToPublishDomain(id)
}
