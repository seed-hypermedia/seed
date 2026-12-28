import * as blobs from '@seed-hypermedia/client/blobs'
import {ipldToDagJson} from '@seed-hypermedia/client/dag-json'
import {hmId} from '@shm/shared'
import {CID} from 'multiformats'
import {beforeEach, describe, expect, it, vi} from 'vitest'
const state = vi.hoisted(() => ({fetch: vi.fn(), publish: vi.fn(), invalidate: vi.fn()}))
vi.mock('@/desktop-universal-client', () => ({
  desktopUniversalClient: {request: state.fetch, getSigner: () => owner, publish: state.publish},
}))
vi.mock('@/grpc-client', () => ({grpcClient: {}}))
vi.mock('@/trpc', () => ({client: {}}))
vi.mock('@/errors', () => ({reportError: vi.fn()}))
vi.mock('@shm/shared/models/query-client', () => ({invalidateQueries: state.invalidate}))
import {updateMovedSitePublication} from '../site'

const owner = blobs.generateNobleKeyPair()
const id = hmId(blobs.principalToString(owner.principal))
const oldUrl = 'http://old.localhost:3000'
const newUrl = 'http://new.localhost:3000'
describe('publication metadata after a hosting move', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })
  it("names the returned URL in the space's Profile", async () => {
    const profile = await blobs.createProfile(owner, {name: 'Space', siteUrl: oldUrl}, 1000)
    state.fetch.mockImplementation(async (key) =>
      key === 'StrictAccount'
        ? {type: 'account', id, metadata: {siteUrl: oldUrl}, profileVersion: profile.cid.toString()}
        : {value: ipldToDagJson(profile.decoded)},
    )
    await updateMovedSitePublication(id, oldUrl, newUrl)
    expect(state.fetch.mock.calls).toEqual([
      ['StrictAccount', id.uid],
      ['GetCID', {cid: profile.cid.toString()}],
    ])
    const published = state.publish.mock.calls[0]![0].blobs[0]
    expect(blobs.decodeBlob(published.data, CID.parse(published.cid)).decoded).toMatchObject({
      siteUrl: newUrl,
      name: 'Space',
    })
    expect(state.invalidate).toHaveBeenCalledTimes(3)
  })
  it.each(['https://custom.example.com', 'https://newer-choice.example.com', ''])(
    'preserves a different publication URL: %s',
    async (siteUrl) => {
      state.fetch.mockResolvedValue({type: 'account', id, metadata: {siteUrl}})
      await updateMovedSitePublication(id, oldUrl, newUrl)
      expect(state.publish).not.toHaveBeenCalled()
    },
  )
  it('fails recoverably if the publication cannot be loaded', async () => {
    state.fetch.mockResolvedValue({type: 'account-not-found'})
    await expect(updateMovedSitePublication(id, oldUrl, newUrl)).rejects.toThrow('Unable to load')
    expect(state.publish).not.toHaveBeenCalled()
  })
})
