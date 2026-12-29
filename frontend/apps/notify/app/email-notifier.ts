import {PlainMessage, toPlainMessage} from '@bufbuild/protobuf'
import {Code, ConnectError} from '@connectrpc/connect'
import {decode as cborDecode} from '@ipld/dag-cbor'
import {
  createCommentEmail,
  createDiscussionEmail,
  createMentionEmail,
  createNotificationsEmail,
  createPrivateActivityEmail,
  createReplyEmail,
  Notification,
} from '@shm/emails/notifier'
import {
  HMBlockNode,
  HMComment,
  HMCommentSchema,
  HMDocument,
  HMMetadata,
  HMResource,
  UnpackedHypermediaId,
} from '@seed-hypermedia/client/hm-types'
import {
  createWebHMUrl,
  entityQueryPathToHmIdPath,
  Event,
  getAnnotations,
  hmId,
  normalizeDate,
  UNKNOWN_PROFILE_NAME,
  unpackHmId,
} from '@shm/shared'
import {FeedOrder} from '@shm/shared/client/.generated/activity/v1alpha/activity_pb'
import {DAEMON_HTTP_URL, SITE_BASE_URL} from '@shm/shared/constants'
import {buildEmailSettingsUrl, buildEmailUnsubscribeUrl, getNotifyEmailOrigin} from '@shm/emails/notify-links'
import {createDomainVerifier} from '@shm/shared/models/domain-resolver'
import {
  classifyCommentNotificationForAccount,
  extractMentionedAccountUidsFromComment,
  getMentionedAccountUid,
  getCitationMentionKind,
} from '@shm/shared/models/notification-event-classifier'
import {CID} from 'multiformats'
import {
  getAllEmails,
  claimBatchCommentNotifications,
  getAllNotificationConfigs,
  getBatchNotifierLastProcessedEventId,
  getBatchNotifierLastSendTime,
  getInboxRegisteredAccounts,
  getNotifierLastProcessedEventId,
  setBatchNotifierLastProcessedEventId,
  setBatchNotifierLastSendTime,
  setNotifierLastProcessedEventId,
} from './db'
import {sendEmail} from './mailer'
import {captureErrorReport} from './sentry'
import {getDiscussionNotificationReason, getNotificationDeliveryKind} from './notification-routing'
import type {NotificationDeliveryKind} from './notification-routing'
import {persistNotificationsForInboxAccounts} from './notification-persistence'
import {resolveEmbeddedCommentAuthorUids} from './embedded-comment-authors'
import {resolveNotificationAccount} from './notification-account-resolution'
import {buildNotificationReadRedirectUrl} from './notification-read-redirect'
import {daemonAuth} from './daemon-auth'
import {grpcClient, requestAPI} from './notify-request'
import {
  filterBlobReaders,
  getSpaceUrlForClosedContent,
  resolveEventAccess,
  type CheckBlobReaders,
  type EventAccess,
} from './event-access'
import {setPrivateContentPeerId} from './private-content-peer'
import {createSpaceNotifyServiceResolver} from './space-notify-service'

/**
 * Returns the document of a loaded resource, or null when there is no document to notify about: the resource was
 * redirected, or deleted between the event and its evaluation. Anything else is unexpected and throws.
 */
export function documentFromResource(resource: HMResource): HMDocument | null {
  if (resource.type === 'document') return resource.document
  if (resource.type === 'redirect' || resource.type === 'tombstone') return null
  throw new Error(`Expected document resource, got ${resource.type}`)
}

async function getDocument(id: UnpackedHypermediaId) {
  return documentFromResource(await requestAPI('Resource', id))
}

// Track if notification processing is actually running (survives timeout)
let isNotifProcessingActive = false
let isBatchNotifProcessingActive = false

// Abort controllers for cancelling ongoing work
let currentNotifAbortController: AbortController | null = null
let currentBatchAbortController: AbortController | null = null

const isProd = process.env.NODE_ENV === 'production'

const emailBatchNotifIntervalHours = isProd ? 4 : 0.1 // 6 minute batching for dev
const notificationBackfillMaxAgeMs = 60 * 60 * 1000

const handleImmediateEmailNotificationsIntervalSeconds = 15

// Email links (settings page, unsubscribe, read-redirect) live on the notify site's origin.
const notifyEmailOrigin = getNotifyEmailOrigin()
const fallbackSiteBaseUrl = SITE_BASE_URL.replace(/\/$/, '')
const notifDebugEnabled = process.env.NOTIFY_DEBUG === '1' || process.env.NODE_ENV !== 'production'
const notifVerboseEnabled = process.env.VERBOSE === 'true'

// The daemon restarts on every deploy, so a short outage is routine. One that lasts this long is reported.
const daemonOutageReportAfterMs = 5 * 60 * 1000
const reportedInvalidEventIdentityKeys = new Set<string>()

type NotificationEventMeta = {
  eventId?: string
  eventAtMs: number
}

type NotificationSubscription = {
  id: string
  email: string | null
  adminToken: string | null
  shouldSendEmail: boolean
  /**
   * `private-member` is an account that never registered with this service but is named by a closed event: the
   * server knows who a private space's members are, so they get inbox rows without registering first.
   */
  source: 'notification-config' | 'inbox-registration' | 'legacy-email-subscription' | 'private-member'
  notifyAllMentions: boolean
  notifyAllReplies: boolean
  notifyAllDiscussions: boolean
  notifyOwnedDocChange: boolean
  notifySiteDiscussions: boolean
}

type QueuedNotification = {
  accountId: string
  accountMeta: HMMetadata | null
  adminToken: string
  notif: Notification
  /** The notification is about content only the private members of its space read. */
  closed: boolean
}

type AppendNotification = (
  subscription: NotificationSubscription,
  notif: Notification,
  opts?: {closed?: boolean},
) => Promise<void>

const checkBlobReaders: CheckBlobReaders = async (input) => {
  const response = await grpcClient.accessControl.checkBlobReaders(input)
  return {open: response.open, readers: response.readers}
}

const spaceNotifyService = createSpaceNotifyServiceResolver({
  ownOrigin: (() => {
    try {
      return getNotifyEmailOrigin()
    } catch {
      return null
    }
  })(),
})

/** Subscriptions that may be told about a closed event: accounts, never bare email addresses. */
function closedEventSubscriptions(subscriptions: NotificationSubscription[]) {
  return subscriptions.filter((subscription) => subscription.source !== 'legacy-email-subscription')
}

/**
 * For a closed event, adds an inbox-only subscription for every account the event names that has none. A member
 * of a private space may never have opened it in an app that registered them with this server. Whether each
 * account really is a member is checked afterwards, for registered and unregistered accounts alike.
 */
export function withPrivateMemberSubscriptions(
  subscriptions: NotificationSubscription[],
  access: EventAccess,
  accountIds: Iterable<string | null | undefined>,
): NotificationSubscription[] {
  if (!access.closed) return subscriptions
  const known = new Set(subscriptions.map((subscription) => subscription.id))
  const added: NotificationSubscription[] = []
  for (const accountId of accountIds) {
    if (!accountId || known.has(accountId)) continue
    known.add(accountId)
    added.push({
      id: accountId,
      email: null,
      adminToken: null,
      shouldSendEmail: false,
      source: 'private-member',
      notifyAllMentions: true,
      notifyAllReplies: true,
      notifyAllDiscussions: true,
      notifyOwnedDocChange: false,
      notifySiteDiscussions: false,
    })
  }
  return added.length ? [...subscriptions, ...added] : subscriptions
}

type NotificationsByEmail = Record<string, QueuedNotification[]>

type NotificationCollection = {
  queuedNotifications: QueuedNotification[]
  notificationsByEmail: NotificationsByEmail
}

type EventCursorFingerprint =
  | {kind: 'blob'; cid: string}
  | {kind: 'mention'; cid: string; mentionType: string; target: string}

type EmailIdentity = {
  adminToken: string
  isUnsubscribed: boolean
}

function logNotifDebug(message: string, details?: Record<string, unknown>) {
  if (!notifDebugEnabled) return
  if (details) {
    console.info(`[notify][email] ${message}`, details)
  } else {
    console.info(`[notify][email] ${message}`)
  }
}

function logNotifVerbose(message: string, details?: Record<string, unknown>) {
  if (!notifVerboseEnabled) return
  if (details) {
    console.info(`[notify][verbose] ${message}`, details)
  } else {
    console.info(`[notify][verbose] ${message}`)
  }
}

function logTriggeredNotification(
  subscription: NotificationSubscription,
  notif: Notification,
  deliveryKind: NotificationDeliveryKind,
) {
  const notifWithEvent = notif as Notification & {
    eventId?: string
    eventAtMs?: number
  }
  const authorAccountId =
    'authorAccountId' in notif
      ? notif.authorAccountId
      : 'comment' in notif && notif.comment
        ? notif.comment.author
        : null

  logNotifVerbose('notification triggered', {
    deliveryKind,
    subscriptionAccountId: subscription.id,
    subscriptionEmail: subscription.email,
    subscriptionSource: subscription.source,
    shouldSendEmail: subscription.shouldSendEmail,
    reason: notif.reason,
    eventId: notifWithEvent.eventId,
    eventAtMs: notifWithEvent.eventAtMs,
    targetAccountId: notif.targetId.uid,
    targetPath: notif.targetId.path ?? null,
    commentId: 'comment' in notif && notif.comment ? notif.comment.id : null,
    authorAccountId,
  })
}

function getActionUrlLogDetails(actionUrl: string) {
  try {
    const parsed = new URL(actionUrl)
    return {
      actionUrlHost: parsed.host,
      actionUrlPath: parsed.pathname,
      hasTokenParam: parsed.searchParams.has('token'),
      hasAccountIdParam: parsed.searchParams.has('accountId'),
      hasEventIdParam: parsed.searchParams.has('eventId'),
      hasEventAtMsParam: parsed.searchParams.has('eventAtMs'),
      hasRedirectToParam: parsed.searchParams.has('redirectTo'),
    }
  } catch {
    return {actionUrlParseError: true}
  }
}

