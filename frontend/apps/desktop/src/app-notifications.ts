import {NOTIFY_SERVICE_HOST} from '@shm/shared/constants'
import {normalizeNotifyServiceUrl} from '@shm/shared/notify-url'
import {
  applyNotificationActions,
  getNotificationState,
  isPrivateSpaceNotCovered,
  type NotificationSigner,
} from '@shm/shared/models/notification-service'
import {
  createEmptyNotificationState,
  reduceNotificationState,
  notifyServiceSendsEmail,
  reduceNotificationStateActions,
  type NotificationConfigState,
  type NotificationMutationAction,
  type NotificationReadState,
  type NotificationStateSnapshot,
  type QueuedNotificationAction,
} from '@shm/shared/models/notification-state'
import {countUnreadNotificationsBySite} from '@shm/shared/models/notification-read-logic'
import {queryKeys} from '@shm/shared/models/query-keys'
import {base58btc} from 'multiformats/bases/base58'
import {isAnyWindowFocused} from './app-focus'
import {grpcClient} from './app-grpc'
import {appInvalidateQueries} from './app-invalidation'
import {appStore} from './app-store.mts'
import * as log from './logger'

const NOTIFICATIONS_STORE_KEY = 'NotificationsState-v001'
const NOTIFY_SERVICE_HOST_KEY = 'NotifyServiceHost'
const SYNC_INTERVAL_MS = 30_000
const SYNC_DEBOUNCE_MS = 1_000
// While an account's email verification is pending, sync more aggressively so we
// notice when the user clicks the verification link (and reflect the verified
// state + saved email) within a few seconds instead of waiting a full interval.
const PENDING_VERIFICATION_SYNC_MS = 3_000

/**
 * One entry of the store: an account's notifications at one notify service. The entry keyed by the account uid
 * alone is the account's default service (the vault's, or the app's). An entry for the service of a space's own
 * site carries `serviceHost`, and is keyed by `scopeKey`.
 */
type AccountNotificationsState = {
  accountUid?: string
  serviceHost?: string
  snapshot: NotificationStateSnapshot
  pendingActions: QueuedNotificationAction[]
  lastSyncAtMs: number | null
  lastSyncError: string | null
}

type NotificationsStore = {
  version: 1
  accounts: Record<string, AccountNotificationsState>
}

type NotificationSyncStatus = {
  accountId: string
  dirty: boolean
  lastSyncAtMs: number | null
  lastSyncError: string | null
}

type NotificationReadMutationResult = NotificationReadState &
  NotificationSyncStatus & {
    readStateChanged: boolean
    syncStatusChanged: boolean
  }

type NotificationConfigResponse = NotificationConfigState & {
  isNotifyServerConnected: boolean
  syncError: string | null
  /** Whether the service sends email at all. When it doesn't, the app shows no email settings for it. */
  emailEnabled: boolean
}

/** Names whose notifications are meant: the account's default service, or the service of a space's own site. */
export type NotificationScopeInput = {accountUid: string; serviceHost?: string | null}

/** The store key of an account at a notify service. `serviceHost` is empty for the account's default service. */
export function scopeKey(accountUid: string, serviceHost?: string | null): string {
  const host = normalizeNotifyServiceUrl(serviceHost)
  return host ? `${accountUid}@${host}` : accountUid
}

function scopeOf(key: string): {accountUid: string; serviceHost: string | null} {
  const entry = store.accounts[key]
  if (entry?.serviceHost) return {accountUid: entry.accountUid ?? key, serviceHost: entry.serviceHost}
  const pending = pendingScopes.get(key)
  if (pending) return pending
  return {accountUid: key, serviceHost: null}
}

// Scopes named by a caller before their store entry exists.
const pendingScopes = new Map<string, {accountUid: string; serviceHost: string}>()

