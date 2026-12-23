import {sha256} from '@noble/hashes/sha2.js'
import {describe, expect, it, vi} from 'vitest'
import {areaOfBlobs, claimArea} from './areas'
import * as base64 from './base64'
import {NobleKeyPair, principalToString, verify} from './blobs'
import * as cbor from './cbor'
import {findSeedIndexerCollision} from './dag-json'
import {encrypt} from './encryption'
import {
  createInviteGrant,
  decodeInviteStatement,
  InviteError,
  inviteId,
  lookupInvite,
  openInvite,
  parseInviteLink,
  redeemInvite,
} from './invite'

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
const unhex = (s: string) => new Uint8Array(s.match(/../g)!.map((b) => parseInt(b, 16)))
const filled = (byte: number, size: number) => new Uint8Array(size).fill(byte)

// The invite link test vector. backend/blob/invite_vectors_test.go holds the
// same inputs and expects the same outputs, so a browser and a daemon make
// the same bytes from the same keys, and each takes what the other makes.
// Change one file and the other must follow.
//
// Inputs: every key is an Ed25519 seed of 32 equal bytes.
const space = new NobleKeyPair(filled(0x01, 32))
const invite = new NobleKeyPair(filled(0x02, 32))
const delegate = new NobleKeyPair(filled(0x03, 32))
const session = new NobleKeyPair(filled(0x04, 32))
const LINK_KEY = filled(0x05, 32)
const NONCE = filled(0x06, 24)
const TIME_MILLIS = 1_700_000_000_000

// Outputs.
const VECTOR = {
  inviteId: 'R06I9ejidPYSO3N-rX-h7Q',
  statementHex:
    'a464726f6c65665752495445526573706163655822ed018a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c68737061636553696758407aa354ded2690b829359eaed0ef9a35e87b4fe8f6f8e56b361f783854f44d753bb63cde89247c173ac9f99e99764753a92e0985c6f3da0082b00462519a5360069696e766974654b65795822ed018139770ea87d175f56a35466c34c7ecccb8d8a91b4ee37a25df60f5b8fc9b394',
  sealedKeyHex:
    '060606060606060606060606060606060606060606060606c2536030335ee167062227478f5047419d2fda4844ca4af07dd8b13f75a2e0aed5dfb8887dabc40cd2ba44e5a564a5a0',
  grantSha256: 'c991160c8769eb6f85c0d18f61999c6af5b8a5f12a05a4783f8d01e4c8f0ce1d',
  sessionGrantSha256: 'cb25f1538fde02a43fac6071129f6ea69f1c01e28ab34a6fc6349bfcb4003834',
}

/** The owner's side, which only a daemon does for real. */
async function makeStatement(owner = space, inviteKey = invite.principal) {
  const spaceSig = await owner.sign(
    cbor.encode({type: 'InviteGrant', space: owner.principal, role: 'WRITER', inviteKey}),
  )
  return cbor.encode({space: owner.principal, role: 'WRITER', inviteKey, spaceSig})
}

describe('invite link vector, shared with the daemon', () => {
  it('derives the same invite ID', () => {
    expect(inviteId(invite.principal)).toBe(VECTOR.inviteId)
  })

  it('writes the same statement and reads the daemon’s', async () => {
    expect(hex(await makeStatement())).toBe(VECTOR.statementHex)

    const statement = decodeInviteStatement(unhex(VECTOR.statementHex))
    expect(principalToString(statement.space)).toBe(principalToString(space.principal))
    expect(principalToString(statement.inviteKey)).toBe(principalToString(invite.principal))
  })

  it('seals the invite key the same way and opens the daemon’s', async () => {
    expect(hex(await encrypt(invite.seed, LINK_KEY, NONCE))).toBe(VECTOR.sealedKeyHex)

    const opened = await openInvite(
      {statement: unhex(VECTOR.statementHex), encryptedKey: unhex(VECTOR.sealedKeyHex)},
      LINK_KEY,
    )
    expect(hex(opened.inviteKey.seed)).toBe(hex(invite.seed))
  })

  it('signs the same grant, with the account’s key or a session key', async () => {
    const opened = await openInvite(
      {statement: unhex(VECTOR.statementHex), encryptedKey: unhex(VECTOR.sealedKeyHex)},
      LINK_KEY,
    )

    const grant = await createInviteGrant(delegate, opened, delegate.principal, TIME_MILLIS)
    expect(hex(sha256(grant.data))).toBe(VECTOR.grantSha256)

    const bySession = await createInviteGrant(session, opened, delegate.principal, TIME_MILLIS)
    expect(hex(sha256(bySession.data))).toBe(VECTOR.sessionGrantSha256)
  })
})