/** Logs an operational problem and reports it to Sentry. */
function reportError(message: string) {
  console.error(`${new Date().toISOString()} ${message}`)
  captureErrorReport(message)
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

// What a fetch fails with when nothing accepts the connection: Bun's codes, then Node's.
const connectionFailureCodes = new Set<unknown>(['ConnectionRefused', 'FailedToOpenSocket', 'ECONNREFUSED'])

function getErrorCode(error: unknown) {
  return typeof error === 'object' && error && 'code' in error ? (error as {code?: unknown}).code : undefined
}

/**
 * Returns true when the daemon dependency is temporarily unavailable: it answered "unavailable", or nothing accepted
 * the connection, as happens while it restarts.
 */
export function isTransientGrpcUnavailableError(error: unknown) {
  if (error instanceof ConnectError && error.code === Code.Unavailable) return true
  const code = getErrorCode(error)
  if (code === Code.Unavailable || code === 'unavailable') return true
  // The gRPC client wraps a failed fetch in a ConnectError with code "unknown" and keeps the fetch error as its cause.
  if (connectionFailureCodes.has(code)) return true
  if (error instanceof Error && connectionFailureCodes.has(getErrorCode(error.cause))) return true

  const message = getErrorMessage(error)
  return message === '[unavailable]' || message.startsWith('[unavailable] ')
}

/**
 * Decides when an unreachable dependency is worth a report: once, when failures have continued for `reportAfterMs`
 * without a success in between.
 */
export function createOutageTracker(reportAfterMs: number) {
  let failingSinceMs: number | null = null
  let reported = false
  return {
    /** Records a failure. Returns true when this outage should be reported now. */
    failed(nowMs: number) {
      failingSinceMs ??= nowMs
      if (reported || nowMs - failingSinceMs < reportAfterMs) return false
      reported = true
      return true
    },
    /** Records a success, which ends the outage. */
    recovered() {
      failingSinceMs = null
      reported = false
    },
  }
}

const daemonOutage = createOutageTracker(daemonOutageReportAfterMs)

/** Logs a failure caused by the daemon being unreachable, and reports the outage if it has lasted. */
function noteDaemonUnavailable(message: string) {
  console.warn(`${new Date().toISOString()} ${message}`)
  if (daemonOutage.failed(Date.now())) {
    reportError(`Daemon unreachable for over ${daemonOutageReportAfterMs / 60_000} minutes. Latest failure: ${message}`)
  }
}

function reportProcessingError(message: string, error: unknown) {
  const fullMessage = `${message}: ${getErrorMessage(error)}`
  if (isTransientGrpcUnavailableError(error)) {
    noteDaemonUnavailable(fullMessage)
    return
  }
  reportError(fullMessage)
}

const reportedOldEventIds = new Set<string>()

/** Starts the notify server's background loops for immediate and batched notification processing. */
export async function initEmailNotifier() {
  console.log('Init Email Notifier')

  // Initial run
  try {
    isNotifProcessingActive = true
    currentNotifAbortController = new AbortController()
    await handleEmailNotifications(currentNotifAbortController.signal)
  } catch (err) {
    // Ignore initial errors
  } finally {
    isNotifProcessingActive = false
    currentNotifAbortController = null
  }

  setInterval(() => {
    // Use the active flag, not the promise - this survives timeouts
    if (isNotifProcessingActive) {
      console.log('Email notifications still processing. Skipping round.')
      return
    }

    const timeoutMs = 60_000 // 60 seconds max
    isNotifProcessingActive = true
    currentNotifAbortController = new AbortController()
    const signal = currentNotifAbortController.signal

    const processingPromise = handleEmailNotifications(signal)

    // Set up timeout to abort the work
    const timeoutId = setTimeout(() => {
      currentNotifAbortController?.abort()
      reportError(`Email notification processing timed out after ${timeoutMs}ms`)
    }, timeoutMs)

    // Wait for the actual promise to settle (not just the timeout race)
    processingPromise
      .catch((err: unknown) => {
        // Don't report abort errors - they're expected after timeout
        if (getErrorMessage(err) !== 'Event loading aborted') {
          reportProcessingError('Error handling email notifications', err)
        }
      })
      .finally(() => {
        clearTimeout(timeoutId)
        isNotifProcessingActive = false
        currentNotifAbortController = null
      })
  }, 1000 * handleImmediateEmailNotificationsIntervalSeconds)

  setInterval(() => {
    if (isBatchNotifProcessingActive) return

    const timeoutMs = 120_000 // 120 seconds max for batch processing
    isBatchNotifProcessingActive = true
    currentBatchAbortController = new AbortController()
    const signal = currentBatchAbortController.signal

    const processingPromise = handleBatchNotifications(signal)

    // Set up timeout to abort the work
    const timeoutId = setTimeout(() => {
      currentBatchAbortController?.abort()
      reportError(`Batch notification processing timed out after ${timeoutMs}ms`)
    }, timeoutMs)

    // Wait for the actual promise to settle (not just the timeout race)
    processingPromise
      .catch((err: unknown) => {
        // Don't report abort errors - they're expected after timeout
        if (getErrorMessage(err) !== 'Event loading aborted') {
          reportProcessingError('Error handling batch email notifications', err)
        }
      })
      .finally(() => {
        clearTimeout(timeoutId)
        isBatchNotifProcessingActive = false
        currentBatchAbortController = null
      })
  }, 30_000)
}

async function handleBatchNotifications(signal?: AbortSignal) {
  const lastSendTime = getBatchNotifierLastSendTime()
  const lastProcessedEventId = getBatchNotifierLastProcessedEventId()
  const lastEventId = await getLastEventId()
  if (!lastEventId) {
    reportError('No last event ID found. Verify connection to the daemon and make sure the activity api has events.')
    return
  }
  if (!lastSendTime || !lastProcessedEventId) {
    const resetTime = new Date()
    // we refuse to send all notifications for the whole historical feed. so if we haven't sent any notifications yet, we will do so after the first interval elapses
    reportError(
      'Batch notifier missing cursor values. Setting initial: ' +
        JSON.stringify({
          resetTime: resetTime.toISOString(),
          lastEventId,
        }),
    )
    setBatchNotifierLastSendTime(resetTime)
    setBatchNotifierLastProcessedEventId(lastEventId)
    return
  }
  if (!isValidEventCursorId(lastProcessedEventId)) {
    reportError(
      'Batch notifier had invalid cursor value. Resetting to latest valid event ID: ' +
        JSON.stringify({lastProcessedEventId, lastEventId}),
    )
    setBatchNotifierLastSendTime(new Date())
    setBatchNotifierLastProcessedEventId(lastEventId)
    return
  }
  const nowTime = Date.now()
  const nextSendTime = lastSendTime.getTime() + emailBatchNotifIntervalHours * 60 * 60 * 1000
  if (nextSendTime < nowTime) {
    try {
      await sendBatchNotifications(lastProcessedEventId, signal)
    } catch (error: unknown) {
      reportProcessingError('Error sending batch notifications', error)
    } finally {
      // even if there is an error, we still want to mark the events as processed.
      // so that we don't attempt to process the same events again.
      setBatchNotifierLastSendTime(new Date())
      setBatchNotifierLastProcessedEventId(lastEventId)
    }
  } else {
    console.log(`Next batch notifications will send in ${Math.round((nextSendTime - nowTime) / 1000)} seconds`)
  }
}

const PRIVATE_CONTENT_PEER_REFRESH_MS = 60_000
let privateContentPeerCheckedAt = 0

/**
 * Keeps what the snapshot says about private content true: the daemon's peer ID while it accepts the site service
 * token, nothing otherwise. A daemon that cannot be asked leaves the last answer in place.
 */
export async function refreshPrivateContentPeer(now: number) {
  if (now - privateContentPeerCheckedAt < PRIVATE_CONTENT_PEER_REFRESH_MS) return
  privateContentPeerCheckedAt = now
  if (!daemonAuth.readsClosedContent()) return setPrivateContentPeerId(null)
  try {
    const info = await grpcClient.daemon.getInfo({})
    // A refused token shows only after the request, so ask again whether the daemon is read as the site server.
    setPrivateContentPeerId(daemonAuth.readsClosedContent() ? info.peerId || null : null)
  } catch {
    privateContentPeerCheckedAt = 0
  }
}

async function handleEmailNotifications(signal?: AbortSignal) {
  const startTime = Date.now()
  daemonAuth.offerAgain()
  await refreshPrivateContentPeer(startTime)
  const lastProcessedEventId = getNotifierLastProcessedEventId()
  // logNotifDebug('immediate loop tick', {
  //   hasCursor: Boolean(lastProcessedEventId),
  //   lastProcessedEventId,
  // })
  if (lastProcessedEventId) {
    if (!isValidEventCursorId(lastProcessedEventId)) {
      reportError('Invalid notifier last processed event ID found. Resetting: ' + lastProcessedEventId)
      await resetNotifierLastProcessedEventId()
      return
    }
    await handleImmediateNotificationsAfterEventId(lastProcessedEventId, signal)
    const elapsed = Date.now() - startTime
    if (elapsed > 10_000) {
      console.warn(`handleEmailNotifications took ${elapsed}ms`)
    }
  } else {
    reportError('No last processed event ID found. Resetting last processed event ID')
    await resetNotifierLastProcessedEventId()
  }
}

async function getLastEventId(): Promise<string | undefined> {
  let pageToken: string | undefined
  let skippedInvalidEvents = 0

  for (let pageCount = 0; pageCount < MAX_EVENT_PAGES; pageCount++) {
    const response = await grpcClient.activityFeed.listEvents({
      pageToken,
      pageSize: EVENT_PAGE_SIZE,
      order: FeedOrder.OBSERVED_TIME,
    })
    for (const event of response.events) {
      const plainEvent =
        typeof (event as any).toJson === 'function' ? toPlainMessage(event) : (event as PlainMessage<Event>)
      const lastEventId = getEventId(plainEvent)
      if (lastEventId) {
        if (skippedInvalidEvents > 0) {
          console.warn(`[notify][email] skipped ${skippedInvalidEvents} latest events without valid cursor identity`)
        }
        return lastEventId
      }
      skippedInvalidEvents++
      reportInvalidEventIdentity(plainEvent, 'getLastEventId')
    }
    if (!response.nextPageToken) break
    pageToken = response.nextPageToken
  }

  return undefined
}

async function sendBatchNotifications(lastProcessedEventId: string, signal?: AbortSignal) {
  console.log('Sending batch notifications', lastProcessedEventId)
  const {events, foundCursor, aborted} = await loadEventsAfterEventId(lastProcessedEventId, signal)
  console.log('Batch notifications events to process:', events.length)
  if (!foundCursor && !aborted) {
    // Cursor not found and not aborted - something is wrong with the feed
    console.warn('Batch: cursor not found in feed, processing available events')
  }
  if (events.length === 0) return
  await processBatchNotifications(events)
}

async function resetNotifierLastProcessedEventId() {
  const lastEventId = await getLastEventId()
  if (!lastEventId) return
  reportError('Resetting notifier last processed event ID to ' + lastEventId)
  setNotifierLastProcessedEventId(lastEventId)
}

async function handleImmediateNotificationsAfterEventId(lastProcessedEventId: string, signal?: AbortSignal) {
  const startTime = Date.now()

  const {events, foundCursor, aborted} = await loadEventsAfterEventId(lastProcessedEventId, signal)

  const loadTime = Date.now() - startTime
  if (loadTime > 5000) {
    console.warn(`loadEventsAfterEventId took ${loadTime}ms for ${events.length} events`)
  }

  if (!foundCursor && !aborted && events.length > 0) {
    // Cursor not found but we have events - something is wrong
    // Still process events but log warning
    console.warn('Immediate: cursor not found in feed, processing available events')
  }

  if (events.length === 0) return

  const processStartTime = Date.now()
  try {
    await processImmediateNotifications(events)
  } catch (error: unknown) {
    reportProcessingError('Error handling immediate notifications', error)
  } finally {
    // even if there is an error, we still want to mark the events as processed.
    // so that we don't attempt to process the same events again.
    markEventsAsProcessed(events)

    const processTime = Date.now() - processStartTime
    if (processTime > 5000) {
      console.warn(`processImmediateNotifications took ${processTime}ms for ${events.length} events`)
    }
  }
}

function buildEmailIdentityMap(allEmails: ReturnType<typeof getAllEmails>): Map<string, EmailIdentity> {
  const emailIdentityMap = new Map<string, EmailIdentity>()
  for (const email of allEmails) {
    emailIdentityMap.set(email.email, {
      adminToken: email.adminToken,
      isUnsubscribed: email.isUnsubscribed,
    })
  }
  return emailIdentityMap
}

function getImmediateSubscriptions(emailIdentityMap: Map<string, EmailIdentity>): NotificationSubscription[] {
  const subscriptionsByAccount = new Map<string, NotificationSubscription>()
  const notificationConfigs = getAllNotificationConfigs()
  const inboxRegisteredAccounts = getInboxRegisteredAccounts()
  let verifiedNotificationConfigCount = 0

  for (const config of notificationConfigs) {
    const identity = emailIdentityMap.get(config.email)
    const shouldSendEmail = Boolean(identity && !identity.isUnsubscribed && config.verifiedTime)
    if (config.verifiedTime) {
      verifiedNotificationConfigCount += 1
    }
    subscriptionsByAccount.set(config.accountId, {
      id: config.accountId,
      email: config.email,
      adminToken: identity?.adminToken ?? null,
      shouldSendEmail,
      source: 'notification-config',
      notifyAllMentions: true,
      notifyAllReplies: true,
      notifyAllDiscussions: true,
      notifyOwnedDocChange: false,
      notifySiteDiscussions: false,
    })
  }

  let inboxOnlyCount = 0
  for (const accountId of inboxRegisteredAccounts) {
    if (subscriptionsByAccount.has(accountId)) continue
    subscriptionsByAccount.set(accountId, {
      id: accountId,
      email: null,
      adminToken: null,
      shouldSendEmail: false,
      source: 'inbox-registration',
      notifyAllMentions: true,
      notifyAllReplies: true,
      notifyAllDiscussions: true,
      notifyOwnedDocChange: false,
      notifySiteDiscussions: false,
    })
    inboxOnlyCount += 1
  }

  const subscriptions = Array.from(subscriptionsByAccount.values())
  logNotifVerbose('resolved immediate notification subscriptions', {
    totalSubscriptions: subscriptions.length,
    notificationConfigAccounts: notificationConfigs.length,
    verifiedNotificationConfigs: verifiedNotificationConfigCount,
    inboxRegisteredAccounts: inboxRegisteredAccounts.length,
    inboxOnlyAccounts: inboxOnlyCount,
  })
  return subscriptions
}

function getBatchSubscriptions(
  allEmails: ReturnType<typeof getAllEmails>,
  emailIdentityMap: Map<string, EmailIdentity>,
): NotificationSubscription[] {
  const subscriptions: NotificationSubscription[] = []
  for (const email of allEmails) {
    const identity = emailIdentityMap.get(email.email)
    if (!identity || identity.isUnsubscribed) continue
    for (const subscription of email.subscriptions) {
      subscriptions.push({
        id: subscription.id,
        email: subscription.email,
        adminToken: identity.adminToken,
        shouldSendEmail: true,
        source: 'legacy-email-subscription',
        notifyAllMentions: false,
        notifyAllReplies: false,
        notifyAllDiscussions: false,
        notifyOwnedDocChange: subscription.notifyOwnedDocChange,
        notifySiteDiscussions: subscription.notifySiteDiscussions,
      })
    }
  }
  return subscriptions
}

async function collectNotificationsForEvents({
  events,
  subscriptions,
  deliveryKind,
}: {
  events: PlainMessage<Event>[]
  subscriptions: NotificationSubscription[]
  deliveryKind: NotificationDeliveryKind
}): Promise<NotificationCollection> {
  const notificationsToSend: NotificationsByEmail = {}
  const queuedNotifications: QueuedNotification[] = []
  if (!events.length) {
    return {
      notificationsByEmail: notificationsToSend,
      queuedNotifications,
    }
  }
  if (!subscriptions.length) {
    logNotifVerbose('no notification subscriptions available for event evaluation', {
      deliveryKind,
      eventCount: events.length,
    })
  }

  logNotifDebug('notification evaluation start', {
    eventCount: events.length,
    deliveryKind,
    subscriptions: subscriptions.length,
  })

  const appendNotification: AppendNotification = async (subscription, notif, opts) => {
    if (getNotificationDeliveryKind(notif.reason) !== deliveryKind) return
    const queuedNotification: QueuedNotification = {
      accountId: subscription.id,
      adminToken: subscription.adminToken ?? '',
      accountMeta: null,
      notif,
      closed: opts?.closed === true,
    }
    queuedNotifications.push(queuedNotification)
    if (subscription.shouldSendEmail && subscription.email && subscription.adminToken) {
      notificationsToSend[subscription.email] = notificationsToSend[subscription.email] ?? []
      notificationsToSend[subscription.email]!.push(queuedNotification)
    }
    logTriggeredNotification(subscription, notif, deliveryKind)
  }

  for (const event of events) {
    const eventStartTime = Date.now()
    const eventId = getEventId(event)
    if (!eventId) {
      reportInvalidEventIdentity(event, 'collectNotificationsForEvents')
      continue
    }
    const notificationCountBefore = Object.values(notificationsToSend).reduce((count, items) => count + items.length, 0)
    try {
      await evaluateEventForNotifications(event, subscriptions, appendNotification)
    } catch (error: unknown) {
      reportProcessingError('Error evaluating event for notifications', error)
    }
    const notificationCountAfter = Object.values(notificationsToSend).reduce((count, items) => count + items.length, 0)
    logNotifDebug('event notification result', {
      eventId,
      newNotificationsQueued: notificationCountAfter - notificationCountBefore,
      totalQueued: notificationCountAfter,
    })
    const eventTime = Date.now() - eventStartTime
    if (eventTime > 5000) {
      reportError(`Slow event processing: ${eventId} took ${eventTime}ms (threshold: 5000ms)`)
    }
  }

  return {
    notificationsByEmail: notificationsToSend,
    queuedNotifications,
  }
}

function withImmediateActionUrl(notification: QueuedNotification): QueuedNotification {
  if (
    notification.notif.reason !== 'mention' &&
    notification.notif.reason !== 'reply' &&
    notification.notif.reason !== 'discussion'
  ) {
    return notification
  }

  if (!notification.notif.eventId || !notification.notif.eventAtMs) {
    logNotifDebug('immediate action URL skipped: missing event metadata', {
      accountId: notification.accountId,
      reason: notification.notif.reason,
      eventId: notification.notif.eventId,
      eventAtMs: notification.notif.eventAtMs,
      urlHost: (() => {
        try {
          return new URL(notification.notif.url).host
        } catch {
          return null
        }
      })(),
    })
    return notification
  }

  const actionUrl = buildNotificationReadRedirectUrl({
    notifyServiceHost: notifyEmailOrigin,
    token: notification.adminToken,
    accountId: notification.accountId,
    eventId: notification.notif.eventId,
    eventAtMs: notification.notif.eventAtMs,
    redirectTo: notification.notif.url,
  })
  logNotifDebug('immediate action URL attached', {
    accountId: notification.accountId,
    reason: notification.notif.reason,
    eventId: notification.notif.eventId,
    eventAtMs: notification.notif.eventAtMs,
    ...getActionUrlLogDetails(actionUrl),
  })

  return {
    ...notification,
    notif: {
      ...notification.notif,
      actionUrl,
    },
  }
}

/** Points a closed notification's link at its space, before the read-redirect link is built around it. */
function withClosedContentUrl(notification: QueuedNotification): QueuedNotification {
  if (!notification.closed) return notification
  return {
    ...notification,
    notif: {
      ...notification.notif,
      url: getSpaceUrlForClosedContent(notification.notif.url, notification.notif.targetId.uid),
    },
  }
}

function withActionUrlLogContext(notification: QueuedNotification) {
  if (
    notification.notif.reason !== 'mention' &&
    notification.notif.reason !== 'reply' &&
    notification.notif.reason !== 'discussion'
  ) {
    return {hasActionUrl: false}
  }
  const actionUrl = notification.notif.actionUrl
  if (!actionUrl) {
    return {hasActionUrl: false}
  }
  return {
    hasActionUrl: true,
    ...getActionUrlLogDetails(actionUrl),
  }
}

/** Build an individual email for a single immediate notification using the new mockup-matching templates. */
async function buildImmediateNotificationEmail(
  notification: QueuedNotification,
): Promise<{subject: string; text: string; html: string} | null> {
  const {notif, adminToken} = notification
  // The body links go to the settings page; only the List-Unsubscribe header (RFC 8058 POST) unsubscribes,
  // since link scanners prefetch GET links in the body.
  const unsubscribeUrl = buildEmailSettingsUrl(notifyEmailOrigin, adminToken)

  if (notification.closed) {
    // Mail leaves our control: an email about closed content names the space and links to it, nothing more.
    if (notif.reason !== 'mention' && notif.reason !== 'reply' && notif.reason !== 'discussion') return null
    const spaceMeta = await getAccountMetadata(notif.targetId.uid)
    return createPrivateActivityEmail({
      reason: notif.reason,
      spaceName: spaceMeta?.name || 'a private space',
      actionUrl: notif.actionUrl || notif.url,
      unsubscribeUrl,
      siteUrl: extractSiteOrigin(notif.url),
    })
  }
  const authorName = notif.authorMeta?.name || 'Someone'
  const documentName = notif.targetMeta?.name || 'Untitled Document'
  const siteUrl = extractSiteOrigin(notif.url)

  if (notif.reason === 'mention') {
    const subjectName = notification.accountMeta?.name || 'you'
    return createMentionEmail({
      authorName,
      subjectName,
      documentName,
      source: notif.source,
      commentBlocks: notif.comment?.content || [],
      actionUrl: notif.actionUrl || notif.url,
      unsubscribeUrl,
      siteUrl,
      resolvedNames: notif.resolvedNames,
    })
  }

  if (notif.reason === 'reply') {
    return createReplyEmail({
      authorName,
      documentName,
      commentBlocks: notif.comment.content,
      actionUrl: notif.actionUrl || notif.url,
      unsubscribeUrl,
      siteUrl,
      resolvedNames: notif.resolvedNames,
    })
  }

  if (notif.reason === 'discussion') {
    return createDiscussionEmail({
      authorName,
      documentName,
      commentBlocks: notif.comment.content,
      actionUrl: notif.actionUrl || notif.url,
      unsubscribeUrl,
      siteUrl,
      resolvedNames: notif.resolvedNames,
    })
  }

  // Fallback for any other reason — should not happen for immediate notifications
  return null
}

/** Extract the origin (protocol + host) from a URL. */
function extractSiteOrigin(url: string): string | undefined {
  try {
    return new URL(url).origin
  } catch {
    return undefined
  }
}

async function sendImmediateNotificationEmails(notificationsToSend: NotificationsByEmail) {
  const emailsToSend = Object.entries(notificationsToSend)
  logNotifDebug('immediate notifications ready', {
    uniqueRecipientEmails: emailsToSend.length,
    totalNotifications: emailsToSend.reduce((count, [, notifications]) => count + notifications.length, 0),
  })

  for (const [email, notifications] of emailsToSend) {
    for (const notification of notifications) {
      try {
        const notificationWithAction = withImmediateActionUrl(withClosedContentUrl(notification))
        const notificationEmail = await buildImmediateNotificationEmail(notificationWithAction)
        if (!notificationEmail) continue
        const {subject, text, html} = notificationEmail
        const reason = notificationWithAction.notif.reason
        const unsubscribeUrl = buildEmailUnsubscribeUrl(notifyEmailOrigin, notification.adminToken)
        logNotifDebug('sending immediate notification email', {
          email,
          subject,
          reason,
          ...withActionUrlLogContext(notificationWithAction),
        })
        await sendEmail(email, subject, {text, html}, undefined, {
          unsubscribeUrl,
          feedbackId: reason,
        })
      } catch (error: unknown) {
        reportError(`Error sending immediate notification email to ${email}: ${getErrorMessage(error)}`)
      }
    }
  }
}

async function sendBatchNotificationEmails(notificationsToSend: NotificationsByEmail) {
  const emailsToSend = Object.entries(notificationsToSend)
  logNotifDebug('batch notifications ready', {
    uniqueRecipientEmails: emailsToSend.length,
    totalNotifications: emailsToSend.reduce((count, [, notifications]) => count + notifications.length, 0),
  })

  for (const [email, notifications] of emailsToSend) {
    try {
      const firstNotification = notifications[0]
      if (!firstNotification) continue
      const notificationEmail = await createNotificationsEmail(
        email,
        {adminToken: firstNotification.adminToken},
        notifications,
      )
      if (!notificationEmail) continue
      const {subject, text, html} = notificationEmail
      const batchUnsubscribeUrl = buildEmailUnsubscribeUrl(notifyEmailOrigin, firstNotification.adminToken)
      logNotifDebug('sending batch notification email', {
        email,
        subject,
        notificationsCount: notifications.length,
        reasons: notifications.map((notification) => notification.notif.reason),
      })
      await sendEmail(email, subject, {text, html}, undefined, {
        unsubscribeUrl: batchUnsubscribeUrl,
        feedbackId: 'batch',
      })
    } catch (error: unknown) {
      reportError(`Error sending batch notification email to ${email}: ${getErrorMessage(error)}`)
    }
  }
}

export async function processImmediateNotifications(events: PlainMessage<Event>[]) {
  if (!events.length) return
  domainVerifier.clear()
  const allEmails = getAllEmails()
  const emailIdentityMap = buildEmailIdentityMap(allEmails)
  const subscriptions = getImmediateSubscriptions(emailIdentityMap)
  const notificationCollection = await collectNotificationsForEvents({
    events,
    subscriptions,
    deliveryKind: 'immediate',
  })
  const inboxItems = notificationCollection.queuedNotifications.flatMap((notification) => {
    const notifWithEvent = notification.notif as Notification & {
      eventId?: string
      eventAtMs?: number
    }
    if (!notifWithEvent.eventId || !notifWithEvent.eventAtMs) {
      return []
    }
    return [
      {
        accountId: notification.accountId,
        notif: notification.notif,
        eventId: notifWithEvent.eventId,
        eventAtMs: notifWithEvent.eventAtMs,
        closed: notification.closed,
      },
    ]
  })
  const accepted = persistNotificationsForInboxAccounts(inboxItems)
  const persistedCount = accepted.filter(Boolean).length
  const allowedNotifications = new Set(inboxItems.filter((_, index) => accepted[index]).map((entry) => entry.notif))
  const acceptedEmails: NotificationsByEmail = {}
  for (const [email, notifications] of Object.entries(notificationCollection.notificationsByEmail)) {
    const eligible = notifications.filter((notification) => allowedNotifications.has(notification.notif))
    if (eligible.length) acceptedEmails[email] = eligible
  }
  logNotifVerbose('notification inbox persistence complete', {
    sourceEventCount: events.length,
    queuedNotifications: notificationCollection.queuedNotifications.length,
    emailNotifications: Object.values(notificationCollection.notificationsByEmail).reduce(
      (count, notifications) => count + notifications.length,
      0,
    ),
    inboxItems: inboxItems.length,
    persistedCount,
  })
  await sendImmediateNotificationEmails(acceptedEmails)
}

export async function processBatchNotifications(events: PlainMessage<Event>[]) {
  if (!events.length) return
  domainVerifier.clear()
  const allEmails = getAllEmails()
  const emailIdentityMap = buildEmailIdentityMap(allEmails)
  const subscriptions = getBatchSubscriptions(allEmails, emailIdentityMap)
  const notificationCollection = await collectNotificationsForEvents({
    events,
    subscriptions,
    deliveryKind: 'batch',
  })
  const acceptedEmails: NotificationsByEmail = {}
  for (const [email, notifications] of Object.entries(notificationCollection.notificationsByEmail)) {
    const candidates = notifications.filter(
      (item) => item.notif.reason === 'site-new-discussion' && 'comment' in item.notif && !!item.notif.comment?.id,
    )
    const accepted = claimBatchCommentNotifications(
      candidates.map((item) => ({
        accountId: item.accountId,
        email,
        commentId: 'comment' in item.notif ? item.notif.comment!.id : '',
      })),
    )
    const allowed = new Set(candidates.filter((_, index) => accepted[index]))
    const eligible = notifications.filter((item) => item.notif.reason !== 'site-new-discussion' || allowed.has(item))
    if (eligible.length) acceptedEmails[email] = eligible
  }
  await sendBatchNotificationEmails(acceptedEmails)
  // Batch site-discussion claims are separate from immediate inbox claims.
}

/** Returns the stable notifier cursor ID for activity events with valid identity fields. */
export function getEventId(event: PlainMessage<Event>) {
  const fingerprint = getEventCursorFingerprint(event)
  if (!fingerprint) return undefined
  return formatEventCursorId(fingerprint)
}

function getEventCursorFingerprint(event: PlainMessage<Event>): EventCursorFingerprint | null {
  if (event.data.case === 'newBlob') {
    const cid = normalizeCidString(event.data.value?.cid)
    if (!cid) return null
    return {kind: 'blob', cid}
  }
  if (event.data.case === 'newMention') {
    const mention = event.data.value
    const cid = normalizeCidString(mention?.sourceBlob?.cid)
    const target = normalizeRequiredString(mention?.target)
    if (!cid || !target) return null
    const mentionType = typeof mention?.mentionType === 'string' ? mention.mentionType : ''
    return {kind: 'mention', cid, mentionType, target}
  }
  return null
}

function parseCursorFingerprintFromId(eventId: string): EventCursorFingerprint | null {
  if (eventId.startsWith('blob-')) {
    const cid = normalizeCidString(eventId.slice('blob-'.length))
    if (!cid) return null
    return {kind: 'blob', cid}
  }
  if (eventId.startsWith('mention-')) {
    const withoutPrefix = eventId.slice('mention-'.length)
    const firstDash = withoutPrefix.indexOf('-')
    if (firstDash <= 0) return null
    const cid = normalizeCidString(withoutPrefix.slice(0, firstDash))
    const withoutCid = withoutPrefix.slice(firstDash + 1)
    const secondDash = withoutCid.indexOf('-')
    if (!cid || secondDash < 0) return null
    const mentionType = withoutCid.slice(0, secondDash)
    const target = normalizeRequiredString(withoutCid.slice(secondDash + 1))
    if (!target) return null
    return {kind: 'mention', cid, mentionType, target}
  }
  return null
}

/** Returns whether an activity event matches a stored notifier cursor ID. */
export function matchesCursorEvent(
  event: PlainMessage<Event>,
  eventId: string | undefined,
  lastProcessedEventId: string,
) {
  if (eventId && eventId === lastProcessedEventId) return true
  const cursorFingerprint = parseCursorFingerprintFromId(lastProcessedEventId)
  const eventFingerprint = getEventCursorFingerprint(event)
  if (!cursorFingerprint || !eventFingerprint) return false
  return isSameEventCursorFingerprint(cursorFingerprint, eventFingerprint)
}

function isValidEventCursorId(eventId: string) {
  return parseCursorFingerprintFromId(eventId) !== null
}

function formatEventCursorId(fingerprint: EventCursorFingerprint) {
  if (fingerprint.kind === 'blob') {
    return `blob-${fingerprint.cid}`
  }
  return `mention-${fingerprint.cid}-${fingerprint.mentionType}-${fingerprint.target}`
}

function isSameEventCursorFingerprint(left: EventCursorFingerprint, right: EventCursorFingerprint) {
  if (left.kind !== right.kind || left.cid !== right.cid) return false
  if (left.kind === 'blob' || right.kind === 'blob') return true
  return left.mentionType === right.mentionType && left.target === right.target
}

function normalizeCidString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  try {
    return CID.parse(trimmed).toString()
  } catch {
    return null
  }
}