/** Resolves a caller's scope to its store key, remembering which account and service the key stands for. */
function keyForScope(input: NotificationScopeInput): string {
  const host = normalizeNotifyServiceUrl(input.serviceHost)
  const key = scopeKey(input.accountUid, host)
  if (host && !store.accounts[key]) pendingScopes.set(key, {accountUid: input.accountUid, serviceHost: host})
  return key
}

type NotificationIngestStatus = {
  cursorEventId: null
  accountCount: number
  lastPollAtMs: number | null
  lastError: string | null
  isPolling: boolean
}

function loadStore(): NotificationsStore {
  const raw = appStore.get(NOTIFICATIONS_STORE_KEY) as NotificationsStore | undefined
  if (raw?.version === 1 && raw.accounts && typeof raw.accounts === 'object') {
    return raw
  }
  return {
    version: 1,
    accounts: {},
  }
}

function writeStore() {
  appStore.set(NOTIFICATIONS_STORE_KEY, store)
}

/** Returns the app-wide notify service host: the stored override, or the built-in default. */
export function getNotifyServiceHostDefault(): string | null {
  const stored = appStore.get(NOTIFY_SERVICE_HOST_KEY) as string | undefined
  const host = stored !== undefined ? stored : NOTIFY_SERVICE_HOST
  return normalizeNotifyServiceUrl(host)
}

/** The notify server URL synced from the connected remote vault (matches the web vault), if any. */
async function getVaultNotifyHost(): Promise<string | null> {
  try {
    const res = await grpcClient.daemon.getVaultNotificationServer({})
    return res.url?.trim() || null
  } catch {
    return null
  }
}

async function resolveNotifyHost(notifyServiceHost: string | undefined): Promise<string> {
  const explicit = notifyServiceHost?.trim()
  const vaultHost = await getVaultNotifyHost()
  const fallback = getNotifyServiceHostDefault()
  // Prefer the synced vault notification server URL so background syncs hit the
  // same notify server the web vault and the UI use; fall back to the local
  // default (appStore / NOTIFY_SERVICE_HOST, seeded from the renderer).
  const host = normalizeNotifyServiceUrl(explicit || vaultHost || fallback)
  if (!host) {
    throw new Error('Notify service host is not configured')
  }
  return host
}

// Cache of accountUid (public key) -> daemon key name for signing. The daemon
// signs by key NAME, which is not necessarily the public key (e.g. imported
// keys keep their original name), so we must resolve it.
const signingKeyNameCache = new Map<string, string>()

async function resolveSigningKeyName(accountUid: string): Promise<string> {
  const cached = signingKeyNameCache.get(accountUid)
  if (cached) return cached
  try {
    const {keys} = await grpcClient.daemon.listKeys({})
    const match = keys.find((key) => key.publicKey === accountUid)
    const name = match?.name || accountUid
    signingKeyNameCache.set(accountUid, name)
    return name
  } catch {
    return accountUid
  }
}

/** Builds a NotificationSigner that signs with a local account key via the daemon. */
export function buildDesktopSigner(accountUid: string): NotificationSigner {
  return {
    publicKey: Uint8Array.from(base58btc.decode(accountUid)),
    sign: async (data: Uint8Array) => {
      const signingKeyName = await resolveSigningKeyName(accountUid)
      const signed = await grpcClient.daemon.signData({
        signingKeyName,
        data: Uint8Array.from(data),
      })
      return Uint8Array.from(signed.signature)
    },
  }
}

function areReadEventsEqual(
  left: Array<{eventId: string; eventAtMs: number}>,
  right: Array<{eventId: string; eventAtMs: number}>,
) {
  if (left.length !== right.length) return false
  return left.every((event, index) => {
    const other = right[index]
    return other && event.eventId === other.eventId && event.eventAtMs === other.eventAtMs
  })
}

function areSiteReadMarksEqual(left: Record<string, number> = {}, right: Record<string, number> = {}) {
  const leftKeys = Object.keys(left)
  if (leftKeys.length !== Object.keys(right).length) return false
  return leftKeys.every((siteUid) => left[siteUid] === right[siteUid])
}

