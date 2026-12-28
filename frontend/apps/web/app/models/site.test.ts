import type {HMDocument} from '@seed-hypermedia/client/hm-types'
import * as blobs from '@shm/shared/blobs'
import * as hmauth from '@shm/shared/hmauth'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const mocks = vi.hoisted(() => ({
  identity: vi.fn(),
  request: vi.fn(),
  publish: vi.fn(),
  publishBlobs: vi.fn(),
  invalidate: vi.fn(),
  assign: vi.fn(),
  authState: new Map<string, string>(),
}))
vi.mock('@/auth', () => ({keyPairStore: {get: mocks.identity}}))
vi.mock('@/universal-client', () => ({
  webUniversalClient: {request: mocks.request, publishDocument: mocks.publish, publish: mocks.publishBlobs},
}))
vi.mock('@/local-db', () => ({
  getAuthState: async (key: string) => mocks.authState.get(key) ?? null,
  setAuthState: async (key: string, value: string) => void mocks.authState.set(key, value),
  deleteAuthState: async (key: string) => void mocks.authState.delete(key),
}))
vi.mock('@shm/shared/models/query-client', () => ({invalidateQueries: mocks.invalidate}))

import {
  completeSiteRequest,
  registerSite,
  SITE_CALLBACK_PATH,
  updateHomeDocument,
  updateMovedSitePublication,
} from './site'

// The vault request names the account, so it must be a real principal.
const alice = blobs.principalToString(blobs.generateNobleKeyPair().principal)
const identity = {
  id: 'session-key',
  delegatedAccountUid: alice,
  capabilityCid: 'owner-session-capability',
  vaultUrl: 'https://hyper.media/vault/delegate',
}
const setupUrl = 'https://myspace.hyper.media/hm/register?secret=setup-secret'
const oldUrl = 'https://old.hyper.media'
const newUrl = 'https://new.hyper.media'

function document(siteUrl = oldUrl) {
  return {
    account: alice,
    path: '',
    version: 'latest-version',
    genesis: 'home-genesis',
    generationInfo: {generation: 12n},
    metadata: {name: 'My Space', siteUrl},
    visibility: 'DEFAULT',
  } as HMDocument
}

/** Answers Resource requests with the home document and StrictAccount requests with the space's effective site. */
function serve({home = document(), siteUrl = oldUrl}: {home?: unknown; siteUrl?: string} = {}) {
  mocks.request.mockImplementation(async (key: string) =>
    key === 'StrictAccount' ? {type: 'account', id: {uid: alice}, metadata: {name: 'My Space', siteUrl}} : home,
  )
}

/** The site request the page sent to the vault, once it leaves. */
async function vaultRequest() {
  await vi.waitFor(() => expect(mocks.assign).toHaveBeenCalledOnce())
  const url = new URL(mocks.assign.mock.calls[0]![0])
  expect(`${url.origin}${url.pathname}`).toBe('https://hyper.media/vault/site')
  return hmauth.parseSiteRequest(url)!
}

function response(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {status, headers: {'Content-Type': 'application/json'}})
}

