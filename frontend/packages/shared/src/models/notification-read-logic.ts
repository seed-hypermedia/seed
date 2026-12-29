/**
 * Pure logic for determining whether a notification event has been read.
 * No framework dependencies — usable on any platform.
 */

/** Minimal shape of the read state needed for read checks. */
export type NotificationReadLikeState = {
  /** The account-wide watermark. Only the old global "mark all as read" sets it; nothing advances it any more. */
  markAllReadAtMs: number | null
  readEvents: Array<{eventId: string; eventAtMs: number}>
  /**
   * One watermark per space, keyed by the space's account uid: everything in that space at or before the time is
   * read. Absent in the answer of a notify service older than per-space watermarks.
   */
  siteReadAtMs?: Record<string, number>
}

/** The watermark of one space, or `null` when the space has none. */
export function siteReadWatermark(readState: NotificationReadLikeState | undefined, siteUid: string | undefined) {
  if (!readState?.siteReadAtMs || !siteUid) return null
  const value = readState.siteReadAtMs[siteUid]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function normalizeEventAtMs(eventAtMs: number) {
  return Math.max(0, Math.floor(eventAtMs))
}

function readEventsToMap(readEvents: NotificationReadLikeState['readEvents']) {
  const map: Record<string, number> = {}

  for (const evt of readEvents) {
    if (!evt?.eventId || !Number.isFinite(evt.eventAtMs)) continue
    const normalizedEventAtMs = normalizeEventAtMs(evt.eventAtMs)
    const existingEventAtMs = map[evt.eventId]
    map[evt.eventId] =
      existingEventAtMs === undefined ? normalizedEventAtMs : Math.max(existingEventAtMs, normalizedEventAtMs)
  }

  return map
}

function readEventsFromMap(readEvents: Record<string, number>, markAllReadAtMs: number | null) {
  return Object.entries(readEvents)
    .filter(([, eventAtMs]) => markAllReadAtMs === null || eventAtMs > markAllReadAtMs)
    .sort((left, right) => {
      if (right[1] !== left[1]) return right[1] - left[1]
      return left[0].localeCompare(right[0])
    })
    .map(([eventId, eventAtMs]) => ({
      eventId,
      eventAtMs,
    }))
}

// Read state is checked once per loaded notification, and per-space reads let the read events list grow, so look
// events up in a set built once per list. Read states are never mutated in place, so a list's set stays valid.
const readEventIdSets = new WeakMap<NotificationReadLikeState['readEvents'], Set<string>>()

function getReadEventIds(readEvents: NotificationReadLikeState['readEvents']) {
  let ids = readEventIdSets.get(readEvents)
  if (!ids) {
    ids = new Set(readEvents.map((evt) => evt.eventId))
    readEventIdSets.set(readEvents, ids)
  }
  return ids
}

/**
 * Returns `true` when the given event should be considered read. `siteUid` is the space the notification belongs
 * to (its target's account uid); without it the space's own watermark cannot be applied.
 */
export function isNotificationEventRead(input: {
  readState: NotificationReadLikeState | undefined
  eventId: string
  eventAtMs: number
  siteUid?: string
}) {
  if (!input.readState) return false
  if (input.readState.markAllReadAtMs !== null && input.eventAtMs <= input.readState.markAllReadAtMs) {
    return true
  }
  const siteWatermark = siteReadWatermark(input.readState, input.siteUid)
  if (siteWatermark !== null && input.eventAtMs <= siteWatermark) {
    return true
  }
  return getReadEventIds(input.readState.readEvents).has(input.eventId)
}

/** Counts unread notifications per site, keyed by the account uid of the site each notification belongs to. */
export function countUnreadNotificationsBySite(
  notifications: Array<{feedEventId: string; eventAtMs: number; target: {uid: string}}>,
  readState: NotificationReadLikeState | undefined,
): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const notification of notifications) {
    if (
      isNotificationEventRead({
        readState,
        eventId: notification.feedEventId,
        eventAtMs: notification.eventAtMs,
        siteUid: notification.target.uid,
      })
    ) {
      continue
    }
    counts[notification.target.uid] = (counts[notification.target.uid] ?? 0) + 1
  }
  return counts
}

/**
 * Returns the next read state after marking a single notification event as read.
 */
export function markNotificationEventReadInState(input: {
  readState: NotificationReadLikeState | undefined
  eventId: string
  eventAtMs: number
  siteUid?: string
}): NotificationReadLikeState {
  const currentState = input.readState ?? {markAllReadAtMs: null, readEvents: []}
  const eventAtMs = normalizeEventAtMs(input.eventAtMs)

  if (currentState.markAllReadAtMs !== null && eventAtMs <= currentState.markAllReadAtMs) {
    return currentState
  }
  const siteWatermark = siteReadWatermark(currentState, input.siteUid)
  if (siteWatermark !== null && eventAtMs <= siteWatermark) {
    return currentState
  }

  const readEvents = readEventsToMap(currentState.readEvents)
  const currentEventAtMs = readEvents[input.eventId]
  if (currentEventAtMs !== undefined && currentEventAtMs >= eventAtMs) {
    return currentState
  }

  readEvents[input.eventId] = currentEventAtMs === undefined ? eventAtMs : Math.max(currentEventAtMs, eventAtMs)

  return {
    ...currentState,
    markAllReadAtMs: currentState.markAllReadAtMs,
    readEvents: readEventsFromMap(readEvents, currentState.markAllReadAtMs),
  }
}