function hasReadStateChanged(previous: NotificationReadState, next: NotificationReadState) {
  return (
    previous.markAllReadAtMs !== next.markAllReadAtMs ||
    !areReadEventsEqual(previous.readEvents, next.readEvents) ||
    !areSiteReadMarksEqual(previous.siteReadAtMs, next.siteReadAtMs)
  )
}

function hasSyncStatusChanged(previous: NotificationSyncStatus, next: NotificationSyncStatus) {
  return (
    previous.dirty !== next.dirty ||
    previous.lastSyncAtMs !== next.lastSyncAtMs ||
    previous.lastSyncError !== next.lastSyncError
  )
}

function invalidateAllNotificationQueries(key: string) {
  const {accountUid} = scopeOf(key)
  appInvalidateQueries([queryKeys.NOTIFICATION_INBOX, accountUid])
  appInvalidateQueries([queryKeys.NOTIFICATION_READ_STATE, accountUid])
  appInvalidateQueries([queryKeys.NOTIFICATION_SYNC_STATUS, accountUid])
  const notifyServiceHost = getNotifyServiceHostDefault()
  if (notifyServiceHost) {
    appInvalidateQueries([queryKeys.NOTIFICATION_CONFIG, notifyServiceHost, accountUid])
  }
}

function toReadState(snapshot: NotificationStateSnapshot): NotificationReadState {
  return snapshot.readState
}

function toSyncStatus(key: string): NotificationSyncStatus {
  const account = getOrCreateAccountState(key)
  return {
    accountId: scopeOf(key).accountUid,
    dirty: account.pendingActions.length > 0,
    lastSyncAtMs: account.lastSyncAtMs,
    lastSyncError: account.lastSyncError,
  }
}

function toConfigResponse(key: string, notifyServiceHost?: string): NotificationConfigResponse {
  const account = getOrCreateAccountState(key)
  const hasHost = Boolean(account.serviceHost || notifyServiceHost?.trim() || getNotifyServiceHostDefault())
  return {
    ...account.snapshot.config,
    emailEnabled: notifyServiceSendsEmail(account.snapshot),
    isNotifyServerConnected: hasHost && !account.lastSyncError,
    syncError: hasHost ? account.lastSyncError : 'No notification server is configured.',
  }
}

function toReadMutationResult(
  accountUid: string,
  previousReadState: NotificationReadState,
  previousSyncStatus: NotificationSyncStatus,
): NotificationReadMutationResult {
  const nextReadState = toReadState(getOrCreateAccountState(accountUid).snapshot)
  const nextSyncStatus = toSyncStatus(accountUid)
  return {
    ...nextReadState,
    ...nextSyncStatus,
    readStateChanged: hasReadStateChanged(previousReadState, nextReadState),
    syncStatusChanged: hasSyncStatusChanged(previousSyncStatus, nextSyncStatus),
  }
}

function toIngestStatus(): NotificationIngestStatus {
  const accountStates = Object.values(store.accounts)
  const lastPollAtMs = accountStates.reduce<number | null>(
    (latest, account) =>
      account.lastSyncAtMs && (!latest || account.lastSyncAtMs > latest) ? account.lastSyncAtMs : latest,
    null,
  )
  const lastError = accountStates.find((account) => account.lastSyncError)?.lastSyncError ?? null
  return {
    cursorEventId: null,
    accountCount: accountStates.length,
    lastPollAtMs,
    lastError,
    isPolling: syncInFlight.size > 0,
  }
}

let store = loadStore()
let hasStartedSyncLoop = false
let syncIntervalHandle: ReturnType<typeof setTimeout> | null = null
const syncDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
const syncInFlight = new Map<string, Promise<NotificationReadMutationResult>>()
let nextClientActionId = 0

