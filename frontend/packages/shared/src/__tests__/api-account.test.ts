import {describe, expect, test, vi} from 'vitest'
import {loadAccount, loadAccounts, MAX_ALIAS_DEPTH} from '../api-account'
import type {GRPCClient} from '../grpc-client'

type FakeAccount = {profile?: {name?: string; icon?: string}; aliasAccount?: string}

/** A daemon that knows `accounts`. Unknown ids come back the way BatchGetAccounts reports them. */
function fakeClient(accounts: Record<string, FakeAccount>) {
  const batchGetAccounts = vi.fn(async ({ids}: {ids: string[]}) => {
    const found: Record<string, FakeAccount> = {}
    const errors: Record<string, Uint8Array> = {}
    for (const id of ids) {
      if (accounts[id]) found[id] = accounts[id]
      else {
        // The daemon still puts an empty account in the map for a failed lookup.
        found[id] = {}
        errors[id] = new Uint8Array([1])
      }
    }
    return {accounts: found, errors}
  })
  const getAccount = vi.fn(async ({id}: {id: string}) => {
    if (!accounts[id]) throw new Error(`account ${id} is not found`)
    return accounts[id]
  })
  return {client: {documents: {batchGetAccounts, getAccount}} as unknown as GRPCClient, batchGetAccounts, getAccount}
}

describe('loadAccounts', () => {
  test('loads every account in one request and keys the result by the requested uid', async () => {
    const {client, batchGetAccounts} = fakeClient({
      alice: {profile: {name: 'Alice', icon: 'ipfs://a'}},
      bob: {profile: {name: 'Bob'}},
    })

    const result = await loadAccounts(client, ['alice', 'bob', 'alice'])

    expect(batchGetAccounts).toHaveBeenCalledTimes(1)
    expect(batchGetAccounts).toHaveBeenCalledWith({ids: ['alice', 'bob']})
    expect(result.alice?.id.uid).toBe('alice')
    expect(result.alice?.metadata).toMatchObject({name: 'Alice', icon: 'ipfs://a'})
    expect(result.bob?.metadata?.name).toBe('Bob')
  })

  test('an alias resolves to the profile owner, one extra request per hop', async () => {
    const {client, batchGetAccounts} = fakeClient({
      device: {aliasAccount: 'alice'},
      phone: {aliasAccount: 'device'},
      alice: {profile: {name: 'Alice'}},
    })

    const result = await loadAccounts(client, ['device', 'phone', 'alice'])

    // Asked for by its own uid, but the payload names the account whose profile it is.
    expect(result.device?.id.uid).toBe('alice')
    expect(result.phone?.id.uid).toBe('alice')
    expect(result.phone?.metadata?.name).toBe('Alice')
    expect(result.alice?.id.uid).toBe('alice')
    expect(batchGetAccounts).toHaveBeenCalledTimes(3)
  })

  test('unknown accounts are left out, even though the daemon returns an empty account for them', async () => {
    const {client} = fakeClient({alice: {profile: {name: 'Alice'}}})

    const result = await loadAccounts(client, ['alice', 'nobody'])

    expect(Object.keys(result)).toEqual(['alice'])
  })

  test('an alias cycle ends as not found instead of looping', async () => {
    const {client, batchGetAccounts} = fakeClient({a: {aliasAccount: 'b'}, b: {aliasAccount: 'a'}})

    expect(await loadAccounts(client, ['a'])).toEqual({})
    expect(batchGetAccounts).toHaveBeenCalledTimes(MAX_ALIAS_DEPTH + 1)
  })

  test('a failed request yields no accounts instead of throwing', async () => {
    const client = {
      documents: {batchGetAccounts: vi.fn(async () => Promise.reject(new Error('unavailable')))},
    } as unknown as GRPCClient
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    expect(await loadAccounts(client, ['alice'])).toEqual({})
    error.mockRestore()
  })

  test('makes no request when there is nothing to load', async () => {
    const {client, batchGetAccounts} = fakeClient({})

    expect(await loadAccounts(client, [])).toEqual({})
    expect(batchGetAccounts).not.toHaveBeenCalled()
  })
})

describe('loadAccount', () => {
  test('returns the account, with no home-document version on its id', async () => {
    const {client} = fakeClient({alice: {profile: {name: 'Alice'}}})

    const result = await loadAccount(client, 'alice')

    expect(result).toMatchObject({type: 'account', metadata: {name: 'Alice'}})
    expect(result.type === 'account' && result.id.version).toBeNull()
  })

  test('follows an alias to the profile owner with single-account requests', async () => {
    const {client, getAccount, batchGetAccounts} = fakeClient({
      device: {aliasAccount: 'alice'},
      alice: {profile: {name: 'Alice'}},
    })

    const result = await loadAccount(client, 'device')

    expect(result).toMatchObject({type: 'account', id: {uid: 'alice'}, metadata: {name: 'Alice'}})
    expect(getAccount).toHaveBeenCalledTimes(2)
    expect(batchGetAccounts).not.toHaveBeenCalled()
  })

  test('reports an unknown account, a failed request and an alias cycle as not found', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const {client} = fakeClient({a: {aliasAccount: 'b'}, b: {aliasAccount: 'a'}})

    expect(await loadAccount(client, 'nobody')).toEqual({type: 'account-not-found', uid: 'nobody'})
    expect(await loadAccount(client, 'a')).toEqual({type: 'account-not-found', uid: 'a'})
    error.mockRestore()
  })
})
