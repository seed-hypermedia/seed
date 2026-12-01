// Local notify fixture. The combined test server mounts handle; no real email or remote writes.
import {decode} from '../../src/crypto/cbor'
import {encodeBlob, principalToString, verify} from '../../src/crypto'
import type {Snapshot} from '../../src/activity/model'

const SITE = 'z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB'
let testNow: number | null = null
let scenario = 'inbox'
// Signed POSTs to the notifications endpoint since the last reset (B7: tests bound how often the app signs).
let posts = 0
const states = new Map<string, Snapshot>()
const now = () => testNow ?? Date.now()
const json = (value: unknown, status = 200) => Response.json(value, {status})

function initial(accountId: string): Snapshot {
  const event = (feedEventId: string, eventAtMs: number, name: string, reason: string) => ({
    feedEventId,
    eventAtMs,
    reason,
    eventType: 'NewDocument',
    author: {uid: SITE, name, icon: null},
    target: {uid: SITE, path: [], name: 'Hypermedia'},
    commentId: scenario === 'thread' && feedEventId === 'today' ? 'fixture-root' : null,
    sourceId: null,
    citationType: null,
  })
  const email = ['pending', 'expired', 'verified'].includes(scenario) ? 'reader@example.com' : null
  return {
    accountId,
    inbox: {
      notifications:
        scenario === 'empty'
          ? []
          : [
              event('today', now() - 3600000, 'Ana', 'reply'),
              event('earlier', now() - 7200000, 'Ben', 'mention'),
              event('yesterday', now() - 86400000, 'Mina', 'site-doc-update'),
            ],
      hasMore: false,
      oldestEventAtMs: now() - 86400000,
    },
    config: {
      accountId,
      email,
      verifiedTime: scenario === 'verified' ? new Date(now()).toISOString() : null,
      verificationSendTime: email ? new Date(now()).toISOString() : null,
      verificationExpired: scenario === 'expired',
    },
    readState: {
      accountId,
      markAllReadAtMs: null,
      readEvents: [{eventId: 'earlier', eventAtMs: now() - 7200000}],
      updatedAt: new Date(now()).toISOString(),
    },
  }
}

async function request(req: Request): Promise<Response> {
  posts++
  let body: any
  try {
    body = decode(new Uint8Array(await req.arrayBuffer()))
  } catch {
    return json({error: 'Invalid CBOR'}, 400)
  }
  const {sig, ...unsigned} = body
  const fields =
    body.action === 'get-notification-state'
      ? ['action', 'limit', 'signer', 'time']
      : ['action', 'actions', 'limit', 'signer', 'time']
  if (Object.keys(unsigned).some((k) => !fields.includes(k))) return json({error: 'Unknown signed fields'}, 400)
  if (
    !(body.signer instanceof Uint8Array) ||
    body.signer.length !== 34 ||
    body.signer[0] !== 0xed ||
    body.signer[1] !== 1
  )
    return json({error: 'Expected Ed25519 principal'}, 400)
  if (!Number.isFinite(body.time) || Math.abs(now() - body.time) > 20000)
    return json({error: 'Request time outside 20 second window'}, 401)
  if (!(sig instanceof Uint8Array) || !verify(body.signer.subarray(2), encodeBlob(unsigned).bytes, sig))
    return json({error: 'Invalid signature'}, 401)
  if (body.limit !== 400) return json({error: 'Expected limit 400'}, 400)
  const accountId = principalToString(body.signer)
  let state = states.get(accountId)
  if (!state) {
    state = initial(accountId)
    states.set(accountId, state)
  }
  if (scenario === 'failure') return json({error: 'Notification service is temporarily unavailable.'}, 503)
  if (body.action === 'apply-notification-actions') {
    for (const action of body.actions ?? []) {
      if (action.type === 'mark-event-read') {
        if (!state.readState.readEvents.some((e) => e.eventId === action.eventId))
          state.readState.readEvents.push({eventId: action.eventId, eventAtMs: action.eventAtMs})
      } else if (action.type === 'mark-all-read') {
        state.readState.markAllReadAtMs = Math.max(state.readState.markAllReadAtMs ?? 0, action.markAllReadAtMs)
        state.readState.readEvents = state.readState.readEvents.filter(
          (e) => e.eventAtMs > state!.readState.markAllReadAtMs!,
        )
      } else if (action.type === 'set-config') {
        const email = action.email.trim().toLowerCase()
        if (email !== state.config.email || (!state.config.verifiedTime && state.config.verificationExpired)) {
          state.config.email = email
          state.config.verifiedTime = null
          state.config.verificationSendTime = new Date(action.createdAtMs).toISOString()
          state.config.verificationExpired = false
        }
      } else if (action.type === 'resend-config-verification') {
        if (state.config.email && !state.config.verifiedTime && state.config.verificationExpired) {
          state.config.verificationExpired = false
          state.config.verificationSendTime = new Date(action.createdAtMs).toISOString()
        }
      } else if (action.type === 'remove-config') {
        state.config.email = null
        state.config.verifiedTime = null
        state.config.verificationSendTime = null
        state.config.verificationExpired = false
      } else return json({error: 'Unknown mutation'}, 400)
    }
  } else if (body.action !== 'get-notification-state') return json({error: 'Unknown action'}, 400)
  return json(scenario === 'wrong-account' ? {...state, accountId: 'another-account'} : state)
}

