import {describe, expect, test} from 'bun:test'
import {handle} from './routes'
import {sources as me} from '../../src/me/sources'
import {resolveNotifyUrl} from '../../src/activity/client'

describe('combined test server browser boundary', () => {
  test('read-only proxy uses the upstream Host rather than the local browser Host', async () => {
    const response = await handle(
      new Request('http://127.0.0.1:4790/api/Resource?id=hm%3A%2F%2Fz6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB', {
        headers: {Host: '127.0.0.1:4790', Origin: 'http://127.0.0.1:64000'},
      }),
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(await response.json()).toMatchObject({json: {type: 'document'}})
  })
  test('selected server config is readable cross-origin and resolves the local notify service', async () => {
    const server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: handle})
    const origin = `http://127.0.0.1:${server.port}`
    try {
      const response = await fetch(`${origin}/hm/api/config`, {headers: {Origin: 'http://127.0.0.1:64000'}})
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
      expect(await response.json()).toMatchObject({notifyServiceUrl: `${origin}/activity/hm/api/notify`})
      expect(await (me.meCheckServer as Function)([origin])).toEqual({ok: true, error: '', value: origin})
      expect(await resolveNotifyUrl(origin)).toBe(`${origin}/activity/hm/api/notify`)
    } finally {
      server.stop(true)
    }
  })

  test('CBOR POST preflight permits the browser request', async () => {
    const response = await handle(
      new Request('http://127.0.0.1:4790/activity/hm/api/notify/notifications', {
        method: 'OPTIONS',
        headers: {
          Origin: 'http://127.0.0.1:64000',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type',
        },
      }),
    )
    expect(response.status).toBe(204)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(response.headers.get('Access-Control-Allow-Methods')).toContain('POST')
    expect(response.headers.get('Access-Control-Allow-Headers')).toContain('Content-Type')
  })

  test('errors also carry CORS, so the browser can show the actual failure', async () => {
    const response = await handle(
      new Request('http://127.0.0.1:4790/activity/hm/api/notify/notifications', {method: 'POST', body: 'bad CBOR'}),
    )
    expect(response.status).toBe(400)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(await response.json()).toEqual({error: 'Invalid CBOR'})
  })

  test('the read proxy refuses hosted notify paths for every method', async () => {
    for (const path of ['/hm/api/notify/notifications', '/hm/api/notifications']) {
      for (const method of ['GET', 'POST']) {
        const response = await handle(new Request(`http://127.0.0.1:4790${path}`, {method}))
        expect(response.status).toBe(403)
        expect(await response.json()).toEqual({error: 'Hosted notify is disabled in tests.'})
      }
    }
  })
})
