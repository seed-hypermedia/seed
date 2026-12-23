import {Code, ConnectError} from '@connectrpc/connect'
import * as cbor from '@ipld/dag-cbor'
import {base58btc} from 'multiformats/bases/base58'
import {beforeEach, describe, expect, it, vi} from 'vitest'

const mocks = vi.hoisted(() => ({
  storeInvite: vi.fn(),
  redeemInvite: vi.fn(),
  getInvite: vi.fn(),
  getConfig: vi.fn(),
}))

vi.mock('@/client.server', () => ({
  grpcClient: {
    daemon: {storeInvite: mocks.storeInvite, redeemInvite: mocks.redeemInvite, getInvite: mocks.getInvite},
  },
}))
vi.mock('@/site-config.server', () => ({getConfig: mocks.getConfig}))

import {action as storeAction, loader as storeLoader} from '../routes/hm.api.invites'
import {action as lookupAction, loader as lookupLoader} from '../routes/hm.api.invites_.$id'
import {action as redeemAction, loader as redeemLoader} from '../routes/hm.api.invites_.$id_.redeem'

const SPACE = new Uint8Array([0xed, 0x01, ...new Array(32).fill(7)])
const SPACE_UID = base58btc.encode(SPACE)
const STATEMENT = cbor.encode({
  space: SPACE,
  role: 'WRITER',
  inviteKey: new Uint8Array([0xed, 0x01, ...new Array(32).fill(9)]),
  spaceSig: new Uint8Array(64).fill(1),
})
const ENCRYPTED_KEY = new Uint8Array(72).fill(3)
const ID = 'AAAAAAAAAAAAAAAAAAAAAA'
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

function store(body: unknown, init: {method?: string; raw?: string} = {}) {
  const method = init.method ?? 'POST'
  return storeAction({
    request: new Request('http://myspace.localhost:3000/hm/api/invites', {
      method,
      headers: {'Content-Type': 'application/json'},
      body: method === 'POST' ? init.raw ?? JSON.stringify(body) : undefined,
    }),
    params: {},
    context: {},
  } as any) as Promise<Response>
}

function redeem(id: string, method = 'POST') {
  return redeemAction({
    request: new Request(`http://myspace.localhost:3000/hm/api/invites/${id}/redeem`, {method}),
    params: {id},
    context: {},
  } as any) as Promise<Response>
}

describe('POST /hm/api/invites', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.getConfig.mockResolvedValue({registeredAccountUid: SPACE_UID})
    mocks.storeInvite.mockResolvedValue({id: ID, expireTime: {toDate: () => new Date('2027-01-01T00:00:00Z')}})
  })

  it('stores an invite of the space this hostname serves', async () => {
    const response = await store({statement: b64(STATEMENT), encryptedKey: b64(ENCRYPTED_KEY), expireSeconds: 3600})

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({id: ID, expireTime: '2027-01-01T00:00:00.000Z'})
    expect(mocks.getConfig).toHaveBeenCalledWith('myspace.localhost')
    expect(mocks.storeInvite).toHaveBeenCalledTimes(1)
    const sent = mocks.storeInvite.mock.calls[0]![0]
    expect(Array.from(sent.statement)).toEqual(Array.from(STATEMENT))
    expect(Array.from(sent.encryptedKey)).toEqual(Array.from(ENCRYPTED_KEY))
    expect(sent.expireSeconds).toBe(3600n)
  })

  it('leaves the lifetime to the daemon when none is given', async () => {
    const response = await store({statement: b64(STATEMENT), encryptedKey: b64(ENCRYPTED_KEY)})

    expect(response.status).toBe(200)
    expect(mocks.storeInvite.mock.calls[0]![0].expireSeconds).toBe(0n)
  })

  it('refuses an invite for a space this hostname does not serve', async () => {
    mocks.getConfig.mockResolvedValue({registeredAccountUid: 'z6MkSomebodyElse'})
    const response = await store({statement: b64(STATEMENT), encryptedKey: b64(ENCRYPTED_KEY)})

    expect(response.status).toBe(403)
    expect(mocks.storeInvite).not.toHaveBeenCalled()
  })

  it('refuses every invite on a hostname with no registered space', async () => {
    for (const config of [null, {}, {availableRegistrationSecret: 'x'}]) {
      mocks.getConfig.mockResolvedValue(config)
      const response = await store({statement: b64(STATEMENT), encryptedKey: b64(ENCRYPTED_KEY)})
      expect(response.status).toBe(403)
    }
    expect(mocks.storeInvite).not.toHaveBeenCalled()
  })

  it.each([
    ['no statement', {encryptedKey: b64(ENCRYPTED_KEY)}],
    ['no encrypted key', {statement: b64(STATEMENT)}],
    ['a statement that is not base64', {statement: 'not base64!', encryptedKey: b64(ENCRYPTED_KEY)}],
    ['a statement that is not CBOR', {statement: b64(new Uint8Array([255, 1, 2])), encryptedKey: b64(ENCRYPTED_KEY)}],
    ['a statement with no space', {statement: b64(cbor.encode({role: 'WRITER'})), encryptedKey: b64(ENCRYPTED_KEY)}],
    ['a negative lifetime', {statement: b64(STATEMENT), encryptedKey: b64(ENCRYPTED_KEY), expireSeconds: -1}],
    ['a fractional lifetime', {statement: b64(STATEMENT), encryptedKey: b64(ENCRYPTED_KEY), expireSeconds: 1.5}],
    [
      'a lifetime that is no number',
      {statement: b64(STATEMENT), encryptedKey: b64(ENCRYPTED_KEY), expireSeconds: '60'},
    ],
    ['a body that is no object', null],
  ])('answers 400 to %s', async (_name, body) => {
    const response = await store(body)

    expect(response.status).toBe(400)
    expect((await response.json()).error).toBeTruthy()
    expect(mocks.storeInvite).not.toHaveBeenCalled()
  })

  it('answers 400 to a body that is not JSON, and 413 to one too large', async () => {
    expect((await store(null, {raw: '{'})).status).toBe(400)
    expect((await store(null, {raw: JSON.stringify({statement: 'A'.repeat(8000)})})).status).toBe(413)
    expect(mocks.getConfig).not.toHaveBeenCalled()
  })

  it.each([
    [Code.InvalidArgument, 400],
    [Code.AlreadyExists, 409],
    [Code.ResourceExhausted, 429],
    [Code.Unavailable, 502],
  ])('passes on what the daemon refused: code %s is status %s', async (code, status) => {
    mocks.storeInvite.mockRejectedValue(new ConnectError('refused by the daemon', code))
    const response = await store({statement: b64(STATEMENT), encryptedKey: b64(ENCRYPTED_KEY)})

    expect(response.status).toBe(status)
    const {error} = await response.json()
    if (status === 502) expect(error).not.toContain('refused by the daemon')
    else expect(error).toBe('refused by the daemon')
  })

  it('only takes POST', async () => {
    expect((await store(null, {method: 'PUT'})).status).toBe(405)
    expect((await (storeLoader as any)()).status).toBe(405)
    expect(mocks.storeInvite).not.toHaveBeenCalled()
  })
})

