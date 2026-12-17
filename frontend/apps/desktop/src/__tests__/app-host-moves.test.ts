import {generateNobleKeyPair} from '@seed-hypermedia/client/blobs'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
vi.mock('@shm/shared', () => ({hmId: (id: string) => ({id}), queryKeys: {}}))
const store = vi.hoisted(() => ({data: {} as Record<string, any>}))
vi.mock('../app-store.mts', () => ({
  appStore: {
    get: (key: string) => store.data[key],
    set: (key: string, value: unknown) => {
      store.data[key] = value
    },
  },
}))
const signer = generateNobleKeyPair()
const dns = vi.hoisted(() => ({request: vi.fn(), publish: vi.fn()}))
vi.mock('../app-grpc', () => ({
  grpcClient: {documents: {getDocument: async () => ({metadata: {toJson: () => ({name: 'Space'})}})}},
}))
vi.mock('../app-client', () => ({seedClient: dns, getSigner: () => signer}))
vi.mock('../app-invalidation', () => ({appInvalidateQueries: vi.fn()}))
async function caller() {
  return (await import('../app-host')).hostApi.createCaller({})
}
const move = {
  id: 'host-site',
  siteUid: 'space',
  oldName: 'old',
  newName: 'new',
  oldUrl: 'https://old.hyper.media',
  hostUrl: 'https://hosting.hyper.media',
  email: 'owner@example.com',
}

describe('durable site move recovery', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    store.data = {}
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ok: true}))
  })
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
  it.each([
    [move.oldUrl, move.oldUrl, 1],
    [move.oldUrl, 'https://new.example', 0],
    [undefined, 'https://new.example', 0],
  ] as const)(
    'activates DNS from %s only if the current address %s still matches',
    async (currentSiteUrl, siteUrl, writes) => {
      store.data['Host-v001'] = {
        email: move.email,
        sessionToken: 'token',
        pendingSessionToken: null,
        pendingDomains: [
          {id: 'domain', hostname: 'custom.example', siteUid: move.siteUid, status: 'waiting-dns', currentSiteUrl},
        ],
      }
      dns.publish.mockClear()
      dns.request.mockResolvedValue({type: 'account', id: {uid: move.siteUid}, metadata: {siteUrl}})
      vi.mocked(fetch).mockResolvedValue(Response.json({status: 'Active'}))
      const host = await caller()
      await vi.advanceTimersByTimeAsync(500)
      expect(dns.publish).toHaveBeenCalledTimes(writes)
      expect((await host.get()).pendingDomains).toEqual([])
    },
  )
  it('survives module reload and authentication changes until explicitly completed', async () => {
    const first = await caller()
    await first.setPendingSiteMove(move)
    vi.resetModules()
    const reopened = await caller()
    expect((await reopened.get()).pendingSiteMoves).toEqual([move])
    await reopened.set({email: null, sessionToken: null, pendingSessionToken: null, expectedAuthVersion: 0})
    expect((await reopened.get()).pendingSiteMoves).toEqual([move])
    await reopened.clearPendingSiteMove({id: move.id, hostUrl: move.hostUrl})
    expect((await reopened.get()).pendingSiteMoves).toEqual([])
  })
  it('updates one move without discarding recovery for another service', async () => {
    const host = await caller()
    await host.setPendingSiteMove(move)
    await host.setPendingSiteMove({...move, hostUrl: 'http://localhost:5555'})
    await expect(host.setPendingSiteMove({...move, newName: 'newer'})).rejects.toThrow(
      'Finish the pending address change',
    )
    await host.setPendingSiteMove(move)
    expect((await host.get()).pendingSiteMoves).toHaveLength(2)
    await host.clearPendingSiteMove({id: move.id, hostUrl: move.hostUrl})
    expect((await host.get()).pendingSiteMoves).toEqual([{...move, hostUrl: 'http://localhost:5555'}])
  })
})

