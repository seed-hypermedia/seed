import {afterAll, beforeEach, describe, expect, test} from 'bun:test'
import {createNotifyEnvelope, keyPairFromPrivateKey, principalFromEd25519, sign} from '../../crypto'
import {decode, encode} from '../../crypto/cbor'
import {signerFor, saveKey} from '../../identity'
import {emailInput, isRead, notificationHref, parseSnapshot, present, type Snapshot} from '../model'
import {HOSTED_NOTIFY, normalizeNotifyUrl, notificationRequest, notifyEndpoint, resolveNotifyUrl} from '../client'
import {handle} from '../../../tools/mock-notify/routes'
import {sources} from '../sources'

const NOW = Date.parse('2026-01-01T12:00:00Z')
const pair = keyPairFromPrivateKey(new Uint8Array(32).fill(7))
const memory = new Map<string, string>()
const store = {
  get: (k: string) => memory.get(k) ?? null,
  set: (k: string, v: string) => {
    memory.set(k, v)
  },
  forget: (k: string) => {
    memory.delete(k)
  },
}
saveKey(store, pair, 'test', NOW)
const signer = signerFor(store, pair.accountId)!
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: (req) => handle(req) ?? new Response('Not found', {status: 404}),
})
const origin = `http://127.0.0.1:${server.port}`
const base = `${origin}/activity/hm/api/notify`
async function reset(scenario = 'inbox') {
  await fetch(`${origin}/activity/reset`, {method: 'POST', body: JSON.stringify({now: NOW, scenario})})
}
afterAll(() => server.stop(true))
beforeEach(() => reset())

const load = () => notificationRequest(base, signer, NOW)

describe('notify protocol and identity adapter', () => {
  test('normal server discovery keeps hosted fallback and explicit hosted configuration', async () => {
    let config: unknown = {}
    const fixture = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: () => Response.json(config)})
    try {
      for (const value of [{}, {notifyServiceUrl: HOSTED_NOTIFY}, {notifyServiceHost: 'notify.seed.hyper.media'}]) {
        config = value
        // Discovery only: this never sends a signed request to the resolved host.
        expect(await resolveNotifyUrl(`http://127.0.0.1:${fixture.port}`)).toBe(HOSTED_NOTIFY)
      }
    } finally {
      fixture.stop(true)
    }
  })
  test('signed requests refuse redirects before contacting the destination', async () => {
    let received = 0
    const destination = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => {
        received++
        return Response.json({})
      },
    })
    const redirect = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response(null, {status: 307, headers: {Location: `http://127.0.0.1:${destination.port}/`}}),
    })
    try {
      const url = `http://127.0.0.1:${redirect.port}`
      await expect(notificationRequest(url, signer, NOW)).rejects.toThrow('not responding')
      expect(received).toBe(0)
    } finally {
      redirect.stop(true)
      destination.stop(true)
    }
  })
  test('missing local identity returns the Me empty state without fetching', async () => {
    const load = sources.activityLoad as Function
    const page = await load(['https://not-a-real-server.invalid', 'missing-key', true, 0, NOW], store)
    expect(page.available).toBe(false)
    expect(page.days).toEqual([])
  })
  test('another identity’s response is refused', async () => {
    await reset('wrong-account')
    await expect(load()).rejects.toThrow('another identity')
  })
  test('resolves hosted, legacy, standalone, and path-mounted services', async () => {
    expect(normalizeNotifyUrl(' https://notify.seed.hyper.media/ ')).toBe(HOSTED_NOTIFY)
    expect(normalizeNotifyUrl('notify-dev.seed.hyper.media')).toBe('https://dev.hyper.media/hm/api/notify')
    expect(normalizeNotifyUrl(' ')).toBeNull()
    expect(notifyEndpoint('https://notify.example.com')).toBe('https://notify.example.com/hm/api/notifications')
    expect(notifyEndpoint(base)).toBe(`${base}/notifications`)
    expect(await resolveNotifyUrl(`${origin}/activity`)).toBe(base)
  })
  test('real identity signer uses principal bytes and matches the no-sig signed map', async () => {
    const state = await load()
    expect(state.accountId).toBe(pair.accountId)
    const envelope = await createNotifyEnvelope(
      {action: 'get-notification-state', limit: 400},
      {
        principal: principalFromEd25519(signer.publicKey),
        sign: async (bytes) => signer.sign(bytes),
      },
      NOW,
    )
    const unsigned = decode<any>(envelope.unsignedBytes)
    expect(Object.keys(unsigned).sort()).toEqual(['action', 'limit', 'signer', 'time'])
    expect(unsigned.signer).toHaveLength(34)
    expect(envelope.signature).toEqual(sign(pair.privateKey, envelope.unsignedBytes))
    expect(decode<any>(envelope.bytes).sig).toEqual(envelope.signature)
  })
  test('mock rejects stale, tampered, and agents-style zero-sig bytes', async () => {
    await expect(notificationRequest(base, signer, NOW - 20001)).rejects.toThrow('20 second')
    await expect(notificationRequest(base, signer, NOW + 20001)).rejects.toThrow('20 second')
    expect((await notificationRequest(base, signer, NOW - 20000)).accountId).toBe(pair.accountId)
    const unsigned = {
      action: 'get-notification-state',
      limit: 400,
      signer: principalFromEd25519(pair.publicKey),
      time: NOW,
    }
    const wrong = sign(pair.privateKey, encode({...unsigned, sig: new Uint8Array(64)}))
    const response = await fetch(`${base}/notifications`, {method: 'POST', body: encode({...unsigned, sig: wrong})})
    expect(response.status).toBe(401)
    const valid = sign(pair.privateKey, encode(unsigned))
    const tampered = await fetch(`${base}/notifications`, {
      method: 'POST',
      body: encode({...unsigned, time: NOW + 1, sig: valid}),
    })
    expect(tampered.status).toBe(401)
  })
  test('malformed snapshots are failures, not empty inboxes', () => {
    expect(() => parseSnapshot({accountId: pair.accountId, inbox: {notifications: []}})).toThrow('invalid inbox')
  })
  test('service errors preserve their actionable message', async () => {
    await reset('failure')
    await expect(load()).rejects.toThrow('temporarily unavailable')
  })
})

