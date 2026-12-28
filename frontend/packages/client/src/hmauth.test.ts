import {afterEach, describe, expect, test, vi} from 'vitest'
import * as auth from './auth'
import * as base64 from './base64'
import * as blobs from './blobs'
import * as cbor from './cbor'
import * as SDK from './hmauth'

const hasWebCryptoEd25519 = await (async () => {
  try {
    await crypto.subtle.generateKey('Ed25519' as unknown as AlgorithmIdentifier, false, ['sign', 'verify'])
    return true
  } catch {
    return false
  }
})()

const cryptoTest = hasWebCryptoEd25519 ? test : test.skip

function expectString(value: string | null) {
  expect(value).not.toBeNull()
  expect(typeof value).toBe('string')
}

async function collectStream(readable: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  const reader = readable.getReader()
  for (;;) {
    const {done, value} = await reader.read()
    if (done) break
    chunks.push(value)
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  return merged
}

async function decompress(data: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('gzip')
  const writer = ds.writable.getWriter()
  writer.write(data as Uint8Array<ArrayBuffer>)
  writer.close()
  return collectStream(ds.readable)
}

async function createSignedDelegationUrl(
  clientId = 'https://example.com',
  redirectUri = 'https://example.com/callback',
  vaultOrigin = 'https://example.com',
) {
  const keyPair = (await crypto.subtle.generateKey('Ed25519' as unknown as AlgorithmIdentifier, false, [
    'sign',
    'verify',
  ])) as CryptoKeyPair
  const publicKeyRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey))
  const sessionKeyPrincipal = blobs.principalToString(blobs.principalFromEd25519(publicKeyRaw))
  const state = 'AAAAAAAAAAAAAAAAAAAAAA'
  const requestTs = Date.now()
  const unsignedUrl = new URL(`${vaultOrigin}${SDK.DELEGATION_PATH}`)
  unsignedUrl.searchParams.set(SDK.PARAM_CLIENT_ID, clientId)
  unsignedUrl.searchParams.set(SDK.PARAM_REDIRECT_URI, redirectUri)
  unsignedUrl.searchParams.set(SDK.PARAM_SESSION_KEY, sessionKeyPrincipal)
  unsignedUrl.searchParams.set(SDK.PARAM_STATE, state)
  unsignedUrl.searchParams.set(SDK.PARAM_TS, String(requestTs))
  const payload = new TextEncoder().encode(unsignedUrl.toString())
  const proof = new Uint8Array(
    await crypto.subtle.sign(
      'Ed25519' as unknown as AlgorithmIdentifier,
      keyPair.privateKey,
      payload as ArrayBufferView<ArrayBuffer>,
    ),
  )
  const proofBase64 = base64.encode(proof)
  const delimiter = unsignedUrl.search ? '&' : '?'
  const url = new URL(`${unsignedUrl.toString()}${delimiter}${SDK.PARAM_PROOF}=${encodeURIComponent(proofBase64)}`)
  return {url, keyPair, publicKeyRaw, sessionKeyPrincipal}
}

describe('principal encoding', () => {
  cryptoTest('principalEncode and principalDecode round-trip', async () => {
    const keyPair = (await crypto.subtle.generateKey('Ed25519' as unknown as AlgorithmIdentifier, false, [
      'sign',
      'verify',
    ])) as CryptoKeyPair
    const publicKeyRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey))
    const encoded = SDK.principalEncode(publicKeyRaw)
    const decoded = SDK.principalDecode(encoded)
    expect(decoded).toEqual(publicKeyRaw)
  })
})