function normalizeRequiredString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed || null
}

function reportInvalidEventIdentity(event: PlainMessage<Event>, context: string) {
  const details = getInvalidEventIdentityDetails(event)
  const key = `${context}:${JSON.stringify(details)}`
  if (reportedInvalidEventIdentityKeys.has(key)) return
  if (reportedInvalidEventIdentityKeys.size > 5_000) reportedInvalidEventIdentityKeys.clear()
  reportedInvalidEventIdentityKeys.add(key)
  console.warn('[notify][email] skipping event without valid cursor identity', {
    context,
    ...details,
  })
}

function getInvalidEventIdentityDetails(event: PlainMessage<Event>) {
  if (event.data.case === 'newBlob') {
    const blob = event.data.value
    return {
      eventCase: event.data.case,
      account: event.account,
      blobType: blob?.blobType,
      cid: blob?.cid,
      resource: blob?.resource,
      blobId: blob?.blobId == null ? undefined : String(blob.blobId),
    }
  }
  if (event.data.case === 'newMention') {
    const mention = event.data.value
    return {
      eventCase: event.data.case,
      account: event.account,
      sourceBlobCid: mention?.sourceBlob?.cid,
      mentionType: mention?.mentionType,
      sourceType: mention?.sourceType,
      target: mention?.target,
      source: mention?.source,
    }
  }
  return {
    eventCase: event.data.case,
    account: event.account,
  }
}