describe('createInviteGrant', () => {
  it('makes a signed blob that belongs in the default area of the space', async () => {
    const opened = await openInvite(
      {statement: await makeStatement(), encryptedKey: await encrypt(invite.seed, LINK_KEY)},
      LINK_KEY,
    )
    const grant = await createInviteGrant(session, opened, delegate.principal, TIME_MILLIS)

    expect(grant.decoded.type).toBe('InviteGrant')
    expect(verify(grant.decoded)).toBe(true)
    expect(principalToString(grant.decoded.signer)).toBe(principalToString(session.principal))
    expect(principalToString(grant.decoded.delegate)).toBe(principalToString(delegate.principal))

    const area = {space: principalToString(space.principal), area: 'default'}
    expect(claimArea(grant.data)).toEqual({area, public: false})
    expect(areaOfBlobs([grant])).toEqual(area)
    expect(findSeedIndexerCollision(grant.data)).toBe('InviteGrant')
  })

  it('refuses an invite key that is not the statement’s', async () => {
    const statement = decodeInviteStatement(await makeStatement())

    await expect(
      createInviteGrant(delegate, {statement, inviteKey: session}, delegate.principal, TIME_MILLIS),
    ).rejects.toThrow(InviteError)
  })
})

describe('openInvite', () => {
  it('refuses a statement the space did not sign', async () => {
    // Signed by somebody else in the space's name.
    const forged = cbor.decode(await makeStatement(session))
    forged.space = space.principal
    const encryptedKey = await encrypt(invite.seed, LINK_KEY)

    await expect(openInvite({statement: cbor.encode(forged), encryptedKey}, LINK_KEY)).rejects.toMatchObject({
      reason: 'invalid',
    })
    await expect(openInvite({statement: new Uint8Array([1, 2, 3]), encryptedKey}, LINK_KEY)).rejects.toMatchObject({
      reason: 'invalid',
    })
  })

  it('refuses another link key, and a key that is not the statement’s', async () => {
    const statement = await makeStatement()

    await expect(
      openInvite({statement, encryptedKey: await encrypt(invite.seed, LINK_KEY)}, filled(0x09, 32)),
    ).rejects.toMatchObject({reason: 'invalid'})
    await expect(
      openInvite({statement, encryptedKey: await encrypt(session.seed, LINK_KEY)}, LINK_KEY),
    ).rejects.toMatchObject({reason: 'invalid'})
    await expect(openInvite({statement, encryptedKey: new Uint8Array(10)}, LINK_KEY)).rejects.toMatchObject({
      reason: 'invalid',
    })
  })
})