function getOrCreateAccountState(key: string): AccountNotificationsState {
  let account = store.accounts[key]
  if (account) return account
  const scope = scopeOf(key)
  const accountUid = key
  account = {
    ...(scope.serviceHost ? {accountUid: scope.accountUid, serviceHost: scope.serviceHost} : {}),
    snapshot: createEmptyNotificationState(scope.accountUid),
    pendingActions: [],
    lastSyncAtMs: null,
    lastSyncError: null,
  }
  store = {
    ...store,
    accounts: {
      ...store.accounts,
      [accountUid]: account,
    },
  }
  writeStore()
  pendingScopes.delete(key)
  if (hasStartedSyncLoop) {
    scheduleSync(accountUid, 0, 'init-account')
  }
  return account
}

function updateAccountState(
  accountUid: string,
  updater: (current: AccountNotificationsState) => AccountNotificationsState,
) {
  const current = getOrCreateAccountState(accountUid)
  const next = updater(current)
  if (next === current) return current
  store = {
    ...store,
    accounts: {
      ...store.accounts,
      [accountUid]: next,
    },
  }
  writeStore()
  return next
}

function createQueuedAction(action: NotificationMutationAction): QueuedNotificationAction {
  nextClientActionId += 1
  return {
    ...action,
    clientActionId: `${Date.now()}-${nextClientActionId}`,
  }
}

// The notify host the renderer last used for each account. Background syncs and
// debounced post-mutation syncs use this so they hit the SAME notify server the
// UI registered against, instead of falling back to the build-time default
// (which differs between the renderer's Vite env and the main process).
const accountNotifyHostHints = new Map<string, string>()

/**
 * Persists the renderer-provided notify host so every later sync (background or
 * post-mutation) resolves to it. The host is effectively a single app-wide
 * setting, shared with `app-gateway-settings` via `NOTIFY_SERVICE_HOST_KEY`.
 */
function rememberNotifyHost(accountUid: string, notifyServiceHost?: string) {
  const host = notifyServiceHost?.trim()
  if (!host) return
  // A space's own service is fixed by its entry; only the account's default service takes a hint.
  if (scopeOf(accountUid).serviceHost) return
  accountNotifyHostHints.set(accountUid, host)
  if (host !== getNotifyServiceHostDefault()) {
    appStore.set(NOTIFY_SERVICE_HOST_KEY, host)
  }
}

function scheduleSync(
  accountUid: string,
  delayMs = SYNC_DEBOUNCE_MS,
  reason = 'unspecified',
  notifyServiceHost?: string,
) {
  rememberNotifyHost(accountUid, notifyServiceHost)
  const existing = syncDebounceTimers.get(accountUid)
  if (existing) clearTimeout(existing)
  log.debug('Notification sync scheduled', {
    accountUid,
    reason,
    delayMs,
    notifyServiceHost: notifyServiceHost ?? null,
  })
  const handle = setTimeout(() => {
    syncDebounceTimers.delete(accountUid)
    void syncAccount(accountUid, accountNotifyHostHints.get(accountUid))
  }, delayMs)
  syncDebounceTimers.set(accountUid, handle)
}

function enqueueAction(accountUid: string, action: NotificationMutationAction): NotificationReadMutationResult {
  const previousReadState = toReadState(getOrCreateAccountState(accountUid).snapshot)
  const previousSyncStatus = toSyncStatus(accountUid)
  const queuedAction = createQueuedAction(action)
  updateAccountState(accountUid, (current) => ({
    ...current,
    snapshot: reduceNotificationState(current.snapshot, action),
    pendingActions: [...current.pendingActions, queuedAction],
    lastSyncError: null,
  }))
  invalidateAllNotificationQueries(accountUid)
  scheduleSync(accountUid, SYNC_DEBOUNCE_MS, action.type)
  return toReadMutationResult(accountUid, previousReadState, previousSyncStatus)
}