describe('delegation request protocol', () => {
  cryptoTest('parses and verifies a valid signed request', async () => {
    const {url} = await createSignedDelegationUrl()
    const request = SDK.parseDelegationRequest(url)
    expect(request).not.toBeNull()
    await expect(SDK.verifyDelegationRequestProof(request!, 'https://example.com')).resolves.toBeUndefined()
  })

  cryptoTest('rejects request when signed fields are tampered', async () => {
    const {url} = await createSignedDelegationUrl()
    url.searchParams.set(SDK.PARAM_STATE, 'BBBBBBBBBBBBBBBBBBBBBB')
    const request = SDK.parseDelegationRequest(url)
    await expect(SDK.verifyDelegationRequestProof(request!, 'https://example.com')).rejects.toThrow(
      'does not match session key',
    )
  })

  cryptoTest('rejects request with malformed proof encoding', async () => {
    const {url} = await createSignedDelegationUrl()
    url.searchParams.set(SDK.PARAM_PROOF, 'not-base64url')
    const request = SDK.parseDelegationRequest(url)
    await expect(SDK.verifyDelegationRequestProof(request!, 'https://example.com')).rejects.toThrow(
      'Invalid proof signature encoding',
    )
  })

  cryptoTest('rejects expired request proof', async () => {
    const {url} = await createSignedDelegationUrl()
    const request = SDK.parseDelegationRequest(url)
    const now = Date.now() + 25 * 60 * 60 * 1000
    await expect(SDK.verifyDelegationRequestProof(request!, 'https://example.com', now)).rejects.toThrow('expired')
  })

  cryptoTest('rejects request when proof is not the final query parameter', async () => {
    const {url} = await createSignedDelegationUrl()
    url.searchParams.set('extra', '1')
    expect(() => SDK.parseDelegationRequest(url)).toThrow('proof must be the final query parameter')
  })
})

describe('delegation callback protocol', () => {
  test('echoes state in callback URL and includes notify server URL', async () => {
    const issuer = await blobs.generateKeyPair()
    const delegate = await blobs.generateKeyPair()
    const capability = await blobs.createCapability(issuer, delegate.principal, 'AGENT', Date.now())
    const profile = await blobs.createProfile(issuer, {name: 'Alice'}, Date.now())
    const url = await SDK.buildCallbackUrl(
      'https://example.com/callback',
      'AAAAAAAAAAAAAAAAAAAAAA',
      issuer.principal,
      capability,
      profile,
      'https://notify.example.com',
    )
    const parsed = new URL(url)
    expect(parsed.searchParams.get(SDK.PARAM_STATE)).toBe('AAAAAAAAAAAAAAAAAAAAAA')
    const encodedData = parsed.searchParams.get(SDK.PARAM_DATA)
    expectString(encodedData)
    const decodedData = cbor.decode<SDK.CallbackData>(await decompress(base64.decode(encodedData!)))
    expect(decodedData.notifyServerUrl).toBe('https://notify.example.com')
    expect(decodedData.profile).toBeDefined()
    expect(decodedData.profileCid).toBeDefined()
    if (!decodedData.profile || !decodedData.profileCid) throw new Error('profile callback data missing')
    expect(decodedData.profile.name).toBe('Alice')
    expect(blobs.encode(decodedData.profile).cid.toString()).toBe(decodedData.profileCid.toString())
  })
})

