import {docHref, mediaUrl, refOf} from '../read/ids'

/** Notification wire row; notify does not currently supply snippet text. */
export type NotificationEvent = {
  feedEventId: string
  eventAtMs: number
  reason: string
  eventType: string
  author: {uid: string; name: string | null; icon: string | null}
  target: {uid: string; path: string[] | null; name: string | null}
  commentId: string | null
  threadRoot?: string | null
  sourceId: string | null
  citationType: 'd' | 'c' | null
}
/** The canonical notification state returned by reads and writes. */
export type Snapshot = {
  accountId: string
  inbox: {notifications: NotificationEvent[]; hasMore: boolean; oldestEventAtMs: number | null}
  config: {
    accountId: string
    email: string | null
    verifiedTime: string | null
    verificationSendTime: string | null
    verificationExpired: boolean
  }
  readState: {
    accountId: string
    markAllReadAtMs: number | null
    readEvents: {eventId: string; eventAtMs: number}[]
    updatedAt: string
  }
}
const textOrNull = (v: unknown) => v === null || typeof v === 'string'
const numberOrNull = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v))
/** Validate the response once at the HTTP boundary, before presenting or trusting ownership fields. */
export function parseSnapshot(body: any): Snapshot {
  const inbox = body?.inbox,
    config = body?.config,
    read = body?.readState
  const valid =
    typeof body?.accountId === 'string' &&
    inbox &&
    config &&
    read &&
    typeof inbox.hasMore === 'boolean' &&
    numberOrNull(inbox.oldestEventAtMs) &&
    typeof config.accountId === 'string' &&
    textOrNull(config.email) &&
    textOrNull(config.verifiedTime) &&
    textOrNull(config.verificationSendTime) &&
    typeof config.verificationExpired === 'boolean' &&
    typeof read.accountId === 'string' &&
    numberOrNull(read.markAllReadAtMs) &&
    typeof read.updatedAt === 'string' &&
    Array.isArray(read.readEvents) &&
    read.readEvents.every(
      (e: any) => typeof e?.eventId === 'string' && typeof e?.eventAtMs === 'number' && Number.isFinite(e.eventAtMs),
    ) &&
    Array.isArray(inbox.notifications) &&
    inbox.notifications.every(
      (e: any) =>
        typeof e?.feedEventId === 'string' &&
        typeof e.eventAtMs === 'number' &&
        Number.isFinite(e.eventAtMs) &&
        e.eventAtMs >= 0 &&
        typeof e.reason === 'string' &&
        typeof e.eventType === 'string' &&
        typeof e.author?.uid === 'string' &&
        textOrNull(e.author.name) &&
        textOrNull(e.author.icon) &&
        typeof e.target?.uid === 'string' &&
        textOrNull(e.target.name) &&
        (e.target.path === null ||
          (Array.isArray(e.target.path) && e.target.path.every((p: unknown) => typeof p === 'string'))) &&
        textOrNull(e.commentId) &&
        (e.threadRoot === undefined || textOrNull(e.threadRoot)) &&
        textOrNull(e.sourceId) &&
        (e.citationType === null || e.citationType === 'd' || e.citationType === 'c'),
    )
  if (!valid) throw new Error('The notification server sent an invalid inbox.')
  return body as Snapshot
}
/** Mobile's supported notification mutations. */
export type NotifyAction =
  | {type: 'mark-event-read'; eventId: string; eventAtMs: number}
  | {type: 'mark-all-read'; markAllReadAtMs: number}
  | {type: 'set-config'; email: string; createdAtMs: number}
  | {type: 'resend-config-verification'; createdAtMs: number}
  | {type: 'remove-config'}
/** Rendered inbox row; grouping and URLs belong to the data module. */
export type ActivityRow = {
  id: string
  at: number
  author: string
  avatar: string
  label: string
  title: string
  href: string
  unread: boolean
}
/** A local calendar day of notifications, newest first. */
export type ActivityDay = {id: string; at: number; rows: ActivityRow[]}
/** Account- and server-scoped screen data; never display retained data for another owner. */
export type ActivityPage = {
  account: string
  server: string
  available: boolean
  days: ActivityDay[]
  unread: number
  email: string
  emailState: string
  emailStatus: string
  hasMore: boolean
}
const reasons: Record<string, string> = {
  mention: 'mentioned you in',
  reply: 'replied to you in',
  discussion: 'started a discussion in',
  'site-new-discussion': 'started a discussion on your site in',
  'site-doc-update': 'updated',
  'user-comment': 'commented in',
}
/** Empty screen data, including the missing-local-key case. */
export function emptyPage(server: string, account: string): ActivityPage {
  return {
    account,
    server,
    available: false,
    days: [],
    unread: 0,
    email: '',
    emailState: 'off',
    emailStatus: 'No email configured',
    hasMore: false,
  }
}
/** Read watermark and explicit read IDs follow the RN client's rules exactly. */
export function isRead(state: Snapshot['readState'] | null, id: string, at: number): boolean {
  return (
    !!state &&
    ((state.markAllReadAtMs !== null && at <= state.markAllReadAtMs) || state.readEvents.some((e) => e.eventId === id))
  )
}
/** Documents use Read's encoded ref route; comment events use the agreed discuss route. */
export function notificationHref(event: NotificationEvent): string {
  if (event.commentId)
    return `/c/${encodeURIComponent(event.target.uid)}/${encodeURIComponent(event.threadRoot || event.commentId)}`
  return docHref(refOf(event.target.uid, event.target.path ?? []))
}
/** Build day groups using Exact's current local UTC offset (minutes east of UTC). */
export function present(snapshot: Snapshot, server: string, offset: number): ActivityPage {
  const groups = new Map<string, ActivityDay>()
  let unread = 0
  for (const event of [...snapshot.inbox.notifications].sort(
    (a, b) => b.eventAtMs - a.eventAtMs || a.feedEventId.localeCompare(b.feedEventId),
  )) {
    const day = new Date(event.eventAtMs + offset * 60_000).toISOString().slice(0, 10)
    const author = event.author.name || 'Someone'
    const row: ActivityRow = {
      id: event.feedEventId,
      at: event.eventAtMs,
      author,
      avatar: mediaUrl(server, event.author.icon, 'S'),
      label: `${author} ${reasons[event.reason] || 'posted in'}`,
      title: event.target.name || 'Untitled document',
      href: notificationHref(event),
      unread: !isRead(snapshot.readState, event.feedEventId, event.eventAtMs),
    }
    if (row.unread) unread++
    const group = groups.get(day) ?? {id: day, at: event.eventAtMs, rows: []}
    group.rows.push(row)
    groups.set(day, group)
  }
  const c = snapshot.config
  const emailState = !c.email ? 'off' : c.verifiedTime ? 'verified' : c.verificationExpired ? 'expired' : 'pending'
  const emailStatus =
    emailState === 'off'
      ? 'No email configured'
      : emailState === 'verified'
        ? `Verified: ${c.email}`
        : `Pending verification: ${c.email}${emailState === 'expired' ? ' (link expired)' : ''}`
  return {
    ...emptyPage(server, snapshot.accountId),
    available: true,
    days: [...groups.values()],
    unread,
    email: c.email || '',
    emailState,
    emailStatus,
    hasMore: snapshot.inbox.hasMore,
  }
}
/** Normalize and validate an email at the user-input boundary. */
export function emailInput(input: string): string {
  const email = input.trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Enter a valid email address.')
  return email
}
