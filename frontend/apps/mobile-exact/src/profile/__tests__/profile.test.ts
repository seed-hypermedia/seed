import {afterEach, describe, expect, test} from 'bun:test'
import {createProfilePublishBlobs, keyPairFromMnemonic, signerFromKeyPair, verifyBlob} from '../../crypto/index'
import {decode} from '../../crypto/cbor'
import {saveKey, type SecretStore} from '../../identity/index'
import {loadProfile, previousProfile, publishProfile} from '../load'

const SERVER = 'https://dev.hyper.media'
const pair = keyPairFromMnemonic('legal winner thank year wave sausage worth useful legal winner thank yellow')
const account = pair.accountId
const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

function store(): SecretStore {
  const values = new Map<string, string>()
  const result = {
    get: (key: string) => values.get(key) ?? null,
    set: (key: string, value: string) => {
      values.set(key, value)
    },
    forget: (key: string) => {
      values.delete(key)
    },
  }
  saveKey(result, pair, 'Local key name', 1700000000000)
  return result
}

// Mock only the HTTP boundary. Signatures, DAG-CBOR and key storage use the actual implementations.
function mockApi(handler: (path: string, init?: RequestInit) => unknown) {
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(String(url))
    expect(parsed.origin).toBe(SERVER)
    const result = handler(parsed.pathname, init)
    return result instanceof Response ? result : Response.json({json: result})
  }) as typeof fetch
}

describe('profile history', () => {
  const document = {genesis: 'g', version: 'b.c', generationInfo: {generation: '17'}}
  const history = {
    latestVersion: 'b.c',
    changes: [
      {id: 'b', deps: ['a']},
      {id: 'c', deps: ['g']},
      {id: 'a', deps: ['g']},
      {id: 'g', deps: []},
    ],
  }
  test('uses all heads, maximum DAG depth, and the existing generation', () => {
    expect(previousProfile(document, history)).toEqual({genesis: 'g', version: 'b.c', depth: 2, generation: 17})
  })
  test('handles a long newest-first history without recursion', () => {
    const changes = Array.from({length: 4000}, (_, i) => ({id: String(i), deps: i ? [String(i - 1)] : []})).reverse()
    expect(
      previousProfile(
        {genesis: '0', version: '3999', generationInfo: {generation: '1'}},
        {
          latestVersion: '3999',
          changes,
        },
      ).depth,
    ).toBe(3999)
  })
  test('refuses concurrent generation/version changes and missing/cyclic dependencies', () => {
    expect(() => previousProfile({...document, version: 'old'}, history)).toThrow('changed while loading')
    expect(() => previousProfile({...document, generationInfo: {}}, history)).toThrow()
    expect(() => previousProfile(document, {...history, changes: history.changes.slice(0, -1)})).toThrow('genesis')
    expect(() =>
      previousProfile(document, {
        ...history,
        changes: [
          {id: 'g', deps: []},
          {id: 'b', deps: ['c']},
          {id: 'c', deps: ['b']},
        ],
      }),
    ).toThrow('incomplete')
    expect(() => previousProfile({...document, version: 'missing'}, {...history, latestVersion: 'missing'})).toThrow(
      'heads',
    )
  })
})

test('Account prefills server metadata; only an explicit missing account uses the local name', async () => {
  mockApi(() => ({
    type: 'account',
    id: {version: 'head'},
    metadata: {name: 'Public name', summary: 'Public summary', icon: 'ipfs://icon'},
  }))
  expect(await loadProfile(store(), SERVER, account)).toEqual({
    account,
    server: SERVER,
    name: 'Public name',
    summary: 'Public summary',
    version: 'head',
    fresh: false,
    error: '',
  })
  mockApi(() => ({type: 'account-not-found'}))
  expect((await loadProfile(store(), SERVER, account)).name).toBe('Local key name')
  mockApi(() => new Response('offline', {status: 503}))
  const failed = await loadProfile(store(), SERVER, account)
  expect(failed.fresh).toBe(false)
  expect(failed.error).not.toBe('')
})

test('empty name and missing private key refuse before any request', async () => {
  mockApi(() => {
    throw new Error('must not fetch')
  })
  expect((await publishProfile(store(), SERVER, account, '  ', '', 1)).error).toBe('Enter a display name.')
  expect((await publishProfile(store(), SERVER, 'missing', 'Name', '', 1)).error).toContain('no longer')
})