function getEventAtMs(event: PlainMessage<Event>): number {
  const eventTime = normalizeDate(event.eventTime)
  const observeTime = normalizeDate(event.observeTime)
  if (eventTime && observeTime) {
    return Math.max(eventTime.getTime(), observeTime.getTime())
  }
  if (eventTime) return eventTime.getTime()
  if (observeTime) return observeTime.getTime()
  return Date.now()
}

/**
 * Returns whether an event falls outside the notification replay window.
 */
export function isNotificationEventTooOld(event: PlainMessage<Event>, nowMs: number = Date.now()): boolean {
  return getEventAtMs(event) < nowMs - notificationBackfillMaxAgeMs
}

async function evaluateEventForNotifications(
  event: PlainMessage<Event>,
  allSubscriptions: NotificationSubscription[],
  appendNotification: AppendNotification,
) {
  const eventTime = normalizeDate(event.eventTime)
  const observeTime = normalizeDate(event.observeTime)
  // the "consideration time" is the newest of the event time and the observe time
  const considerationTime =
    eventTime && observeTime ? Math.max(eventTime.getTime(), observeTime.getTime()) : eventTime || observeTime
  if (considerationTime && isNotificationEventTooOld(event)) {
    const eventId = getEventId(event) || 'unknown-event'
    if (!reportedOldEventIds.has(eventId)) {
      if (reportedOldEventIds.size > 5_000) reportedOldEventIds.clear()
      reportedOldEventIds.add(eventId)
      console.warn(`[notify][email] skip old event ${eventId} older than 1 hour`)
    }
    return
  }
  const eventId = getEventId(event)
  if (!eventId) {
    reportInvalidEventIdentity(event, 'evaluateEventForNotifications')
    return
  }
  const eventMeta: NotificationEventMeta = {
    eventId,
    eventAtMs: getEventAtMs(event),
  }
  logNotifDebug('evaluate event', {
    eventId: eventMeta.eventId,
    eventAtMs: eventMeta.eventAtMs,
    eventCase: event.data.case,
    account: event.account,
  })

  const access = await resolveEventAccess(event, {
    readsClosedContent: daemonAuth.readsClosedContent(),
    checkBlobReaders,
  })
  if (!access) {
    logNotifDebug('skip event: no blob to check readers of', {eventId: eventMeta.eventId})
    return
  }
  if (!access.closed) {
    await evaluateReadableEvent(event, allSubscriptions, appendNotification, eventMeta, access)
    return
  }

  // A closed event: collect who it would notify, then keep only those who may read it. The daemon's filter no
  // longer protects this content once notify reads it, so the check is made here, for every recipient.
  const candidates: Array<{subscription: NotificationSubscription; notif: Notification}> = []
  await evaluateReadableEvent(
    event,
    closedEventSubscriptions(allSubscriptions),
    async (subscription, notif) => {
      candidates.push({subscription, notif})
    },
    eventMeta,
    access,
  )
  if (!candidates.length) return
  const readers = await filterBlobReaders(
    access.cid,
    candidates.map(({subscription}) => subscription.id),
    checkBlobReaders,
  )
  for (const {subscription, notif} of candidates) {
    if (!readers.has(subscription.id)) {
      logNotifDebug('skip closed notification: recipient cannot read it', {
        eventId: eventMeta.eventId,
        accountId: subscription.id,
      })
      continue
    }
    await appendNotification(subscription, notif, {closed: true})
  }
}