describe('parseInviteLink', () => {
  const key = base64.encode(LINK_KEY)

  it('reads the site, the ID and the key', () => {
    expect(parseInviteLink(`https://example.com/hm/invite/${VECTOR.inviteId}#${key}`)).toEqual({
      siteUrl: 'https://example.com',
      id: VECTOR.inviteId,
      linkKey: LINK_KEY,
    })
    expect(parseInviteLink(` http://localhost:3000/hm/invite/${VECTOR.inviteId}#${key}\n`).siteUrl).toBe(
      'http://localhost:3000',
    )
  })

  it.each([
    ['no key', `https://example.com/hm/invite/${VECTOR.inviteId}`],
    ['a key cut short', `https://example.com/hm/invite/${VECTOR.inviteId}#${key.slice(0, 20)}`],
    ['a key that is not base64', `https://example.com/hm/invite/${VECTOR.inviteId}#!!!`],
    ['another path', `https://example.com/docs/${VECTOR.inviteId}#${key}`],
    ['a path below', `https://example.com/hm/invite/${VECTOR.inviteId}/x#${key}`],
    ['an ID of the wrong form', `https://example.com/hm/invite/short#${key}`],
    ['a query', `https://example.com/hm/invite/${VECTOR.inviteId}?a=1#${key}`],
    ['credentials', `https://user:pass@example.com/hm/invite/${VECTOR.inviteId}#${key}`],
    ['another scheme', `ftp://example.com/hm/invite/${VECTOR.inviteId}#${key}`],
    ['no URL at all', 'hello'],
  ])('refuses a link with %s', (_name, link) => {
    expect(() => parseInviteLink(link)).toThrow(InviteError)
  })
})

describe('lookupInvite', () => {
  const link = {siteUrl: 'https://example.com', id: VECTOR.inviteId}
  const answer = (status: number, body: unknown) =>
    vi.fn(async () => new Response(JSON.stringify(body), {status})) as unknown as typeof fetch

  it('asks the site with a GET, which uses nothing up', async () => {
    const fetchFn = answer(200, {space: 'z6MkSpace', expireTime: '2027-01-01T00:00:00.000Z'})
    const info = await lookupInvite(link, fetchFn)

    expect(fetchFn).toHaveBeenCalledWith(`https://example.com/hm/api/invites/${VECTOR.inviteId}`, {cache: 'no-store'})
    expect(info).toEqual({space: 'z6MkSpace', expireTime: new Date('2027-01-01T00:00:00Z')})
  })

  it('tells a used or expired link from a site that failed', async () => {
    await expect(lookupInvite(link, answer(404, {error: 'invite not found'}))).rejects.toMatchObject({reason: 'used'})
    await expect(lookupInvite(link, answer(502, {error: 'x'}))).rejects.toMatchObject({reason: 'unavailable'})
    await expect(lookupInvite(link, answer(200, {space: 5}))).rejects.toMatchObject({reason: 'invalid'})
    await expect(lookupInvite(link, answer(200, {space: 'z6MkSpace', expireTime: 'soon'}))).rejects.toMatchObject({
      reason: 'invalid',
    })
    await expect(
      lookupInvite(link, (async () => {
        throw new Error('offline')
      }) as unknown as typeof fetch),
    ).rejects.toMatchObject({reason: 'unavailable'})
  })
})

describe('redeemInvite', () => {
  const link = {siteUrl: 'https://example.com', id: VECTOR.inviteId}
  const answer = (status: number, body: unknown) =>
    vi.fn(async () => new Response(JSON.stringify(body), {status})) as unknown as typeof fetch

  it('posts to the site and decodes what comes back', async () => {
    const fetchFn = answer(200, {statement: 'AQID', encryptedKey: 'BAUG'})
    const redeemed = await redeemInvite(link, fetchFn)

    expect(fetchFn).toHaveBeenCalledWith(`https://example.com/hm/api/invites/${VECTOR.inviteId}/redeem`, {
      method: 'POST',
      cache: 'no-store',
    })
    expect(Array.from(redeemed.statement)).toEqual([1, 2, 3])
    expect(Array.from(redeemed.encryptedKey)).toEqual([4, 5, 6])
  })

  it('tells a used or expired link from a site that failed', async () => {
    await expect(redeemInvite(link, answer(404, {error: 'invite not found'}))).rejects.toMatchObject({reason: 'used'})
    await expect(redeemInvite(link, answer(502, {error: 'x'}))).rejects.toMatchObject({reason: 'unavailable'})
    await expect(redeemInvite(link, answer(200, {statement: 5}))).rejects.toMatchObject({reason: 'invalid'})
    await expect(
      redeemInvite(link, (async () => {
        throw new Error('offline')
      }) as unknown as typeof fetch),
    ).rejects.toMatchObject({reason: 'unavailable'})
  })
})