/**
 * Returns the next read state after marking a single notification event as unread.
 *
 * An event under a watermark (the account-wide one, its space's, or both) lowers that watermark to just before
 * the event and keeps `otherLoadedEvents` read, so any event in that span that is not listed becomes unread. Under
 * a space's watermark only the listed events of that space are kept, which needs `siteUid` on the event and on
 * the listed ones. Clients pass what they loaded for an optimistic update; the notify service passes its whole
 * inbox, and its answer replaces the client's on the next sync.
 */
export function markNotificationEventUnreadInState(input: {
  readState: NotificationReadLikeState | undefined
  eventId: string
  eventAtMs: number
  siteUid?: string
  otherLoadedEvents: Array<{eventId: string; eventAtMs: number; siteUid?: string}>
}): NotificationReadLikeState {
  const currentState = input.readState ?? {markAllReadAtMs: null, readEvents: []}
  const targetAtMs = normalizeEventAtMs(input.eventAtMs)
  const readEvents = readEventsToMap(currentState.readEvents)
  const globalWatermark = currentState.markAllReadAtMs
  const siteWatermark = siteReadWatermark(currentState, input.siteUid)
  const underGlobal = globalWatermark !== null && targetAtMs <= globalWatermark
  const underSite = siteWatermark !== null && targetAtMs <= siteWatermark

  if (!underGlobal && !underSite) {
    if (!(input.eventId in readEvents)) {
      return currentState
    }
    delete readEvents[input.eventId]
    return {
      ...currentState,
      markAllReadAtMs: globalWatermark,
      readEvents: readEventsFromMap(readEvents, globalWatermark),
    }
  }

  const loweredWatermark = targetAtMs - 1
  delete readEvents[input.eventId]

  for (const other of input.otherLoadedEvents) {
    if (other.eventId === input.eventId) continue
    const otherAtMs = normalizeEventAtMs(other.eventAtMs)
    if (otherAtMs <= loweredWatermark) continue
    const wasUnderGlobal = underGlobal && otherAtMs <= globalWatermark
    const wasUnderSite = underSite && other.siteUid === input.siteUid && otherAtMs <= siteWatermark
    if (wasUnderGlobal || wasUnderSite) {
      const existingEventAtMs = readEvents[other.eventId]
      readEvents[other.eventId] = existingEventAtMs === undefined ? otherAtMs : Math.max(existingEventAtMs, otherAtMs)
    }
  }

  const nextGlobalWatermark = underGlobal ? loweredWatermark : globalWatermark
  const nextState: NotificationReadLikeState = {
    ...currentState,
    markAllReadAtMs: nextGlobalWatermark,
    readEvents: readEventsFromMap(readEvents, nextGlobalWatermark),
  }
  if (underSite && input.siteUid) {
    nextState.siteReadAtMs = {...currentState.siteReadAtMs, [input.siteUid]: loweredWatermark}
  }
  return nextState
}

/**
 * Whether a notification belongs to a site: its target document is owned by the site's account.
 * Without a site every notification matches. The notify server and the desktop inbox share this rule.
 */
/**
 * Whether a notification may be handed to the key that signed a request. A notification about closed content goes
 * only to a signer that could read the content itself: the account's own key. A delegated session key (the web
 * app's, the mobile app's) reads no private content, so it gets no rows about it either.
 */
export function notificationVisibleToSigner(
  notification: {private?: boolean},
  signer: {isAccountKey: boolean},
): boolean {
  return !notification.private || signer.isAccountKey
}

export function notificationMatchesSite(notification: {target: {uid: string}}, siteUid?: string) {
  if (!siteUid) return true
  return notification.target.uid === siteUid
}

/**
 * Returns the next read state after marking each given notification as read, one event at a time.
 * Used for a site-scoped "mark all as read", where a global watermark would also cover other sites.
 */
export function markNotificationsReadInState<State extends NotificationReadLikeState>(
  readState: State,
  notifications: Array<{feedEventId: string; eventAtMs: number; target?: {uid: string}}>,
): State {
  let nextReadState = readState
  for (const notification of notifications) {
    if (
      isNotificationEventRead({
        readState: nextReadState,
        eventId: notification.feedEventId,
        eventAtMs: notification.eventAtMs,
        siteUid: notification.target?.uid,
      })
    ) {
      continue
    }
    nextReadState = {
      ...nextReadState,
      ...markNotificationEventReadInState({
        readState: nextReadState,
        eventId: notification.feedEventId,
        eventAtMs: notification.eventAtMs,
        siteUid: notification.target?.uid,
      }),
    }
  }
  return nextReadState
}

