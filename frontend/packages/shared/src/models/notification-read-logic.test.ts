import {describe, expect, it} from 'vitest'
import {
  compactNotificationReadState,
  countUnreadNotificationsBySite,
  expandSiteReadWatermarks,
  isNotificationEventRead,
  markNotificationEventReadInState,
  markNotificationEventUnreadInState,
  type NotificationReadLikeState,
} from './notification-read-logic'

const notification = (feedEventId: string, eventAtMs: number, siteUid: string) => ({
  feedEventId,
  eventAtMs,
  target: {uid: siteUid},
})

const inbox = [
  notification('a1', 1000, 'site-a'),
  notification('b1', 1500, 'site-b'),
  notification('a2', 2000, 'site-a'),
  notification('b2', 2500, 'site-b'),
  notification('a3', 3000, 'site-a'),
]

function readStatus(readState: NotificationReadLikeState) {
  return Object.fromEntries(
    inbox.map((n) => [
      n.feedEventId,
      isNotificationEventRead({readState, eventId: n.feedEventId, eventAtMs: n.eventAtMs, siteUid: n.target.uid}),
    ]),
  )
}

describe('per-space read watermarks', () => {
  it('reads a notification under the watermark of its own space only', () => {
    const readState = {markAllReadAtMs: null, readEvents: [], siteReadAtMs: {'site-a': 2000}}

    expect(readStatus(readState)).toEqual({a1: true, b1: false, a2: true, b2: false, a3: false})
    expect(countUnreadNotificationsBySite(inbox, readState)).toEqual({'site-a': 1, 'site-b': 2})
  })

  it('ignores space watermarks when the space of the event is not given', () => {
    const readState = {markAllReadAtMs: null, readEvents: [], siteReadAtMs: {'site-a': 2000}}

    expect(isNotificationEventRead({readState, eventId: 'a1', eventAtMs: 1000})).toBe(false)
  })

  it('reads a state without space watermarks as before', () => {
    const readState = {markAllReadAtMs: 1500, readEvents: [{eventId: 'a3', eventAtMs: 3000}]}

    expect(readStatus(readState)).toEqual({a1: true, b1: true, a2: false, b2: false, a3: true})
  })

  it('adds no explicit read for an event its space watermark already covers', () => {
    const readState = {markAllReadAtMs: null, readEvents: [], siteReadAtMs: {'site-a': 2000}}

    expect(markNotificationEventReadInState({readState, eventId: 'a1', eventAtMs: 1000, siteUid: 'site-a'})).toBe(
      readState,
    )
    expect(markNotificationEventReadInState({readState, eventId: 'b1', eventAtMs: 1500, siteUid: 'site-b'})).toEqual({
      markAllReadAtMs: null,
      readEvents: [{eventId: 'b1', eventAtMs: 1500}],
      siteReadAtMs: {'site-a': 2000},
    })
  })

  it('lowers only the watermark of the space whose event is marked unread', () => {
    const readState = {markAllReadAtMs: null, readEvents: [], siteReadAtMs: {'site-a': 3000, 'site-b': 2500}}

    const next = markNotificationEventUnreadInState({
      readState,
      eventId: 'a2',
      eventAtMs: 2000,
      siteUid: 'site-a',
      otherLoadedEvents: inbox.map((n) => ({eventId: n.feedEventId, eventAtMs: n.eventAtMs, siteUid: n.target.uid})),
    })

    expect(next.siteReadAtMs).toEqual({'site-a': 1999, 'site-b': 2500})
    expect(next.readEvents).toEqual([{eventId: 'a3', eventAtMs: 3000}])
    expect(readStatus(next)).toEqual({a1: true, b1: true, a2: false, b2: true, a3: true})
  })

  it('lowers both watermarks when the unread event is under both', () => {
    const readState = {markAllReadAtMs: 1500, readEvents: [], siteReadAtMs: {'site-a': 3000}}

    const next = markNotificationEventUnreadInState({
      readState,
      eventId: 'a1',
      eventAtMs: 1000,
      siteUid: 'site-a',
      otherLoadedEvents: inbox.map((n) => ({eventId: n.feedEventId, eventAtMs: n.eventAtMs, siteUid: n.target.uid})),
    })

    expect(next.markAllReadAtMs).toBe(999)
    expect(next.siteReadAtMs).toEqual({'site-a': 999})
    expect(readStatus(next)).toEqual({a1: false, b1: true, a2: true, b2: false, a3: true})
  })

  it('folds explicit reads into the watermark of each space, never the account-wide one', () => {
    const readState: NotificationReadLikeState = {
      markAllReadAtMs: null,
      readEvents: [
        {eventId: 'a1', eventAtMs: 1000},
        {eventId: 'a2', eventAtMs: 2000},
        {eventId: 'b2', eventAtMs: 2500},
      ],
    }

    const compacted = compactNotificationReadState(readState, inbox)

    expect(compacted.markAllReadAtMs).toBeNull()
    expect(compacted.siteReadAtMs).toEqual({'site-a': 2000})
    // b1 is unread, so site-b gets no watermark and b2 stays listed.
    expect(compacted.readEvents).toEqual([{eventId: 'b2', eventAtMs: 2500}])
    expect(readStatus(compacted)).toEqual(readStatus({...readState, siteReadAtMs: {}}))
  })

  it('moves notifications of one space that share a time together or not at all', () => {
    const sameTime = [notification('x1', 1000, 'site-a'), notification('x2', 1000, 'site-a')]

    const partly = compactNotificationReadState<NotificationReadLikeState>(
      {markAllReadAtMs: null, readEvents: [{eventId: 'x1', eventAtMs: 1000}]},
      sameTime,
    )
    expect(partly.siteReadAtMs).toEqual({})
    expect(partly.readEvents).toEqual([{eventId: 'x1', eventAtMs: 1000}])
  })

  it('lists what space watermarks cover for a client that does not know them', () => {
    const readState = {
      markAllReadAtMs: 1000,
      readEvents: [{eventId: 'b2', eventAtMs: 2500}],
      siteReadAtMs: {'site-a': 2000},
    }

    const expanded = expandSiteReadWatermarks(readState, inbox)

    expect(expanded).toEqual({
      markAllReadAtMs: 1000,
      readEvents: [
        {eventId: 'b2', eventAtMs: 2500},
        {eventId: 'a2', eventAtMs: 2000},
      ],
    })
    // The old rule on the expanded state agrees with the new rule on the stored one.
    expect(
      inbox.map((n) => isNotificationEventRead({readState: expanded, eventId: n.feedEventId, eventAtMs: n.eventAtMs})),
    ).toEqual(Object.values(readStatus(readState)))
  })
})