describe('private email proof callback transport', () => {
  afterEach(() => vi.unstubAllGlobals())

  function proof(host = 'https://vault.example.com'): SDK.EmailPrevalidation {
    const signer = blobs.generateNobleKeyPair()
    return {
      email: 'owner@example.com',
      host,
      signer: base64.encode(signer.principal),
      sig: base64.encode(new Uint8Array(64)),
    }
  }

  async function callbackFixture(emailProof: unknown = proof()) {
    let record: auth.AuthSessionRecord | null = null
    const store: auth.AuthSessionStore = {
      get: async () => record,
      put: async (_url, value) => {
        record = value
      },
      delete: async () => {
        record = null
      },
    }
    const vaultUrl = 'https://vault.example.com/vault/delegate'
    const requestUrl = await auth.startAuth(
      {
        vaultUrl,
        clientId: 'https://site.example.com',
        redirectUri: 'https://site.example.com/callback',
        requestEmailPrevalidation: true,
      },
      {store},
    )
    const request = SDK.parseDelegationRequest(requestUrl)!
    expect(request.emailPrevalidation).toBe(true)
    await SDK.verifyDelegationRequestProof(request, 'https://vault.example.com')
    const account = blobs.generateNobleKeyPair()
    const capability = await SDK.createDelegation(
      account,
      blobs.principalFromString(request.sessionKeyPrincipal),
      request.clientId,
    )
    const profile = await blobs.createProfile(account, {name: 'Owner'}, Date.now())
    const url = new URL(
      await SDK.buildCallbackUrl(request.redirectUri, request.state, account.principal, capability, profile),
    )
    url.hash = new URLSearchParams({
      [SDK.PARAM_EMAIL_PREVALIDATION]: base64.encode(new Uint8Array(cbor.encode(emailProof))),
      tab: 'publication',
    }).toString()
    const location = {href: url.toString()}
    const replaceState = vi.fn((_state: unknown, _title: string, next: string) => {
      location.href = next
    })
    vi.stubGlobal('window', {location, history: {state: {existing: true}, replaceState}})
    return {store, vaultUrl, request, url, location, replaceState}
  }

  cryptoTest('does not request private email proof by default', async () => {
    const store: auth.AuthSessionStore = {get: async () => null, put: async () => {}, delete: async () => {}}
    const request = await auth.startAuth(
      {
        vaultUrl: 'https://vault.example.com/delegate',
        clientId: 'https://site.example.com',
        redirectUri: 'https://site.example.com/callback',
      },
      {store},
    )
    expect(new URL(request).searchParams.has(SDK.PARAM_EMAIL_PREVALIDATION)).toBe(false)
    expect(SDK.parseDelegationRequest(request)?.emailPrevalidation).toBe(false)
  })

  cryptoTest('returns private proof after validating delegation and removes it from the browser URL', async () => {
    const expected = proof()
    const fixture = await callbackFixture(expected)
    const result = await auth.handleCallback({vaultUrl: fixture.vaultUrl}, {store: fixture.store})
    expect(result?.emailPrevalidation).toEqual(expected)
    expect(fixture.replaceState).toHaveBeenCalledTimes(1)
    expect(new URL(fixture.location.href).hash).toBe('#tab=publication')
    expect(fixture.url.searchParams.has(SDK.PARAM_EMAIL_PREVALIDATION)).toBe(false)
    expect(
      cbor.decode<any>(await decompress(base64.decode(fixture.url.searchParams.get(SDK.PARAM_DATA)!)))
        .emailPrevalidation,
    ).toBeUndefined()
    expect((await fixture.store.get(fixture.vaultUrl))?.authState).toBeNull()
  })

  cryptoTest('removes private proof even when callback state validation fails', async () => {
    const fixture = await callbackFixture()
    fixture.url.searchParams.set(SDK.PARAM_STATE, 'wrong-state')
    fixture.location.href = fixture.url.toString()
    await expect(auth.handleCallback({vaultUrl: fixture.vaultUrl}, {store: fixture.store})).rejects.toThrow(
      'Invalid callback state',
    )
    expect(new URL(fixture.location.href).hash).toBe('#tab=publication')
    expect((await fixture.store.get(fixture.vaultUrl))?.authState).toBe(fixture.request.state)
  })

  cryptoTest('ignores malformed or other-vault proof without failing the valid sign-in', async () => {
    for (const value of [
      proof('https://other-vault.example.com'),
      {...proof(), sig: 'invalid'},
      {email: 'owner@example.com'},
    ]) {
      const fixture = await callbackFixture(value)
      const result = await auth.handleCallback({vaultUrl: fixture.vaultUrl}, {store: fixture.store})
      expect(result?.accountPrincipal).toBeTruthy()
      expect(result?.emailPrevalidation).toBeUndefined()
      expect(new URL(fixture.location.href).hash).toBe('#tab=publication')
    }
  })

  cryptoTest('retains compatibility with callbacks from an older Vault without private proof', async () => {
    const fixture = await callbackFixture()
    fixture.url.hash = ''
    fixture.location.href = fixture.url.toString()
    const result = await auth.handleCallback({vaultUrl: fixture.vaultUrl}, {store: fixture.store})
    expect(result?.accountPrincipal).toBeTruthy()
    expect(result?.emailPrevalidation).toBeUndefined()
    expect(fixture.replaceState).not.toHaveBeenCalled()
  })
})

