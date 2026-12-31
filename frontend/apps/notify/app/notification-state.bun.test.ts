import {mkdtempSync, rmSync} from 'fs'
import {tmpdir} from 'os'
import {afterEach, beforeEach, describe, expect, it, mock} from 'bun:test'
import {cleanup, getAllNotifications, getInboxRegisteredAccounts, initDatabase, insertNotification} from './db'
import {isNotificationEventRead} from '@shm/shared/models/notification-read-logic'
import {
  applyNotificationActionsForAccount,
  findReadRegressions,
  getNotificationStateSnapshot,
} from './notification-state'

const sendEmailMock = mock(async () => undefined)

mock.module('./mailer', () => ({
  sendEmail: sendEmailMock,
}))

function insertTestNotification(accountId: string, feedEventId: string, eventAtMs: number, siteUid: string) {
  insertNotification(accountId, feedEventId, eventAtMs, {
    feedEventId,
    eventAtMs,
    reason: 'reply',
    eventType: 'comment',
    author: {uid: 'author-a', name: 'Author', icon: null},
    target: {uid: siteUid, path: ['post'], name: 'Post'},
    commentId: `${feedEventId}-comment`,
    sourceId: null,
    citationType: null,
  })
}

/** A client that understands per-space watermarks. */
const NEW_CLIENT = {siteReadMarks: true}

function readStatusOf(accountId: string, readState: Parameters<typeof isNotificationEventRead>[0]['readState']) {
  return Object.fromEntries(
    getAllNotifications(accountId).map((notification) => [
      notification.feedEventId,
      isNotificationEventRead({
        readState,
        eventId: notification.feedEventId,
        eventAtMs: notification.eventAtMs,
        siteUid: notification.target.uid,
      }),
    ]),
  )
}

