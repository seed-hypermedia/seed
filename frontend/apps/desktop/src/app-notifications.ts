import {NOTIFY_SERVICE_HOST} from '@shm/shared/constants'
import {normalizeNotifyServiceUrl} from '@shm/shared/notify-url'
import {
  applyNotificationActions,
  getNotificationState,
  type NotificationSigner,
} from '@shm/shared/models/notification-service'
import {
  createEmptyNotificationState,
  reduceNotificationState,
  reduceNotificationStateActions,
  type NotificationConfigState,
  type NotificationMutationAction,
  type NotificationReadState,
  type NotificationStateSnapshot,
  type QueuedNotificationAction,
} from '@shm/shared/models/notification-state'
import {queryKeys} from '@shm/shared/models/query-keys'
import isEqual from 'lodash/isEqual'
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
// Right after the user sets an email, sync that account more aggressively so we
// notice when they click the verification link (and reflect the verified state +
// saved email) within a few seconds instead of waiting a full interval. An email
// can stay unverified forever, so this only lasts for a while after it was set.
const PENDING_VERIFICATION_SYNC_MS = 3_000
const PENDING_VERIFICATION_WINDOW_MS = 10 * 60_000

type AccountNotificationsState = {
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

function hasReadStateChanged(previous: NotificationReadState, next: NotificationReadState) {
  return previous.markAllReadAtMs !== next.markAllReadAtMs || !areReadEventsEqual(previous.readEvents, next.readEvents)
}

function hasSyncStatusChanged(previous: NotificationSyncStatus, next: NotificationSyncStatus) {
  return (
    previous.dirty !== next.dirty ||
    previous.lastSyncAtMs !== next.lastSyncAtMs ||
    previous.lastSyncError !== next.lastSyncError
  )
}

function invalidateAllNotificationQueries(accountUid: string) {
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

function toSyncStatus(accountUid: string): NotificationSyncStatus {
  const account = getOrCreateAccountState(accountUid)
  return {
    accountId: accountUid,
    dirty: account.pendingActions.length > 0,
    lastSyncAtMs: account.lastSyncAtMs,
    lastSyncError: account.lastSyncError,
  }
}

function toConfigResponse(accountUid: string, notifyServiceHost?: string): NotificationConfigResponse {
  const account = getOrCreateAccountState(accountUid)
  const hasHost = Boolean(notifyServiceHost?.trim() || getNotifyServiceHostDefault())
  return {
    ...account.snapshot.config,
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
let nextFullSyncAtMs = 0
// Accounts whose email was set in this app session -> when their fast sync ends.
const fastSyncUntilMs = new Map<string, number>()
const syncDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
const syncInFlight = new Map<string, Promise<NotificationReadMutationResult>>()
let nextClientActionId = 0

function getOrCreateAccountState(accountUid: string): AccountNotificationsState {
  let account = store.accounts[accountUid]
  if (account) return account
  account = {
    snapshot: createEmptyNotificationState(accountUid),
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

/**
 * Stores what a sync brought back and returns whether anything changed. Most syncs
 * return the state we already have: those only move `lastSyncAtMs`, which stays in
 * memory because writing the store rewrites the whole settings file.
 */
function updateAccountStateFromSync(
  accountUid: string,
  updater: (current: AccountNotificationsState) => AccountNotificationsState,
): boolean {
  const current = getOrCreateAccountState(accountUid)
  const next = updater(current)
  if (isEqual({...next, lastSyncAtMs: current.lastSyncAtMs}, current)) {
    store = {
      ...store,
      accounts: {
        ...store.accounts,
        [accountUid]: {...current, lastSyncAtMs: next.lastSyncAtMs},
      },
    }
    return false
  }
  updateAccountState(accountUid, () => next)
  return true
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
  let host: string
  try {
    host = await resolveNotifyHost(notifyServiceHost)
  } catch (error: any) {
    log.warn('Notification sync skipped: no notify host configured', {accountUid})
    const changed = updateAccountStateFromSync(accountUid, (current) => ({
      ...current,
      lastSyncError: error.message,
    }))
    if (changed) invalidateAllNotificationQueries(accountUid)
    return toReadMutationResult(accountUid, previousReadState, previousSyncStatus)
  }

  const signer = buildDesktopSigner(accountUid)
  const syncStart = Date.now()
  let changed = false

  try {
    const remoteState = await getNotificationState(host, signer)
    changed = updateAccountStateFromSync(accountUid, (current) => ({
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
      const applied = updateAccountStateFromSync(accountUid, (current) => {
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
      changed = applied || changed
    }
  } catch (error: any) {
    const failed = updateAccountStateFromSync(accountUid, (current) => ({
      ...current,
      lastSyncAtMs: syncStart,
      lastSyncError: error?.message || String(error),
    }))
    changed = failed || changed
    log.warn('Notification sync failed', {
      accountUid,
      host,
      error: error?.message || String(error),
    })
  }

  if (changed) invalidateAllNotificationQueries(accountUid)
  return toReadMutationResult(accountUid, previousReadState, previousSyncStatus)
}

function syncAllAccountsInBackground() {
  for (const accountUid of Object.keys(store.accounts)) {
    void syncAccount(accountUid, accountNotifyHostHints.get(accountUid))
  }
}

/** Accounts whose email was set recently in this app session and is not verified yet. */
function getFastSyncAccounts() {
  const now = Date.now()
  return Array.from(fastSyncUntilMs.keys()).filter((accountUid) => {
    const config = store.accounts[accountUid]?.snapshot.config
    const isPending = Boolean(config?.email) && !config?.verifiedTime
    return isPending && now < fastSyncUntilMs.get(accountUid)!
  })
}

function scheduleNextFullSync() {
  nextFullSyncAtMs = Date.now() + SYNC_INTERVAL_MS * (isAnyWindowFocused() ? 1 : 10)
}

/**
 * Arms the single background sync timer: it fires for the next round of all
 * accounts, or earlier to sync only the accounts in their fast window.
 */
function scheduleNextNotificationSync() {
  if (syncIntervalHandle) clearTimeout(syncIntervalHandle)
  const untilFullSyncMs = Math.max(0, nextFullSyncAtMs - Date.now())
  const delayMs =
    getFastSyncAccounts().length > 0 ? Math.min(PENDING_VERIFICATION_SYNC_MS, untilFullSyncMs) : untilFullSyncMs
  syncIntervalHandle = setTimeout(() => {
    if (Date.now() >= nextFullSyncAtMs) {
      scheduleNextFullSync()
      syncAllAccountsInBackground()
    } else {
      for (const accountUid of getFastSyncAccounts()) {
        void syncAccount(accountUid, accountNotifyHostHints.get(accountUid))
      }
    }
    scheduleNextNotificationSync()
  }, delayMs)
}

/** Starts the shared desktop notification background sync loop. */
export function startNotificationBackgroundSync() {
  if (hasStartedSyncLoop) return
  hasStartedSyncLoop = true
  scheduleNextFullSync()
  scheduleNextNotificationSync()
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
  for (const accountUid of Object.keys(store.accounts)) {
    void syncAccount(accountUid, host)
  }
}

/** Returns the local optimistic inbox cache for an account. */
export function getLocalNotificationInbox(accountUid: string) {
  return getOrCreateAccountState(accountUid).snapshot.inbox.notifications
}

/** Returns the local optimistic read state for an account. */
export function getLocalNotificationReadState(accountUid: string) {
  const account = getOrCreateAccountState(accountUid)
  return {
    ...toReadState(account.snapshot),
    dirty: account.pendingActions.length > 0,
    lastSyncAtMs: account.lastSyncAtMs,
    lastSyncError: account.lastSyncError,
  }
}

/** Returns the local notification sync status for an account. */
export function getLocalNotificationSyncStatus(accountUid: string) {
  return toSyncStatus(accountUid)
}

/** Returns the local optimistic notification config state for an account. */
export function getLocalNotificationConfig(accountUid: string, notifyServiceHost?: string) {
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
export function markNotificationEventRead(input: {accountUid: string; eventId: string; eventAtMs: number}) {
  return enqueueAction(input.accountUid, {
    type: 'mark-event-read',
    eventId: input.eventId,
    eventAtMs: input.eventAtMs,
  })
}

/** Queues an unread mutation and applies it optimistically in the desktop store. */
export function markNotificationEventUnread(input: {
  accountUid: string
  eventId: string
  eventAtMs: number
  otherLoadedEvents: Array<{eventId: string; eventAtMs: number}>
}) {
  return enqueueAction(input.accountUid, {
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
export function markSiteNotificationsRead(input: {accountUid: string; siteUid: string}) {
  return enqueueAction(input.accountUid, {
    type: 'mark-site-read',
    siteUid: input.siteUid,
  })
}

/** Queues a config update and applies it optimistically in the desktop store. */
export function setLocalNotificationConfig(input: {accountUid: string; email: string; notifyServiceHost?: string}) {
  const action: NotificationMutationAction = {
    type: 'set-config',
    email: input.email,
    createdAtMs: Date.now(),
  }
  updateAccountState(input.accountUid, (current) => ({
    ...current,
    snapshot: reduceNotificationState(current.snapshot, action),
    pendingActions: [...current.pendingActions, createQueuedAction(action)],
    lastSyncError: null,
  }))
  invalidateAllNotificationQueries(input.accountUid)
  scheduleSync(input.accountUid, 0, 'set-config', input.notifyServiceHost)
  fastSyncUntilMs.set(input.accountUid, Date.now() + PENDING_VERIFICATION_WINDOW_MS)
  // The timer may be waiting for a full interval: re-arm it so fast sync starts now.
  if (hasStartedSyncLoop) scheduleNextNotificationSync()
  return toConfigResponse(input.accountUid, input.notifyServiceHost)
}

/** Queues a verification resend and applies it optimistically in the desktop store. */
export function resendLocalNotificationVerification(input: {accountUid: string; notifyServiceHost?: string}) {
  const action: NotificationMutationAction = {
    type: 'resend-config-verification',
    createdAtMs: Date.now(),
  }
  updateAccountState(input.accountUid, (current) => ({
    ...current,
    snapshot: reduceNotificationState(current.snapshot, action),
    pendingActions: [...current.pendingActions, createQueuedAction(action)],
    lastSyncError: null,
  }))
  invalidateAllNotificationQueries(input.accountUid)
  scheduleSync(input.accountUid, 0, 'resend-config-verification', input.notifyServiceHost)
  return toConfigResponse(input.accountUid, input.notifyServiceHost)
}

/** Queues a config removal and applies it optimistically in the desktop store. */
export function removeLocalNotificationConfig(input: {accountUid: string; notifyServiceHost?: string}) {
  const action: NotificationMutationAction = {
    type: 'remove-config',
  }
  updateAccountState(input.accountUid, (current) => ({
    ...current,
    snapshot: reduceNotificationState(current.snapshot, action),
    pendingActions: [...current.pendingActions, createQueuedAction(action)],
    lastSyncError: null,
  }))
  invalidateAllNotificationQueries(input.accountUid)
  scheduleSync(input.accountUid, 0, 'remove-config', input.notifyServiceHost)
  return toConfigResponse(input.accountUid, input.notifyServiceHost)
}

/** Forces an immediate desktop notification sync for one account. */
export async function syncNotificationsNow(input: {accountUid: string; notifyServiceHost?: string}) {
  rememberNotifyHost(input.accountUid, input.notifyServiceHost)
  return syncAccount(input.accountUid, input.notifyServiceHost)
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
