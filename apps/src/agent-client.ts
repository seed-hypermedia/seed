import {createSeedClient, SeedClientError} from '@seed-hypermedia/client'
import type {Signer} from '@seed-hypermedia/client/blobs'
import {daemonAuthRequest} from '@shm/shared/daemon-auth'

type Session = {cookie: string; expires: number}

/** Whether the HM server refused a read, which it says as an HTTP status or as an error resource. */
export function isReadDenied(answer: unknown): boolean {
  if (answer instanceof SeedClientError) return answer.status === 401 || answer.status === 403
  const resource = answer as {type?: unknown; message?: unknown} | null | undefined
  return (
    resource?.type === 'error' &&
    typeof resource.message === 'string' &&
    /permission.denied|unauthenticated|access to private documents/i.test(resource.message)
  )
}

/** A cookie jar for one signing identity on the administrator-configured HM server.
 * Never forward a session to a redirect target, a document's site or a tool-supplied URL. */
export function createAgentClient(server: string, signer: () => Signer, request: typeof fetch = fetch, now = Date.now) {
  const base = server.replace(/\/+$/, '')
  let session: Session | undefined
  let pending: Promise<Session> | undefined
  async function login(): Promise<Session> {
    const config = await request(base + '/hm/api/config', {redirect: 'error', signal: AbortSignal.timeout(10000)})
    if (!config.ok) throw new Error(`Agent could not load the daemon identity (${config.status})`)
    const {peerId} = (await config.json()) as {peerId?: string}
    if (!peerId) throw new Error('Missing daemon peer ID')
    const response = await request(base + '/hm/api/auth', {
      redirect: 'error',
      method: 'POST',
      headers: {'Content-Type': 'application/protobuf'},
      body: await daemonAuthRequest(signer(), peerId),
      signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) throw new Error(`Agent account sign-in failed (${response.status})`)
    const cookies = new Map<string, string>()
    let expires = now() + 300000
    for (const value of response.headers.getSetCookie()) {
      const pair = value.split(';')[0]!
      const name = pair.split('=')[0]!
      if (!/^(?:__Host-)?HM-(Auth-Token|Session)$/.test(name)) continue
      if (!pair.slice(name.length + 1)) continue
      cookies.set(name, pair)
      const until = Date.parse(value.match(/;\s*expires=([^;]+)/i)?.[1] ?? '')
      if (Number.isFinite(until)) expires = Math.min(expires, until)
    }
    if (!cookies.has('HM-Auth-Token') && !cookies.has('__Host-HM-Auth-Token'))
      throw new Error('Agent sign-in returned no daemon session')
    return {cookie: [...cookies.values()].join('; '), expires}
  }

  return createSeedClient(base, {
    fetch: (async (input, init) => {
      if (new URL(String(input)).origin !== new URL(base).origin) throw new Error('Unexpected agent API origin')
      if (!session || session.expires <= now() + 30000) {
        pending ??= login().finally(() => {
          pending = undefined
        })
        session = await pending
      }
      const headers = new Headers(init?.headers)
      headers.set('Cookie', session.cookie)
      const response = await request(input, {...init, headers, redirect: 'error'})
      if (response.status === 401 || response.status === 403) session = undefined
      return response
    }) as typeof fetch,
  })
}
