import {decode as cborDecode} from '@ipld/dag-cbor'
import {SITE_BASE_URL} from '@shm/shared/constants'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const mocks = vi.hoisted(() => ({
  listKeys: vi.fn(),
  signData: vi.fn(),
  storeBlobs: vi.fn(),
  getDocument: vi.fn(),
  listDocumentChanges: vi.fn(),
  getConfig: vi.fn(),
  serverRequest: vi.fn(),
}))

vi.mock('@/client.server', () => ({
  grpcClient: {
    daemon: {listKeys: mocks.listKeys, signData: mocks.signData, storeBlobs: mocks.storeBlobs},
    documents: {getDocument: mocks.getDocument, listDocumentChanges: mocks.listDocumentChanges},
  },
}))
vi.mock('@/site-config.server', () => ({getConfig: mocks.getConfig}))
vi.mock('@/server-universal-client', () => ({serverRequest: mocks.serverRequest}))

import {action, loader} from '../routes/hm.api.enterprise-site-url'

const SECRET = 'vault-admin-secret-for-tests'
const ACCOUNT = 'z6MkqqiSjqcT9NasDUXiymyB8kpgz6h3CNQaghGAoXsaYJ2f'
const PROFILE_VERSION = 'bafyreiprofile'
const PROFILE_TS = Date.now() + 60_000

function call(input: {authorization?: string | null; method?: string} = {}) {
  const headers: Record<string, string> = {}
  const authorization = input.authorization === undefined ? `Bearer ${SECRET}` : input.authorization
  if (authorization) headers.Authorization = authorization
  return action({
    request: new Request('https://new.acme.org/hm/api/enterprise-site-url', {method: input.method ?? 'POST', headers}),
    params: {},
    context: {},
  } as any) as Promise<Response>
}

/** Serves the space's account and its current Profile the way the daemon does, or no Profile at all. */
function serveProfile(profile: Record<string, unknown> | null) {
  mocks.serverRequest.mockImplementation(async (key: string, input: unknown) => {
    if (key === 'StrictAccount') {
      expect(input).toBe(ACCOUNT)
      return {
        type: 'account',
        id: {uid: ACCOUNT},
        metadata: typeof profile?.siteUrl === 'string' ? {siteUrl: profile.siteUrl} : {},
        ...(profile ? {profileVersion: PROFILE_VERSION} : {}),
      }
    }
    if (key === 'GetCID') {
      expect(input).toEqual({cid: PROFILE_VERSION})
      return {value: {type: 'Profile', ts: PROFILE_TS, ...profile}}
    }
    throw new Error(`unexpected request ${key}`)
  })
}

type StoredBlob = {cid: string; data: Uint8Array}