async function runSync(accountUid: string, notifyServiceHost?: string): Promise<NotificationReadMutationResult> {
  const previousReadState = toReadState(getOrCreateAccountState(accountUid).snapshot)
  const previousSyncStatus = toSyncStatus(accountUid)
  const scope = scopeOf(accountUid)
  let host: string
  try {
    // An entry for a space's own service always syncs with that service.
    host = scope.serviceHost ?? (await resolveNotifyHost(notifyServiceHost))
  } catch (error: any) {
    log.warn('Notification sync skipped: no notify host configured', {accountUid})
    updateAccountState(accountUid, (current) => ({
      ...current,
      lastSyncError: error.message,
    }))
    invalidateAllNotificationQueries(accountUid)
    return toReadMutationResult(accountUid, previousReadState, previousSyncStatus)
  }

  const signer = buildDesktopSigner(scope.accountUid)
  const syncStart = Date.now()

  try {
    const remoteState = await getNotificationState(host, signer)
    updateAccountState(accountUid, (current) => ({
      ...current,
      snapshot: reduceNotificationStateActions(
        {
          ...remoteState,
          accountId: current.snapshot.accountId,
        },
        current.pendingActions,
      ),
      lastSyncAtMs: syncStart,
      lastSyncError: null,
    }))

    const pendingBeforeApply = getOrCreateAccountState(accountUid).pendingActions
    if (pendingBeforeApply.length > 0) {
      const appliedState = await applyNotificationActions(host, signer, {
        actions: pendingBeforeApply,
      })
      const appliedIds = new Set(pendingBeforeApply.map((action) => action.clientActionId))
      updateAccountState(accountUid, (current) => {
        const remainingPendingActions = current.pendingActions.filter(
          (action) => !appliedIds.has(action.clientActionId),
        )
        return {
          ...current,
          snapshot: reduceNotificationStateActions(appliedState, remainingPendingActions),
          pendingActions: remainingPendingActions,
          lastSyncAtMs: syncStart,
          lastSyncError: null,
        }
      })
    }
  } catch (error: any) {
    updateAccountState(accountUid, (current) => ({
      ...current,
      lastSyncAtMs: syncStart,
      lastSyncError: error?.message || String(error),
    }))
    log.warn('Notification sync failed', {
      accountUid,
      host,
      error: error?.message || String(error),
    })
  }

  invalidateAllNotificationQueries(accountUid)
  return toReadMutationResult(accountUid, previousReadState, previousSyncStatus)
}

function syncAllAccountsInBackground() {
  for (const accountUid of Object.keys(store.accounts)) {
    void syncAccount(accountUid, accountNotifyHostHints.get(accountUid))
  }
}

/** True when any account has an email pending verification (email set, not yet verified). */
function hasAnyPendingVerification() {
  return Object.values(store.accounts).some((account) => {
    const config = account.snapshot.config
    return Boolean(config.email) && !config.verifiedTime
  })
}

function scheduleNextNotificationSync() {
  const intervalMs = hasAnyPendingVerification()
    ? PENDING_VERIFICATION_SYNC_MS
    : SYNC_INTERVAL_MS * (isAnyWindowFocused() ? 1 : 10)
  syncIntervalHandle = setTimeout(() => {
    syncAllAccountsInBackground()
    if (hasStartedSyncLoop) {
      scheduleNextNotificationSync()
    }
  }, intervalMs)
}

/** Starts the shared desktop notification background sync loop. */
export function startNotificationBackgroundSync() {
  if (hasStartedSyncLoop) return
  hasStartedSyncLoop = true
  if (!syncIntervalHandle) {
    scheduleNextNotificationSync()
  }
  syncAllAccountsInBackground()
}

/** Starts desktop notification read syncing through the unified notification store. */
export function startNotificationReadBackgroundSync() {
  startNotificationBackgroundSync()
}

/** Starts desktop inbox syncing through the unified notification store. */
export function startNotificationInboxBackgroundIngestor() {
  startNotificationBackgroundSync()
}

