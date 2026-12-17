import {queryKeys} from '@shm/shared/models/query-keys'
import {BrowserWindow, WebContents} from 'electron'
import {dropAccountActivityOrder} from './app-account-activity'
import {perfDebugHooks} from './perf-debug-hooks'

const QUERY_INVALIDATION_CHANNEL = 'query_invalidation'

const PROFILE_ENABLED = process.env.SEED_SYNC_PROFILE === '1'
const INVALIDATION_LOG_ENABLED = PROFILE_ENABLED || process.env.SEED_INVALIDATION_LOG === '1'

let broadcastCount = 0
let broadcastWindowStart = Date.now()
const BROADCAST_LOG_WINDOW_MS = 60_000

export function getInvalidationTargetWindowCount(): number {
  return BrowserWindow.getAllWindows().filter((window) => {
    return !window.isDestroyed() && !window.webContents.isDestroyed()
  }).length
}

/**
 * Broadcasts a query-key invalidation to every renderer window.
 *
 * `except` skips one window: a renderer that forwarded its own invalidation
 * over IPC has already invalidated its query client, so echoing the key back
 * would make it refetch twice.
 */
export function appInvalidateQueries(queryKey: any, opts?: {except?: WebContents}) {
  if (INVALIDATION_LOG_ENABLED) {
    broadcastCount++
    const now = Date.now()
    if (now - broadcastWindowStart >= BROADCAST_LOG_WINDOW_MS) {
      const elapsedSec = (now - broadcastWindowStart) / 1000
      const rate = (broadcastCount / elapsedSec).toFixed(2)
      console.log(
        `[SyncInvalidation] invalidations: ${broadcastCount} in ${elapsedSec.toFixed(
          1,
        )}s (${rate}/s) windows=${getInvalidationTargetWindowCount()}`,
      )
      broadcastCount = 0
      broadcastWindowStart = now
    }
    const keyPrefix = Array.isArray(queryKey) ? String(queryKey[0]) : String(queryKey)
    const serializedKey = JSON.stringify(queryKey)
    console.log(
      `[SyncInvalidation] send key=${keyPrefix} queryKey=${serializedKey} windows=${getInvalidationTargetWindowCount()}`,
    )
  }
  perfDebugHooks.onInvalidate?.(queryKey)
  // The windows are about to ask for the account order again; what the main process read before is out of date.
  // That includes the window that forwarded the key: it asked before this ran and may have been answered with
  // the old read, so it is told as well.
  const accountList = Array.isArray(queryKey) && queryKey[0] === queryKeys.LIST_ACCOUNTS
  if (accountList) dropAccountActivityOrder()
  const except = accountList ? undefined : opts?.except
  BrowserWindow.getAllWindows().forEach((window) => {
    if (window.isDestroyed()) return
    if (window.webContents.isDestroyed()) return
    if (except && window.webContents.id === except.id) return
    window.webContents.send(QUERY_INVALIDATION_CHANNEL, queryKey)
  })
}
