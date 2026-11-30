import {createNotifyEnvelope, principalFromEd25519} from '../crypto'
import type {Signer} from '../identity'
import {parseSnapshot, type NotifyAction, type Snapshot} from './model'

/** Default notify deployment, also used for sites without explicit notify configuration. */
export const HOSTED_NOTIFY = 'https://hyper.media/hm/api/notify'

/** Normalize configuration at its boundary and migrate the retired service hosts. */
export function normalizeNotifyUrl(input: string | undefined | null): string | null {
  const text = input?.trim().replace(/\/+$/, '')
  if (!text) return null
  const url = new URL(text.includes('://') ? text : `https://${text}`)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Invalid notification server address.')
  if (url.hostname === 'notify.seed.hyper.media') return HOSTED_NOTIFY
  if (url.hostname === 'notify-dev.seed.hyper.media') return 'https://dev.hyper.media/hm/api/notify'
  return url.href.replace(/\/+$/, '')
}
/** Hosted notify and standalone notify have different endpoint paths. */
export function notifyEndpoint(base: string): string {
  const url = new URL(base)
  return url.pathname.endsWith('/hm/api/notify')
    ? `${url.origin}${url.pathname}/notifications`
    : `${url.origin}/hm/api/notifications`
}
async function jsonFetch(url: string, init: RequestInit = {}): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(url, {...init, exactTimeout: 15000} as RequestInit)
  } catch {
    throw new Error(`Notification server not responding (${new URL(url).host}).`)
  }
  let body: any
  try {
    body = await response.json()
  } catch {
    throw new Error('The notification server sent an unreadable response.')
  }
  if (!response.ok)
    throw new Error(typeof body?.error === 'string' ? body.error : `Request failed (${response.status}).`)
  return body
}
/** Resolve service configuration from the selected site, without silently masking config fetch failures. */
export async function resolveNotifyUrl(server: string): Promise<string> {
  const config = (await jsonFetch(`${server}/hm/api/config`)) as {notifyServiceUrl?: string; notifyServiceHost?: string}
  return normalizeNotifyUrl(config.notifyServiceUrl || config.notifyServiceHost) || HOSTED_NOTIFY
}
/** Signed reads/writes; time is captured by the calling Contract action, never by an ambient clock. */
export async function notificationRequest(
  base: string,
  signer: Signer,
  now: number,
  actions?: NotifyAction[],
): Promise<Snapshot> {
  const payload = actions
    ? {action: 'apply-notification-actions' as const, actions, limit: 400}
    : {action: 'get-notification-state' as const, limit: 400}
  const envelope = await createNotifyEnvelope(
    payload,
    {
      principal: principalFromEd25519(signer.publicKey),
      sign: async (bytes) => signer.sign(bytes),
    },
    now,
  )
  const body = await jsonFetch(notifyEndpoint(base), {
    method: 'POST',
    // Never forward signed identity requests to a redirect's destination.
    redirect: 'error',
    headers: {'Content-Type': 'application/cbor'},
    body: envelope.bytes as any,
  })
  const data = parseSnapshot(body)
  if (
    data.accountId !== signer.accountId ||
    data.config.accountId !== signer.accountId ||
    data.readState.accountId !== signer.accountId
  )
    throw new Error('The notification server returned another identity’s inbox.')
  return data
}
