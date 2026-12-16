import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const {getDomain} = vi.hoisted(() => ({getDomain: vi.fn()}))

vi.mock('../grpc-client', () => ({
  grpcClient: {daemon: {getDomain}},
}))

import {prefetchSeedSiteLinks, resolveSeedSiteLinkRoute} from '../seed-site-links'

describe('seed-site-links', () => {
  beforeEach(() => {
    getDomain.mockReset()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {})),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('resolves a prefetched Seed site link to a native route without fetching', async () => {
    getDomain.mockResolvedValueOnce({registeredAccountUid: 'z6Mksite', isGateway: false})
    prefetchSeedSiteLinks(['https://pizza.hyper.media/resources/doc?v=bafyv#blk1+'])

    const route = await resolveSeedSiteLinkRoute('https://pizza.hyper.media/resources/doc?v=bafyv#blk1+')
    expect(route).toMatchObject({
      key: 'document',
      id: expect.objectContaining({
        uid: 'z6Mksite',
        path: ['resources', 'doc'],
        version: 'bafyv',
        blockRef: 'blk1',
      }),
    })
    // getDomain called exactly once for the host across prefetch + resolve (+ a second resolve reuses the memo).
    expect(getDomain).toHaveBeenCalledTimes(1)
    expect(getDomain).toHaveBeenCalledWith({domain: 'pizza.hyper.media'})

    const route2 = await resolveSeedSiteLinkRoute('https://pizza.hyper.media/other?v=bafyv2')
    expect(route2).toMatchObject({key: 'document', id: expect.objectContaining({uid: 'z6Mksite'})})
    expect(getDomain).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('returns null for a non-Seed host and re-asks on the next resolve', async () => {
    getDomain.mockRejectedValueOnce(new Error('not found'))
    const route = await resolveSeedSiteLinkRoute('https://example.org/x')
    expect(route).toBeNull()
    expect(getDomain).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()

    // A negative result is not kept, so the next resolve asks again.
    getDomain.mockRejectedValueOnce(new Error('not found'))
    const route2 = await resolveSeedSiteLinkRoute('https://example.org/x')
    expect(route2).toBeNull()
    expect(getDomain).toHaveBeenCalledTimes(2)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('returns null for non-http schemes without calling getDomain', async () => {
    const mailto = await resolveSeedSiteLinkRoute('mailto:foo@bar.com')
    expect(mailto).toBeNull()
    const hm = await resolveSeedSiteLinkRoute('hm://z6Mkuid/resources/doc')
    expect(hm).toBeNull()
    expect(getDomain).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('dedups hosts across a prefetch list with repeats', async () => {
    getDomain.mockResolvedValue({registeredAccountUid: 'z6Mkdedup', isGateway: false})
    prefetchSeedSiteLinks([
      'https://dedup-a.hyper.media/a',
      'https://dedup-a.hyper.media/b',
      'https://dedup-a.hyper.media/c',
      'https://dedup-b.hyper.media/x',
    ])
    expect(getDomain).toHaveBeenCalledTimes(2)
    expect(getDomain).toHaveBeenCalledWith({domain: 'dedup-a.hyper.media'})
    expect(getDomain).toHaveBeenCalledWith({domain: 'dedup-b.hyper.media'})
    expect(fetch).not.toHaveBeenCalled()
  })
})