describe('inbox presentation and read states', () => {
  test('groups newest-first by the local calendar day, with author and unread dots', async () => {
    const state = await load()
    const page = present(state, origin, 0)
    expect(page.days.map((d) => d.id)).toEqual(['2026-01-01', '2025-12-31'])
    expect(page.days[0]!.rows.map((r) => r.id)).toEqual(['today', 'earlier'])
    expect(page.days[0]!.rows[0]!.label).toBe('Ana replied to you in')
    expect(page.days[0]!.rows[0]!.unread).toBe(true)
    expect(page.days[0]!.rows[1]!.unread).toBe(false)
    expect(page.unread).toBe(2)
    state.inbox.notifications[0]!.eventAtMs = Date.parse('2026-01-01T23:30:00Z')
    expect(present(state, origin, 60).days[0]!.id).toBe('2026-01-02')
    expect(present(state, origin, -120).days[0]!.id).toBe('2026-01-01')
  })
  test('mark-event-read and mark-all-read return canonical snapshots', async () => {
    let state = await notificationRequest(base, signer, NOW, [
      {type: 'mark-event-read', eventId: 'today', eventAtMs: NOW - 3600000},
    ])
    expect(present(state, origin, 0).unread).toBe(1)
    state = await notificationRequest(base, signer, NOW, [{type: 'mark-all-read', markAllReadAtMs: NOW}])
    expect(present(state, origin, 0).unread).toBe(0)
    expect(state.readState.readEvents).toEqual([])
    expect(isRead(state.readState, 'newer', NOW + 1)).toBe(false)
    expect(isRead(null, 'today', NOW)).toBe(false)
  })
  test('doc rows use Read routes and replies use the thread root', async () => {
    const event = (await load()).inbox.notifications[0]!
    expect(notificationHref(event)).toBe(`/d/${event.target.uid}`)
    event.target.path = ['hello world', 'one']
    expect(notificationHref(event)).toBe(`/d/${event.target.uid}%2Fhello%20world%2Fone`)
    event.commentId = 'reply'
    event.threadRoot = 'root'
    expect(notificationHref(event)).toBe(`/c/${event.target.uid}/root`)
    event.threadRoot = null
    expect(notificationHref(event)).toBe(`/c/${event.target.uid}/reply`)
  })
  test('empty inbox is successful and missing names get readable labels', async () => {
    await reset('empty')
    expect(present(await load(), origin, 0).days).toEqual([])
    await reset()
    const state = await load()
    state.inbox.notifications[0]!.author.name = null
    state.inbox.notifications[0]!.target.name = null
    expect(present(state, origin, 0).days[0]!.rows[0]!.title).toBe('Untitled document')
    expect(present(state, origin, 0).days[0]!.rows[0]!.author).toBe('Someone')
  })
})

describe('email verification', () => {
  test('a successful mutation becomes visible from its snapshot even if the next network read fails', async () => {
    const apply = sources.activityApply as Function
    const read = sources.activityLoad as Function
    const site = `${origin}/activity`
    const reply = await apply([site, pair.accountId, 'set-config', 'reader@example.com', 0, NOW, 0], store)
    expect(reply.ok).toBe(true)
    await reset('failure')
    const page = await read([site, pair.accountId, true, 0, NOW], store)
    expect(page.emailState).toBe('pending')
    expect(page.email).toBe('reader@example.com')
    await expect(read([site, pair.accountId, true, 0, NOW], store)).rejects.toThrow('temporarily unavailable')
  })
  test('normalizes input only at the input boundary', () => {
    expect(emailInput(' Reader@EXAMPLE.com ')).toBe('reader@example.com')
    expect(() => emailInput('not an email')).toThrow('valid email')
  })
  test('off → pending → verified → off and changing address resets verification', async () => {
    expect(present(await load(), origin, 0).emailState).toBe('off')
    let state = await notificationRequest(base, signer, NOW, [
      {type: 'set-config', email: 'reader@example.com', createdAtMs: NOW},
    ])
    expect(present(state, origin, 0).emailState).toBe('pending')
    await fetch(`${origin}/activity/verify`, {method: 'POST'})
    expect(present(await load(), origin, 0).emailState).toBe('verified')
    state = await notificationRequest(base, signer, NOW, [
      {type: 'set-config', email: 'new@example.com', createdAtMs: NOW},
    ])
    expect(present(state, origin, 0).emailState).toBe('pending')
    state = await notificationRequest(base, signer, NOW, [{type: 'remove-config'}])
    expect(present(state, origin, 0).emailStatus).toBe('No email configured')
  })
  test('expired links can be resent, pending links are unchanged', async () => {
    await reset('expired')
    expect(present(await load(), origin, 0).emailStatus).toBe('Pending verification: reader@example.com (link expired)')
    const state = await notificationRequest(base, signer, NOW, [{type: 'resend-config-verification', createdAtMs: NOW}])
    expect(present(state, origin, 0).emailState).toBe('pending')
    const resent = await notificationRequest(base, signer, NOW + 1, [
      {type: 'resend-config-verification', createdAtMs: NOW + 1},
    ])
    expect(resent.config.verificationSendTime).toBe(state.config.verificationSendTime)
  })
})
