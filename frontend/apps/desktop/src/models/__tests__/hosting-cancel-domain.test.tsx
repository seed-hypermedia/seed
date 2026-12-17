import {registerQueryClient} from '@shm/shared/models/query-client'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, expect, test, vi} from 'vitest'
import {useHostSession} from '../host'

const trpc = vi.hoisted(() => ({get: vi.fn(), set: vi.fn()}))
vi.mock('@/trpc', () => ({client: {host: {get: {query: trpc.get}, set: {mutate: trpc.set}}}}))
vi.mock('@/grpc-client', () => ({grpcClient: {}}))
vi.mock('@shm/shared', async () => {
  const {invalidateQueries} = await import('@shm/shared/models/query-client')
  return {invalidateQueries}
})

Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true})

const pending = (id: string) => ({id, hostname: `${id}.example.com`, siteUid: 'space', status: 'waiting-dns'})
let state: any
let root: Root
let host: ReturnType<typeof useHostSession>
let respond: (method?: string) => Response

beforeEach(async () => {
  state = {authVersion: 3, email: 'a@example.com', sessionToken: 'token', pendingSessionToken: null}
  state.pendingDomains = [pending('one'), pending('two')]
  trpc.get.mockReset().mockImplementation(async () => state)
  trpc.set.mockReset().mockImplementation(async ({expectedAuthVersion, ...next}: any) => void (state = next))
  respond = () => new Response('{}')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, options?: RequestInit) => respond(options?.method)),
  )
  const client = new QueryClient({
    defaultOptions: {queries: {retry: false}},
    logger: {log() {}, warn() {}, error() {}},
  })
  registerQueryClient(client)
  function Probe() {
    host = useHostSession()
    return null
  }
  root = createRoot(document.createElement('div'))
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    ),
  )
  await vi.waitFor(async () => {
    await act(async () => {})
    expect(host.loggedIn).toBe(true)
  })
})

afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
})

const deletes = () => vi.mocked(fetch).mock.calls.filter(([, options]) => options?.method === 'DELETE')

test('removes only the canceled domain and keeps the session', async () => {
  await act(async () => void (await host.cancelPendingDomain.mutateAsync('one')))
  expect(deletes()).toHaveLength(1)
  expect(String(deletes()[0]![0])).toMatch(/\/api\/domains\/one$/)
  expect(state.pendingDomains.map((domain: any) => domain.id)).toEqual(['two'])
  expect(state.sessionToken).toBe('token')
})

test('keeps the domain and reports the failure when hosting refuses', async () => {
  respond = (method) => new Response('{"message":"Try later"}', {status: method === 'DELETE' ? 500 : 200})
  await act(async () => {
    await expect(host.cancelPendingDomain.mutateAsync('one')).rejects.toThrow('Try later')
  })
  expect(state.pendingDomains).toHaveLength(2)
})

test('does not delete a domain whose setup has just finished', async () => {
  state = {...state, pendingDomains: [pending('two')]}
  await act(async () => {
    await expect(host.cancelPendingDomain.mutateAsync('one')).rejects.toThrow('no longer being set up')
  })
  expect(deletes()).toHaveLength(0)
})