describe('hosting logout', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    store.data = {
      'Host-v001': {
        email: 'owner@example.com',
        sessionToken: 'active-token',
        pendingSessionToken: 'pending-token',
        pendingDomains: [],
        pendingSiteMoves: [move],
      },
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ok: true}))
  })
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('expires a rejected session, preserves recovery work, and ignores repeated or stale rejections', async () => {
    const host = await caller()
    const expired = await host.expireSession({sessionToken: 'active-token'})
    expect(expired).toMatchObject({
      authVersion: 1,
      email: 'owner@example.com',
      sessionToken: null,
      pendingSessionToken: null,
      pendingDomains: [],
      pendingSiteMoves: [move],
    })
    expect(await host.expireSession({sessionToken: 'active-token'})).toEqual(expired)
    await expect(host.set({...expired, sessionToken: 'late-login', expectedAuthVersion: 0})).rejects.toThrow(
      'Hosting session changed',
    )
    await host.set({...expired, sessionToken: 'fresh-token', expectedAuthVersion: 1})
    expect(await host.expireSession({sessionToken: 'active-token'})).toMatchObject({
      authVersion: 1,
      sessionToken: 'fresh-token',
    })
    vi.resetModules()
    expect((await (await caller()).get()).sessionToken).toBe('fresh-token')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('clears saved credentials before revocation completes and keeps move recovery across restart', async () => {
    let finishRevocation!: (value: unknown) => void
    vi.mocked(fetch).mockReturnValue(
      new Promise((resolve) => {
        finishRevocation = resolve as any
      }),
    )
    const host = await caller()
    const logout = host.logout()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
    expect(store.data['Host-v001']).toEqual({
      authVersion: 1,
      email: null,
      sessionToken: null,
      pendingSessionToken: null,
      pendingSiteMoves: [move],
    })
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/auth/logout'),
      expect.objectContaining({
        method: 'POST',
        headers: {Authorization: 'Bearer active-token'},
      }),
    )
    finishRevocation({ok: true})
    await logout
    vi.resetModules()
    expect(await (await caller()).get()).toEqual(store.data['Host-v001'])
  })

  it('stays logged out when remote revocation is unavailable', async () => {
    vi.mocked(fetch).mockRejectedValue(new Error('offline'))
    const host = await caller()
    await host.logout()
    expect(await host.get()).toMatchObject({email: null, sessionToken: null, pendingSessionToken: null})
  })

  it('rejects an in-flight login or account update captured before logout', async () => {
    const host = await caller()
    const oldState = await host.get()
    await host.logout()
    await expect(
      host.set({...oldState, sessionToken: 'late-token', expectedAuthVersion: oldState.authVersion}),
    ).rejects.toThrow('Hosting session changed')
    expect((await host.get()).sessionToken).toBeNull()
    await host.set({
      email: 'new@example.com',
      sessionToken: 'new-token',
      pendingSessionToken: null,
      expectedAuthVersion: 1,
    })
    expect((await host.get()).sessionToken).toBe('new-token')
  })

  it('can log out again without sending a request with missing credentials', async () => {
    const host = await caller()
    await host.logout()
    vi.mocked(fetch).mockClear()
    await host.logout()
    expect(fetch).not.toHaveBeenCalled()
    expect((await host.get()).sessionToken).toBeNull()
  })
})

describe('domain setup', () => {
  const domain = {
    id: 'domain',
    hostname: 'custom.example',
    siteUid: 'space',
    status: 'waiting-dns',
    currentSiteUrl: 'https://space.hyper.media',
  }
  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    dns.publish.mockReset()
    dns.request.mockResolvedValue({type: 'account', id: {uid: 'space'}, metadata: {siteUrl: domain.currentSiteUrl}})
    store.data = {
      'Host-v001': {email: 'a@example.com', sessionToken: 'token', pendingSessionToken: null, pendingDomains: [domain]},
    }
  })
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it.each([
    ['publishes the space to a domain that became active', false, 1],
    ['does not publish to a domain canceled while its status was loading', true, 0],
  ])('%s', async (_name, cancel, published) => {
    let finish!: (value: unknown) => void
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise((resolve) => (finish = resolve))))
    const host = await caller()
    const current = await host.get()
    if (cancel) await host.set({...current, pendingDomains: [], expectedAuthVersion: current.authVersion})
    finish({ok: true, json: async () => ({status: 'Active'})})
    await vi.advanceTimersByTimeAsync(10)
    expect(dns.publish).toHaveBeenCalledTimes(published)
  })
})