for (const existing of [false, true]) {
  test(`publishes signed ${
    existing ? 'existing Change/Ref' : 'fresh genesis/Change/Ref'
  } and confirms Account`, async () => {
    const initial = await createProfilePublishBlobs(
      {account, metadata: {name: 'Old', icon: 'ipfs://untouched'}, timestampMs: 1700000000000},
      signerFromKeyPair(pair),
    )
    const genesis = initial.genesis.toString()
    const version = initial.changeCid.toString()
    const requests: string[] = []
    let blobs: {data: Uint8Array; cid?: string}[] = []
    mockApi((path, init) => {
      requests.push(path)
      if (path === '/api/Resource')
        return existing
          ? {type: 'document', document: {account, path: '', genesis, version, generationInfo: {generation: '42'}}}
          : {type: 'not-found'}
      if (path === '/api/ListChanges')
        return {
          latestVersion: version,
          changes: [
            {id: version, deps: [genesis]},
            {id: genesis, deps: []},
          ],
        }
      if (path === '/api/PublishBlobs') {
        expect(init?.method).toBe('POST')
        expect((init?.headers as Record<string, string>)['Content-Type']).toBe('application/cbor')
        blobs = decode<{blobs: typeof blobs}>(init!.body as Uint8Array).blobs
        return {}
      }
      if (path === '/api/Account') return {type: 'account', metadata: {name: 'New name', summary: 'New summary'}}
      throw new Error(path)
    })
    expect(await publishProfile(store(), SERVER, account, ' New name ', ' New summary ', 1700000000123)).toEqual({
      ok: true,
      error: '',
      account,
      server: SERVER,
    })
    expect(blobs.length).toBe(existing ? 2 : 3)
    expect(blobs.every((blob) => verifyBlob(blob.data))).toBe(true)
    const change = decode<any>(blobs.at(-2)!.data)
    const ref = decode<any>(blobs.at(-1)!.data)
    expect(change.depth).toBe(existing ? 2 : 1)
    expect(change.ts).toBe(1700000000123)
    expect(change.deps.map(String)).toEqual([existing ? version : genesis])
    expect(change.body.ops).toEqual([
      {type: 'SetAttributes', attrs: [{key: ['name'], value: 'New name'}]},
      {type: 'SetAttributes', attrs: [{key: ['summary'], value: 'New summary'}]},
    ])
    expect(ref.generation).toBe(existing ? 42 : 1)
    expect(ref.heads.map(String)).toEqual([blobs.at(-2)!.cid])
    expect(blobs.at(-1)!.cid).toBeUndefined()
    expect(requests.at(-1)).toBe('/api/Account')
  })
}

test('network failure and redirects never bootstrap a new home', async () => {
  for (const result of [
    new Response('unavailable', {status: 503}),
    {type: 'redirect'},
    {type: 'document', document: {account: 'someone-else', path: ''}},
  ]) {
    const requests: string[] = []
    mockApi((path) => {
      requests.push(path)
      return result
    })
    expect((await publishProfile(store(), SERVER, account, 'Name', '', 1)).ok).toBe(false)
    expect(requests).toEqual(['/api/Resource'])
  }
})

test('a successful upload without the new Account metadata is not reported as confirmed', async () => {
  mockApi((path) =>
    path === '/api/Resource'
      ? {type: 'not-found'}
      : path === '/api/Account'
        ? {type: 'account', metadata: {name: 'Old'}}
        : {},
  )
  const reply = await publishProfile(store(), SERVER, account, 'New', '', 1700000000000)
  expect(reply.ok).toBe(false)
  expect(reply.error).toContain('not confirmed')
})

test('the server can refuse a publish, and clearing a summary sends an empty metadata value', async () => {
  mockApi((path, init) => {
    if (path === '/api/Resource') return {type: 'not-found'}
    if (path === '/api/PublishBlobs') {
      const {blobs} = decode<any>(init!.body as Uint8Array)
      const change = decode<any>(blobs[1].data)
      expect(change.body.ops[1].attrs[0]).toEqual({key: ['summary'], value: ''})
      return new Response('refused', {status: 403})
    }
    throw new Error('Account must not be read after a refused write')
  })
  expect((await publishProfile(store(), SERVER, account, 'New', '  ', 1700000000000)).error).toContain('(403)')
})