/** Schedules a fresh sync whenever the configured notify-service host changes. */
export function handleNotifyServiceHostChanged(notifyServiceHost: string) {
  const host = notifyServiceHost.trim()
  for (const [key, entry] of Object.entries(store.accounts)) {
    // The setting is the default service; entries for a space's own service don't follow it.
    if (entry.serviceHost) continue
    void syncAccount(key, host)
  }
}

/** Returns the local optimistic inbox cache for an account. */
export function getLocalNotificationInbox(accountUid: string, serviceHost?: string | null) {
  return getOrCreateAccountState(keyForScope({accountUid, serviceHost})).snapshot.inbox.notifications
}

/**
 * Unread notifications of an account per space, across every notify service the account is synced with on this
 * device: the default one and the own service of each space that was opened here.
 */
export function getLocalUnreadNotificationsBySpace(accountUid: string): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const [key, entry] of Object.entries(store.accounts)) {
    if ((entry.accountUid ?? key) !== accountUid) continue
    const unread = countUnreadNotificationsBySite(entry.snapshot.inbox.notifications, entry.snapshot.readState)
    for (const [spaceUid, count] of Object.entries(unread)) {
      counts[spaceUid] = (counts[spaceUid] ?? 0) + count
    }
  }
  return counts
}

/** Returns the local optimistic read state for an account. */
export function getLocalNotificationReadState(accountUid: string, serviceHost?: string | null) {
  const account = getOrCreateAccountState(keyForScope({accountUid, serviceHost}))
  return {
    ...toReadState(account.snapshot),
    dirty: account.pendingActions.length > 0,
    lastSyncAtMs: account.lastSyncAtMs,
    lastSyncError: account.lastSyncError,
  }
}

/** Returns the local notification sync status for an account. */
export function getLocalNotificationSyncStatus(accountUid: string, serviceHost?: string | null) {
  return toSyncStatus(keyForScope({accountUid, serviceHost}))
}

/** Returns the local optimistic notification config state for an account. */
export function getLocalNotificationConfig(
  accountUid: string,
  notifyServiceHost?: string,
  serviceHost?: string | null,
) {
  if (normalizeNotifyServiceUrl(serviceHost)) return toConfigResponse(keyForScope({accountUid, serviceHost}))
  // The renderer resolves the notify host (vault URL / NOTIFY_SERVICE_HOST) but
  // the main process can't (no Vite env). Learn it from the host the frontend
  // passes here so background syncs have a host to hit; re-sync if it changed.
  const host = notifyServiceHost?.trim()
  const hostChanged = Boolean(host) && host !== accountNotifyHostHints.get(accountUid)
  rememberNotifyHost(accountUid, host)
  if (hostChanged) {
    scheduleSync(accountUid, 0, 'notify-host-learned', host)
  }
  return toConfigResponse(accountUid, notifyServiceHost)
}

/** Queues a read mutation and applies it optimistically in the desktop store. */
export function markNotificationEventRead(input: NotificationScopeInput & {eventId: string; eventAtMs: number}) {
  return enqueueAction(keyForScope(input), {
    type: 'mark-event-read',
    eventId: input.eventId,
    eventAtMs: input.eventAtMs,
  })
}

/** Queues an unread mutation and applies it optimistically in the desktop store. */
export function markNotificationEventUnread(
  input: NotificationScopeInput & {
    eventId: string
    eventAtMs: number
    otherLoadedEvents: Array<{eventId: string; eventAtMs: number}>
  },
) {
  return enqueueAction(keyForScope(input), {
    type: 'mark-event-unread',
    eventId: input.eventId,
    eventAtMs: input.eventAtMs,
    otherLoadedEvents: input.otherLoadedEvents,
  })
}

/**
 * Queues marking every notification of one space read and applies it optimistically to the loaded inbox.
 * Activity is space-scoped, so a global watermark would also mark other spaces' notifications read.
 */
export function markSiteNotificationsRead(input: NotificationScopeInput & {siteUid: string}) {
  return enqueueAction(keyForScope(input), {
    type: 'mark-site-read',
    siteUid: input.siteUid,
  })
}