describe('/hm/api/enterprise-site-url action', () => {
  const originalSecret = process.env.SEED_VAULT_ADMIN_SECRET

  beforeEach(() => {
    vi.resetAllMocks()
    process.env.SEED_VAULT_ADMIN_SECRET = SECRET
    mocks.getConfig.mockResolvedValue({registeredAccountUid: ACCOUNT, sourcePeerId: 'this-daemon'})
    mocks.getDocument.mockResolvedValue({account: ACCOUNT, path: '', metadata: {toJson: () => ({name: 'Acme Home'})}})
    serveProfile({name: 'Acme', description: 'The org', siteUrl: 'https://old.acme.org'})
    mocks.listKeys.mockResolvedValue({
      keys: [
        {name: 'web-signer', accountId: 'z6MkWebSigner', publicKey: ''},
        {name: 'enterprise-owner', accountId: ACCOUNT, publicKey: ACCOUNT},
      ],
    })
    mocks.signData.mockResolvedValue({signature: new Uint8Array(64)})
    mocks.storeBlobs.mockResolvedValue({})
  })

  afterEach(() => {
    if (originalSecret === undefined) delete process.env.SEED_VAULT_ADMIN_SECRET
    else process.env.SEED_VAULT_ADMIN_SECRET = originalSecret
  })

  it('is not there at all without the vault admin secret', async () => {
    delete process.env.SEED_VAULT_ADMIN_SECRET
    const response = await call()
    expect(response.status).toBe(404)
    expect(mocks.getConfig).not.toHaveBeenCalled()
  })

  it.each([null, 'Bearer wrong', `Basic ${SECRET}`, SECRET])(
    'refuses %s with 401 before touching anything',
    async (auth) => {
      const response = await call({authorization: auth})
      expect(response.status).toBe(401)
      expect(mocks.getConfig).not.toHaveBeenCalled()
      expect(mocks.storeBlobs).not.toHaveBeenCalled()
    },
  )

  it('answers 409 when the site has no registered space', async () => {
    mocks.getConfig.mockResolvedValue({availableRegistrationSecret: 'setup-secret'})
    const response = await call()
    expect(response.status).toBe(409)
    expect((await response.json()).message).toMatch(/not registered/)
    expect(mocks.serverRequest).not.toHaveBeenCalled()
    expect(mocks.storeBlobs).not.toHaveBeenCalled()
  })

  it('publishes a Profile with siteUrl = SEED_BASE_URL, signed by the owner key, keeping its other fields', async () => {
    const response = await call()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      accountUid: ACCOUNT,
      siteUrl: SITE_BASE_URL,
      changed: true,
      previousSiteUrl: 'https://old.acme.org',
    })

    for (const c of mocks.signData.mock.calls) expect(c[0].signingKeyName).toBe('enterprise-owner')
    expect(mocks.signData).toHaveBeenCalled()

    // One Profile blob in the space's public area, and the home document is not touched.
    expect(mocks.getDocument).not.toHaveBeenCalled()
    expect(mocks.listDocumentChanges).not.toHaveBeenCalled()
    expect(mocks.storeBlobs).toHaveBeenCalledTimes(1)
    const stored = mocks.storeBlobs.mock.calls[0]![0] as {space: string; area: string; blobs: StoredBlob[]}
    expect(stored).toMatchObject({space: ACCOUNT, area: 'public'})
    expect(stored.blobs).toHaveLength(1)
    expect(cborDecode(stored.blobs[0]!.data)).toMatchObject({
      type: 'Profile',
      ts: PROFILE_TS + 1,
      name: 'Acme',
      description: 'The org',
      siteUrl: SITE_BASE_URL,
    })
  })

  it('changes nothing when the Profile already names this siteUrl', async () => {
    serveProfile({name: 'Acme', siteUrl: SITE_BASE_URL})
    const response = await call()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      accountUid: ACCOUNT,
      siteUrl: SITE_BASE_URL,
      changed: false,
      previousSiteUrl: SITE_BASE_URL,
    })
    expect(mocks.signData).not.toHaveBeenCalled()
    expect(mocks.storeBlobs).not.toHaveBeenCalled()
  })

  it('gives a space without a Profile one named after its home document', async () => {
    serveProfile(null)
    const response = await call()
    expect(response.status).toBe(200)
    expect((await response.json()).previousSiteUrl).toBeNull()
    const [profile] = mocks.storeBlobs.mock.calls[0]![0].blobs as StoredBlob[]
    expect(cborDecode(profile!.data)).toMatchObject({type: 'Profile', name: 'Acme Home', siteUrl: SITE_BASE_URL})
  })

  it('signs with the relabelled owner key when the first attempt left the plain label behind', async () => {
    mocks.listKeys.mockResolvedValue({
      keys: [
        {name: 'enterprise-owner', accountId: 'z6MkStale', publicKey: ''},
        {name: `enterprise-owner-${ACCOUNT.slice(-8)}`, accountId: ACCOUNT, publicKey: ACCOUNT},
      ],
    })
    const response = await call()
    expect(response.status).toBe(200)
    expect(mocks.signData).toHaveBeenCalled()
    for (const c of mocks.signData.mock.calls) expect(c[0].signingKeyName).toBe(`enterprise-owner-${ACCOUNT.slice(-8)}`)
  })

  it('fails without publishing when the daemon holds no key for the space', async () => {
    mocks.listKeys.mockResolvedValue({keys: [{name: 'web-signer', accountId: 'z6MkWebSigner', publicKey: ''}]})
    const response = await call()
    expect(response.status).toBe(500)
    expect((await response.json()).message).toMatch(/no key for the space/)
    expect(mocks.storeBlobs).not.toHaveBeenCalled()
  })

  it('reports a daemon failure as 500', async () => {
    mocks.storeBlobs.mockRejectedValue(new Error('daemon unavailable'))
    const response = await call()
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({message: 'daemon unavailable'})
  })

  it.each(['GET', 'PUT', 'DELETE'])('rejects %s', async (method) => {
    const handler = method === 'GET' ? loader : action
    const response = (await handler({
      request: new Request('https://new.acme.org/hm/api/enterprise-site-url', {method}),
      params: {},
      context: {},
    } as any)) as Response
    expect(response.status).toBe(405)
    expect(mocks.getConfig).not.toHaveBeenCalled()
  })
})
