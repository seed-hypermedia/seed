/**
 * Nothing polls the account list on the desktop. This runs the real main-process pieces (the
 * activity feed monitor, the invalidation broadcast, the shared read) against a stand-in daemon
 * and several windows, and checks that every window shows what the daemon holds after a change,
 * wherever the change came from.
 */
import {ACCOUNT_ACTIVITY_ORDER_QUERY_KEY, queryKeys} from '@shm/shared/models/query-keys'
import {QueryClient, QueryObserver} from '@tanstack/react-query'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const app = vi.hoisted(() => ({focused: true, windows: [] as any[]}))

vi.mock('electron', () => ({BrowserWindow: {getAllWindows: () => app.windows}}))
vi.mock('../app-focus', () => ({isAnyWindowFocused: () => app.focused, onAppFocusChange: vi.fn()}))
vi.mock('../app-trpc', () => ({
  t: {
    procedure: {
      input: vi.fn().mockReturnThis(),
      query: vi.fn().mockReturnThis(),
      mutation: vi.fn().mockReturnThis(),
      subscription: vi.fn().mockReturnThis(),
    },
    router: vi.fn((routes: any) => routes),
  },
}))

/** A daemon reduced to what the account list depends on: the activity feed and the spaces' order. */
const daemon = vi.hoisted(() => {
  const state = {feed: [] as any[], order: [] as string[], nextBlobId: 1, accountListReads: 0}
  return {
    state,
    reset(order: string[]) {
      state.feed = []
      state.order = order
      state.nextBlobId = 1
      state.accountListReads = 0
      // The feed is never empty in practice; the monitor starts following from this blob.
      this.index('Ref', `hm://${order[0]}`, order[0]!)
      state.order = order
    },
    /** Indexes a blob, whoever wrote it and however it arrived, and moves its space to the front. */
    index(blobType: string, resource: string, author: string, extraAttrs = '') {
      state.feed.unshift({
        data: {case: 'newBlob', value: {blobId: BigInt(state.nextBlobId++), blobType, resource, author, extraAttrs}},
      })
      const target = blobType === 'Comment' ? JSON.parse(extraAttrs).target : resource
      const space = String(target).slice('hm://'.length).split('/')[0]!
      if (blobType === 'Ref' || blobType === 'Comment') {
        state.order = [space, ...state.order.filter((uid) => uid !== space)]
      }
    },
    listEvents: async ({pageToken, pageSize = 30}: {pageToken?: string; pageSize?: number}) => {
      const start = Number(pageToken || 0)
      const events = state.feed.slice(start, start + pageSize)
      return {events, nextPageToken: start + pageSize < state.feed.length ? String(start + pageSize) : ''}
    },
    listAccounts: async () => {
      state.accountListReads++
      return {accounts: state.order.map((id) => ({id})), nextPageToken: ''}
    },
  }
})

vi.mock('@/grpc-client', () => ({
  grpcClient: {
    activityFeed: {listEvents: daemon.listEvents},
    entities: {discoverEntity: () => new Promise(() => {})},
    resources: {getResource: () => new Promise(() => {})},
    documents: {listAccounts: daemon.listAccounts, getContact: vi.fn()},
    comments: {getComment: vi.fn().mockRejectedValue(new Error('not mocked'))},
    daemon: {},
    networking: {},
  },
}))

type TestWindow = {client: QueryClient; order: () => string[] | undefined; accounts: () => string[] | undefined}

/** Opens a window as the renderer wires it: a query client that applies broadcast invalidations. */
async function openWindow(id: number): Promise<TestWindow> {
  const {readAccountActivityOrder} = await import('../app-account-activity')
  const {grpcClient} = await import('@/grpc-client')
  const client = new QueryClient({defaultOptions: {queries: {retry: false, staleTime: Infinity}}})
  app.windows.push({
    isDestroyed: () => false,
    webContents: {
      id,
      isDestroyed: () => false,
      send: (_channel: string, queryKey: string[]) => void client.invalidateQueries({queryKey}),
    },
  })
  // The sidebar: the order, read through the main process.
  const order = new QueryObserver<string[]>(client, {
    queryKey: ACCOUNT_ACTIVITY_ORDER_QUERY_KEY,
    queryFn: () => readAccountActivityOrder(),
  })
  // `useAccountList`: the accounts, read by the window itself.
  const accounts = new QueryObserver<string[]>(client, {
    queryKey: [queryKeys.LIST_ACCOUNTS],
    queryFn: async () => (await grpcClient.documents.listAccounts({})).accounts.map((account) => account.id),
  })
  order.subscribe(() => {})
  accounts.subscribe(() => {})
  return {
    client,
    order: () => order.getCurrentResult().data,
    accounts: () => accounts.getCurrentResult().data,
  }
}