/**
 * Returns the next read state after marking all loaded notifications as read.
 */
export function markAllNotificationsReadInState(input: {
  readState: NotificationReadLikeState | undefined
  markAllReadAtMs: number
}): NotificationReadLikeState {
  const currentState = input.readState ?? {markAllReadAtMs: null, readEvents: []}
  const nextMarkAllReadAtMs = Math.max(currentState.markAllReadAtMs ?? 0, normalizeEventAtMs(input.markAllReadAtMs))
  const readEvents = readEventsToMap(currentState.readEvents)

  return {
    ...currentState,
    markAllReadAtMs: nextMarkAllReadAtMs,
    readEvents: readEventsFromMap(readEvents, nextMarkAllReadAtMs),
  }
}

type SiteNotification = {feedEventId: string; eventAtMs: number; target: {uid: string}}

/**
 * Folds explicit reads into per-space watermarks, given every notification of the account.
 *
 * A space's watermark advances over its own notifications, oldest first, for as long as all of them are read, and
 * the explicit reads it then covers are dropped. So "mark all as read" in one space ends as one number for that
 * space. The account-wide watermark is left alone: advancing it would also mark read whatever arrives late in
 * other spaces, which the reader never saw.
 */
export function compactNotificationReadState<State extends NotificationReadLikeState>(
  readState: State,
  notifications: SiteNotification[],
): State {
  const globalWatermark = readState.markAllReadAtMs
  const siteReadAtMs: Record<string, number> = {}
  for (const [siteUid, value] of Object.entries(readState.siteReadAtMs ?? {})) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    // A space watermark at or below the account-wide one says nothing.
    if (globalWatermark !== null && value <= globalWatermark) continue
    siteReadAtMs[siteUid] = value
  }

  const bySite = new Map<string, SiteNotification[]>()
  for (const notification of notifications) {
    const list = bySite.get(notification.target.uid)
    if (list) list.push(notification)
    else bySite.set(notification.target.uid, [notification])
  }

  bySite.forEach((siteNotifications, siteUid) => {
    const sorted = [...siteNotifications].sort((left, right) => left.eventAtMs - right.eventAtMs)
    let watermark: number | null = siteReadAtMs[siteUid] ?? null
    let index = 0
    while (index < sorted.length) {
      const eventAtMs = sorted[index]!.eventAtMs
      // Notifications that share a time move the watermark together or not at all.
      let end = index
      let allRead = true
      while (end < sorted.length && sorted[end]!.eventAtMs === eventAtMs) {
        const notification = sorted[end]!
        if (!isNotificationEventRead({readState, eventId: notification.feedEventId, eventAtMs, siteUid})) {
          allRead = false
        }
        end++
      }
      if (!allRead) break
      if (watermark === null || eventAtMs > watermark) watermark = eventAtMs
      index = end
    }
    if (watermark !== null && (globalWatermark === null || watermark > globalWatermark)) {
      siteReadAtMs[siteUid] = watermark
    }
  })

  const coveredEventIds = new Set<string>()
  for (const notification of notifications) {
    const watermark = siteReadAtMs[notification.target.uid]
    if (watermark !== undefined && notification.eventAtMs <= watermark) coveredEventIds.add(notification.feedEventId)
  }

  return {
    ...readState,
    siteReadAtMs,
    readEvents: readState.readEvents.filter(
      (readEvent) =>
        (globalWatermark === null || readEvent.eventAtMs > globalWatermark) && !coveredEventIds.has(readEvent.eventId),
    ),
  }
}

/**
 * The read state as a client that knows no per-space watermarks must be given it: every notification a space
 * watermark covers is listed as an explicit read instead.
 */
export function expandSiteReadWatermarks<State extends NotificationReadLikeState>(
  readState: State,
  notifications: SiteNotification[],
): Omit<State, 'siteReadAtMs'> {
  const {siteReadAtMs, ...rest} = readState
  const listed = new Set(readState.readEvents.map((evt) => evt.eventId))
  const readEvents = [...readState.readEvents]
  for (const notification of notifications) {
    if (listed.has(notification.feedEventId)) continue
    if (readState.markAllReadAtMs !== null && notification.eventAtMs <= readState.markAllReadAtMs) continue
    const watermark = siteReadAtMs?.[notification.target.uid]
    if (watermark === undefined || notification.eventAtMs > watermark) continue
    listed.add(notification.feedEventId)
    readEvents.push({eventId: notification.feedEventId, eventAtMs: notification.eventAtMs})
  }
  readEvents.sort((left, right) => right.eventAtMs - left.eventAtMs || left.eventId.localeCompare(right.eventId))
  return {...rest, readEvents}
}