/** Notify fixture endpoints, all under /activity/ on the combined server's origin. */
export function handle(req: Request): Response | Promise<Response> | null {
  const url = new URL(req.url)
  // This thread and document exist only on the configured fixture origin. Never forward a publish.
  if (scenario === 'thread') {
    const id = url.searchParams.get('id')
    const version = 'bafyreigdr56o6vhyt6wveb4bdnadzbfcs7hjymr4gsgbk6dpodkn7xk5ku'
    if (url.pathname === '/api/Resource' && id === `hm://${SITE}/fixture-root`)
      return json({
        json: {
          type: 'comment',
          comment: {
            id: `${SITE}/fixture-root`,
            version,
            author: SITE,
            targetAccount: SITE,
            targetPath: '/fixture-target',
            content: [{block: {id: 'p', type: 'Paragraph', text: 'Configured server thread'}}],
            createTime: 1,
          },
        },
      })
    if (url.pathname === '/api/Resource' && id === `hm://${SITE}/fixture-target`)
      return json({json: {type: 'document', document: {version}}})
    if (url.pathname === '/api/PublishBlobs' && req.method === 'POST')
      return json({error: 'Reply received by local fixture'}, 409)
  }
  if (!url.pathname.startsWith('/activity/')) return null
  if (req.method === 'POST' && url.pathname === '/activity/reset')
    return req.json().then((body: any) => {
      states.clear()
      posts = 0
      testNow = typeof body.now === 'number' ? body.now : null
      scenario = body.scenario || 'inbox'
      return json({ok: true})
    })
  if (req.method === 'POST' && url.pathname === '/activity/time')
    return req.json().then((body: any) => {
      testNow = body.now
      return json({ok: true})
    })
  // {"reset":true} zeroes the count; {"min":a,"max":b} answers 409 unless a <= count <= b (a test's `request … expect`).
  if (req.method === 'POST' && url.pathname === '/activity/posts')
    return req.json().then((body: any) => {
      const count = posts
      if (body.reset) posts = 0
      const ok = (body.min ?? 0) <= count && count <= (body.max ?? Infinity)
      return json({posts: count}, ok ? 200 : 409)
    })
  if (req.method === 'POST' && url.pathname === '/activity/verify') {
    for (const state of states.values())
      if (state.config.email) {
        state.config.verifiedTime = new Date(now()).toISOString()
        state.config.verificationExpired = false
      }
    return json({ok: true})
  }
  if (req.method === 'GET' && url.pathname === '/activity/hm/api/config')
    return json({registeredAccountUid: SITE, notifyServiceUrl: `${url.origin}/activity/hm/api/notify`})
  if (req.method === 'POST' && url.pathname === '/activity/hm/api/notify/notifications') return request(req)
  return json({error: 'Not found'}, 404)
}