const mine = 'z6MkMine'
const peer = 'z6MkPeer'
const doc = {id: {id: `hm://${mine}/doc`, uid: mine, path: ['doc']}} as any

describe('account list freshness without polling', () => {
  let windows: TestWindow[]
  let stopWatching: () => void

  beforeEach(async () => {
    vi.resetModules()
    vi.useFakeTimers()
    app.focused = true
    app.windows = []
    daemon.reset([mine, 'z6MkQuiet', peer])
    windows = [await openWindow(1), await openWindow(2), await openWindow(3)]
    // Any open document keeps the feed monitor running, as a window's sidebar does.
    const {subscribe} = await import('../app-sync')
    stopWatching = subscribe(doc)
    await vi.advanceTimersByTimeAsync(1_500)
    daemon.state.accountListReads = 0
  })
  afterEach(() => {
    stopWatching()
    windows.forEach((window) => window.client.clear())
    vi.useRealTimers()
  })

  const expectEveryWindowCurrent = () => {
    for (const window of windows) {
      expect(window.order()).toEqual(daemon.state.order)
      expect(window.accounts()).toEqual(daemon.state.order)
    }
  }

  it('shows every window, in use or not, a change published from one of them', async () => {
    expectEveryWindowCurrent()
    daemon.index('Ref', 'hm://z6MkQuiet/new-doc', mine)
    expect(daemon.state.order[0]).toBe('z6MkQuiet')

    await vi.advanceTimersByTimeAsync(1_200)
    expectEveryWindowCurrent()
    // One shared read for the three sidebars, and one per window's own account list.
    expect(daemon.state.accountListReads).toBe(1 + windows.length)
  })

  it('shows every window a comment synced from a peer while the app is in the background', async () => {
    app.focused = false
    daemon.index('Comment', `hm://${peer}/comment-1`, peer, JSON.stringify({target: 'hm://z6MkQuiet/doc?v=abc'}))
    expect(daemon.state.order[0]).toBe('z6MkQuiet')

    // An app nobody is looking at follows the feed ten times slower, and still without missing anything.
    await vi.advanceTimersByTimeAsync(10_200)
    expectEveryWindowCurrent()
  })

  it('shows every window a document synced from a peer, and a space nobody had seen before', async () => {
    daemon.index('Ref', 'hm://z6MkNewSpace', 'z6MkStranger')
    await vi.advanceTimersByTimeAsync(1_200)
    expect(windows[0]!.order()).toEqual(['z6MkNewSpace', mine, 'z6MkQuiet', peer])
    expectEveryWindowCurrent()
  })

  it('ends a long sync with every window current, having read the list a few times and not once per blob', async () => {
    for (let i = 0; i < 40; i++) {
      daemon.index('Ref', `hm://${i % 2 ? peer : 'z6MkQuiet'}/doc-${i}`, peer)
      await vi.advanceTimersByTimeAsync(250)
    }
    // Ten seconds of blobs: the first refresh at once, then one per five seconds.
    await vi.advanceTimersByTimeAsync(6_000)
    expectEveryWindowCurrent()
    const sharedReads = daemon.state.accountListReads / (1 + windows.length)
    expect(sharedReads).toBeGreaterThanOrEqual(2)
    expect(sharedReads).toBeLessThanOrEqual(4)

    // Quiet again: nothing is asked.
    const reads = daemon.state.accountListReads
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(daemon.state.accountListReads).toBe(reads)
  })

  it('catches up on what arrived while nothing was watching the feed', async () => {
    stopWatching()
    daemon.index('Ref', 'hm://z6MkQuiet/while-away', peer)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(windows[0]!.order()).not.toEqual(daemon.state.order)

    const {subscribe} = await import('../app-sync')
    stopWatching = subscribe(doc)
    await vi.advanceTimersByTimeAsync(1_200)
    expectEveryWindowCurrent()
  })

  it('shows the other windows what one window invalidated by itself', async () => {
    const {appInvalidateQueries} = await import('../app-invalidation')
    // Window 1 changed something the feed does not report, refreshed itself and forwarded the key. Its own
    // refresh reaches the main process first and is answered with the read from before the change.
    daemon.state.order = [peer, mine, 'z6MkQuiet']
    await windows[0]!.client.invalidateQueries({queryKey: [queryKeys.LIST_ACCOUNTS]})
    expect(windows[0]!.order()).not.toEqual(daemon.state.order)
    appInvalidateQueries([queryKeys.LIST_ACCOUNTS], {except: app.windows[0].webContents})
    await vi.advanceTimersByTimeAsync(100)
    expectEveryWindowCurrent()
  })
})
