import {decode as cborDecode} from '@ipld/dag-cbor'
import {
  createEmptyNotificationState,
  reduceNotificationStateActions,
  type NotificationMutationAction,
  type NotificationStateSnapshot,
} from '@shm/shared/models/notification-state'
import {queryKeys} from '@shm/shared/models/query-keys'
import {base58btc} from 'multiformats/bases/base58'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const storeData: Record<string, any> = {}

const appStoreMock = {
  get: vi.fn((key: string) => storeData[key]),
  set: vi.fn((key: string, value: any) => {
    storeData[key] = value
  }),
}

const signDataMock = vi.fn(async () => ({
  signature: new Uint8Array([1, 2, 3, 4]),
}))
const appInvalidateQueriesMock = vi.fn()

vi.mock('../app-store.mts', () => ({
  appStore: appStoreMock,
}))

vi.mock('../app-grpc', () => ({
  grpcClient: {
    daemon: {
      signData: signDataMock,
    },
  },
}))

vi.mock('../app-invalidation', () => ({
  appInvalidateQueries: appInvalidateQueriesMock,
}))

vi.mock('../app-focus', () => ({
  isAnyWindowFocused: () => true,
}))

vi.mock('../logger', () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}))

function jsonResponse(body: any, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: {'Content-Type': 'application/json'},
    }),
  )
}

async function loadCallers() {
  const readMod = await import('../app-notification-read-state')
  const inboxMod = await import('../app-notification-inbox')
  return {
    read: readMod.notificationReadApi.createCaller({}),
    inbox: inboxMod.notificationInboxApi.createCaller({}),
  }
}