/** Evaluates an event whose readers are already settled: everyone, or those `access` is checked against after. */
async function evaluateReadableEvent(
  event: PlainMessage<Event>,
  allSubscriptions: NotificationSubscription[],
  appendNotification: AppendNotification,
  eventMeta: NotificationEventMeta,
  access: EventAccess,
) {
  if (event.data.case === 'newMention') {
    logNotifVerbose('new mention event received', {
      eventId: eventMeta.eventId,
      eventAtMs: eventMeta.eventAtMs,
      account: event.account,
      target: event.data.value?.target,
      source: event.data.value?.source,
      sourceType: event.data.value?.sourceType,
      sourceBlobCid: event.data.value?.sourceBlob?.cid,
    })
    logNotifDebug('processing newMention event', {
      eventId: eventMeta.eventId,
      target: event.data.value?.target,
      source: event.data.value?.source,
      sourceType: event.data.value?.sourceType,
      sourceDocument: event.data.value?.sourceDocument,
    })
    await evaluateMentionEventForNotifications(
      event.data.value,
      allSubscriptions,
      appendNotification,
      eventMeta,
      event.account,
      access,
    )
    return
  }

  if (event.data.case === 'newBlob') {
    const blob = event.data.value
    logNotifVerbose('new blob event received', {
      eventId: eventMeta.eventId,
      eventAtMs: eventMeta.eventAtMs,
      account: event.account,
      blobType: blob.blobType,
      cid: blob.cid,
    })
    logNotifDebug('processing newBlob event', {
      eventId: eventMeta.eventId,
      blobType: blob.blobType,
      cid: blob.cid,
    })
    if (blob.blobType === 'Ref') {
      const refStartTime = Date.now()
      const refEvent = await loadRefEvent(event)
      const refTime = Date.now() - refStartTime
      if (refTime > 5000) {
        reportError(`Slow loadRefEvent: ${blob.cid} took ${refTime}ms (threshold: 5000ms)`)
      }
      if (!refEvent) return
      await evaluateDocUpdateForNotifications(refEvent, allSubscriptions, appendNotification, access)
      return
    }

    if (blob.blobType !== 'Comment') return

    const commentStartTime = Date.now()
    const serverComment = await grpcClient.comments.getComment({id: blob.cid})
    const commentTime = Date.now() - commentStartTime
    if (commentTime > 5000) {
      reportError(`Slow getComment: ${blob.cid} took ${commentTime}ms (threshold: 5000ms)`)
    }
    const rawComment = toPlainMessage(serverComment)
    const comment = HMCommentSchema.parse(rawComment)
    // Comment bodies are authoritative even when mention feed events arrive on another page.
    logNotifVerbose('comment blob loaded', {
      eventId: eventMeta.eventId,
      eventAtMs: eventMeta.eventAtMs,
      cid: blob.cid,
      commentId: comment.id,
      commentAuthor: comment.author,
      targetAccount: comment.targetAccount,
      targetPath: comment.targetPath ?? null,
      replyParent: comment.replyParent ?? null,
      threadRoot: comment.threadRoot ?? null,
    })
    await evaluateNewCommentForNotifications(comment, allSubscriptions, appendNotification, eventMeta, access)
  }
}

async function evaluateDocUpdateForNotifications(
  refEvent: {
    newMentions: MentionMap
    isNewDocument: boolean
    openUrl: string
    siteUrl: string | null
    metadata: HMMetadata
    id: UnpackedHypermediaId
    authorId: string
    authorMeta: HMMetadata | null
  },
  registeredSubscriptions: NotificationSubscription[],
  appendNotification: AppendNotification,
  access: EventAccess,
) {
  if (await spaceNotifyService.belongsToAnotherService(refEvent.siteUrl)) return
  const allSubscriptions = withPrivateMemberSubscriptions(
    registeredSubscriptions,
    access,
    Object.keys(refEvent.newMentions),
  )
  for (const sub of allSubscriptions) {
    if (sub.notifyAllMentions && refEvent.newMentions[sub.id]) {
      const subjectAccountMeta = await getAccountMetadata(sub.id)
      appendNotification(sub, {
        reason: 'mention',
        source: 'document',
        authorAccountId: refEvent.authorId,
        authorMeta: refEvent.authorMeta,
        targetMeta: refEvent.metadata,
        subjectAccountId: sub.id,
        subjectAccountMeta,
        targetId: refEvent.id,
        url: refEvent.openUrl,
      })
    }
    // if (sub.notifyOwnedDocChange) {} // TODO: implement this
  }
}

/** Returns the account's configured site URL, or null if none is configured. */
async function getAccountSiteUrl(accountId: string): Promise<string | null> {
  try {
    const accountResult = await requestAPI('Account', accountId)
    if (accountResult.type === 'account') {
      return normalizeSiteBaseUrl(accountResult.metadata?.siteUrl)
    }
  } catch (error: unknown) {
    reportProcessingError(`Error getting account site url ${accountId}`, error)
  }
  return null
}

async function getAccountMetadata(accountId: string): Promise<HMMetadata | null> {
  try {
    const accountResult = await requestAPI('Account', accountId)
    return accountResult.type === 'account' ? accountResult.metadata : null
  } catch (error: unknown) {
    reportProcessingError(`Error getting account metadata ${accountId}`, error)
    return null
  }
}

/** Resolves inline content references to display names for notification emails. */
export async function resolveContentReferenceNames(
  content: HMBlockNode[] | null | undefined,
  resolveReferenceName: (
    id: UnpackedHypermediaId,
    mentionKind?: 'account' | 'document',
  ) => Promise<string | null> = resolveContentReferenceName,
): Promise<Record<string, string> | undefined> {
  if (!content?.length) return undefined

  const names: Record<string, string> = {}
  const links = new Map<string, {id: UnpackedHypermediaId; mentionKind?: 'account' | 'document'}>()
  collectInlineEmbedReferenceLinks(content, links)

  for (const [link, ref] of links) {
    try {
      const name = await resolveReferenceName(ref.id, ref.mentionKind)
      if (name) names[link] = name
    } catch (error: any) {
      reportError(`Error resolving content reference ${link}: ${error.message}`)
    }
  }

  return Object.keys(names).length ? names : undefined
}

