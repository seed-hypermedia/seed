import type {HMResourceVisibility} from '@seed-hypermedia/client/hm-types'
import {useAccount} from '@shm/shared/models/entity'
import {Lock} from 'lucide-react'
import {PrivateBadge} from './private-badge'
import {Tooltip} from './tooltip'
import {cn} from './utils'

/** Shows the Private badge when the space is private, and nothing otherwise. */
export function SpacePrivateBadge({uid, size}: {uid: string; size?: 'sm' | 'md'}) {
  const account = useAccount(uid)
  if (!account.data?.isPrivate) return null
  return (
    <span title="Only this space's members can see it" className="flex shrink-0">
      <PrivateBadge size={size} />
    </span>
  )
}

/** What the lock tells a reader when they point at it. */
export const PRIVATE_DOCUMENT_LOCK_LABEL = "Private document. Only this space's members can see it."
/** What the lock tells a reader about a document that is closed because its space is private. */
export const SPACE_PRIVATE_LOCK_LABEL = "Only this space's members can see it, because the space is private."

/**
 * A small lock for a document that only its space's members can see. A private document always gets it. A document in
 * the default area gets it when its space is private, because the space keeps that area to its members; the tooltip
 * says the lock comes from the space. A document in the public area of a private space is open, so it gets none.
 *
 * Places that already show the Private badge for a private document pass `inheritedOnly` and show only the lock a
 * private space gives.
 */
export function DocumentPrivacyLock({
  uid,
  visibility,
  inheritedOnly = false,
  className,
}: {
  uid: string
  visibility: HMResourceVisibility | undefined
  inheritedOnly?: boolean
  className?: string
}) {
  if (visibility === 'PRIVATE' && !inheritedOnly)
    return <PrivacyLock label={PRIVATE_DOCUMENT_LOCK_LABEL} className={className} />
  // Only a document in the default area depends on its space, so only it asks whether the space is private.
  if (visibility === 'DEFAULT') return <SpacePrivacyLock uid={uid} className={className} />
  return null
}

function SpacePrivacyLock({uid, className}: {uid: string; className?: string}) {
  const space = useAccount(uid)
  if (!space.data?.isPrivate) return null
  return <PrivacyLock label={SPACE_PRIVATE_LOCK_LABEL} className={className} />
}

function PrivacyLock({label, className}: {label: string; className?: string}) {
  return (
    <Tooltip content={label} asChild>
      <span tabIndex={0} aria-label={label} className={cn('text-muted-foreground flex shrink-0', className)}>
        <Lock size={12} strokeWidth={2} aria-hidden="true" />
      </span>
    </Tooltip>
  )
}
