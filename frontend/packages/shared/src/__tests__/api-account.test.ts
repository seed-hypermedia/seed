import {Code, ConnectError} from '@connectrpc/connect'
import {expect, it, vi} from 'vitest'
import {loadAccounts} from '../api-account'
import {handleApiRequest} from '../api-server'
import {deserialize} from 'superjson'
import type {GRPCClient} from '../grpc-client'

it('keeps display lookups best effort but fails strict reads even through an alias', async () => {
  const unavailable = new ConnectError('upstream not found', Code.Unavailable)
  const getAccount = vi
    .fn()
    .mockRejectedValueOnce(unavailable)
    .mockResolvedValueOnce({aliasAccount: 'owner'})
    .mockRejectedValueOnce(unavailable)
    .mockRejectedValueOnce(new ConnectError('missing', Code.NotFound))
  const client = {documents: {getAccount}} as unknown as GRPCClient
  const read = (path: string) => handleApiRequest(new URL(`https://example.com/api/${path}`), client, vi.fn())
  const display = await read('Account?id=owner')
  expect(display.status).toBe(200)
  expect(deserialize(JSON.parse(display.body))).toEqual({type: 'account-not-found', uid: 'owner'})
  expect((await read('StrictAccount?id=alias')).status).toBe(500)
  expect(getAccount).toHaveBeenNthCalledWith(3, {id: 'owner'})
  const missing = await read('StrictAccount?id=owner')
  expect(missing.status).toBe(200)
  expect(deserialize(JSON.parse(missing.body))).toEqual({type: 'account-not-found', uid: 'owner'})
})

it('keeps the other members in a batch when one lookup fails', async () => {
  const getAccount = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({profile: {name: 'Bob'}})
  const client = {documents: {getAccount}} as unknown as GRPCClient
  const accounts = await loadAccounts(client, ['alice', 'bob'])
  expect(Object.keys(accounts)).toEqual(['bob'])
  expect(accounts.bob?.metadata?.name).toBe('Bob')
})