function collectInlineEmbedReferenceLinks(
  content: HMBlockNode[],
  links: Map<string, {id: UnpackedHypermediaId; mentionKind?: 'account' | 'document'}>,
) {
  for (const blockNode of content) {
    const annotations = getAnnotations(blockNode.block)
    if (annotations) {
      for (const annotation of annotations) {
        if (annotation.type !== 'Embed' || !annotation.link) continue
        const mentionKind = annotation.attributes?.mentionKind
        const key = mentionKind ? `${mentionKind}:${annotation.link}` : annotation.link
        if (links.has(key)) continue
        const refId = unpackHmId(annotation.link)
        if (refId) links.set(key, {id: refId, mentionKind})
      }
    }
    if (blockNode.children?.length) collectInlineEmbedReferenceLinks(blockNode.children, links)
  }
}

async function resolveContentReferenceName(
  id: UnpackedHypermediaId,
  mentionKind?: 'account' | 'document',
): Promise<string | null> {
  const mentionedAccountUid = getMentionedAccountUid(id)
  if (mentionedAccountUid && mentionKind !== 'document') {
    const metadata = await getAccountMetadata(mentionedAccountUid)
    return metadata?.name?.trim() || UNKNOWN_PROFILE_NAME
  }

  try {
    const metadata = (await requestAPI('ResourceMetadata', id)).metadata
    const metadataName = metadata?.name?.trim()
    if (metadataName) return metadataName
  } catch (error: any) {
    reportError(`Error resolving content reference ${id.id}: ${error.message}`)
  }

  return id.path?.at(-1)?.trim() || 'Untitled Document'
}

function normalizeSiteBaseUrl(siteUrl?: string | null): string | null {
  const normalized = siteUrl?.replace(/\/$/, '') || null
  return normalized || null
}

/** Shared domain verifier backed by the daemon's domain store with in-memory caching. */
const domainVerifier = createDomainVerifier(grpcClient)

/**
 * Extracts the hostname (without protocol) from a full site URL.
 * e.g. "https://example.com" → "example.com"
 */
function extractDomain(siteUrl: string): string | null {
  try {
    return new URL(siteUrl).hostname
  } catch {
    return null
  }
}

/**
 * Builds the correct URL for a resource, using the custom domain when it is
 * verified for the expected account, or falling back to a gateway-style URL.
 *
 * When verified and uid matches siteOwnerUid:
 *   `https://custom-domain.com/path`  (clean, no /hm/{uid})
 * When verified but uid differs (e.g. comment by another author):
 *   `https://custom-domain.com/hm/{uid}/path`  (still on the right domain)
 * When NOT verified:
 *   `https://gateway.com/hm/{uid}/path`
 */
async function buildVerifiedResourceUrl(
  uid: string,
  opts: {
    siteUrl: string | null
    siteOwnerUid: string
    path?: string[] | null
    viewTerm?: string | null
    panel?: string | null
    reply?: string | null
    version?: string | null
    blockRef?: string | null
  },
): Promise<string> {
  if (opts.siteUrl) {
    const domain = extractDomain(opts.siteUrl)
    if (domain) {
      const verified = await domainVerifier.isVerified(domain, opts.siteOwnerUid)
      if (verified) {
        return createWebHMUrl(uid, {
          hostname: opts.siteUrl,
          path: opts.path,
          viewTerm: opts.viewTerm,
          panel: opts.panel,
          reply: opts.reply,
          version: opts.version,
          blockRef: opts.blockRef,
          originHomeId: hmId(opts.siteOwnerUid),
        })
      }
    }
  }
  // Fallback: gateway URL
  return createWebHMUrl(uid, {
    hostname: fallbackSiteBaseUrl,
    path: opts.path,
    viewTerm: opts.viewTerm,
    panel: opts.panel,
    reply: opts.reply,
    version: opts.version,
    blockRef: opts.blockRef,
  })
}

async function evaluateMentionEventForNotifications(
  mentionEvent: any,
  registeredSubscriptions: NotificationSubscription[],
  appendNotification: AppendNotification,
  eventMeta: NotificationEventMeta,
  fallbackAuthorAccountId: string,
  access: EventAccess,
) {
  if (!mentionEvent) {
    logNotifDebug('skip mention: missing mention payload', {
      eventId: eventMeta.eventId,
    })
    return
  }

  const targetId = unpackHmId(mentionEvent.target)
  const targetAccountUid = getMentionedAccountUid(targetId)
  if (!targetId || !targetAccountUid) {
    logNotifDebug('skip mention: target is not an account mention', {
      eventId: eventMeta.eventId,
      target: mentionEvent.target,
      parsedTargetUid: targetId?.uid,
      parsedTargetPath: targetId?.path,
    })
    return
  }
  const allSubscriptions = withPrivateMemberSubscriptions(registeredSubscriptions, access, [targetAccountUid])

  const sourceType = mentionEvent.sourceType?.toLowerCase() || ''
  const isCommentMention = sourceType.startsWith('comment/')
  const sourceHref = isCommentMention && mentionEvent.sourceDocument ? mentionEvent.sourceDocument : mentionEvent.source
  const sourceId = unpackHmId(sourceHref)
  if (!sourceId) {
    logNotifDebug('skip mention: unable to parse source href', {
      eventId: eventMeta.eventId,
      sourceHref,
      sourceType,
    })
    return
  }

  const sourceVersion = !isCommentMention
    ? mentionEvent.sourceBlob?.cid || sourceId.version || null
    : sourceId.version || null
  const sourceDocId = hmId(sourceId.uid, {
    path: sourceId.path,
    version: sourceVersion,
  })
  const isMetadataMention = sourceType.startsWith('metadata/')
  const sourceBlockRef = !isCommentMention && !isMetadataMention ? mentionEvent.sourceContext || null : null
  const notificationTargetId = sourceBlockRef
    ? hmId(sourceDocId.uid, {
        path: sourceDocId.path,
        version: sourceDocId.version,
        blockRef: sourceBlockRef,
      })
    : sourceDocId

  let targetMeta: HMMetadata | null = null
  try {
    targetMeta = (await requestAPI('ResourceMetadata', sourceDocId)).metadata
  } catch (error: any) {
    reportError(`Error getting source metadata for mention ${sourceDocId.id}: ${error.message}`)
  }

  if (!targetMeta?.name && !sourceDocId.path?.length) {
    const sourceAccountMeta = await getAccountMetadata(sourceDocId.uid)
    if (sourceAccountMeta?.name) {
      targetMeta = {
        ...(targetMeta || {}),
        name: sourceAccountMeta.name,
      }
    }
  }

  const authorAccountId = mentionEvent.sourceBlob?.author || fallbackAuthorAccountId
  let effectiveAuthorUid = authorAccountId
  let authorMeta: HMMetadata | null = null
  try {
    const author = await resolveNotificationAccount((uid) => requestAPI('Account', uid), authorAccountId)
    effectiveAuthorUid = author.uid
    authorMeta = author.metadata
  } catch (error: any) {
    reportError(`Error getting mention author ${authorAccountId}: ${error.message}`)
  }

  if (effectiveAuthorUid === targetAccountUid) return

  const siteUrl = await getAccountSiteUrl(sourceDocId.uid)
  if (await spaceNotifyService.belongsToAnotherService(siteUrl)) {
    logNotifDebug('skip mention: the space has its own notify service', {eventId: eventMeta.eventId, siteUrl})
    return
  }

  let mentionUrl: string
  let mentionComment: HMComment | undefined
  let sourceContent: HMBlockNode[] = []
  let mentionResolvedNames: Record<string, string> | undefined
  if (isCommentMention) {
    const sourceCommentId = unpackHmId(mentionEvent.source)
    const commentPath = sourceCommentId?.path?.[0]
    if (!sourceCommentId || !commentPath) {
      return
    }
    try {
      const sourceBlobCid = mentionEvent.sourceBlob?.cid
      if (sourceBlobCid) {
        const serverComment = await grpcClient.comments.getComment({
          id: sourceBlobCid,
        })
        const rawComment = toPlainMessage(serverComment)
        mentionComment = HMCommentSchema.parse(rawComment)
        sourceContent = mentionComment.content
        mentionResolvedNames = await resolveContentReferenceNames(mentionComment.content)
      }
    } catch (error: any) {
      reportError(`Error loading mention comment ${mentionEvent.sourceBlob?.cid}: ${error.message}`)
    }
    // Never send/claim an unresolvable comment mention as a null-comment row.
    // A later retry or the comment blob event can still deliver it.
    if (!mentionComment?.id) return
    mentionUrl = await buildVerifiedResourceUrl(sourceDocId.uid, {
      siteUrl,
      siteOwnerUid: sourceDocId.uid,
      path: sourceDocId.path,
      panel: `comments/${mentionComment.threadRoot || mentionComment.id}`,
      reply: mentionComment.threadRoot ? mentionComment.id : undefined,
    })
  } else {
    const sourceResource = await requestAPI(
      'Resource',
      hmId(sourceId.uid, {
        path: sourceId.path,
        version: mentionEvent.sourceBlob?.cid || sourceId.version || null,
      }),
    )
    // The mentioning document was deleted before we got to it: there is nothing left to point the reader at.
    if (sourceResource.type === 'tombstone') return
    sourceContent = documentFromResource(sourceResource)?.content || []
    mentionUrl = await buildVerifiedResourceUrl(sourceDocId.uid, {
      siteUrl,
      siteOwnerUid: sourceDocId.uid,
      path: sourceDocId.path,
      version: sourceVersion,
      blockRef: sourceBlockRef,
    })
  }

  if (getCitationMentionKind(sourceContent, targetId, mentionEvent.sourceContext) === 'document') return

  for (const sub of allSubscriptions) {
    if (!sub.notifyAllMentions || sub.id !== targetAccountUid) continue
    const subjectAccountMeta = await getAccountMetadata(sub.id)
    await appendNotification(sub, {
      reason: 'mention',
      source: isCommentMention ? 'comment' : 'document',
      authorAccountId,
      authorMeta,
      targetMeta,
      subjectAccountId: sub.id,
      subjectAccountMeta,
      targetId: notificationTargetId,
      url: mentionUrl,
      comment: mentionComment,
      resolvedNames: mentionResolvedNames,
      eventId: eventMeta.eventId,
      eventAtMs: eventMeta.eventAtMs,
    })
    logNotifDebug('mention notification queued', {
      eventId: eventMeta.eventId,
      subscriptionAccountId: sub.id,
      subscriptionEmail: sub.email,
      mentionUrl,
      sourceType,
    })
  }

  const matchingSubscriptions = allSubscriptions.filter((sub) => sub.notifyAllMentions && sub.id === targetAccountUid)
  if (!matchingSubscriptions.length) {
    logNotifDebug('skip mention: no matching subscriptions', {
      eventId: eventMeta.eventId,
      targetAccountId: targetAccountUid,
      totalSubscriptions: allSubscriptions.length,
    })
  }
}

