import {expect, test} from 'bun:test'
import {generateNobleKeyPair, principalToString} from '@seed-hypermedia/client/blobs'
import {AuthenticateRequest} from '@shm/shared/client/.generated/daemon/v1alpha/daemon_pb'
import {base58btc} from 'multiformats/bases/base58'
import {createAgentClient} from './agent-client'

test('signs in separately per agent, shares concurrent refreshes and renews expired sessions', async () => {
  const peer = generateNobleKeyPair()
  const peerId = base58btc.encode(new Uint8Array([0, 36, 8, 1, 18, 32, ...peer.principal.slice(2)])).slice(1)
  const logins: string[] = []
  const reads: string[] = []
  let now = Date.now()
  const request = async (input: string | URL | Request, init?: RequestInit) => {
    expect(init?.redirect).toBe('error')
    const url = new URL(String(input))
    expect(url.origin).toBe('https://hm.test')
    if (url.pathname === '/hm/api/config') return Response.json({peerId})
    if (url.pathname === '/hm/api/auth') {
      const auth = AuthenticateRequest.fromBinary(new Uint8Array(init?.body as ArrayBuffer))
      const id = principalToString(auth.account)
      logins.push(id)
      return new Response(null, {
        status: 204,
        headers: {
          'set-cookie':
            '__Host-HM-Auth-Token=' + id + '; Path=/; HttpOnly; Expires=' + new Date(now + 3600000).toUTCString(),
        },
      })
    }
    reads.push(new Headers(init?.headers).get('cookie') ?? '')
    return new Response('test', {status: 404})
  }
  const clients = [generateNobleKeyPair(), generateNobleKeyPair()].map((key) => ({
    id: principalToString(key.principal),
    client: createAgentClient(
      'https://hm.test',
      () => key,
      request as typeof fetch,
      () => now,
    ),
  }))
  const [a, b] = clients as [(typeof clients)[number], (typeof clients)[number]]
  const read = (client: typeof a.client) => client.request('Account', a.id).catch(() => null)
  await Promise.all([read(a.client), read(a.client)])
  await read(b.client)
  now += 3600000
  await read(a.client)
  expect(logins).toEqual([a.id, b.id, a.id])
  expect(reads).toEqual([a.id, a.id, b.id, a.id].map((id) => '__Host-HM-Auth-Token=' + id))
})

test('a failed or incomplete sign-in never falls back to an anonymous read, including on loopback', async () => {
  const key = generateNobleKeyPair()
  const peerId = base58btc.encode(new Uint8Array([0, 36, 8, 1, 18, 32, ...key.principal.slice(2)])).slice(1)
  for (const status of [404, 403, 204]) {
    const requests: string[] = []
    const request = async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname
      requests.push(path)
      if (path === '/hm/api/config' && status !== 404) return Response.json({peerId})
      return new Response(null, {status})
    }
    const client = createAgentClient('http://127.0.0.1:1234', () => key, request as typeof fetch)
    await expect(client.request('Account', principalToString(key.principal))).rejects.toThrow()
    expect(requests).toEqual(status === 404 ? ['/hm/api/config'] : ['/hm/api/config', '/hm/api/auth'])
  }
})
