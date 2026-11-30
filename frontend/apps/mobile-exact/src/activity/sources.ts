import type {Sources} from '../../app.contract'
import {signerFor} from '../identity'
import {resolveNotifyUrl, notificationRequest} from './client'
import {emptyPage, emailInput, present, type NotifyAction, type ActivityPage} from './model'

// A mutation returns the canonical snapshot. Hand it to its immediate resource refresh once,
// so a successful write never depends on a second HTTP request to become visible.
let committed: ActivityPage | null = null

/** Exact sources for the currently selected identity's inbox and email configuration. */
export const sources: Partial<Sources> = {
  activityLoad: async ([server, account, active, offset, now], store) => {
    const saved = committed
    committed = null
    const signer = account ? signerFor(store, account) : null
    if (!active) return emptyPage(server, '')
    if (!signer) return emptyPage(server, account)
    if (saved?.account === account && saved.server === server) return saved
    const host = await resolveNotifyUrl(server)
    return present(await notificationRequest(host, signer, now), server, offset)
  },
  activityApply: async ([server, account, kind, value, eventAt, now, offset], store) => {
    try {
      const signer = signerFor(store, account)
      if (!signer) throw new Error('Choose an identity in Me to manage activity.')
      let action: NotifyAction
      if (kind === 'set-config') action = {type: kind, email: emailInput(value), createdAtMs: now}
      else if (kind === 'mark-event-read') action = {type: kind, eventId: value, eventAtMs: eventAt}
      else if (kind === 'mark-all-read') action = {type: kind, markAllReadAtMs: now}
      else if (kind === 'resend-config-verification') action = {type: kind, createdAtMs: now}
      else if (kind === 'remove-config') action = {type: kind}
      else throw new Error('Unknown notification action.')
      const host = await resolveNotifyUrl(server)
      const page = present(await notificationRequest(host, signer, now, [action]), server, offset)
      committed = page
      return {ok: true, error: '', page}
    } catch (e) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : 'Could not update notifications.',
        page: emptyPage(server, account),
      }
    }
  },
}