async function evaluateNewCommentForNotifications(
  comment: HMComment,
  registeredSubscriptions: NotificationSubscription[],
  appendNotification: AppendNotification,
  eventMeta: NotificationEventMeta,
  access: EventAccess,
) {
  logNotifDebug('evaluate comment notification', {
    eventId: eventMeta.eventId,
    commentId: comment.id,
    commentAuthor: comment.author,
    targetAccount: comment.targetAccount,
    hasReplyParent: Boolean(comment.replyParent),
  })
  const parentStartTime = Date.now()
  const parentComments = await getParentComments(comment)
  const parentTime = Date.now() - parentStartTime
  if (parentTime > 5000) {
    reportError(
      `Slow getParentComments: ${comment.id} took ${parentTime}ms for ${parentComments.length} parents (threshold: 5000ms)`,
    )
  }
  let commentAuthorMeta: HMMetadata | null = null
  let commentAuthorUid = comment.author
  let targetMeta: HMMetadata | null = null
  let targetAuthorUids: string[] = []
  let targetAccountSiteUrl: string | null = null
  const targetDocId = hmId(comment.targetAccount, {
    path: entityQueryPathToHmIdPath(comment.targetPath),
  })

  try {
    const resolvedAuthor = await resolveNotificationAccount((uid) => requestAPI('Account', uid), comment.author)
    commentAuthorUid = resolvedAuthor.uid
    commentAuthorMeta = resolvedAuthor.metadata
  } catch (error: any) {
    reportError(`Error getting comment author ${comment.author}: ${error.message}`)
  }

  try {
    const targetDocument = await getDocument(targetDocId)
    if (!targetDocument) return
    targetMeta = targetDocument.metadata || null
    targetAuthorUids = Array.isArray(targetDocument.authors)
      ? targetDocument.authors.filter((author): author is string => typeof author === 'string' && author.length > 0)
      : []
  } catch (error: any) {
    reportError(`Error getting target document for ${targetDocId.id}: ${error.message}`)
  }

  if (!targetMeta?.name && !targetDocId.path?.length) {
    const targetAccountMeta = await getAccountMetadata(comment.targetAccount)
    if (targetAccountMeta?.name) {
      targetMeta = {
        ...(targetMeta || {}),
        name: targetAccountMeta.name,
      }
    }
  }

  try {
    const targetAccountResult = await requestAPI('Account', comment.targetAccount)
    if (targetAccountResult.type === 'account') {
      targetAccountSiteUrl = normalizeSiteBaseUrl(targetAccountResult.metadata?.siteUrl)
    }
  } catch (error: any) {
    reportError(`Error getting target account ${comment.targetAccount}: ${error.message}`)
  }

  if (await spaceNotifyService.belongsToAnotherService(targetAccountSiteUrl)) {
    logNotifDebug('skip comment: the space has its own notify service', {
      eventId: eventMeta.eventId,
      siteUrl: targetAccountSiteUrl,
    })
    return
  }

  // Create comment-specific URL for comment-related notifications.
  // The site is the one the target space's account reports.
  // Uses domain verification to produce clean URLs on live custom domains.
  const commentIdParts = comment.id.split('/')
  const commentTSID = commentIdParts[1]
  if (!commentTSID) {
    throw new Error('Invalid comment ID format: ' + comment.id)
  }
  const commentSiteUrl = targetAccountSiteUrl
  const commentUrl = await buildVerifiedResourceUrl(targetDocId.uid, {
    siteUrl: commentSiteUrl,
    siteOwnerUid: comment.targetAccount,
    path: targetDocId.path,
    panel: `comments/${comment.threadRoot || comment.id}`,
    reply: comment.threadRoot ? comment.id : undefined,
  })

  // Get all mentioned users in this comment
  const mentionedUsers = extractMentionedAccountUidsFromComment(comment)
  // Embedding someone's comment addresses them as a mention does, so its author is notified the same way.
  const embeddedCommentAuthors = await resolveEmbeddedCommentAuthorUids(comment.content, async (commentId) => {
    const embeddedComment = await requestAPI('Comment', commentId)
    if (!embeddedComment?.author) return null
    const resolvedAuthor = await resolveNotificationAccount((uid) => requestAPI('Account', uid), embeddedComment.author)
    return resolvedAuthor.uid
  })
  for (const authorUid of embeddedCommentAuthors) mentionedUsers.add(authorUid)
  const resolvedNames = await resolveContentReferenceNames(comment.content)

  // Get the parent comment author for reply notifications
  let parentCommentAuthor: string | null = null
  if (comment.replyParent) {
    try {
      const parentComment = await requestAPI('Comment', comment.replyParent)
      if (parentComment?.author) {
        const resolvedParentAuthor = await resolveNotificationAccount(
          (uid) => requestAPI('Account', uid),
          parentComment.author,
        )
        parentCommentAuthor = resolvedParentAuthor.uid
      }
    } catch (error: any) {
      reportError(`Error getting parent comment ${comment.replyParent}: ${error.message}`)
    }
  }

  const allSubscriptions = withPrivateMemberSubscriptions(registeredSubscriptions, access, [
    ...mentionedUsers,
    parentCommentAuthor,
    ...targetAuthorUids,
  ])

  logNotifVerbose('evaluating comment notification candidates', {
    eventId: eventMeta.eventId,
    eventAtMs: eventMeta.eventAtMs,
    commentId: comment.id,
    commentAuthor: comment.author,
    targetAccount: comment.targetAccount,
    targetPath: comment.targetPath ?? null,
    targetAuthorUids,
    parentCommentAuthor,
    mentionedAccountUids: Array.from(mentionedUsers),
    embeddedCommentAuthorUids: Array.from(embeddedCommentAuthors),
    candidateSubscriptions: allSubscriptions.length,
  })

  const noMentionRecipients = new Set<string>()
  for (const sub of allSubscriptions) {
    // Subscriptions without mention delivery still qualify for their discussion
    // (including the legacy site-discussion batch fallback).
    const commentReason = classifyCommentNotificationForAccount({
      subscriptionAccountUid: sub.id,
      commentAuthorUid: commentAuthorUid,
      targetAccountUid: comment.targetAccount,
      targetAuthorUids,
      isTopLevelComment: !comment.threadRoot,
      parentCommentAuthorUid: parentCommentAuthor,
      mentionedAccountUids: sub.notifyAllMentions ? mentionedUsers : noMentionRecipients,
    })

    logNotifVerbose('comment notification candidate evaluated', {
      eventId: eventMeta.eventId,
      commentId: comment.id,
      subscriptionAccountId: sub.id,
      subscriptionEmail: sub.email,
      subscriptionSource: sub.source,
      shouldSendEmail: sub.shouldSendEmail,
      commentReason,
      notifyAllMentions: sub.notifyAllMentions,
      notifyAllReplies: sub.notifyAllReplies,
      notifyAllDiscussions: sub.notifyAllDiscussions,
    })

    if (commentReason === 'mention' && sub.notifyAllMentions) {
      const subjectAccountMeta = await getAccountMetadata(sub.id)
      await appendNotification(sub, {
        reason: 'mention',
        source: 'comment',
        authorAccountId: comment.author,
        authorMeta: commentAuthorMeta,
        targetMeta: targetMeta,
        targetId: targetDocId,
        url: commentUrl,
        subjectAccountId: sub.id,
        subjectAccountMeta,
        comment,
        resolvedNames,
        eventId: eventMeta.eventId,
        eventAtMs: eventMeta.eventAtMs,
      })
      logNotifDebug('comment mention notification queued', {
        eventId: eventMeta.eventId,
        subscriptionAccountId: sub.id,
        subscriptionEmail: sub.email,
        commentId: comment.id,
      })
      continue
    }
    if (commentReason === 'reply' && sub.notifyAllReplies) {
      await appendNotification(sub, {
        reason: 'reply',
        comment: comment,
        parentComments: parentComments,
        authorMeta: commentAuthorMeta,
        targetMeta: targetMeta,
        targetId: targetDocId,
        url: commentUrl,
        resolvedNames,
        eventId: eventMeta.eventId,
        eventAtMs: eventMeta.eventAtMs,
      })
      logNotifDebug('reply notification queued', {
        eventId: eventMeta.eventId,
        subscriptionAccountId: sub.id,
        subscriptionEmail: sub.email,
        commentId: comment.id,
        parentCommentAuthor,
      })
      continue
    }
    if (commentReason === 'discussion') {
      const discussionReason = getDiscussionNotificationReason(sub)
      if (!discussionReason) continue
      if (discussionReason === 'discussion') {
        await appendNotification(sub, {
          reason: 'discussion',
          comment: comment,
          parentComments: parentComments,
          authorMeta: commentAuthorMeta,
          targetMeta: targetMeta,
          targetId: targetDocId,
          url: commentUrl,
          resolvedNames,
          eventId: eventMeta.eventId,
          eventAtMs: eventMeta.eventAtMs,
        })
      } else {
        await appendNotification(sub, {
          reason: 'site-new-discussion',
          comment: comment,
          parentComments: parentComments,
          authorMeta: commentAuthorMeta,
          targetMeta: targetMeta,
          targetId: targetDocId,
          url: commentUrl,
          resolvedNames,
        })
      }
      logNotifDebug('discussion notification queued', {
        eventId: eventMeta.eventId,
        subscriptionAccountId: sub.id,
        subscriptionEmail: sub.email,
        reason: discussionReason,
        commentId: comment.id,
      })
    }
  }
}

async function getParentComments(comment: HMComment) {
  const parentComments: HMComment[] = []
  let currentComment = comment
  while (currentComment.replyParent) {
    try {
      const parentCommentRaw = await grpcClient.comments.getComment({
        id: currentComment.replyParent,
      })
      const parentCommentPlain = toPlainMessage(parentCommentRaw)
      const parentComment = HMCommentSchema.parse(parentCommentPlain)
      parentComments.push(parentComment)
      currentComment = parentComment
    } catch (error: any) {
      // Handle ConnectError for NotFound comments gracefully
      if (error?.code === 'not_found' || error?.message?.includes('not found')) {
        console.warn(`Parent comment ${currentComment.replyParent} not found, stopping parent traversal`)
        break // Stop traversing up the parent chain
      }
      // Re-throw other errors
      throw error
    }
  }
  return parentComments
}

function markEventsAsProcessed(events: PlainMessage<Event>[]) {
  const lastProcessedEventId = getNewestEventId(events)
  if (!lastProcessedEventId) return
  console.log('Setting notifier last processed event ID to ' + lastProcessedEventId)
  setNotifierLastProcessedEventId(lastProcessedEventId)
}