describe('app notification read state', () => {
  const accountUid = base58btc.encode(new Uint8Array([1, 2, 3, 4, 5]))
  const fetchMock = vi.fn()

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    for (const key of Object.keys(storeData)) delete storeData[key]
    signDataMock.mockResolvedValue({signature: new Uint8Array([1, 2, 3, 4])})
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
    vi.useFakeTimers()
    vi.setSystemTime(new Date(1_000))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('applies optimistic read actions locally through the shared reducer', async () => {
    const {read} = await loadCallers()

    const initial = await read.getLocalState(accountUid)
    expect(initial.markAllReadAtMs).toBeNull()
    expect(initial.dirty).toBe(false)

    await read.markEventRead({
      accountUid,
      eventId: 'event-1',
      eventAtMs: 1100,
    })

    expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.NOTIFICATION_INBOX, accountUid])
    expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.NOTIFICATION_READ_STATE, accountUid])
    expect(appInvalidateQueriesMock).toHaveBeenCalledWith([queryKeys.NOTIFICATION_SYNC_STATUS, accountUid])

    const afterEventRead = await read.getLocalState(accountUid)
    expect(afterEventRead.readEvents).toEqual([{eventId: 'event-1', eventAtMs: 1100}])
    expect(afterEventRead.dirty).toBe(true)
  })

  it('marks all read within one space only, leaving other spaces unread', async () => {
    const {read} = await loadCallers()
    const notification = (feedEventId: string, eventAtMs: number, siteUid: string) => ({
      feedEventId,
      eventAtMs,
      reason: 'reply',
      eventType: 'comment',
      author: {uid: 'author-b', name: 'Other', icon: null},
      target: {uid: siteUid, path: ['post'], name: 'Post'},
      commentId: 'comment-version',
      sourceId: null,
      citationType: null,
    })
    fetchMock.mockImplementationOnce(() =>
      jsonResponse({
        accountId: accountUid,
        inbox: {
          notifications: [
            notification('site-a-new', 3000, 'site-a'),
            notification('site-b-middle', 2000, 'site-b'),
            notification('site-a-old', 1000, 'site-a'),
          ],
          hasMore: false,
          oldestEventAtMs: 1000,
        },
        config: {
          accountId: accountUid,
          email: null,
          verifiedTime: null,
          verificationSendTime: null,
          verificationExpired: false,
        },
        readState: {
          accountId: accountUid,
          markAllReadAtMs: null,
          readEvents: [],
          updatedAt: new Date(0).toISOString(),
        },
      }),
    )
    await read.syncNow({accountUid, notifyServiceHost: 'https://notify.example'})

    await read.markAllRead({accountUid, siteUid: 'site-a'})

    const afterMarkAll = await read.getLocalState(accountUid)
    expect(afterMarkAll.markAllReadAtMs).toBeNull()
    expect(afterMarkAll.readEvents.map((event) => event.eventId).sort()).toEqual(['site-a-new', 'site-a-old'])
    expect(afterMarkAll.dirty).toBe(true)
  })

  it('syncs canonical notification state and clears the pending queue', async () => {
    const {read, inbox} = await loadCallers()

    await read.markEventRead({
      accountUid,
      eventId: 'event-1',
      eventAtMs: 1100,
    })

    fetchMock
      .mockImplementationOnce(() =>
        jsonResponse({
          accountId: accountUid,
          inbox: {
            notifications: [
              {
                feedEventId: 'server-event',
                eventAtMs: 2500,
                reason: 'reply',
                eventType: 'comment',
                author: {uid: 'author-b', name: 'Other', icon: null},
                target: {uid: 'site-b', path: ['post'], name: 'Post'},
                commentId: 'comment-version',
                sourceId: null,
                citationType: null,
              },
            ],
            hasMore: false,
            oldestEventAtMs: 2500,
          },
          config: {
            accountId: accountUid,
            email: null,
            verifiedTime: null,
            verificationSendTime: null,
            verificationExpired: false,
          },
          readState: {
            accountId: accountUid,
            markAllReadAtMs: null,
            readEvents: [],
            updatedAt: new Date(0).toISOString(),
          },
        }),
      )
      .mockImplementationOnce(() =>
        jsonResponse({
          accountId: accountUid,
          inbox: {
            notifications: [
              {
                feedEventId: 'server-event',
                eventAtMs: 2500,
                reason: 'reply',
                eventType: 'comment',
                author: {uid: 'author-b', name: 'Other', icon: null},
                target: {uid: 'site-b', path: ['post'], name: 'Post'},
                commentId: 'comment-version',
                sourceId: null,
                citationType: null,
              },
            ],
            hasMore: false,
            oldestEventAtMs: 2500,
          },
          config: {
            accountId: accountUid,
            email: null,
            verifiedTime: null,
            verificationSendTime: null,
            verificationExpired: false,
          },
          readState: {
            accountId: accountUid,
            markAllReadAtMs: null,
            readEvents: [{eventId: 'event-1', eventAtMs: 1100}],
            updatedAt: new Date().toISOString(),
          },
        }),
      )

    const syncResult = await read.syncNow({
      accountUid,
      notifyServiceHost: 'https://notify.example',
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const firstPayload = cborDecode(fetchMock.mock.calls[0][1].body as Uint8Array) as {action: string; limit: number}
    const secondPayload = cborDecode(fetchMock.mock.calls[1][1].body as Uint8Array) as {
      action: string
      actions: Array<{type: string; eventId?: string; eventAtMs?: number; clientActionId?: string}>
    }

    expect(firstPayload.action).toBe('get-notification-state')
    expect(firstPayload.limit).toBe(400)
    expect(secondPayload.action).toBe('apply-notification-actions')
    expect(secondPayload.actions).toHaveLength(1)
    expect(secondPayload.actions[0]).toMatchObject({
      type: 'mark-event-read',
      eventId: 'event-1',
      eventAtMs: 1100,
    })

    const syncedState = await read.getLocalState(accountUid)
    expect(syncResult.dirty).toBe(false)
    expect(syncedState.dirty).toBe(false)
    expect(syncedState.readEvents).toEqual([{eventId: 'event-1', eventAtMs: 1100}])

    const syncedInbox = await inbox.getLocalInbox({accountUid})
    expect(syncedInbox).toHaveLength(1)
    expect(syncedInbox[0]?.feedEventId).toBe('server-event')
  })

  it('keeps queued actions dirty when the notify service is unavailable', async () => {
    const {read} = await loadCallers()

    await read.markEventRead({
      accountUid,
      eventId: 'event-1',
      eventAtMs: 1100,
    })

    fetchMock.mockRejectedValueOnce(new Error('network down'))

    await read.syncNow({
      accountUid,
      notifyServiceHost: 'https://notify.example',
    })

    const status = await read.getSyncStatus(accountUid)
    expect(status.dirty).toBe(true)
    expect(status.lastSyncError).toContain('network down')
  })
})