describe('site requests', () => {
  const account = blobs.generateNobleKeyPair()
  const accountUid = blobs.principalToString(account.principal)
  const request = {
    account: accountUid,
    siteUrl: 'https://example.com',
    redirectUri: 'https://web.example.com/hm/site/callback',
    state: base64.encode(new Uint8Array(16).fill(7)),
  }

  test('round-trips a request through the vault URL', () => {
    const url = SDK.buildSiteRequestUrl('https://web.example.com/vault', request)
    expect(new URL(url).pathname).toBe('/vault/site')
    expect(SDK.parseSiteRequest(url)).toEqual(request)
    expect(() => SDK.buildSiteRequestUrl('https://web.example.com/vault/', {...request, siteUrl: ''})).toThrow()
  })

  test('ignores URLs without a site request', () => {
    expect(SDK.parseSiteRequest('https://web.example.com/vault/site')).toBeNull()
  })

  test.each([
    ['a missing redirect', {[SDK.PARAM_REDIRECT_URI]: null}, 'Missing required parameter: redirect_uri'],
    ['a missing state', {[SDK.PARAM_STATE]: null}, 'Missing required parameter: state'],
    ['a missing site', {[SDK.PARAM_SITE_URL]: null}, 'Missing required parameter: site_url'],
    ['an invalid account', {[SDK.PARAM_ACCOUNT]: 'not-a-principal'}, 'Invalid account'],
    ['a site without http(s)', {[SDK.PARAM_SITE_URL]: 'ftp://example.com'}, 'must start with https://'],
    ['a site with credentials', {[SDK.PARAM_SITE_URL]: 'https://a:b@example.com'}, 'without a username'],
    ['a javascript redirect', {[SDK.PARAM_REDIRECT_URI]: 'javascript:alert(1)'}, 'Invalid redirect_uri'],
    ['a short state', {[SDK.PARAM_STATE]: 'abc'}, 'Invalid state'],
  ])('rejects a request with %s', (_name, changes, message) => {
    const url = new URL(SDK.buildSiteRequestUrl('https://web.example.com/vault', request))
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) url.searchParams.delete(key)
      else url.searchParams.set(key, value)
    }
    expect(() => SDK.parseSiteRequest(url)).toThrow(message)
  })

  test('refuses to build a request for an invalid site', () => {
    expect(() =>
      SDK.buildSiteRequestUrl('https://web.example.com/vault', {...request, siteUrl: 'example.com'}),
    ).toThrow('not a complete URL')
  })

  test('round-trips the signed Profile through the callback and verifies it', async () => {
    const profile = await blobs.updateProfile(account, undefined, {name: 'Alice', siteUrl: request.siteUrl}, 1)
    const callback = SDK.parseSiteCallback(SDK.buildSiteCallbackUrl(request, profile))
    expect(callback?.state).toBe(request.state)
    expect(callback?.profile?.cid.toString()).toBe(profile.cid.toString())
    expect(callback?.profile?.data).toEqual(profile.data)
    expect(() => SDK.verifySiteProfile(callback!.profile!.decoded, accountUid, request.siteUrl)).not.toThrow()
  })

  test('returns the error of a declined request', () => {
    expect(SDK.parseSiteCallback(SDK.buildSiteErrorUrl(request))).toEqual({
      state: request.state,
      error: 'access_denied',
    })
    expect(SDK.parseSiteCallback('https://web.example.com/hm/site/callback')).toBeNull()
  })

  test('rejects a callback whose blob does not match its CID', async () => {
    const profile = await blobs.updateProfile(account, undefined, {name: 'Alice', siteUrl: request.siteUrl}, 1)
    const other = await blobs.updateProfile(account, undefined, {name: 'Mallory', siteUrl: request.siteUrl}, 1)
    const url = new URL(SDK.buildSiteCallbackUrl(request, profile))
    url.searchParams.set(SDK.PARAM_CID, other.cid.toString())
    expect(() => SDK.parseSiteCallback(url)).toThrow('CID mismatch')
    url.searchParams.delete(SDK.PARAM_CID)
    expect(() => SDK.parseSiteCallback(url)).toThrow('Missing required parameter: cid')
  })

  test('refuses a Profile from another signer, for another site, or with a forged signature', async () => {
    const mallory = blobs.generateNobleKeyPair()
    const otherSigner = await blobs.updateProfile(mallory, undefined, {name: 'Alice', siteUrl: request.siteUrl}, 1)
    expect(() => SDK.verifySiteProfile(otherSigner.decoded, accountUid, request.siteUrl)).toThrow(
      'not signed by this account',
    )
    const otherSite = await blobs.updateProfile(account, undefined, {name: 'Alice', siteUrl: 'https://evil.com'}, 1)
    expect(() => SDK.verifySiteProfile(otherSite.decoded, accountUid, request.siteUrl)).toThrow('different site')
    const forged = {...otherSite.decoded, siteUrl: request.siteUrl}
    expect(() => SDK.verifySiteProfile(forged, accountUid, request.siteUrl)).toThrow('invalid signature')
    const capability = await blobs.createCapability(account, mallory.principal, 'AGENT', 1)
    expect(() =>
      SDK.verifySiteProfile(capability.decoded as unknown as blobs.Profile, accountUid, request.siteUrl),
    ).toThrow('not a Profile')
  })

  test('a Profile without a site cannot confirm the request', async () => {
    const without = await blobs.updateProfile(account, undefined, {name: 'Alice'}, 1)
    expect(() => SDK.verifySiteProfile(without.decoded, accountUid, request.siteUrl)).toThrow('different site')
  })
})
