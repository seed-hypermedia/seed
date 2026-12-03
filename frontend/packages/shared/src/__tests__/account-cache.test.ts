import {QueryClient} from '@tanstack/react-query'
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest'
import {invalidateQueries, invalidateQueriesIn, registerQueryClient, seedAccounts} from '../models/query-client'
import {queryKeys} from '../models/query-keys'
import {hmId} from '../utils'

const account = (uid: string, name: string) => ({id: hmId(uid), metadata: {name}})

let client: QueryClient

beforeEach(() => {
  client = new QueryClient()
  registerQueryClient(client)
})

afterEach(() => {
  client.clear()
  vi.useRealTimers()
})

describe('seedAccounts', () => {
  test('fills accounts the cache does not have', () => {
    const written = seedAccounts(client, {alice: account('alice', 'Alice'), missing: null}, 1000)

    expect(written).toEqual(['alice'])
    expect(client.getQueryData([queryKeys.ACCOUNT, 'alice'])).toEqual(account('alice', 'Alice'))
    expect(client.getQueryState([queryKeys.ACCOUNT, 'missing'])).toBeUndefined()
  })

  test('replaces older data and leaves newer data alone', () => {
    client.setQueryData([queryKeys.ACCOUNT, 'alice'], account('alice', 'Old'), {updatedAt: 1000})

    expect(seedAccounts(client, {alice: account('alice', 'Stale listing')}, 500)).toEqual([])
    expect(client.getQueryData([queryKeys.ACCOUNT, 'alice'])).toEqual(account('alice', 'Old'))

    expect(seedAccounts(client, {alice: account('alice', 'New')}, 2000)).toEqual(['alice'])
    expect(client.getQueryData([queryKeys.ACCOUNT, 'alice'])).toEqual(account('alice', 'New'))
  })

  test('a known-missing account is replaced once a newer listing has it', () => {
    client.setQueryData([queryKeys.ACCOUNT, 'alice'], null, {updatedAt: 1000})

    seedAccounts(client, {alice: account('alice', 'Alice')}, 2000)

    expect(client.getQueryData([queryKeys.ACCOUNT, 'alice'])).toEqual(account('alice', 'Alice'))
  })
})

describe('listings fill the account cache', () => {
  test('authors of a comment listing become account entries when the listing gets data', () => {
    client.setQueryData([queryKeys.DOCUMENT_COMMENTS, 'doc'], {
      comments: [],
      authors: {alice: account('alice', 'Alice'), bob: account('bob', 'Bob')},
    })

    expect(client.getQueryData([queryKeys.ACCOUNT, 'alice'])).toEqual(account('alice', 'Alice'))
    expect(client.getQueryData([queryKeys.ACCOUNT, 'bob'])).toEqual(account('bob', 'Bob'))
  })

  test('an author added to a listing later, as an optimistic comment does, is picked up', () => {
    client.setQueryData([queryKeys.DOCUMENT_DISCUSSION, 'doc'], {discussions: [], authors: {}})
    client.setQueryData([queryKeys.DOCUMENT_DISCUSSION, 'doc'], {
      discussions: [],
      authors: {carol: account('carol', 'Carol')},
    })

    expect(client.getQueryData([queryKeys.ACCOUNT, 'carol'])).toEqual(account('carol', 'Carol'))
  })

  test('listings already in a client are read when it is registered', () => {
    const hydrated = new QueryClient()
    hydrated.setQueryData([queryKeys.BLOCK_DISCUSSIONS, 'doc'], {
      comments: [],
      authors: {alice: account('alice', 'Alice')},
    })

    registerQueryClient(hydrated)

    expect(hydrated.getQueryData([queryKeys.ACCOUNT, 'alice'])).toEqual(account('alice', 'Alice'))
  })

  test('an older listing does not overwrite an account fetched after it', () => {
    client.setQueryData([queryKeys.ACCOUNT, 'alice'], account('alice', 'Renamed'), {updatedAt: 5000})
    client.setQueryData(
      [queryKeys.COMMENTS, 'doc'],
      {comments: [], authors: {alice: account('alice', 'Before rename')}},
      {updatedAt: 1000},
    )

    expect(client.getQueryData([queryKeys.ACCOUNT, 'alice'])).toEqual(account('alice', 'Renamed'))
  })

  test('a later write to the listing does not push its unchanged authors over newer accounts', () => {
    const listingKey = [queryKeys.DOCUMENT_COMMENTS, 'doc']
    client.setQueryData(listingKey, {comments: [], authors: {bob: account('bob', 'Old')}}, {updatedAt: 1000})
    // Bob renames; only the account is refetched.
    client.setQueryData([queryKeys.ACCOUNT, 'bob'], account('bob', 'New'), {updatedAt: 2000})

    // An optimistic comment by carol rewrites the listing and keeps bob's payload as it was.
    client.setQueryData(listingKey, (old: any) => ({
      comments: ['optimistic'],
      authors: {...old.authors, carol: account('carol', 'Carol')},
    }))

    expect(client.getQueryData([queryKeys.ACCOUNT, 'bob'])).toEqual(account('bob', 'New'))
    expect(client.getQueryData([queryKeys.ACCOUNT, 'carol'])).toEqual(account('carol', 'Carol'))
  })

  test('data under other keys is ignored', () => {
    client.setQueryData([queryKeys.ACTIVITY_FEED, 'x'], {authors: {alice: account('alice', 'Alice')}})

    expect(client.getQueryState([queryKeys.ACCOUNT, 'alice'])).toBeUndefined()
  })
})

describe('invalidating an account', () => {
  const isInvalidated = (uid: string) => client.getQueryState([queryKeys.ACCOUNT, uid])?.isInvalidated

  beforeEach(() => {
    client.setQueryData([queryKeys.ACCOUNT, 'alice'], account('alice', 'Alice'))
    // `device` is an alias of alice: asked for as `device`, it holds alice's payload.
    client.setQueryData([queryKeys.ACCOUNT, 'device'], account('alice', 'Alice'))
    client.setQueryData([queryKeys.ACCOUNT, 'bob'], account('bob', 'Bob'))
    client.setQueryData([queryKeys.ACCOUNT, 'unknown'], null)
  })

  test('also invalidates cached aliases of that account, and nothing else', () => {
    invalidateQueriesIn(client, [queryKeys.ACCOUNT, 'alice'])

    expect(isInvalidated('alice')).toBe(true)
    expect(isInvalidated('device')).toBe(true)
    expect(isInvalidated('bob')).toBe(false)
    expect(isInvalidated('unknown')).toBe(false)
  })

  test('invalidating an alias reaches the account it points to and its other aliases', () => {
    client.setQueryData([queryKeys.ACCOUNT, 'phone'], account('alice', 'Alice'))

    invalidateQueriesIn(client, [queryKeys.ACCOUNT, 'device'])

    expect(isInvalidated('device')).toBe(true)
    expect(isInvalidated('alice')).toBe(true)
    expect(isInvalidated('phone')).toBe(true)
    expect(isInvalidated('bob')).toBe(false)
  })

  test('the shared invalidateQueries applies the same rule to the registered client', () => {
    invalidateQueries([queryKeys.ACCOUNT, 'alice'])

    expect(isInvalidated('device')).toBe(true)
    expect(isInvalidated('bob')).toBe(false)
  })

  test('the bare [ACCOUNT] key still invalidates every account', () => {
    invalidateQueriesIn(client, [queryKeys.ACCOUNT])

    expect(isInvalidated('alice')).toBe(true)
    expect(isInvalidated('bob')).toBe(true)
  })
})