function lookup(id: string) {
  return lookupLoader({
    request: new Request(`http://myspace.localhost:3000/hm/api/invites/${id}`),
    params: {id},
    context: {},
  } as any) as Promise<Response>
}

describe('GET /hm/api/invites/<id>', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.getInvite.mockResolvedValue({space: SPACE_UID, expireTime: {toDate: () => new Date('2027-01-01T00:00:00Z')}})
  })

  it('tells the space and the expiry, never cached, and redeems nothing', async () => {
    const response = await lookup(ID)

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({space: SPACE_UID, expireTime: '2027-01-01T00:00:00.000Z'})
    expect(mocks.getInvite).toHaveBeenCalledWith({id: ID})
    expect(mocks.redeemInvite).not.toHaveBeenCalled()
  })

  it('answers 404 when nothing waits under the ID', async () => {
    mocks.getInvite.mockRejectedValue(new ConnectError('invite not found', Code.NotFound))
    const response = await lookup(ID)

    expect(response.status).toBe(404)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({error: 'invite not found'})
  })

  it('answers 404 to an ID of the wrong form without asking the daemon', async () => {
    for (const id of ['short', `${ID}x`, 'AAAAAAAAAAAAAAAAAAAA.A']) {
      expect((await lookup(id)).status).toBe(404)
    }
    expect(mocks.getInvite).not.toHaveBeenCalled()
  })

  it('only takes GET', async () => {
    expect((await (lookupAction as any)()).status).toBe(405)
    expect(mocks.getInvite).not.toHaveBeenCalled()
  })
})

describe('POST /hm/api/invites/<id>/redeem', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.redeemInvite.mockResolvedValue({statement: STATEMENT, encryptedKey: ENCRYPTED_KEY})
  })

  it('returns the invite as base64, never cached', async () => {
    const response = await redeem(ID)

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({statement: b64(STATEMENT), encryptedKey: b64(ENCRYPTED_KEY)})
    expect(mocks.redeemInvite).toHaveBeenCalledWith({id: ID})
  })

  it('answers 404 when nothing waits under the ID', async () => {
    mocks.redeemInvite.mockRejectedValue(new ConnectError('invite not found', Code.NotFound))
    const response = await redeem(ID)

    expect(response.status).toBe(404)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({error: 'invite not found'})
  })

  it('answers 404 to an ID of the wrong form without asking the daemon', async () => {
    for (const id of ['short', `${ID}x`, 'AAAAAAAAAAAAAAAAAAAA.A']) {
      expect((await redeem(id)).status).toBe(404)
    }
    expect(mocks.redeemInvite).not.toHaveBeenCalled()
  })

  it('does not redeem on GET, so a link preview cannot use an invite up', async () => {
    expect((await redeem(ID, 'GET')).status).toBe(405)
    expect((await (redeemLoader as any)()).status).toBe(405)
    expect(mocks.redeemInvite).not.toHaveBeenCalled()
  })
})