/** Queues a config update and applies it optimistically in the desktop store. */
export function setLocalNotificationConfig(
  input: NotificationScopeInput & {email: string; notifyServiceHost?: string},
) {
  const key = keyForScope(input)
  const action: NotificationMutationAction = {
    type: 'set-config',
    email: input.email,
    createdAtMs: Date.now(),
  }
  updateAccountState(key, (current) => ({
    ...current,
    snapshot: reduceNotificationState(current.snapshot, action),
    pendingActions: [...current.pendingActions, createQueuedAction(action)],
    lastSyncError: null,
  }))
  invalidateAllNotificationQueries(key)
  scheduleSync(key, 0, 'set-config', input.notifyServiceHost)
  return toConfigResponse(key, input.notifyServiceHost)
}

/** Queues a verification resend and applies it optimistically in the desktop store. */
export function resendLocalNotificationVerification(input: NotificationScopeInput & {notifyServiceHost?: string}) {
  const key = keyForScope(input)
  const action: NotificationMutationAction = {
    type: 'resend-config-verification',
    createdAtMs: Date.now(),
  }
  updateAccountState(key, (current) => ({
    ...current,
    snapshot: reduceNotificationState(current.snapshot, action),
    pendingActions: [...current.pendingActions, createQueuedAction(action)],
    lastSyncError: null,
  }))
  invalidateAllNotificationQueries(key)
  scheduleSync(key, 0, 'resend-config-verification', input.notifyServiceHost)
  return toConfigResponse(key, input.notifyServiceHost)
}

/** Queues a config removal and applies it optimistically in the desktop store. */
export function removeLocalNotificationConfig(input: NotificationScopeInput & {notifyServiceHost?: string}) {
  const key = keyForScope(input)
  const action: NotificationMutationAction = {
    type: 'remove-config',
  }
  updateAccountState(key, (current) => ({
    ...current,
    snapshot: reduceNotificationState(current.snapshot, action),
    pendingActions: [...current.pendingActions, createQueuedAction(action)],
    lastSyncError: null,
  }))
  invalidateAllNotificationQueries(key)
  scheduleSync(key, 0, 'remove-config', input.notifyServiceHost)
  return toConfigResponse(key, input.notifyServiceHost)
}

/** Forces an immediate desktop notification sync for one account. */
/**
 * Asks the notify service of a private space for the account's inbox there, the request the To you tab stands
 * on. True when the service answers, false when it refuses because it does not cover the space, null when it
 * could not be asked.
 */
export async function privateSpaceInboxIsCovered(
  input: NotificationScopeInput & {notifyServiceHost?: string; spaceUid: string},
): Promise<boolean | null> {
  try {
    const host = input.serviceHost ?? (await resolveNotifyHost(input.notifyServiceHost))
    await getNotificationState(host, buildDesktopSigner(input.accountUid), {
      siteUid: input.spaceUid,
      privateSpace: true,
      limit: 1,
    })
    return true
  } catch (error) {
    return isPrivateSpaceNotCovered(error) ? false : null
  }
}

export async function syncNotificationsNow(input: NotificationScopeInput & {notifyServiceHost?: string}) {
  const key = keyForScope(input)
  rememberNotifyHost(key, input.notifyServiceHost)
  return syncAccount(key, input.notifyServiceHost)
}

/** Returns the unified desktop notification sync status used by the old inbox debug API. */
export function getNotificationIngestStatus() {
  return toIngestStatus()
}

async function syncAccount(accountUid: string, notifyServiceHost?: string): Promise<NotificationReadMutationResult> {
  const existing = syncInFlight.get(accountUid)
  if (existing) return existing
  const task = runSync(accountUid, notifyServiceHost).finally(() => {
    syncInFlight.delete(accountUid)
  })
  syncInFlight.set(accountUid, task)
  return task
}
