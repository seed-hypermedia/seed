import {afterEach, describe, expect, it, vi} from 'vitest'
import {createSeedClient} from './client'
import {SeedClientError} from './errors'
import {unpackHmId} from './hm-types'

const ok = (body: unknown) =>
  new Response(JSON.stringify(body), {status: 200, headers: {'content-type': 'application/json'}})
const refused = (status: number, headers?: Record<string, string>) =>
  new Response('Too Many Requests', {status, statusText: 'Too Many Requests', headers})

/** A fake fetch that answers with `responses` in order and records each call. */
function fakeFetch(...responses: Response[]) {
  const calls: {url: string; init: RequestInit}[] = []
  const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({url: String(url), init: init ?? {}})
    const next = responses.shift()
    if (!next) throw new Error('fake fetch: no response left')
    return next
  }) as unknown as typeof globalThis.fetch
  return {fetch, calls}
}

const fast = {baseDelayMs: 1, maxDelayMs: 2}
const query = {targetId: unpackHmId('hm://z6MkpVa5nMUR5ZaUEyV1SE48KTNbwTuHRd83RwLgMKc4nGU3')!}
const capabilities = {capabilities: []}

describe('SeedClient retries refused requests', () => {
  afterEach(() => vi.useRealTimers())

  it('retries a GET query answered 429 and returns the later success', async () => {
    const {fetch, calls} = fakeFetch(refused(429), ok(capabilities))
    const client = createSeedClient('https://hm.example', {fetch, retry: fast})
    const out = await client.request('ListCapabilities', query)
    expect(out).toEqual(capabilities)
    expect(calls.map((c) => c.init.method)).toEqual(['GET', 'GET'])
    expect(calls[0]!.url).toBe(calls[1]!.url)
  })

  it('retries a 503 the same way', async () => {
    const {fetch, calls} = fakeFetch(refused(503), refused(503), ok(capabilities))
    const client = createSeedClient('https://hm.example', {fetch, retry: fast})
    await expect(client.request('ListCapabilities', query)).resolves.toEqual(capabilities)
    expect(calls).toHaveLength(3)
  })

  it('gives up after the retry limit and reports the last 429', async () => {
    const {fetch, calls} = fakeFetch(refused(429), refused(429), refused(429))
    const client = createSeedClient('https://hm.example', {fetch, retry: {...fast, retries: 2}})
    const err = await client.request('ListCapabilities', query).catch((e) => e)
    expect(err).toBeInstanceOf(SeedClientError)
    expect(err.status).toBe(429)
    expect(calls).toHaveLength(3)
  })

  it('waits for the Retry-After the server asks for', async () => {
    vi.useFakeTimers()
    const {fetch, calls} = fakeFetch(refused(429, {'Retry-After': '2'}), ok(capabilities))
    const client = createSeedClient('https://hm.example', {fetch})
    const pending = client.request('ListCapabilities', query)
    await vi.advanceTimersByTimeAsync(1_900)
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(200)
    await expect(pending).resolves.toEqual(capabilities)
    expect(calls).toHaveLength(2)
  })

  it('does not wait for a Retry-After beyond its bound', async () => {
    const {fetch, calls} = fakeFetch(refused(429, {'Retry-After': '600'}))
    const client = createSeedClient('https://hm.example', {fetch})
    await expect(client.request('ListCapabilities', query)).rejects.toMatchObject({status: 429})
    expect(calls).toHaveLength(1)
  })

  it('stops waiting when the caller aborts', async () => {
    vi.useFakeTimers()
    const {fetch, calls} = fakeFetch(refused(429, {'Retry-After': '5'}), ok(capabilities))
    const client = createSeedClient('https://hm.example', {fetch})
    const controller = new AbortController()
    const pending = client.request('ListCapabilities', query, {signal: controller.signal})
    const settled = expect(pending).rejects.toBeDefined()
    await vi.advanceTimersByTimeAsync(100)
    controller.abort()
    await settled
    expect(calls).toHaveLength(1)
  })

  it('retries PublishBlobs, whose content-addressed blobs are safe to store twice', async () => {
    const {fetch, calls} = fakeFetch(refused(429), ok({json: {cids: ['bafyA']}}))
    const client = createSeedClient('https://hm.example', {fetch, retry: fast})
    const out = await client.publish({blobs: [{cid: 'bafyA', data: new Uint8Array([1, 2, 3])}]})
    expect(out.cids).toEqual(['bafyA'])
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ['POST', 'https://hm.example/api/PublishBlobs'],
      ['POST', 'https://hm.example/api/PublishBlobs'],
    ])
  })

  it('retries putBlob, which the daemon checks against the CID', async () => {
    const {fetch, calls} = fakeFetch(refused(503), new Response('', {status: 200}))
    const client = createSeedClient('https://hm.example', {fetch, retry: fast})
    await client.putBlob({cid: 'bafyA', data: new Uint8Array([1])}, {space: 'z6MkSpace', area: 'public'})
    expect(calls).toHaveLength(2)
  })

  it('does not retry other failures', async () => {
    const {fetch, calls} = fakeFetch(new Response('boom', {status: 500}))
    const client = createSeedClient('https://hm.example', {fetch, retry: fast})
    await expect(client.request('ListCapabilities', query)).rejects.toMatchObject({status: 500})
    expect(calls).toHaveLength(1)
  })

  it('does not retry when retries are turned off', async () => {
    const {fetch, calls} = fakeFetch(refused(429))
    const client = createSeedClient('https://hm.example', {fetch, retry: false})
    await expect(client.request('ListCapabilities', query)).rejects.toMatchObject({status: 429})
    expect(calls).toHaveLength(1)
  })
})