describe('notification state service', () => {
  let dataDir: string

  beforeEach(async () => {
    dataDir = mkdtempSync(`${tmpdir()}/seed-notification-state-`)
    process.env.DATA_DIR = dataDir
    sendEmailMock.mockClear()
    await initDatabase()
  })

  afterEach(() => {
    cleanup()
    rmSync(dataDir, {recursive: true, force: true})
  })

  it('applies shared actions to canonical notify-service state', async () => {
    const accountId = 'account-state-1'

    insertTestNotification(accountId, 'event-1', 2000, 'site-a')

    const nextState = await applyNotificationActionsForAccount(
      accountId,
      [
        {
          type: 'mark-event-read',
          eventId: 'event-1',
          eventAtMs: 2000,
        },
        {
          type: 'set-config',
          email: 'User@Example.com',
          createdAtMs: 1_700_000_000_000,
        },
      ],
      NEW_CLIENT,
    )

    expect(nextState.inbox.notifications).toHaveLength(1)
    expect(nextState.readState.markAllReadAtMs).toBeNull()
    expect(nextState.readState.siteReadAtMs).toEqual({'site-a': 2000})
    expect(nextState.readState.readEvents).toEqual([])
    expect(nextState.config.email).toBe('user@example.com')
    expect(nextState.config.verifiedTime).toBeNull()
    expect(nextState.config.verificationSendTime).toBe(new Date(1_700_000_000_000).toISOString())
    expect(sendEmailMock).toHaveBeenCalledTimes(1)

    const persistedState = getNotificationStateSnapshot(accountId, NEW_CLIENT)
    expect(persistedState.inbox.notifications).toHaveLength(1)
    expect(persistedState.readState.siteReadAtMs).toEqual({'site-a': 2000})
    expect(persistedState.readState.readEvents).toEqual([])
    expect(persistedState.config.email).toBe('user@example.com')
  })

  it('registers inbox delivery when notification state is fetched', () => {
    const accountId = 'account-state-register'

    expect(getInboxRegisteredAccounts()).toEqual([])

    const snapshot = getNotificationStateSnapshot(accountId)

    expect(snapshot.accountId).toBe(accountId)
    expect(getInboxRegisteredAccounts()).toEqual([accountId])
  })

  it('filters site-scoped inbox pages on the notify service', () => {
    const accountId = 'account-state-site-filter'

    insertTestNotification(accountId, 'event-1', 4000, 'site-a')
    insertTestNotification(accountId, 'event-2', 3000, 'site-b')
    insertTestNotification(accountId, 'event-3', 2000, 'site-a')

    const firstPage = getNotificationStateSnapshot(accountId, {
      siteUid: 'site-a',
      limit: 1,
    })

    expect(firstPage.inbox.notifications.map((notification) => notification.feedEventId)).toEqual(['event-1'])
    expect(firstPage.inbox.hasMore).toBe(true)
    expect(firstPage.inbox.oldestEventAtMs).toBe(4000)

    const secondPage = getNotificationStateSnapshot(accountId, {
      siteUid: 'site-a',
      limit: 1,
      beforeMs: firstPage.inbox.oldestEventAtMs ?? undefined,
    })

    expect(secondPage.inbox.notifications.map((notification) => notification.feedEventId)).toEqual(['event-3'])
    expect(secondPage.inbox.hasMore).toBe(false)
  })

  it('marks one space read with a watermark of its own and leaves the account-wide one alone', async () => {
    const accountId = 'account-state-site-read'

    insertTestNotification(accountId, 'event-1', 1000, 'site-a')
    insertTestNotification(accountId, 'event-2', 2000, 'site-a')
    insertTestNotification(accountId, 'event-3', 3000, 'site-b')

    const nextState = await applyNotificationActionsForAccount(
      accountId,
      [{type: 'mark-site-read', siteUid: 'site-a'}],
      {siteUid: 'site-a', ...NEW_CLIENT},
    )

    expect(nextState.inbox.notifications.map((notification) => notification.feedEventId)).toEqual([
      'event-2',
      'event-1',
    ])
    expect(nextState.readState.markAllReadAtMs).toBeNull()
    expect(nextState.readState.siteReadAtMs).toEqual({'site-a': 2000})
    expect(nextState.readState.readEvents).toEqual([])

    const globalState = getNotificationStateSnapshot(accountId, NEW_CLIENT)
    expect(globalState.readState.markAllReadAtMs).toBeNull()
    expect(readStatusOf(accountId, globalState.readState)).toEqual({
      'event-1': true,
      'event-2': true,
      'event-3': false,
    })
  })

  it('leaves an older notification of another space unread when it arrives after a space was marked read', async () => {
    const accountId = 'account-state-late-arrival'

    insertTestNotification(accountId, 'event-a1', 1000, 'site-a')
    insertTestNotification(accountId, 'event-a2', 5000, 'site-a')
    await applyNotificationActionsForAccount(accountId, [{type: 'mark-site-read', siteUid: 'site-a'}], NEW_CLIENT)

    // Sync delivers these late: both are older than the newest thing read in site-a.
    insertTestNotification(accountId, 'event-b-late', 3000, 'site-b')
    insertTestNotification(accountId, 'event-a-late', 2000, 'site-a')

    const state = getNotificationStateSnapshot(accountId, NEW_CLIENT)
    expect(readStatusOf(accountId, state.readState)).toEqual({
      'event-a1': true,
      'event-a2': true,
      // The reader never saw this one, and never said anything about site-b.
      'event-b-late': false,
      // Same space, under its watermark: read, as an old event after "mark all as read" always was.
      'event-a-late': true,
    })
  })

  it('advances a space watermark past notifications of other spaces that share a time or are unread', async () => {
    const accountId = 'account-state-mixed-bucket'

    insertTestNotification(accountId, 'event-1', 2000, 'site-a')
    insertTestNotification(accountId, 'event-2', 2000, 'site-b')
    insertTestNotification(accountId, 'event-3', 3000, 'site-a')

    const nextState = await applyNotificationActionsForAccount(
      accountId,
      [{type: 'mark-site-read', siteUid: 'site-a'}],
      {siteUid: 'site-a', ...NEW_CLIENT},
    )

    expect(nextState.readState.markAllReadAtMs).toBeNull()
    expect(nextState.readState.siteReadAtMs).toEqual({'site-a': 3000})
    expect(nextState.readState.readEvents).toEqual([])
    expect(readStatusOf(accountId, nextState.readState)).toEqual({
      'event-1': true,
      'event-2': false,
      'event-3': true,
    })
  })

  it('stops a space watermark at a private notification the signer was not shown', async () => {
    const accountId = 'account-state-private-row'

    insertTestNotification(accountId, 'event-1', 1000, 'site-a')
    insertNotification(accountId, 'event-private', 2000, {
      feedEventId: 'event-private',
      eventAtMs: 2000,
      reason: 'mention',
      eventType: 'comment',
      author: {uid: 'author-a', name: 'Author', icon: null},
      target: {uid: 'site-a', path: ['post'], name: 'Post'},
      commentId: 'event-private-comment',
      sourceId: null,
      citationType: null,
      private: true,
    } as Parameters<typeof insertNotification>[3])
    insertTestNotification(accountId, 'event-3', 3000, 'site-a')

    // A delegated session key: not shown the private row, so "mark all as read" must not read it.
    const nextState = await applyNotificationActionsForAccount(
      accountId,
      [{type: 'mark-site-read', siteUid: 'site-a'}],
      {siteUid: 'site-a', includePrivate: false, ...NEW_CLIENT},
    )

    expect(nextState.readState.siteReadAtMs).toEqual({'site-a': 1000})
    expect(nextState.readState.readEvents).toEqual([{eventId: 'event-3', eventAtMs: 3000}])
    const all = getAllNotifications(accountId, {includePrivate: true})
    expect(
      Object.fromEntries(
        all.map((n) => [
          n.feedEventId,
          isNotificationEventRead({
            readState: nextState.readState,
            eventId: n.feedEventId,
            eventAtMs: n.eventAtMs,
            siteUid: n.target.uid,
          }),
        ]),
      ),
    ).toEqual({'event-1': true, 'event-private': false, 'event-3': true})
  })

  it('gives a client that knows no space watermarks the same answer as explicit reads', async () => {
    const accountId = 'account-state-old-client'

    insertTestNotification(accountId, 'event-1', 1000, 'site-a')
    insertTestNotification(accountId, 'event-2', 2000, 'site-b')
    insertTestNotification(accountId, 'event-3', 3000, 'site-a')

    // An old client sends the same action and reads the answer with the old rule: watermark or listed.
    const oldClientState = await applyNotificationActionsForAccount(accountId, [
      {type: 'mark-site-read', siteUid: 'site-a'},
    ])

    expect(oldClientState.readState.siteReadAtMs).toBeUndefined()
    expect(oldClientState.readState.markAllReadAtMs).toBeNull()
    expect(oldClientState.readState.readEvents).toEqual([
      {eventId: 'event-3', eventAtMs: 3000},
      {eventId: 'event-1', eventAtMs: 1000},
    ])
    expect(getNotificationStateSnapshot(accountId).readState.readEvents).toEqual(oldClientState.readState.readEvents)

    // Its unread toggle still lands on the stored per-space watermark.
    const afterToggle = await applyNotificationActionsForAccount(accountId, [
      {type: 'mark-event-unread', eventId: 'event-1', eventAtMs: 1000, otherLoadedEvents: []},
    ])
    expect(afterToggle.readState.readEvents).toEqual([{eventId: 'event-3', eventAtMs: 3000}])
    expect(readStatusOf(accountId, getNotificationStateSnapshot(accountId, NEW_CLIENT).readState)).toEqual({
      'event-1': false,
      'event-2': false,
      'event-3': true,
    })
  })

  it('keeps an account-wide watermark set before space watermarks, and what it covers', async () => {
    const accountId = 'account-state-legacy-watermark'

    insertTestNotification(accountId, 'event-1', 1000, 'site-a')
    insertTestNotification(accountId, 'event-2', 2000, 'site-b')
    insertTestNotification(accountId, 'event-3', 3000, 'site-b')
    await applyNotificationActionsForAccount(accountId, [{type: 'mark-all-read', markAllReadAtMs: 2000}], NEW_CLIENT)

    const nextState = await applyNotificationActionsForAccount(
      accountId,
      [{type: 'mark-site-read', siteUid: 'site-b'}],
      NEW_CLIENT,
    )

    expect(nextState.readState.markAllReadAtMs).toBe(2000)
    expect(nextState.readState.siteReadAtMs).toEqual({'site-b': 3000})
    expect(readStatusOf(accountId, nextState.readState)).toEqual({'event-1': true, 'event-2': true, 'event-3': true})
  })

  it('keeps every other notification read when a client marks one unread from a partial list', async () => {
    const accountId = 'account-state-unread-partial'

    // Two spaces, read in full: the watermark covers everything.
    insertTestNotification(accountId, 'event-1', 1000, 'site-a')
    insertTestNotification(accountId, 'event-2', 2000, 'site-b')
    insertTestNotification(accountId, 'event-3', 3000, 'site-b')
    insertTestNotification(accountId, 'event-4', 4000, 'site-a')
    insertTestNotification(accountId, 'event-5', 5000, 'site-b')
    const readState = await applyNotificationActionsForAccount(
      accountId,
      [
        {type: 'mark-site-read', siteUid: 'site-a'},
        {type: 'mark-site-read', siteUid: 'site-b'},
      ],
      NEW_CLIENT,
    )
    expect(readState.readState.siteReadAtMs).toEqual({'site-a': 4000, 'site-b': 5000})

    // The web app only loads the space it shows, so its unread toggle lists site-a events alone.
    const nextState = await applyNotificationActionsForAccount(
      accountId,
      [
        {
          type: 'mark-event-unread',
          eventId: 'event-1',
          eventAtMs: 1000,
          otherLoadedEvents: [{eventId: 'event-4', eventAtMs: 4000}],
        },
      ],
      NEW_CLIENT,
    )

    expect(readStatusOf(accountId, nextState.readState)).toEqual({
      'event-1': false,
      'event-2': true,
      'event-3': true,
      'event-4': true,
      'event-5': true,
    })
    // Only the space of the toggled event moved; the other space keeps its watermark.
    expect(nextState.readState.markAllReadAtMs).toBeNull()
    expect(nextState.readState.siteReadAtMs).toEqual({'site-a': 999, 'site-b': 5000})
    expect(nextState.readState.readEvents).toEqual([{eventId: 'event-4', eventAtMs: 4000}])
  })

  it('places the unread toggle at the time the service holds for the event', async () => {
    const accountId = 'account-state-unread-time'

    insertTestNotification(accountId, 'event-1', 1000, 'site-a')
    insertTestNotification(accountId, 'event-2', 2000, 'site-a')
    await applyNotificationActionsForAccount(accountId, [{type: 'mark-site-read', siteUid: 'site-a'}], NEW_CLIENT)

    // A client with a different time for the event must not leave it covered by the watermark.
    const nextState = await applyNotificationActionsForAccount(
      accountId,
      [{type: 'mark-event-unread', eventId: 'event-1', eventAtMs: 1500, otherLoadedEvents: []}],
      NEW_CLIENT,
    )

    expect(readStatusOf(accountId, nextState.readState)).toEqual({'event-1': false, 'event-2': true})
  })

  it('finds the notifications a read-state write turned back to unread, oldest first', () => {
    const notifications = [
      {feedEventId: 'event-3', eventAtMs: 3000},
      {feedEventId: 'event-1', eventAtMs: 1000},
      {feedEventId: 'event-2', eventAtMs: 2000},
    ].map((event) => ({...event, target: {uid: 'site-a'}})) as Parameters<typeof findReadRegressions>[2]

    const regressed = findReadRegressions(
      {markAllReadAtMs: 3000, readEvents: []},
      {markAllReadAtMs: null, readEvents: [{eventId: 'event-2', eventAtMs: 2000}]},
      notifications,
    )

    expect(regressed).toEqual(['event-1', 'event-3'])
  })
})
