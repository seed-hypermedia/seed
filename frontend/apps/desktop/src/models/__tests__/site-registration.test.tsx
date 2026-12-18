import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import * as blobs from '@seed-hypermedia/client/blobs'
import {areaOfBlobs} from '@seed-hypermedia/client/areas'
import {ipldToDagJson} from '@seed-hypermedia/client/dag-json'
import {CID} from 'multiformats'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {useSiteRegistration} from '../site'

const mocks = vi.hoisted(() => ({
  config: vi.fn(),
  register: vi.fn(),
  info: vi.fn(),
  peerInfo: vi.fn(),
  connect: vi.fn(),
  push: vi.fn(),
  publish: vi.fn(),
  request: vi.fn(),
  reportError: vi.fn(),
}))
vi.mock('@/trpc', () => ({
  client: {sites: {getConfig: {mutate: mocks.config}, registerSite: {mutate: mocks.register}}},
}))
vi.mock('@/grpc-client', () => ({
  grpcClient: {
    daemon: {getInfo: mocks.info},
    networking: {getPeerInfo: mocks.peerInfo, connect: mocks.connect},
    resources: {pushResourcesToPeer: mocks.push},
  },
}))
const owner = blobs.generateNobleKeyPair()
const uid = blobs.principalToString(owner.principal)
vi.mock('@/desktop-universal-client', () => ({
  desktopUniversalClient: {getSigner: () => owner, request: mocks.request, publish: mocks.publish},
}))
vi.mock('@/errors', () => ({reportError: mocks.reportError}))
vi.mock('@shm/shared/models/entity', () => ({
  useResource: () => ({data: {type: 'document', document: {version: 'published-version', metadata: {name: 'Space'}}}}),
}))
vi.mock('@shm/shared/models/query-client', () => ({invalidateQueries: vi.fn()}))

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true})

describe('site registration peer connections', () => {
  let root: Root
  let container: HTMLDivElement
  let queryClient: QueryClient
  let registration: ReturnType<typeof useSiteRegistration>
  const input = {url: 'http://new.localhost:3000/hm/register?secret=registration-secret'}
  const siteAddrs = ['/ip4/127.0.0.1/tcp/55000/p2p/site-peer']

  function Probe() {
    registration = useSiteRegistration(uid)
    return null
  }

  beforeEach(async () => {
    vi.resetAllMocks()
    const previous = await blobs.createProfile(owner, {name: 'Owner', private: true}, 1000)
    mocks.request.mockImplementation(async (key) => {
      if (key === 'StrictAccount') return {type: 'account', id: {uid}, profileVersion: previous.cid.toString()}
      if (key === 'GetCID') return {value: ipldToDagJson(previous.decoded)}
      throw new Error(`Unexpected request ${key}`)
    })
    mocks.config.mockResolvedValue({peerId: 'site-peer', addrs: siteAddrs})
    mocks.info.mockResolvedValue({peerId: 'desktop-peer'})
    mocks.peerInfo.mockResolvedValue({addrs: ['/ip4/127.0.0.1/tcp/55000']})
    mocks.register.mockResolvedValue({message: 'Success'})
    mocks.connect.mockResolvedValue({})
    mocks.publish.mockResolvedValue(undefined)
    mocks.push.mockImplementation(async function* () {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    queryClient = new QueryClient({defaultOptions: {mutations: {retry: false}}})
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      ),
    )
  })

  afterEach(() => {
    act(() => root.unmount())
    queryClient.clear()
    container.remove()
    vi.restoreAllMocks()
  })

  it('registers and publishes the URL without dialing or pushing to the same daemon', async () => {
    mocks.config.mockResolvedValue({peerId: 'desktop-peer', addrs: siteAddrs})
    await act(async () => {
      expect(await registration.mutateAsync(input)).toBe('http://new.localhost:3000')
    })
    expect(mocks.register).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          registrationSecret: 'registration-secret',
          peerId: 'desktop-peer',
          accountUid: uid,
        }),
      }),
    )
    expect(mocks.connect).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
    // The space's Profile names the site, signed by the space's own key; the home document is untouched.
    expect(mocks.publish).toHaveBeenCalledTimes(1)
    const batch = mocks.publish.mock.calls[0]![0].blobs
    expect(batch).toHaveLength(1)
    expect(areaOfBlobs(batch)).toEqual({space: uid, area: 'public'})
    const profile = blobs.decodeBlob<blobs.Profile>(batch[0].data, CID.parse(batch[0].cid)).decoded
    expect(profile).toMatchObject({type: 'Profile', name: 'Owner', private: true, siteUrl: 'http://new.localhost:3000'})
    expect(blobs.verify(profile)).toBe(true)
    expect(mocks.reportError).not.toHaveBeenCalled()
  })

  it('still connects and pushes to a different daemon on localhost, after the Profile names the site', async () => {
    await act(async () => {
      await registration.mutateAsync(input)
    })
    expect(mocks.connect).toHaveBeenCalledWith({addrs: siteAddrs})
    expect(mocks.push).toHaveBeenCalledWith({addrs: siteAddrs, resources: [`hm://${uid}`], recursive: true})
    expect(mocks.publish).toHaveBeenCalledTimes(1)
    // Only the space's server gets the areas that aren't open, so the Profile must name it first.
    expect(mocks.publish.mock.invocationCallOrder[0]).toBeLessThan(mocks.push.mock.invocationCallOrder[0]!)
  })

  it('repairs an existing registration and reports a failed push so it can be retried', async () => {
    mocks.config.mockResolvedValue({peerId: 'site-peer', addrs: siteAddrs, registeredAccountUid: uid})
    mocks.push.mockImplementationOnce(async function* () {
      throw new Error('sync failed')
    })
    await act(async () => {
      await expect(registration.mutateAsync(input)).rejects.toThrow('sync failed')
      expect(await registration.mutateAsync(input)).toBe('http://new.localhost:3000')
    })
    expect(mocks.register).not.toHaveBeenCalled()
    expect(mocks.publish).toHaveBeenCalled()
    expect(mocks.push).toHaveBeenCalledTimes(2)
  })

  it('preserves failures from connecting to another daemon', async () => {
    mocks.connect.mockRejectedValue(new Error('connection refused'))
    await act(async () => {
      await expect(registration.mutateAsync(input)).rejects.toThrow('connection refused')
    })
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('does not assume a site with a missing peer ID is local', async () => {
    mocks.config.mockResolvedValue({addrs: siteAddrs})
    await act(async () => {
      await registration.mutateAsync(input)
    })
    expect(mocks.connect).toHaveBeenCalledTimes(1)
    expect(mocks.push).toHaveBeenCalledTimes(1)
  })

  it('preserves a registration error even when both peers match', async () => {
    mocks.config.mockResolvedValue({peerId: 'desktop-peer', addrs: siteAddrs})
    mocks.register.mockRejectedValue(new Error('Invalid registration secret'))
    await act(async () => {
      await expect(registration.mutateAsync(input)).rejects.toThrow('Invalid registration secret')
    })
    expect(mocks.publish).not.toHaveBeenCalled()
  })
})