describe('app notification background sync', () => {
  const NOTIFY_HOST = 'https://notify.example'
  const STORE_KEY = 'NotificationsState-v001'
  const TEN_MINUTES_MS = 10 * 60_000
  const fetchMock = vi.fn()
  /** What the notify server holds, by account. */
  const remote: Record<string, NotificationStateSnapshot> = {}

  const uid = (index: number) => base58btc.encode(new Uint8Array([9, 9, 9, index]))

  function snapshot(accountUid: string, email: string | null, verified: boolean): NotificationStateSnapshot {
    const state = createEmptyNotificationState(accountUid)
    return {
      ...state,
      config: {...state.config, email, verifiedTime: verified ? '2026-01-01T00:00:00.000Z' : null},
    }
  }

  /** Puts an account on the server and in the store left by an earlier app session. */
  function seedAccount(accountUid: string, state: NotificationStateSnapshot) {
    remote[accountUid] = state
    storeData[STORE_KEY] ??= {version: 1, accounts: {}}
    storeData[STORE_KEY].accounts[accountUid] = {
      snapshot: structuredClone(state),
      pendingActions: [],
      lastSyncAtMs: 500,
      lastSyncError: null,
    }
  }

  /** Counts the state fetches the server got from an account since the last mock clear. */
  function syncCount(accountUid: string) {
    return fetchMock.mock.calls.filter(([, init]) => {
      const body = cborDecode(init.body as Uint8Array) as {action: string; signer: Uint8Array}
      return body.action === 'get-notification-state' && base58btc.encode(body.signer) === accountUid
    }).length
  }

  function storeWrites() {
    return appStoreMock.set.mock.calls.filter(([key]) => key === STORE_KEY).length
  }

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    for (const key of Object.keys(storeData)) delete storeData[key]
    for (const key of Object.keys(remote)) delete remote[key]
    storeData['NotifyServiceHost'] = NOTIFY_HOST
    fetchMock.mockReset()
    fetchMock.mockImplementation((_url: string, init: {body: Uint8Array}) => {
      const body = cborDecode(init.body) as {signer: Uint8Array; actions?: NotificationMutationAction[]}
      const accountUid = base58btc.encode(body.signer)
      remote[accountUid] = reduceNotificationStateActions(remote[accountUid]!, body.actions ?? [])
      return jsonResponse(remote[accountUid])
    })
    vi.stubGlobal('fetch', fetchMock)
    vi.useFakeTimers()
    vi.setSystemTime(new Date(1_000))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('syncs only the account whose email was just set at the fast cadence', async () => {
    const pending = uid(0)
    const verified = Array.from({length: 20}, (_, index) => uid(index + 1))
    seedAccount(pending, snapshot(pending, null, false))
    for (const account of verified) seedAccount(account, snapshot(account, 'done@example.com', true))
    const notifications = await import('../app-notifications')
    notifications.startNotificationBackgroundSync()
    await vi.advanceTimersByTimeAsync(0)
    notifications.setLocalNotificationConfig({accountUid: pending, email: 'new@example.com'})
    await vi.advanceTimersByTimeAsync(30_000)
    fetchMock.mockClear()

    await vi.advanceTimersByTimeAsync(30_000)

    expect(verified.map(syncCount)).toEqual(verified.map(() => 1))
    expect(syncCount(pending)).toBeGreaterThanOrEqual(9)
    expect(syncCount(pending)).toBeLessThanOrEqual(11)
  })

  it('starts the fast cadence at once when the email is set between two normal rounds', async () => {
    const account = uid(0)
    seedAccount(account, snapshot(account, null, false))
    const notifications = await import('../app-notifications')
    notifications.startNotificationBackgroundSync()
    await vi.advanceTimersByTimeAsync(5_000)
    notifications.setLocalNotificationConfig({accountUid: account, email: 'new@example.com'})
    await vi.advanceTimersByTimeAsync(0)
    fetchMock.mockClear()

    await vi.advanceTimersByTimeAsync(3_000)

    expect(syncCount(account)).toBe(1)
  })

  it('keeps the normal cadence for an email left pending by an earlier session', async () => {
    const account = uid(0)
    seedAccount(account, snapshot(account, 'old@example.com', false))
    const notifications = await import('../app-notifications')
    notifications.startNotificationBackgroundSync()
    await vi.advanceTimersByTimeAsync(0)
    fetchMock.mockClear()

    await vi.advanceTimersByTimeAsync(30_000)

    expect(syncCount(account)).toBe(1)
  })

  it('returns to the normal cadence 10 minutes after the email was set', async () => {
    const account = uid(0)
    seedAccount(account, snapshot(account, null, false))
    const notifications = await import('../app-notifications')
    notifications.startNotificationBackgroundSync()
    notifications.setLocalNotificationConfig({accountUid: account, email: 'new@example.com'})
    await vi.advanceTimersByTimeAsync(TEN_MINUTES_MS - 30_000)
    fetchMock.mockClear()
    await vi.advanceTimersByTimeAsync(27_000)
    expect(syncCount(account)).toBeGreaterThanOrEqual(8)

    await vi.advanceTimersByTimeAsync(3_000)
    fetchMock.mockClear()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(syncCount(account)).toBe(2)
  })

  it('returns to the normal cadence as soon as the email is verified', async () => {
    const account = uid(0)
    seedAccount(account, snapshot(account, null, false))
    const notifications = await import('../app-notifications')
    notifications.startNotificationBackgroundSync()
    notifications.setLocalNotificationConfig({accountUid: account, email: 'new@example.com'})
    await vi.advanceTimersByTimeAsync(1_000)
    remote[account] = snapshot(account, 'new@example.com', true)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(notifications.getLocalNotificationConfig(account).verifiedTime).not.toBeNull()
    fetchMock.mockClear()

    await vi.advanceTimersByTimeAsync(30_000)

    expect(syncCount(account)).toBe(1)
  })

  it('neither writes nor broadcasts when a sync brings back the state the app has', async () => {
    const account = uid(0)
    seedAccount(account, snapshot(account, 'done@example.com', true))
    const notifications = await import('../app-notifications')

    await notifications.syncNotificationsNow({accountUid: account})

    expect(syncCount(account)).toBe(1)
    expect(storeWrites()).toBe(0)
    expect(appInvalidateQueriesMock).not.toHaveBeenCalled()
    expect(notifications.getLocalNotificationSyncStatus(account).lastSyncAtMs).toBe(1_000)
  })

  it('writes and broadcasts when a sync brings back a changed state', async () => {
    const account = uid(0)
    seedAccount(account, snapshot(account, 'new@example.com', false))
    remote[account] = snapshot(account, 'new@example.com', true)
    const notifications = await import('../app-notifications')

    await notifications.syncNotificationsNow({accountUid: account})

    expect(storeWrites()).toBe(1)
    expect(storeData[STORE_KEY].accounts[account].snapshot).toEqual(remote[account])
    expect(appInvalidateQueriesMock.mock.calls.map(([key]) => key)).toEqual([
      [queryKeys.NOTIFICATION_INBOX, account],
      [queryKeys.NOTIFICATION_READ_STATE, account],
      [queryKeys.NOTIFICATION_SYNC_STATUS, account],
      [queryKeys.NOTIFICATION_CONFIG, NOTIFY_HOST, account],
    ])
  })

  it('writes and broadcasts a sync error once when it appears and once when it clears', async () => {
    const account = uid(0)
    seedAccount(account, snapshot(account, 'done@example.com', true))
    const notifications = await import('../app-notifications')
    const sync = async () => {
      appStoreMock.set.mockClear()
      appInvalidateQueriesMock.mockClear()
      await notifications.syncNotificationsNow({accountUid: account})
      return {writes: storeWrites(), broadcasts: appInvalidateQueriesMock.mock.calls.length}
    }

    fetchMock.mockRejectedValueOnce(new Error('network down')).mockRejectedValueOnce(new Error('network down'))
    expect(await sync()).toEqual({writes: 1, broadcasts: 4})
    expect(notifications.getLocalNotificationSyncStatus(account).lastSyncError).toBe('network down')
    expect(await sync()).toEqual({writes: 0, broadcasts: 0})
    expect(await sync()).toEqual({writes: 1, broadcasts: 4})
    expect(notifications.getLocalNotificationSyncStatus(account).lastSyncError).toBeNull()
  })
})