function getNewestEventId(events: PlainMessage<Event>[]) {
  for (const event of events) {
    const eventId = getEventId(event)
    if (eventId) return eventId
  }
  return undefined
}

// Maximum pages to fetch when looking for lastProcessedEventId
// This prevents infinite loops if the event ID is no longer in the feed
const MAX_EVENT_PAGES = 100
const EVENT_PAGE_SIZE = 20

// Timeout for individual gRPC calls to prevent hanging
const GRPC_CALL_TIMEOUT_MS = 10_000

async function withGrpcTimeout<T>(promise: Promise<T>, operationName: string): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout>
  const timeoutPromise = new Promise<T>((_, reject) => {
    timeoutId = setTimeout(
      () => reject(new Error(`${operationName} timed out after ${GRPC_CALL_TIMEOUT_MS}ms`)),
      GRPC_CALL_TIMEOUT_MS,
    )
  })
  try {
    return await Promise.race([promise, timeoutPromise])
  } finally {
    clearTimeout(timeoutId!)
  }
}

type LoadEventsResult = {
  events: PlainMessage<Event>[]
  foundCursor: boolean
  aborted: boolean
}

async function loadEventsAfterEventId(lastProcessedEventId: string, signal?: AbortSignal): Promise<LoadEventsResult> {
  if (!isValidEventCursorId(lastProcessedEventId)) {
    reportError(`Invalid notifier cursor "${lastProcessedEventId}". Skipping event load until cursor is reset.`)
    return {events: [], foundCursor: false, aborted: false}
  }

  const startTime = Date.now()
  const eventsAfterEventId: PlainMessage<Event>[] = []
  let currentPageToken: string | undefined
  let pageCount = 0

  while (pageCount < MAX_EVENT_PAGES) {
    // Check if we've been aborted - return what we have instead of throwing
    if (signal?.aborted) {
      const totalTime = Date.now() - startTime
      console.warn(
        `loadEventsAfterEventId aborted after ${pageCount} pages, ${totalTime}ms. ` +
          `Returning ${eventsAfterEventId.length} events collected so far.`,
      )
      return {events: eventsAfterEventId, foundCursor: false, aborted: true}
    }

    pageCount++
    const pageStartTime = Date.now()

    let events: PlainMessage<Event>[]
    let nextPageToken: string | undefined
    try {
      const response = await withGrpcTimeout(
        grpcClient.activityFeed.listEvents({
          pageToken: currentPageToken,
          pageSize: EVENT_PAGE_SIZE,
          order: FeedOrder.OBSERVED_TIME,
        }),
        `listEvents page ${pageCount}`,
      )
      events = response.events.map((e) => toPlainMessage(e))
      nextPageToken = response.nextPageToken
      daemonOutage.recovered()
    } catch (error: unknown) {
      const totalTime = Date.now() - startTime
      const errorMessage = getErrorMessage(error)
      const message =
        `loadEventsAfterEventId failed on page ${pageCount} after ${totalTime}ms: ${errorMessage}. ` +
        `Returning ${eventsAfterEventId.length} events collected so far.`
      if (isTransientGrpcUnavailableError(error)) {
        noteDaemonUnavailable(message)
      } else {
        reportError(message)
      }
      // Return what we have instead of throwing
      return {events: eventsAfterEventId, foundCursor: false, aborted: false}
    }

    const pageTime = Date.now() - pageStartTime
    if (pageTime > 5000) {
      reportError(`Slow gRPC call: listEvents page ${pageCount} took ${pageTime}ms (threshold: 5000ms)`)
    } else if (pageTime > 1000) {
      console.warn(`loadEventsAfterEventId page ${pageCount} took ${pageTime}ms (${events.length} events)`)
    }

    for (const event of events) {
      const eventId = getEventId(event)
      if (!eventId) {
        reportInvalidEventIdentity(event, 'loadEventsAfterEventId')
        continue
      }
      if (matchesCursorEvent(event, eventId, lastProcessedEventId)) {
        const totalTime = Date.now() - startTime
        if (totalTime > 5000) {
          console.log(
            `loadEventsAfterEventId found target after ${pageCount} pages, ${eventsAfterEventId.length} events, ${totalTime}ms`,
          )
        }
        return {events: eventsAfterEventId, foundCursor: true, aborted: false}
      }
      eventsAfterEventId.push(event)
    }

    if (!nextPageToken) break
    currentPageToken = nextPageToken
  }

  const totalTime = Date.now() - startTime

  if (pageCount >= MAX_EVENT_PAGES) {
    reportError(
      `loadEventsAfterEventId hit max pages (${MAX_EVENT_PAGES}) after ${totalTime}ms. ` +
        `lastProcessedEventId "${lastProcessedEventId}" not found. ` +
        `Collected ${eventsAfterEventId.length} newer events.`,
    )
  } else if (eventsAfterEventId.length > 0) {
    reportError(
      `loadEventsAfterEventId exhausted feed after ${pageCount} pages, ${totalTime}ms. ` +
        `lastProcessedEventId "${lastProcessedEventId}" not found in feed. ` +
        `Collected ${eventsAfterEventId.length} events.`,
    )
  }

  return {events: eventsAfterEventId, foundCursor: false, aborted: false}
}

async function loadRefEvent(event: PlainMessage<Event>) {
  if (event.data.case !== 'newBlob') throw new Error('Invalid event for loadRefEvent')
  const blob = event.data.value
  if (!blob) {
    reportInvalidEventIdentity(event, 'loadRefEvent')
    return null
  }
  const refCid = normalizeCidString(blob.cid)
  if (!refCid) {
    reportInvalidEventIdentity(event, 'loadRefEvent')
    return null
  }
  const id = unpackHmId(blob.resource)

  if (!id?.uid) throw new Error('Invalid ref event for resource: ' + blob.resource)

  const refData = await loadRefFromIpfs(refCid)

  const changeCid = normalizeCidString(refData.heads?.[0]?.toString())
  if (!changeCid) return null

  const changeData = await loadRefFromIpfs(changeCid)

  const changedDoc = await getDocument(id)
  if (!changedDoc) return null

  // The space's site is the one its account reports; a document's own siteUrl may be stale.
  const siteUrl = await getAccountSiteUrl(id.uid)

  const openUrl = await buildVerifiedResourceUrl(id.uid, {
    siteUrl,
    siteOwnerUid: id.uid,
    path: id.path,
  })

  const prevVersionId = {
    ...id,
    version:
      changeData.deps && changeData.deps.length > 0
        ? changeData.deps.map((cid: CID) => cid.toString()).join('.')
        : null,
  }

  const isNewDocument = Array.isArray(changeData.deps) && changeData.deps.length === 0

  const currentDocMentions = getMentionsOfDocument(changedDoc)

  let newMentions: MentionMap = currentDocMentions
  // Check if there are previous mentions to compare against
  if (prevVersionId?.version) {
    const prevVersionDoc = await getDocument(prevVersionId)
    if (!prevVersionDoc) return null
    const prevVersionDocMentions = getMentionsOfDocument(prevVersionDoc)
    newMentions = {}
    for (const [blockId, mentions] of Object.entries(currentDocMentions)) {
      const prevMentions = prevVersionDocMentions[blockId]
      if (!prevMentions) {
        // Entirely new block with mentions
        newMentions[blockId] = mentions
      } else {
        // Check for new mentions in existing block
        const addedMentions = new Set(Array.from(mentions).filter((m) => !prevMentions.has(m)))
        if (addedMentions.size > 0) {
          newMentions[blockId] = addedMentions
        }
      }
    }
  }
  // An author may have no profile, or one that has not synced yet. The change still notifies; emails then name the
  // author by account id.
  const authorMeta = await getAccountMetadata(blob.author)
  return {
    id,
    newMentions,
    isNewDocument,
    openUrl,
    siteUrl,
    metadata: changedDoc.metadata,
    authorId: blob.author,
    authorMeta,
  }
}

type MentionMap = Record<string, Set<string>> // block id -> set of account ids

/** Collects person mentions by block, excluding explicit document mentions. */
export function getMentionsOfDocument(document: HMDocument): MentionMap {
  const mentionMap: MentionMap = {}
  extractMentionsFromBlockNodes(document.content, mentionMap)
  return mentionMap
}

function extractMentionsFromBlockNodes(content: HMBlockNode[], mentionMap: MentionMap) {
  for (const blockNode of content) {
    extractMentionsFromBlockNode(blockNode, mentionMap)
  }
}

function extractMentionsFromBlockNode(blockNode: HMBlockNode, mentionMap: MentionMap) {
  const {block, children} = blockNode

  const annotations = getAnnotations(block)
  if (annotations) {
    for (const annotation of annotations) {
      if (annotation.type !== 'Embed' || annotation.attributes?.mentionKind === 'document') continue
      const mentionedAccountUid = getMentionedAccountUid(annotation.link)
      if (!mentionedAccountUid) continue
      mentionMap[block.id] = mentionMap[block.id] ?? new Set()
      mentionMap[block.id]!.add(mentionedAccountUid)
    }
  }
  if (children) extractMentionsFromBlockNodes(children, mentionMap)
}

// Timeout for IPFS fetches to prevent hanging when daemon is slow/unresponsive.
// Without this, a single slow/missing CID can block the entire notification system.
const IPFS_FETCH_TIMEOUT_MS = 5_000

async function loadRefFromIpfs(cid: string): Promise<any> {
  const normalizedCid = normalizeCidString(cid)
  if (!normalizedCid) throw new Error(`Invalid IPFS CID for ref fetch: ${String(cid)}`)

  const url = `${DAEMON_HTTP_URL}/ipfs/${normalizedCid}`

  // Use AbortController for fetch timeout since fetch() doesn't have native timeout
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), IPFS_FETCH_TIMEOUT_MS)

  try {
    const response = await daemonAuth.fetch(url, {signal: controller.signal})

    // Check HTTP status before attempting to decode - a 404/500 would cause CBOR decode errors
    if (!response.ok) {
      throw new Error(`IPFS fetch failed for CID ${normalizedCid}: HTTP ${response.status} ${response.statusText}`)
    }

    const buffer = await response.arrayBuffer()
    return cborDecode(new Uint8Array(buffer))
  } catch (error: any) {
    // Convert AbortError to more descriptive timeout error
    if (error.name === 'AbortError') {
      throw new Error(`IPFS fetch timed out after ${IPFS_FETCH_TIMEOUT_MS}ms for CID ${normalizedCid}`)
    }
    throw error
  } finally {
    clearTimeout(timeoutId)
  }
}
