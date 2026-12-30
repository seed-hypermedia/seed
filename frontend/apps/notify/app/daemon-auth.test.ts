import {Code, ConnectError} from '@connectrpc/connect'
import {describe, expect, it, vi} from 'vitest'
import {createDaemonAuth} from './daemon-auth'

const TOKEN = 'x'.repeat(48)

function request() {
  return {header: new Headers()} as never
}

/** A daemon that knows the token or not: it answers 401 to a bearer it does not know. */
function daemon(knowsToken: () => boolean) {
  return async (req: {header: Headers}) => {
    const auth = req.header.get('Authorization')
    if (auth && !knowsToken()) throw new ConnectError('bad bearer authorization', Code.Unauthenticated)
    return {sawToken: Boolean(auth)} as never
  }
}

describe('daemon auth', () => {
  it('reads anonymously when no token is set', async () => {
    const auth = createDaemonAuth({token: '', log: () => {}})
    expect(auth.readsClosedContent()).toBe(false)
    expect(auth.headers()).toEqual({})
    expect(await auth.interceptor(daemon(() => false) as never)(request())).toEqual({sawToken: false})
  })

  it('reads as the site server when the daemon accepts the token', async () => {
    const auth = createDaemonAuth({token: TOKEN, log: () => {}})
    expect(await auth.interceptor(daemon(() => true) as never)(request())).toEqual({sawToken: true})
    expect(auth.readsClosedContent()).toBe(true)
  })

  it('leaves the token off every read made inside an anonymous scope, and only there', async () => {
    const auth = createDaemonAuth({token: TOKEN, log: () => {}})
    const call = () => auth.interceptor(daemon(() => true) as never)(request())
    expect(await call()).toEqual({sawToken: true})

    const fetchMock = vi.fn(
      async (_url: string, init?: RequestInit) => new Response(null, {status: 200, headers: init?.headers}),
    )
    vi.stubGlobal('fetch', fetchMock)
    try {
      await auth.anonymously(async () => {
        expect(await call()).toEqual({sawToken: false})
        // Still off after awaiting other work, and in work started from inside the scope.
        await new Promise((resolve) => setTimeout(resolve, 1))
        expect(await Promise.all([call(), call()])).toEqual([{sawToken: false}, {sawToken: false}])
        expect(auth.headers()).toEqual({})
        await auth.fetch('http://daemon/ipfs/cid')
        expect(fetchMock.mock.calls[0]![1]?.headers).toBeUndefined()
      })
      // A read running beside the scope keeps the token.
      const [inside, outside] = await Promise.all([auth.anonymously(call), call()])
      expect(inside).toEqual({sawToken: false})
      expect(outside).toEqual({sawToken: true})
      expect(auth.headers()).toEqual({Authorization: `Bearer ${TOKEN}`})
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('steps back to anonymous reads for a daemon that never accepted the token, and offers it again later', async () => {
    let now = 0
    let knows = false
    const auth = createDaemonAuth({token: TOKEN, now: () => now, log: () => {}})
    const call = () => auth.interceptor(daemon(() => knows) as never)(request())

    // The refused call is repeated without the token, so nothing is lost.
    expect(await call()).toEqual({sawToken: false})
    expect(auth.readsClosedContent()).toBe(false)
    expect(auth.headers()).toEqual({})

    // The daemon learns the token (an upgrade), but a pass that started anonymous stays anonymous.
    knows = true
    now = 10 * 60 * 1000
    expect(auth.readsClosedContent()).toBe(false)
    auth.offerAgain()
    expect(auth.readsClosedContent()).toBe(true)
    expect(await call()).toEqual({sawToken: true})
  })

  it('never steps back once the daemon accepted the token: events already read may be private', async () => {
    let knows = true
    const auth = createDaemonAuth({token: TOKEN, log: () => {}})
    const call = () => auth.interceptor(daemon(() => knows) as never)(request())
    await call()
    knows = false
    await expect(call()).rejects.toThrow('bad bearer authorization')
    auth.offerAgain()
    expect(auth.readsClosedContent()).toBe(true)
  })

  it('does the same for direct HTTP reads', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const hasToken = Boolean((init?.headers as Record<string, string> | undefined)?.Authorization)
      return new Response(null, {status: hasToken ? 401 : 200})
    })
    vi.stubGlobal('fetch', fetchMock)
    const auth = createDaemonAuth({token: TOKEN, log: () => {}})
    expect((await auth.fetch('http://daemon/ipfs/x')).status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(auth.readsClosedContent()).toBe(false)
    vi.unstubAllGlobals()
  })
})