describe('browser site publication', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.identity.mockReturnValue(identity)
    mocks.authState.clear()
    serve({home: {type: 'document', document: document()}})
    mocks.publish.mockResolvedValue(undefined)
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('window', {
      location: {origin: 'https://hyper.media', pathname: '/space', search: '?tab=1', hash: '', assign: mocks.assign},
    })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('merges identity edits with latest metadata and leaves root content/navigation unchanged', async () => {
    const latest = {
      ...document('https://concurrent.example'),
      metadata: {
        name: 'My Space',
        siteUrl: 'https://concurrent.example',
        customField: 'concurrent value',
        theme: {headerLayout: 'Center'},
      },
      content: [{block: {id: 'body', text: 'Existing home content'}}],
      detachedBlocks: {navigation: {children: [{block: {id: 'nav', type: 'Link', link: 'https://example.com'}}]}},
    }
    mocks.request.mockResolvedValue({type: 'document', document: latest})
    await updateHomeDocument(alice, {updateMetadata: (current) => ({...current, name: 'Updated name'})})
    const publication = mocks.publish.mock.calls[0]![0]
    expect(publication).toMatchObject({baseVersion: 'latest-version', capability: 'owner-session-capability'})
    expect(publication.changes).toHaveLength(1)
    expect(publication.changes[0].op).toMatchObject({
      case: 'setAttribute',
      value: {blockId: '', key: ['name'], value: {case: 'stringValue', value: 'Updated name'}},
    })
  })

  it('preserves the current identity and links when only changing content width', async () => {
    await updateHomeDocument(alice, {updateMetadata: (current) => ({...current, contentWidth: 'M'})})
    const changes = mocks.publish.mock.calls[0]![0].changes
    expect(changes).toHaveLength(1)
    expect(changes[0].op).toMatchObject({
      case: 'setAttribute',
      value: {key: ['contentWidth'], value: {case: 'stringValue', value: 'M'}},
    })
  })

  it('rejects settings edits if the account changes during the latest-home request', async () => {
    mocks.request.mockImplementation(async () => {
      mocks.identity.mockReturnValue({...identity, delegatedAccountUid: 'bob'})
      return {type: 'document', document: document()}
    })
    await expect(updateHomeDocument(alice, {updateMetadata: (current) => ({...current, name: 'New'})})).rejects.toThrow(
      'Your account changed',
    )
    expect(mocks.publish).not.toHaveBeenCalled()
  })

  it.each(['https://myspace.hyper.media', 'https://my-own-server.example:8443'])(
    'registers %s from the current gateway peer, then asks the vault to name it in the Profile',
    async (origin) => {
      fetchMock
        .mockResolvedValueOnce(response({peerId: 'destination-peer'}))
        .mockResolvedValueOnce(response({peerId: 'source-peer', addrs: ['/dns4/source.test/tcp/4001']}))
        .mockResolvedValueOnce(response({message: 'Success'}))

      void registerSite(alice, `${origin}/hm/register?secret=setup-secret`)
      const request = await vaultRequest()
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        `${origin}/hm/api/config`,
        'https://hyper.media/hm/api/config',
        `${origin}/hm/api/register`,
      ])
      const options = fetchMock.mock.calls[2]![1]
      expect(options).toMatchObject({
        method: 'POST',
        credentials: 'omit',
        headers: {'Content-Type': 'application/json'},
      })
      expect(JSON.parse(options.body)).toEqual({
        registrationSecret: 'setup-secret',
        accountUid: alice,
        peerId: 'source-peer',
        addrs: ['/dns4/source.test/tcp/4001'],
      })
      expect(request).toMatchObject({
        account: alice,
        siteUrl: origin,
        redirectUri: `https://hyper.media${SITE_CALLBACK_PATH}`,
      })
      expect(JSON.parse(mocks.authState.get(`site_url_request:${request.state}`)!)).toEqual({
        account: alice,
        siteUrl: origin,
        state: request.state,
        returnUrl: '/space?tab=1',
      })
      // The home document never names the site anymore.
      expect(mocks.publish).not.toHaveBeenCalled()
    },
  )

  it('registers directly on the current server and returns home without retaining the setup secret', async () => {
    const url = new URL('https://hyper.media/hm/register?secret=setup-secret')
    vi.stubGlobal('window', {location: Object.assign(url, {assign: mocks.assign})})
    fetchMock
      .mockResolvedValueOnce(response({peerId: 'local-peer'}))
      .mockResolvedValueOnce(response({message: 'Success'}))
    void registerSite(alice, url.href)
    const request = await vaultRequest()
    expect(request.siteUrl).toBe(url.origin)
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toEqual({
      registrationSecret: 'setup-secret',
      accountUid: alice,
      peerId: 'local-peer',
      addrs: [],
    })
    expect(JSON.parse(mocks.authState.get(`site_url_request:${request.state}`)!).returnUrl).toBe('/')
  })

  it('allows same-peer registration without reachable addresses for a local shared daemon', async () => {
    fetchMock
      .mockResolvedValueOnce(response({peerId: 'shared-peer'}))
      .mockResolvedValueOnce(response({peerId: 'shared-peer', addrs: []}))
      .mockResolvedValueOnce(response({message: 'Success'}))
    void registerSite(alice, setupUrl)
    expect((await vaultRequest()).siteUrl).toBe('https://myspace.hyper.media')
  })

  it('removes the publishing peer suffix from real gateway addresses before registration appends it', async () => {
    fetchMock
      .mockResolvedValueOnce(response({peerId: 'destination-peer'}))
      .mockResolvedValueOnce(
        response({
          peerId: 'source-peer',
          addrs: [
            '/dns4/dev.hyper.media/tcp/56001/p2p/source-peer',
            '/dns4/dev.hyper.media/udp/56001/quic-v1/p2p/source-peer',
            '/dns4/relay.test/tcp/4001/p2p/relay-peer/p2p-circuit/p2p/source-peer',
            '/dns4/bare.test/tcp/4001',
          ],
        }),
      )
      .mockResolvedValueOnce(response({message: 'Success'}))
    void registerSite(alice, setupUrl)
    await vaultRequest()
    expect(JSON.parse(fetchMock.mock.calls[2]![1].body).addrs).toEqual([
      '/dns4/dev.hyper.media/tcp/56001',
      '/dns4/dev.hyper.media/udp/56001/quic-v1',
      '/dns4/relay.test/tcp/4001/p2p/relay-peer/p2p-circuit',
      '/dns4/bare.test/tcp/4001',
    ])
  })

  it('asks the vault again after registration already succeeded without needing its consumed secret', async () => {
    fetchMock.mockResolvedValueOnce(response({registeredAccountUid: alice}))
    void registerSite(alice, 'https://myspace.hyper.media')
    expect((await vaultRequest()).siteUrl).toBe('https://myspace.hyper.media')
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('finishes a retry without the vault when the Profile already names the registered site', async () => {
    fetchMock.mockResolvedValueOnce(response({registeredAccountUid: alice}))
    mocks.request
      .mockResolvedValueOnce({type: 'account', id: {uid: alice}, isPrivate: true})
      .mockResolvedValueOnce({type: 'account', id: {uid: alice}, profileVersion: 'profile'})
      .mockResolvedValueOnce({value: {type: 'Profile', name: 'Alice', siteUrl: 'https://myspace.hyper.media'}})
    await expect(registerSite(alice, 'https://myspace.hyper.media')).resolves.toBe('https://myspace.hyper.media')
    expect(mocks.assign).not.toHaveBeenCalled()
  })

  it('needs a vault to ask, and says so before leaving the page', async () => {
    mocks.identity.mockReturnValue({...identity, vaultUrl: undefined})
    fetchMock.mockResolvedValueOnce(response({registeredAccountUid: alice}))
    await expect(registerSite(alice, 'https://myspace.hyper.media')).rejects.toThrow('Sign in again with your vault')
    expect(mocks.assign).not.toHaveBeenCalled()
    expect(mocks.authState.size).toBe(0)
  })

  it('rejects a site registered to another space without changing metadata', async () => {
    fetchMock.mockResolvedValueOnce(response({registeredAccountUid: 'bob'}))
    await expect(registerSite(alice, setupUrl)).rejects.toThrow(
      'https://myspace.hyper.media is already registered to another space.',
    )
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(mocks.publish).not.toHaveBeenCalled()
  })

  it('does not publish metadata when gateway registration fails', async () => {
    fetchMock
      .mockResolvedValueOnce(response({peerId: 'destination'}))
      .mockResolvedValueOnce(response({peerId: 'source', addrs: ['/dns4/source.test/tcp/4001']}))
      .mockResolvedValueOnce(response({message: 'Invalid registration secret'}, 403))
    await expect(registerSite(alice, setupUrl)).rejects.toThrow('Invalid registration secret')
    expect(mocks.publish).not.toHaveBeenCalled()
  })

  it('requires a setup secret for an unregistered site', async () => {
    fetchMock.mockResolvedValueOnce(response({peerId: 'destination'}))
    await expect(registerSite(alice, 'https://myspace.hyper.media')).rejects.toThrow('registration secret')
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(mocks.publish).not.toHaveBeenCalled()
  })

  it.each([{addrs: []}, {peerId: '', addrs: []}, {peerId: 'source', addrs: []}])(
    'does not register without a reachable source identity: %j',
    async (source) => {
      fetchMock.mockResolvedValueOnce(response({peerId: 'destination'})).mockResolvedValueOnce(response(source))
      await expect(registerSite(alice, setupUrl)).rejects.toThrow('reachable peer')
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(mocks.publish).not.toHaveBeenCalled()
    },
  )

  it.each([null, {id: 'local-only'}, {...identity, delegatedAccountUid: 'bob'}, {...identity, capabilityCid: ''}])(
    'requires a delegated space owner before contacting hosting: %j',
    async (current) => {
      mocks.identity.mockReturnValue(current)
      await expect(registerSite(alice, setupUrl)).rejects.toThrow('space owner')
      expect(fetchMock).not.toHaveBeenCalled()
      expect(mocks.request).not.toHaveBeenCalled()
    },
  )

  it('lets a private owner name a server before this gateway has the home', async () => {
    fetchMock.mockResolvedValueOnce(response({registeredAccountUid: alice}))
    mocks.request.mockResolvedValue({type: 'account', id: {uid: alice}, isPrivate: true})
    void registerSite(alice, setupUrl)
    expect((await vaultRequest()).siteUrl).toBe('https://myspace.hyper.media')
    expect(mocks.request).not.toHaveBeenCalledWith('Resource', expect.anything())
  })

  it('requests a signed Profile even when the legacy address already matches', async () => {
    fetchMock.mockResolvedValueOnce(response({registeredAccountUid: alice}))
    serve({home: {type: 'document', document: document()}, siteUrl: 'https://myspace.hyper.media'})
    void registerSite(alice, setupUrl)
    expect((await vaultRequest()).siteUrl).toBe('https://myspace.hyper.media')
  })

  it.each([{type: 'not-found'}, {type: 'redirect'}])(
    'does not register an unpublished or redirect home ($type)',
    async (resource) => {
      mocks.request.mockResolvedValue(resource)
      await expect(registerSite(alice, setupUrl)).rejects.toThrow()
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  it('does not consume a secret after an account change during config loading', async () => {
    fetchMock.mockResolvedValueOnce(response({peerId: 'destination'})).mockImplementationOnce(async () => {
      mocks.identity.mockReturnValue(null)
      return response({peerId: 'source', addrs: ['/dns4/source.test/tcp/4001']})
    })
    await expect(registerSite(alice, setupUrl)).rejects.toThrow('account changed')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(mocks.publish).not.toHaveBeenCalled()
  })

  it('does not sign with a changed account after gateway registration succeeds', async () => {
    fetchMock
      .mockResolvedValueOnce(response({peerId: 'destination'}))
      .mockResolvedValueOnce(response({peerId: 'source', addrs: ['/dns4/source.test/tcp/4001']}))
      .mockImplementationOnce(async () => {
        mocks.identity.mockReturnValue({...identity, id: 'new-session'})
        return response({message: 'Success'})
      })
    await expect(registerSite(alice, setupUrl)).rejects.toThrow('account changed')
    expect(mocks.publish).not.toHaveBeenCalled()
  })

  it.each([
    'not a URL?secret=hidden',
    'javascript:alert(1)',
    'file:///tmp/site?secret=hidden',
    'ftp://hosting.example',
    'https://user:password@myspace.hyper.media',
  ])('rejects invalid setup origin %s', async (url) => {
    await expect(registerSite(alice, url)).rejects.toThrow('web address')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it.each(['http://hosting.example', 'http://192.168.1.20:3000', 'http://localhost.example:3000'])(
    'explains HTTPS mixed-content failure before contacting %s',
    async (origin) => {
      await expect(registerSite(alice, `${origin}/hm/register?secret=hidden`)).rejects.toThrow('Enable HTTPS')
      expect(fetchMock).not.toHaveBeenCalled()
      expect(mocks.request).not.toHaveBeenCalled()
    },
  )

  it.each(['http://localhost:3000', 'http://site.localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000'])(
    'allows loopback HTTP development from an HTTPS page: %s',
    async (origin) => {
      fetchMock.mockResolvedValueOnce(response({registeredAccountUid: alice}))
      void registerSite(alice, origin)
      expect((await vaultRequest()).siteUrl).toBe(origin)
      expect(fetchMock).toHaveBeenCalledWith(`${origin}/hm/api/config`, {credentials: 'omit'})
    },
  )

  it('allows HTTP hosting from an HTTP development page', async () => {
    vi.stubGlobal('window', {
      location: {origin: 'http://localhost:3000', pathname: '/', search: '', hash: '', assign: mocks.assign},
    })
    fetchMock.mockResolvedValueOnce(response({registeredAccountUid: alice}))
    void registerSite(alice, 'http://192.168.1.20:3000')
    expect((await vaultRequest()).redirectUri).toBe(`http://localhost:3000${SITE_CALLBACK_PATH}`)
  })

  it.each(['destination config', 'source config', 'registration'])(
    'explains an unreachable %s without exposing the setup secret',
    async (failureAt) => {
      if (failureAt !== 'destination config') fetchMock.mockResolvedValueOnce(response({peerId: 'destination'}))
      if (failureAt === 'registration') {
        fetchMock.mockResolvedValueOnce(response({peerId: 'source', addrs: ['/dns4/gateway.example/tcp/4001']}))
      }
      fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch https://self-host.example?secret=hidden'))
      const error = await registerSite(alice, 'https://self-host.example/hm/register?secret=hidden').catch(
        (error: unknown) => error,
      )
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain('Could not connect to')
      expect((error as Error).message).toContain('CORS')
      expect((error as Error).message).not.toContain('hidden')
      expect((error as Error).message).not.toContain('secret=')
      expect(mocks.publish).not.toHaveBeenCalled()
    },
  )

  it('compares a moved address with the Profile site and asks the vault for the new origin', async () => {
    void updateMovedSitePublication(hmId(alice, {version: 'stale-version'}), oldUrl, `${newUrl}/some/path`)
    const request = await vaultRequest()
    expect(mocks.request).toHaveBeenCalledWith('StrictAccount', alice)
    expect(mocks.request).not.toHaveBeenCalledWith('Resource', expect.anything())
    expect(request.siteUrl).toBe(newUrl)
    expect(mocks.publish).not.toHaveBeenCalled()
  })

  it.each(['https://custom.example', newUrl, ''])(
    'preserves changed publication choice %s during move repair',
    async (siteUrl) => {
      // The home document may still name the old address; only the Profile's site counts.
      serve({home: {type: 'document', document: document(oldUrl)}, siteUrl})
      await updateMovedSitePublication(hmId(alice), oldUrl, newUrl)
      expect(mocks.assign).not.toHaveBeenCalled()
    },
  )

  it('asks the owner to confirm instead of leaving the page for a background move', async () => {
    await expect(updateMovedSitePublication(hmId(alice), oldUrl, newUrl, {background: true})).rejects.toThrow(
      'Select Retry',
    )
    expect(mocks.assign).not.toHaveBeenCalled()
    serve({siteUrl: newUrl})
    await expect(updateMovedSitePublication(hmId(alice), oldUrl, newUrl, {background: true})).resolves.toBeUndefined()
  })

  it('propagates a failure to load the space so move or domain recovery can retain durable intent', async () => {
    mocks.request.mockResolvedValue({type: 'not-found'})
    await expect(updateMovedSitePublication(hmId(alice), oldUrl, newUrl)).rejects.toThrow('Unable to load')
    expect(mocks.assign).not.toHaveBeenCalled()
  })

  it('rejects child paths instead of silently modifying their root', async () => {
    const child = hmId(alice, {path: ['child']})
    await expect(updateMovedSitePublication(child, oldUrl, newUrl)).rejects.toThrow('space home')
    expect(mocks.request).not.toHaveBeenCalled()
  })
})

describe('vault answer to a site request', () => {
  const state = 'BwcHBwcHBwcHBwcHBwcHBw'
  const siteUrl = 'https://myspace.hyper.media'
  let hosting: {id: ReturnType<typeof hmId>; requesterUid: string; view: 'settings'}
  let account: blobs.NobleKeyPair
  let accountUid: string

  function remember(request: Partial<{account: string; siteUrl: string; state: string; returnUrl: string}> = {}) {
    mocks.authState.set(
      `site_url_request:${request.state ?? state}`,
      JSON.stringify({account: accountUid, siteUrl, state, returnUrl: '/space?tab=1', ...request}),
    )
  }

  function answer(profile: blobs.Encoded<blobs.Profile>, answerState = state) {
    return hmauth.buildSiteCallbackUrl(
      {account: accountUid, siteUrl, redirectUri: `https://hyper.media${SITE_CALLBACK_PATH}`, state: answerState},
      profile,
    )
  }

  beforeEach(() => {
    vi.resetAllMocks()
    mocks.authState.clear()
    account = blobs.generateNobleKeyPair()
    accountUid = blobs.principalToString(account.principal)
    hosting = {id: hmId(accountUid), requesterUid: accountUid, view: 'settings'}
    mocks.publishBlobs.mockResolvedValue(undefined)
  })

  it('publishes a Profile signed by the space that names the requested site, and resumes the dialog', async () => {
    remember()
    const profile = await blobs.updateProfile(account, undefined, {name: 'My Space', siteUrl}, 2)
    await expect(completeSiteRequest(answer(profile))).resolves.toEqual({returnUrl: '/space?tab=1', hosting, siteUrl})
    expect(mocks.publishBlobs).toHaveBeenCalledWith({blobs: [{cid: profile.cid.toString(), data: profile.data}]})
    expect(mocks.invalidate).toHaveBeenCalledWith(['ACCOUNT', accountUid])
    expect(mocks.invalidate).toHaveBeenCalledWith(['ENTITY', hmId(accountUid).id])
    expect(mocks.authState.size).toBe(0)
  })

  it('refuses a Profile signed by another key', async () => {
    remember()
    const forged = await blobs.updateProfile(blobs.generateNobleKeyPair(), undefined, {name: 'My Space', siteUrl}, 2)
    await expect(completeSiteRequest(answer(forged))).rejects.toThrow('not signed by this account')
    expect(mocks.publishBlobs).not.toHaveBeenCalled()
  })

  it('refuses a Profile that names another site', async () => {
    remember()
    const other = await blobs.updateProfile(account, undefined, {name: 'My Space', siteUrl: 'https://evil.example'}, 2)
    await expect(completeSiteRequest(answer(other))).rejects.toThrow('different site')
    expect(mocks.publishBlobs).not.toHaveBeenCalled()
  })

  it('refuses a Profile whose bytes were changed after signing', async () => {
    remember()
    const other = await blobs.updateProfile(account, undefined, {name: 'My Space', siteUrl: 'https://evil.example'}, 2)
    const tampered = blobs.encode({...other.decoded, siteUrl})
    await expect(completeSiteRequest(answer(tampered))).rejects.toThrow('invalid signature')
    expect(mocks.publishBlobs).not.toHaveBeenCalled()
  })

  it('refuses an unrelated answer without consuming the pending request', async () => {
    remember()
    const profile = await blobs.updateProfile(account, undefined, {name: 'My Space', siteUrl}, 2)
    await expect(completeSiteRequest(answer(profile, 'CAgICAgICAgICAgICAgICA'))).rejects.toThrow(
      'No web address change',
    )
    expect(mocks.publishBlobs).not.toHaveBeenCalled()
    await expect(completeSiteRequest(answer(profile))).resolves.toMatchObject({siteUrl})
    await expect(completeSiteRequest(answer(profile))).rejects.toThrow('No web address change')
  })

  it('can retry publication after another tab finishes its own request', async () => {
    const other = 'CAgICAgICAgICAgICAgICA'
    remember()
    remember({state: other, returnUrl: '/other'})
    const profile = await blobs.updateProfile(account, undefined, {name: 'My Space', siteUrl}, 2)
    mocks.publishBlobs.mockRejectedValueOnce(new Error('offline'))
    await expect(completeSiteRequest(answer(profile))).rejects.toThrow('offline')
    await expect(completeSiteRequest(answer(profile, other))).resolves.toMatchObject({returnUrl: '/other'})
    await expect(completeSiteRequest(answer(profile))).resolves.toEqual({returnUrl: '/space?tab=1', hosting, siteUrl})
    expect(mocks.authState.size).toBe(0)
  })

  it('resumes without publishing when the owner declined in the vault', async () => {
    remember()
    const declined = hmauth.buildSiteErrorUrl({
      account: accountUid,
      siteUrl,
      redirectUri: `https://hyper.media${SITE_CALLBACK_PATH}`,
      state,
    })
    await expect(completeSiteRequest(declined)).resolves.toEqual({returnUrl: '/space?tab=1', hosting, siteUrl: null})
    expect(mocks.authState.size).toBe(0)
    expect(mocks.publishBlobs).not.toHaveBeenCalled()
  })

  it('never returns to another origin', async () => {
    remember({returnUrl: '//evil.example/path'})
    const profile = await blobs.updateProfile(account, undefined, {name: 'My Space', siteUrl}, 2)
    expect((await completeSiteRequest(answer(profile))).returnUrl).toBe('/')
  })
})
