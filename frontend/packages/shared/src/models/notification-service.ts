import {encode as cborEncode} from '@ipld/dag-cbor'
import {base58btc} from 'multiformats/bases/base58'
import {normalizeNotifyServiceUrl, notifyEndpointUrl, notifyServiceOrigin} from '../notify-url'
import type {NotificationMutationAction, NotificationStateSnapshot} from './notification-state'

const DEFAULT_NOTIFICATION_INBOX_LIMIT = 400

/** Signs notify-service requests for an account or delegated session. */
export type NotificationSigner = {
  publicKey: Uint8Array
  sign: (data: Uint8Array) => Promise<Uint8Array>
  accountUid?: string
}

/** Returns the account UID: explicit accountUid if set, otherwise derived from the signing key. */
export function accountIdFromSigner(signer: NotificationSigner | undefined) {
  if (!signer) return undefined
  return signer.accountUid ?? base58btc.encode(signer.publicKey)
}

/**
 * The code a notify service fails an inbox request with when the request is about a private space the service
 * does not cover: only the server of a private space can read it, so only a service that reads from that server
 * can notify its members.
 */
export const PRIVATE_SPACE_NOT_COVERED = 'private-space-not-covered'

/** A refusal from a notify service: its message, the HTTP status, and its code when it sent one. */
export class NotifyServiceError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
  ) {
    super(message)
  }
}

/** Whether a failed inbox request failed because the service does not cover the private space it asked about. */
export function isPrivateSpaceNotCovered(error: unknown): boolean {
  return error instanceof NotifyServiceError && error.code === PRIVATE_SPACE_NOT_COVERED
}

/** The audience of a signed request to a notify service: that service's origin. */
export function notifyRequestAudience(host: string): string {
  return notifyServiceOrigin(normalizeNotifyServiceUrl(host) ?? host).toLowerCase()
}

async function signedNotifPost(host: string, signer: NotificationSigner, payload: Record<string, unknown>) {
  const unsigned = {
    ...payload,
    // The service this request is written for. A service refuses a request written for another one, so a host
    // that receives this cannot pass it on elsewhere.
    audience: notifyRequestAudience(host),
    signer: signer.publicKey,
    time: Date.now(),
    ...(signer.accountUid ? {accountUid: signer.accountUid} : {}),
  }
  const encoded = cborEncode(unsigned)
  const sig = new Uint8Array(await signer.sign(encoded))
  const body = new Uint8Array(cborEncode({...unsigned, sig}))
  const res = await fetch(notifyEndpointUrl(host, 'notifications'), {
    method: 'POST',
    body,
    headers: {'Content-Type': 'application/cbor'},
  })
  if (!res.ok) {
    let message = `Request failed (${res.status})`
    let code: string | undefined
    try {
      const err = await res.json()
      if (err?.error) message = err.error
      if (typeof err?.code === 'string') code = err.code
    } catch {}
    throw new NotifyServiceError(message, res.status, code)
  }
  return res.json()
}

/** Fetches the canonical notification state snapshot for an account. */
export async function getNotificationState(
  notifyServiceHost: string,
  signer: NotificationSigner,
  opts?: {
    beforeMs?: number
    limit?: number
    siteUid?: string
    /** Says that `siteUid` is a private space, so a service that does not cover it fails the request. */
    privateSpace?: boolean
  },
) {
  return signedNotifPost(notifyServiceHost, signer, {
    action: 'get-notification-state',
    ...(opts?.beforeMs != null ? {beforeMs: opts.beforeMs} : {}),
    limit: opts?.limit ?? DEFAULT_NOTIFICATION_INBOX_LIMIT,
    ...(opts?.siteUid ? {siteUid: opts.siteUid} : {}),
    ...(opts?.siteUid && opts.privateSpace ? {privateSpace: true} : {}),
    siteReadMarks: true,
  }) as Promise<NotificationStateSnapshot>
}

/** One email subscribed to a site via the public subscribe form. */
export type SiteEmailSubscriber = {
  email: string
  createdAt: string
  notifyOwnedDocChange: boolean
  notifySiteDiscussions: boolean
  isUnsubscribed: boolean
}

/**
 * Fetches the emails subscribed to the signer's site. The notify service
 * only returns subscribers for the account resolved from the signature,
 * so this is available exclusively to the site owner (or their agent).
 */
export async function getSiteEmailSubscribers(notifyServiceHost: string, signer: NotificationSigner) {
  return signedNotifPost(notifyServiceHost, signer, {
    action: 'get-email-subscribers',
  }) as Promise<{subscribers: SiteEmailSubscriber[]}>
}

/** Applies one or more notification actions on the notify service and returns canonical state. */
export async function applyNotificationActions(
  notifyServiceHost: string,
  signer: NotificationSigner,
  input: {actions: NotificationMutationAction[]; beforeMs?: number; limit?: number; siteUid?: string},
) {
  return signedNotifPost(notifyServiceHost, signer, {
    action: 'apply-notification-actions',
    actions: input.actions,
    ...(input.beforeMs != null ? {beforeMs: input.beforeMs} : {}),
    limit: input.limit ?? DEFAULT_NOTIFICATION_INBOX_LIMIT,
    ...(input.siteUid ? {siteUid: input.siteUid} : {}),
    siteReadMarks: true,
  }) as Promise<NotificationStateSnapshot>
}
