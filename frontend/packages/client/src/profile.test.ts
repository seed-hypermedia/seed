import {describe, expect, test, vi} from 'vitest'
import * as blobs from './blobs'
import {ipldToDagJson} from './dag-json'
import {loadProfile, publishSiteUrl, validateSiteUrl} from './profile'

test.each(['?secret=setup', '#fragment', '?', '#'])('rejects a site address ending in %s', (suffix) => {
  expect(() => validateSiteUrl(`https://space.example/${suffix}`)).toThrow('without a query or fragment')
})

/** Signs the account's current Profile with an extra field this client does not know. */
async function currentProfile(kp: blobs.NobleKeyPair) {
  return blobs.encode(
    await blobs.sign(kp, {
      type: 'Profile',
      signer: kp.principal,
      sig: new Uint8Array(blobs.ED25519_SIGNATURE_SIZE),
      ts: 1000,
      name: 'Alice',
      avatar: 'ipfs://bafyavatar',
      description: 'Writes things',
      siteUrl: 'https://alice.example',
      futureField: {nested: new Uint8Array([1, 2, 3])},
    } as blobs.Profile),
  )
}

/** A client that serves one account and its Profile blob the way the daemon does, as dag-json. */
function fakeClient(accountUid: string, profile?: blobs.Encoded<blobs.Profile>, servedUid = accountUid) {
  return {
    request: (async (key: string, input: unknown) => {
      if (key === 'StrictAccount') {
        expect(input).toBe(accountUid)
        return {
          type: 'account',
          id: {uid: servedUid},
          metadata: null,
          ...(profile ? {profileVersion: profile.cid.toString()} : {}),
        }
      }
      if (key === 'GetCID') {
        expect(input).toEqual({cid: profile!.cid.toString()})
        return {value: JSON.parse(JSON.stringify(ipldToDagJson(profile!.decoded)))}
      }
      throw new Error(`unexpected request ${key}`)
    }) as any,
  }
}

test('does not replace a Profile with home metadata when the account lookup fails', async () => {
  const client = {request: vi.fn().mockRejectedValue(new Error('offline')), publish: vi.fn()}
  const owner = blobs.generateNobleKeyPair()
  const uid = blobs.principalToString(owner.principal)
  const homeName = vi.fn(async () => 'Legacy home')
  await expect(publishSiteUrl(client, owner, uid, 'https://new.example', homeName)).rejects.toThrow('offline')
  expect(client.request).toHaveBeenCalledExactlyOnceWith('StrictAccount', uid)
  expect(homeName).not.toHaveBeenCalled()
  expect(client.publish).not.toHaveBeenCalled()
})

describe('updateProfile', () => {
  test.each([900, 1000])('signs a newer Profile when the local clock reads %i', async (ts) => {
    const kp = blobs.generateNobleKeyPair()
    const previous = await currentProfile(kp)
    const updated = await blobs.updateProfile(kp, previous.decoded, {siteUrl: 'https://new.example'}, ts)
    const signed = blobs.decodeBlob<blobs.Profile>(updated.data, updated.cid).decoded
    expect(signed.ts).toBe(1001)
    expect(signed.siteUrl).toBe('https://new.example')
    expect(blobs.verify(signed)).toBe(true)
  })

  test('omits an empty site address from the signed blob', async () => {
    const kp = blobs.generateNobleKeyPair()
    const profile = await blobs.updateProfile(kp, undefined, {name: 'Alice', siteUrl: ''}, 1000)
    expect(blobs.decodeBlob(profile.data, profile.cid).decoded).not.toHaveProperty('siteUrl')
  })

  test('keeps every field the change leaves alone, including unknown ones', async () => {
    const kp = blobs.generateNobleKeyPair()
    const previous = await currentProfile(kp)

    const updated = await blobs.updateProfile(kp, previous.decoded, {private: true}, 2000)

    expect(updated.decoded).toMatchObject({
      type: 'Profile',
      ts: 2000,
      name: 'Alice',
      avatar: 'ipfs://bafyavatar',
      description: 'Writes things',
      siteUrl: 'https://alice.example',
      private: true,
      futureField: {nested: new Uint8Array([1, 2, 3])},
    })
    expect(blobs.verify(updated.decoded)).toBe(true)
  })

  test('replaces changed fields and removes null ones', async () => {
    const kp = blobs.generateNobleKeyPair()
    const previous = await currentProfile(kp)

    const updated = await blobs.updateProfile(kp, previous.decoded, {name: 'Bob', description: null}, 2000)

    expect(updated.decoded.name).toBe('Bob')
    expect(updated.decoded).not.toHaveProperty('description')
    expect(updated.decoded.avatar).toBe('ipfs://bafyavatar')
  })

  test('needs a name when there is no previous profile', async () => {
    const kp = blobs.generateNobleKeyPair()
    await expect(blobs.updateProfile(kp, undefined, {private: true}, 2000)).rejects.toThrow('needs a name')
    const created = await blobs.updateProfile(kp, undefined, {name: 'New', private: true}, 2000)
    expect(created.decoded).toMatchObject({name: 'New', private: true})
  })
})

describe('loadProfile', () => {
  test('loads the newest Profile with all its fields', async () => {
    const kp = blobs.generateNobleKeyPair()
    const previous = await currentProfile(kp)
    const uid = 'z6MkAlice'

    const loaded = await loadProfile(fakeClient(uid, previous), uid)

    expect(loaded).toEqual(previous.decoded)
    // Signed again unchanged, it encodes to the same bytes: nothing was lost on the way.
    expect(blobs.encode(loaded!).cid.toString()).toBe(previous.cid.toString())
  })

  test('is undefined without a Profile, or for an alias of another account', async () => {
    const kp = blobs.generateNobleKeyPair()
    expect(await loadProfile(fakeClient('z6MkAlice'), 'z6MkAlice')).toBeUndefined()
    expect(
      await loadProfile(fakeClient('z6MkAlice', await currentProfile(kp), 'z6MkOther'), 'z6MkAlice'),
    ).toBeUndefined()
  })
})
