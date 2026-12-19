import {createWindowNavigation} from './window-navigation-machine'
import {windowNavigationActionSchema} from './window-navigation-protocol'
import appError from '@/errors'
import {getPageWebContents, setupWebBrowser} from './app-web-browser'
import {createBrowserArchiveDraft, getListedDraft} from './app-drafts'
import {isWebBrowserEnabled} from './app-experiments'
import type {AppWindowEvent} from '@/utils/window-events'
import {getRouteWindowType} from '@/utils/window-types'
import {API_HTTP_URL, DAEMON_FILE_URL, DAEMON_HTTP_URL, DEFAULT_DESKTOP_AGENTS_URL} from '@shm/shared/constants'
import {defaultRoute, type NavRoute} from '@shm/shared/routes'
import type {NavState} from '@shm/shared/utils/navigation'
import {BrowserWindow, WebContentsView, app, globalShortcut, nativeTheme, screen} from 'electron'
import path from 'node:path'
import {z} from 'zod'
import {markAppWindowBlurred, markAppWindowFocused} from './app-focus'
import {updateRecentRoute} from './app-recents'
import {getAppTheme, shouldUseDarkColors} from './app-settings'
import {appStore} from './app-store.mjs'
import type {AppWindowPolicy} from './app-window-policy'
import {installWindowGuards} from './app-window-security'
import {getDaemonState, subscribeDaemonState} from './daemon'
import {getWindowDaemonState, subscribeWindowDaemonState} from './app-startup-gate'
import {childLogger, debug, info, isQuietNodeLogsEnabled, warn} from './logger'
import {logWindowClose, logWindowOpen} from './memory-profiler-window'
import {getStartupMarks, markStartup} from './startup-trace'
import {
  getNewWindowRoute,
  mergeWindowNavState,
  planWindowIdentityReconciliation,
  resolveSelectedIdentityForWindow,
  type WindowNavState,
} from './utils/account-selection'

/** Resolve the app's exact origin after its local server has started. */
export function getAppWindowPolicy(): AppWindowPolicy {
  const serverPort = (global as typeof globalThis & {localServerPort?: number}).localServerPort
  const appURL = MAIN_WINDOW_VITE_DEV_SERVER_URL || (serverPort ? `http://localhost:${serverPort}` : null)
  return {
    appOrigin: appURL ? new URL(appURL).origin : null,
    daemonOrigin: new URL(DAEMON_HTTP_URL).origin,
    fileOrigin: new URL(DAEMON_FILE_URL).origin,
    connectOrigins: [API_HTTP_URL, DEFAULT_DESKTOP_AGENTS_URL].map((url) => new URL(url).origin),
    development: !!MAIN_WINDOW_VITE_DEV_SERVER_URL,
  }
}

const quietNodeLogs = isQuietNodeLogsEnabled()

let windowIdCount = 1

const allWindows = new Map<string, BrowserWindow>()

type RendererConsoleMessageDetails = {
  level?: 'debug' | 'info' | 'warning' | 'error'
  message?: string
  lineNumber?: number
  sourceId?: string
}

function logRendererConsoleMessage(
  windowLogger: ReturnType<typeof childLogger>,
  event: unknown,
  prefix?: string,
): void {
  const details = event as RendererConsoleMessageDetails
  const message = `${prefix ?? ''}${details.message || '[renderer console message with no text]'}`
  const meta = {
    sourceId: details.sourceId || undefined,
    lineNumber: details.lineNumber || undefined,
  }

  if (details.level === 'debug') {
    windowLogger.verbose(message, meta)
  } else if (details.level === 'info') {
    windowLogger.info(message, meta)
  } else if (details.level === 'warning') {
    windowLogger.warn(message, meta)
  } else {
    windowLogger.error(message, meta)
  }
}

// Per-window find-in-page overlay view. Kept alive after first show so
// subsequent Ctrl+F presses are instant, but detached from the window's
// contentView while hidden so transparent regions don't swallow clicks.
const findViews = new WeakMap<BrowserWindow, WebContentsView>()

const FIND_VIEW_WIDTH = 320
const FIND_VIEW_HEIGHT = 44
const FIND_VIEW_MARGIN = 12
// Offset the view below the draggable title bar region so clicks on the card
// don't get eaten by the window-drag handler.
const FIND_VIEW_TOP_OFFSET = 48

export function getAllWindows() {
  return allWindows
}

export function getFocusedWindow(): BrowserWindow | null | undefined {
  return BrowserWindow.getFocusedWindow()
}

// Focus changes never release resource ownership.
function focusExistingWindow(browserWindow: BrowserWindow): void {
  if (browserWindow.isMinimized()) browserWindow.restore()
  browserWindow.show()
  browserWindow.focus()
}

/** Route to the existing owner, or the specified source, through the navigation coordinator. */
export function openRouteInWindow(route: NavRoute, source?: BrowserWindow): boolean {
  const ownerId = windowNavigation.owner(route)
  const sourceId = ownerId ?? Array.from(allWindows).find(([, window]) => window === source)?.[0]
  if (!sourceId) return false
  windowNavigation.request(sourceId, {type: 'push', route})
  return true
}

/** Focus an existing resource owner through the navigation coordinator. */
export function focusWindowForRoute(route: NavRoute, excludeWindowId?: string): boolean {
  const ownerId = windowNavigation.owner(route)
  if (!ownerId || ownerId === excludeWindowId) return false
  windowNavigation.request(ownerId, {type: 'push', route})
  return true
}

export function closeAppWindow(windowId: string) {
  const window = allWindows.get(windowId)
  if (!window) return null
  window.once('closed', () => {
    if (!isExpectingQuit && allWindows.size === 0) createAppWindow({routes: [defaultRoute]})
  })
  window.close()
}

function windowFocused(windowId: string) {
  markAppWindowFocused(windowId)
}
function windowBlurred(windowId: string) {
  markAppWindowBlurred(windowId)
}

export function ensureFocusedWindowVisible() {
  const focusedWindow = getLastFocusedWindow()
  if (focusedWindow) {
    if (focusedWindow.isMinimized()) focusedWindow.restore()
    focusedWindow.focus()
  } else {
    let mssg = 'did not have the focused window. we should create a window or refocus another window from allWindows'
    appError(mssg)
    console.error(mssg)
  }
}

nativeTheme.addListener('updated', () => {
  broadcastUseDarkColors()
})

export function broadcastUseDarkColors() {
  const settingsTheme = getAppTheme()
  const darkColors = settingsTheme === 'system' ? nativeTheme.shouldUseDarkColors : settingsTheme === 'dark'
  allWindows.forEach((window) => {
    window.webContents.send('darkMode', darkColors)
    const findView = findViews.get(window)
    if (findView && !findView.webContents.isDestroyed()) {
      findView.webContents.send('darkMode', darkColors)
    }
  })
}

const appWindowSchema = z.object({
  routes: z.array(z.any()),
  routeIndex: z.number(),
  bounds: z
    .object({
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
    })
    .nullable()
    .optional(),
  sidebarLocked: z.boolean(),
  sidebarWidth: z.number(),
  accessoryWidth: z.number(),
  selectedIdentity: z.string().nullable().optional(),
  assistantOpen: z.boolean().optional(),
  assistantSessionId: z.string().nullable().optional(),
  lastFocusedAt: z.number().optional(),
})

/** Window creation input leaves layout values unset so the focused window can supply them. */
export const createAppWindowInputSchema = appWindowSchema.partial().extend({
  routes: z.array(z.any()),
  routeIndex: z.number().default(0),
  id: z.string().optional(),
})

export type AppWindow = z.infer<typeof appWindowSchema>

const WINDOW_STATE_STORAGE_KEY = 'WindowState-v004'
const WINDOW_RESTORE_CHECKPOINT_KEY = 'WindowRestoreCheckpoint-v001'
let restoringSession = false
let restoreWindowIds = new Set<string>()
let restorePrepared = false

const LAST_SELECTED_IDENTITY_STORAGE_KEY = 'LastSelectedIdentity-v001'

const initalizedWindows = new Set<string>()

// Windows that are eligible to show (shown immediately on creation, or once ready-to-show /
// windowIsReady fires after a hold). Used by hold/release to decide which windows to re-show
// after a migration-induced hold.
const readyToShowWindows = new Set<string>()

// When true, app windows are held hidden (e.g. during a daemon migration detected mid-fast-path).
// A window that becomes eligible to show while held is recorded but not shown until
// releaseAppWindows().
let appWindowsHeld = false

let windowsState =
  (appStore.get(WINDOW_STATE_STORAGE_KEY) as Record<string, AppWindow>) || ({} as Record<string, AppWindow>)
let lastSelectedIdentity =
  typeof appStore.get(LAST_SELECTED_IDENTITY_STORAGE_KEY) === 'string'
    ? (appStore.get(LAST_SELECTED_IDENTITY_STORAGE_KEY) as string)
    : null
let availableAccountIds: string[] | null = null

export function getWindowsState() {
  return windowsState || {}
}

/** Returns the globally persisted last account selected by a user. */
export function getLastSelectedIdentity() {
  return lastSelectedIdentity
}

/** Persists the last account selected by a user without changing any window state. */
export function setLastSelectedIdentity(accountId: string) {
  lastSelectedIdentity = accountId
  appStore.set(LAST_SELECTED_IDENTITY_STORAGE_KEY, accountId)
  if (!availableAccountIds) {
    availableAccountIds = [accountId]
  } else if (!availableAccountIds.includes(accountId)) {
    availableAccountIds = [...availableAccountIds, accountId]
  }
}

/** Clears the globally persisted last selected account. */
export function clearLastSelectedIdentity() {
  lastSelectedIdentity = null
  appStore.delete(LAST_SELECTED_IDENTITY_STORAGE_KEY)
}

/** Updates the main-process cache of account IDs available on this device. */
export function setAvailableAccountIds(accountIds: string[]) {
  availableAccountIds = accountIds
}

function getAWindow() {
  const focused = getLastFocusedWindow()
  if (focused) return focused
  const allWins = Object.values(allWindows)
  const window: BrowserWindow | undefined = allWins[allWins.length - 1]
  return window
}

/**
 * Gets a valid window for inheriting properties (size, position, etc).
 * Returns null if window is in an invalid state (fullscreen, maximized, minimized, or destroyed).
 */
function getValidWindowForInheritance(): BrowserWindow | null {
  const win = getAWindow()
  if (!win || win.isDestroyed()) return null
  if (win.isFullScreen() || win.isMaximized() || win.isMinimized()) return null
  return win
}

/**
 * Validates and adjusts window position to ensure it's visible on a display.
 * Returns adjusted bounds if the window would be off-screen.
 */
function validateWindowPosition(bounds: {x: number; y: number; width: number; height: number}): {
  x: number
  y: number
  width: number
  height: number
} {
  const displays = screen.getAllDisplays()

  // Check if window would be visible on any display
  const isVisible = displays.some((display) => {
    const workArea = display.workArea
    // Window is visible if any part overlaps with display
    return !(
      bounds.x + bounds.width < workArea.x ||
      bounds.x > workArea.x + workArea.width ||
      bounds.y + bounds.height < workArea.y ||
      bounds.y > workArea.y + workArea.height
    )
  })

  if (!isVisible) {
    // Fallback to primary display
    const primary = screen.getPrimaryDisplay()
    return {
      ...bounds,
      x: primary.workArea.x + 60,
      y: primary.workArea.y + 60,
    }
  }

  return bounds
}

let lastFocusedWindowId: string | null = null

const windowNavState: Record<string, WindowNavState> = {}

const windowNavigation = createWindowNavigation({
  getDraft: getListedDraft,
  apply: (windowId, requestId, state) => {
    const window = allWindows.get(windowId)
    if (!window || window.isDestroyed()) throw new Error('Navigation target is unavailable')
    window.webContents.send('navigation_commit', {requestId, state})
  },
  focus: (windowId) => {
    const window = allWindows.get(windowId)
    if (window && !window.isDestroyed()) focusExistingWindow(window)
  },
  commit: (windowId, state) => {
    windowNavState[windowId] = mergeWindowNavState(windowNavState[windowId], {
      routes: state.routes,
      routeIndex: state.routeIndex,
    })
    updateWindowState(windowId, (window) => ({...window, routes: state.routes, routeIndex: state.routeIndex}))
    updateRecentRoute(state.routes[state.routeIndex])
  },
  close: closeAppWindow,
  error: (windowId, error) => {
    warn('Window navigation could not complete', {windowId, error: String(error)})
    allWindows.get(windowId)?.webContents.send('navigation_error', String(error))
  },
})

export function getWindowNavState() {
  return windowNavState
}

// Re-export the pure utility function from utils/account-selection
export {getSelectedIdentityFromWindowState} from './utils/account-selection'

/**
 * Gets the most recently focused window, even if app is in background.
 * Used by auto-updater to send notifications when app isn't focused.
 */
export function getLastFocusedWindow(): BrowserWindow | null {
  // Try last focused window by ID
  if (lastFocusedWindowId) {
    const window = allWindows.get(lastFocusedWindowId)
    if (window && !window.isDestroyed()) {
      return window
    }
  }

  // Fallback to currently focused window
  const focused = BrowserWindow.getFocusedWindow()
  if (focused && !focused.isDestroyed()) {
    return focused
  }

  // Last resort: any available window
  const allWins = Array.from(allWindows.values())
  const anyWindow = allWins.find((win) => !win.isDestroyed())
  return anyWindow || null
}

/**
 * Route for a user-requested new window: the focused window's sidebar space
 * home, or the welcome page. Falls back to the welcome page when a window is
 * already showing that space home, since one document is kept in one window.
 */
export function getFocusedWindowNewWindowRoute(): NavRoute {
  const focusedWindow = getLastFocusedWindow()
  const focusedWindowId = Array.from(allWindows.entries()).find(([, window]) => window === focusedWindow)?.[0]
  const route = getNewWindowRoute(focusedWindowId ? windowNavState[focusedWindowId]?.sidebarSpaceUid : undefined)
  // A window already showing the space home would absorb the request (one
  // document per window), so open the welcome page instead.
  return windowNavigation.owner(route) ? defaultRoute : route
}

let isExpectingQuit = false
app.addListener('before-quit', () => {
  isExpectingQuit = true
})

function setWindowsState(newWindows: Record<string, AppWindow>) {
  windowsState = newWindows
  if (!restoringSession) appStore.set(WINDOW_STATE_STORAGE_KEY, newWindows)
}

/** Preserve the original session on disk while restored renderers start. */
export function beginWindowSessionRestore() {
  if (restoringSession) return
  appStore.set(WINDOW_RESTORE_CHECKPOINT_KEY, windowsState)
  restoringSession = true
  restorePrepared = false
  windowsState = {}
}

/** Finish only after every survivor has installed its navigation listener. */
export function finishWindowSessionRestore(windowIds: string[]) {
  restoreWindowIds = new Set(windowIds)
  restorePrepared = true
  completeWindowSessionRestore()
}

function completeWindowSessionRestore() {
  if (!restoringSession || !restorePrepared || isExpectingQuit) return
  if (
    Array.from(restoreWindowIds).some(
      (id) => !windowNavigation.actor.getSnapshot().context.windows[id]?.ready || !initalizedWindows.has(id),
    )
  )
    return
  restoringSession = false
  setWindowsState(windowsState)
  appStore.delete(WINDOW_RESTORE_CHECKPOINT_KEY)
}

export function deleteWindowsState() {
  return new Promise((resolve) => {
    // Clear all windows from the Map
    allWindows.forEach((window) => {
      window.close()
    })
    allWindows.clear()

    // Reset windows state in the store
    setWindowsState({})
    resolve(void 0)
  })
}

function deleteWindowState(windowId: string) {
  const newWindows = {...windowsState}
  delete newWindows[windowId]
  setWindowsState(newWindows)
}
function setWindowState(windowId: string, window: AppWindow) {
  const newWindows = {...windowsState}
  newWindows[windowId] = window
  setWindowsState(newWindows)
}
export function updateWindowState(windowId: string, updater: (window: AppWindow) => AppWindow) {
  const newWindows = {...windowsState}
  const winState = newWindows[windowId]
  if (winState) {
    newWindows[windowId] = updater(winState)
    setWindowsState(newWindows)
  } else warn('updateWindowState: window not found', {windowID: windowId})
}

export function dispatchFocusedWindowAppEvent(event: AppWindowEvent) {
  const focusedWindow = getLastFocusedWindow()
  if (focusedWindow) {
    focusedWindow.webContents.send('appWindowEvent', event)
  }
}

export function dispatchAllWindowsAppEvent(event: AppWindowEvent) {
  allWindows.forEach((window) => {
    window.webContents.send('appWindowEvent', event)
  })
}

/**
 * Holds app windows hidden (e.g. when a daemon migration is detected mid-fast-path). Every visible
 * app window is hidden; windows that become eligible to show afterwards are recorded but not shown
 * until releaseAppWindows().
 */
export function holdAppWindows(): void {
  if (appWindowsHeld) return
  appWindowsHeld = true
  allWindows.forEach((window) => {
    if (!window.isDestroyed() && window.isVisible()) window.hide()
  })
}

/** Releases held app windows, re-showing every eligible window that still exists. */
export function releaseAppWindows(): void {
  if (!appWindowsHeld) return
  appWindowsHeld = false
  allWindows.forEach((window, windowId) => {
    if (window.isDestroyed()) return
    if (readyToShowWindows.has(windowId)) window.show()
  })
}

/**
 * Reconciles each window's selected identity against the now-known account list, updating window
 * nav state, persisted window state, and notifying each changed window. Also sets the available
 * account ids cache first.
 */
export function reconcileWindowIdentities(accountIds: string[]): void {
  setAvailableAccountIds(accountIds)
  const changes = planWindowIdentityReconciliation(windowNavState, accountIds, lastSelectedIdentity)
  for (const {windowId, selectedIdentity} of changes) {
    windowNavState[windowId] = mergeWindowNavState(windowNavState[windowId], {selectedIdentity})
    updateWindowState(windowId, (window) => ({...window, selectedIdentity}))
    const window = allWindows.get(windowId)
    if (window && !window.isDestroyed()) {
      window.webContents.send('appWindowEvent', {type: 'selectedIdentityChanged', selectedIdentity})
    }
  }
}

export function createAppWindow(input: Partial<AppWindow> & {id?: string}): BrowserWindow {
  if (!app.isReady()) {
    throw new Error('Cannot create BrowserWindow before app is ready')
  }

  // Check if we should prevent duplicate windows for this route
  const initRoutes = input?.routes || [defaultRoute]
  const initRouteIndex = input?.routeIndex || 0
  const targetRoute = initRoutes[initRouteIndex]

  if (targetRoute) {
    const ownerId = windowNavigation.owner(targetRoute)
    const existing = ownerId && allWindows.get(ownerId)
    if (existing) {
      windowNavigation.request(ownerId, {type: 'push', route: targetRoute})
      return existing
    }
  }

  // Read the source before constructing a window, which can change focus.
  const sourceWindow = getLastFocusedWindow()
  const sourceWindowId = Array.from(allWindows.entries()).find(([, window]) => window === sourceWindow)?.[0]
  const sourceState = sourceWindowId ? windowNavState[sourceWindowId] : undefined

  const windowId = input.id || `window.${windowIdCount++}.${Date.now()}`
  const initActiveRoute = initRoutes[initRouteIndex]
  const windowType = getRouteWindowType(initActiveRoute)

  // Calculate bounds for the new window
  let bounds: {x?: number; y?: number; width: number; height: number}

  // Check if input.bounds has full position (x, y, width, height) - used for window restoration
  if (
    input.bounds &&
    input.bounds.x !== undefined &&
    input.bounds.y !== undefined &&
    input.bounds.width !== undefined &&
    input.bounds.height !== undefined
  ) {
    // Full bounds provided, use directly for window restoration
    bounds = {
      x: input.bounds.x,
      y: input.bounds.y,
      width: input.bounds.width,
      height: input.bounds.height,
    }
  } else {
    // Determine dimensions
    let width: number
    let height: number

    if (input.bounds?.width !== undefined && input.bounds?.height !== undefined) {
      // Use provided width/height from bounds (e.g., inherited from focused window)
      width = input.bounds.width
      height = input.bounds.height
    } else {
      // Get valid window for inheritance (null if fullscreen/maximized/minimized)
      const validWindow = getValidWindowForInheritance()
      if (validWindow) {
        const prevBounds = validWindow.getBounds()
        width = prevBounds.width
        height = prevBounds.height
      } else {
        // Use defaults from windowType
        width = windowType.initWidth || windowType.minWidth
        height = windowType.initHeight || windowType.minHeight
      }
    }

    // Apply windowType constraints to dimensions
    // Apply min constraint
    width = Math.max(windowType.minWidth, width)
    height = Math.max(windowType.minHeight, height)

    // Apply max constraint only if it exists
    if (windowType.maxWidth !== undefined) {
      width = Math.min(width, windowType.maxWidth)
    }
    if (windowType.maxHeight !== undefined) {
      height = Math.min(height, windowType.maxHeight)
    }

    // Calculate position
    const validWindow = getValidWindowForInheritance()
    if (validWindow) {
      const prevBounds = validWindow.getBounds()
      const proposedBounds = {
        x: prevBounds.x + 60,
        y: prevBounds.y + 60,
        width,
        height,
      }
      // Validate position is on-screen, adjust if needed
      bounds = validateWindowPosition(proposedBounds)
    } else {
      // No valid window to inherit from, let Electron position it
      bounds = {width, height}
    }
  }
  const browserWindow = new BrowserWindow({
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#151515' : '#f9f9f9',
    frame: false,
    autoHideMenuBar: true,
    ...bounds,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      disableDialogs: true,
      spellcheck: true,
      // Electron's defaults, stated so the static scan and readers see them.
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
    minWidth: windowType.minWidth,
    minHeight: windowType.minHeight,
    maxWidth: windowType.maxWidth,
    maxHeight: windowType.maxHeight,
    icon: process.env.CI
      ? path.resolve(__dirname, '../assets/icons-prod/icon.png')
      : path.resolve(__dirname, '../assets/icons/icon.png'),
    titleBarStyle: 'hidden',
    trafficLightPosition: windowType.trafficLightPosition || undefined,
  })

  markStartup('first-app-window-created')
  browserWindow.once('show', () => {
    const before = getStartupMarks().length
    markStartup('first-window-shown')
    markStartup('first-app-window-shown')
    if (getStartupMarks().length > before) info('[STARTUP]: first app window shown', {marks: getStartupMarks()})
  })
  debug('Window created', {windowId})
  setupWebBrowser(browserWindow, isWebBrowserEnabled, createBrowserArchiveDraft)

  if (!quietNodeLogs) {
    const windowLogger = childLogger(`seed/${windowId}`)
    browserWindow.webContents.on('console-message', (event) => logRendererConsoleMessage(windowLogger, event))
  }

  installWindowGuards(browserWindow, {
    ...getAppWindowPolicy(),
    // With the experimental web pane on, website links from the app open inside Seed instead of
    // the OS browser; the guard still requires a real click first.
    openInApp: (url, contents) => {
      if (!isWebBrowserEnabled() || !/^https?:\/\//.test(url)) return false
      contents.send('appWindowEvent', {type: 'open_web_url', url})
      return true
    },
  })

  const focusedSelectedIdentity = sourceState?.selectedIdentity
  const selectedIdentity = resolveSelectedIdentityForWindow({
    availableAccountIds,
    inputSelectedIdentity: input.selectedIdentity,
    focusedSelectedIdentity,
    persistedSelectedIdentity: lastSelectedIdentity,
  })

  const initNavState: WindowNavState = {
    routes: initRoutes,
    routeIndex: initRouteIndex,
    sidebarLocked: input.sidebarLocked ?? sourceState?.sidebarLocked ?? true,
    sidebarWidth: input.sidebarWidth ?? sourceState?.sidebarWidth ?? 22,
    accessoryWidth: input.accessoryWidth ?? sourceState?.accessoryWidth ?? 20,
    selectedIdentity,
    assistantOpen: input.assistantOpen || false,
    assistantSessionId: input.assistantSessionId || null,
  }

  windowNavState[windowId] = initNavState
  windowNavigation.register(windowId, {...initNavState, lastAction: 'push'})

  browserWindow.webContents.ipc.on('initWindow', (e) => {
    e.returnValue = {
      windowType,
      navState: windowNavState[windowId],
      daemonState: getWindowDaemonState(),
      windowId,
      darkMode: shouldUseDarkColors(),
    }
  })
  const releaseDaemonListener = subscribeWindowDaemonState((goDaemonState) => {
    browserWindow.webContents.send('goDaemonState', goDaemonState)
  })

  // The window is shown immediately after loadURL is issued (see end of createAppWindow) so the
  // inline HTML skeleton paints before the renderer bundle finishes loading. ready-to-show and
  // windowIsReady also route through showWhenAllowed so a window held during a migration is shown
  // once released. showWhenAllowed is idempotent: a window already visible is not re-shown (avoids
  // re-focusing on ready-to-show/windowIsReady).
  function showWhenAllowed() {
    readyToShowWindows.add(windowId)
    if (appWindowsHeld) return
    if (browserWindow.isDestroyed()) return
    if (browserWindow.isVisible()) return
    browserWindow.show()
  }

  browserWindow.webContents.ipc.on('windowIsReady', (e) => {
    if (initalizedWindows.has(windowId)) return
    markStartup('first-app-window-ready')
    showWhenAllowed()
    initalizedWindows.add(windowId)
    completeWindowSessionRestore()
  })

  browserWindow.webContents.ipc.on('navigation_ready', () => {
    windowNavigation.ready(windowId)
    completeWindowSessionRestore()
  })
  browserWindow.webContents.ipc.on('navigation_request', (_event, input: unknown) => {
    const action = windowNavigationActionSchema.safeParse(input)
    if (action.success) windowNavigation.request(windowId, action.data, action.data.type !== 'browserLocation')
    else browserWindow.webContents.send('navigation_error', 'Invalid navigation request')
  })
  browserWindow.webContents.ipc.on('navigation_ack', (_event, requestId: unknown) => {
    if (typeof requestId === 'number' && Number.isSafeInteger(requestId))
      windowNavigation.acknowledge(windowId, requestId)
  })
  browserWindow.webContents.on('render-process-gone', () => windowNavigation.disconnected(windowId))
  browserWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) windowNavigation.disconnected(windowId)
  })

  function saveWindowPosition() {
    const bounds = browserWindow.getBounds()
    updateWindowState(windowId, (window) => ({...window, bounds}))
  }
  let windowPositionSaveTimeout: null | NodeJS.Timeout = null
  function saveWindowPositionDebounced() {
    if (windowPositionSaveTimeout) {
      clearTimeout(windowPositionSaveTimeout)
    }
    windowPositionSaveTimeout = setTimeout(() => {
      saveWindowPosition()
    }, 200)
  }
  // @ts-expect-error
  browserWindow.on('resize', (e, a) => {
    updateFindInPageView(browserWindow)
    saveWindowPositionDebounced()
  })
  // @ts-expect-error
  browserWindow.on('moved', (e, a) => {
    saveWindowPositionDebounced()
  })
  // @ts-expect-error
  browserWindow.on('show', (e) => {
    saveWindowPosition()
  })
  allWindows.set(windowId, browserWindow)
  logWindowOpen(windowId)

  // Set the persistent window state - this should match the windValue above
  setWindowState(windowId, {
    ...initNavState,
    bounds: input.bounds ?? null,
    lastFocusedAt: input.lastFocusedAt,
  })

  // IPC handler for window nav state - defined as const for cleanup reference
  const windowNavStateHandler = (
    info: any,
    {sidebarLocked, sidebarWidth, accessoryWidth, selectedIdentity}: NavState,
  ) => {
    windowNavState[windowId] = mergeWindowNavState(windowNavState[windowId], {
      sidebarLocked: typeof sidebarLocked === 'boolean' ? sidebarLocked : true,
      sidebarWidth: sidebarWidth || 22,
      accessoryWidth: accessoryWidth || 20,
      selectedIdentity: selectedIdentity || null,
    })
    if (selectedIdentity) setLastSelectedIdentity(selectedIdentity)
    updateWindowState(windowId, (window) => ({
      ...window,
      sidebarLocked: typeof sidebarLocked === 'boolean' ? sidebarLocked : true,
      sidebarWidth: sidebarWidth || 22,
      accessoryWidth: accessoryWidth || 20,
      selectedIdentity: selectedIdentity || null,
    }))
  }

  // IPC handler for assistant panel state
  const windowAssistantStateHandler = (
    info: any,
    {assistantOpen, assistantSessionId}: {assistantOpen: boolean; assistantSessionId: string | null},
  ) => {
    windowNavState[windowId] = mergeWindowNavState(windowNavState[windowId], {
      assistantOpen,
      assistantSessionId,
    })
    updateWindowState(windowId, (window) => ({
      ...window,
      assistantOpen,
      assistantSessionId,
    }))
  }

  // IPC handler for the sidebar's resolved space, used to route new windows. In-memory
  // only: it is not persisted to windowsState because the renderer re-reports on mount.
  const windowSidebarSpaceHandler = (info: any, {spaceUid}: {spaceUid: string | null}) => {
    windowNavState[windowId] = mergeWindowNavState(windowNavState[windowId], {
      sidebarSpaceUid: spaceUid ?? null,
    })
  }

  // Note: The initWindow data is sent via the synchronous IPC handler above
  browserWindow.webContents.ipc.addListener('windowNavState', windowNavStateHandler)
  browserWindow.webContents.ipc.addListener('windowAssistantState', windowAssistantStateHandler)
  browserWindow.webContents.ipc.addListener('windowSidebarSpace', windowSidebarSpaceHandler)

  // First render trick: https://getlotus.app/21-making-electron-apps-feel-native-on-mac
  // After a hold, ready-to-show re-shows the window once the renderer has painted.
  browserWindow.on('ready-to-show', () => {
    showWhenAllowed()
  })

  // Add event listeners for maximize and unmaximize events
  browserWindow.on('maximize', () => {
    browserWindow.webContents.send('window-state-change', {isMaximized: true})
  })

  browserWindow.on('unmaximize', () => {
    browserWindow.webContents.send('window-state-change', {isMaximized: false})
  })

  browserWindow.on('closed', () => {
    destroyFindView(browserWindow)

    // Clean up daemon listener
    releaseDaemonListener()

    // Clear debounce timeout to prevent memory leak
    if (windowPositionSaveTimeout) {
      clearTimeout(windowPositionSaveTimeout)
      windowPositionSaveTimeout = null
    }

    // Per-webContents IPC listeners are disposed with the destroyed webContents.

    // Clean up window state
    allWindows.delete(windowId)
    windowNavigation.closed(windowId)
    delete windowNavState[windowId]
    initalizedWindows.delete(windowId)
    readyToShowWindows.delete(windowId)
    logWindowClose(windowId)

    if (lastFocusedWindowId === windowId) {
      lastFocusedWindowId = null
    }
    if (!isExpectingQuit) {
      deleteWindowState(windowId)
    }
    restoreWindowIds.delete(windowId)
    completeWindowSessionRestore()
  })
  browserWindow.on('show', () => {
    lastFocusedWindowId = windowId
    windowFocused(windowId)
  })
  browserWindow.on('focus', () => {
    updateWindowState(windowId, (window) => ({...window, lastFocusedAt: Date.now()}))
    lastFocusedWindowId = windowId
    windowFocused(windowId)
    const navState = windowNavState[windowId]
    const activeRoute = navState ? navState.routes[navState.routeIndex] : undefined
    if (activeRoute) {
      updateRecentRoute(activeRoute)
    }

    globalShortcut.register('CommandOrControl+F', () => {
      const focusedWindow = getLastFocusedWindow()
      if (focusedWindow) {
        showFindView(focusedWindow)
      }
    })

    globalShortcut.register('CommandOrControl+B', () => {
      dispatchFocusedWindowAppEvent({type: 'toggle_sidebar'})
    })

    // Register numbered shortcuts for accessories
    for (let i = 1; i <= 5; i++) {
      globalShortcut.register(`CommandOrControl+${i}`, () => {
        dispatchFocusedWindowAppEvent({
          type: 'toggle_accessory',
          index: i - 1, // 0-based index
        })
      })
    }
  })

  browserWindow.webContents.on('found-in-page', (_event, result) => {
    const view = findViews.get(browserWindow)
    if (!view || view.webContents.isDestroyed()) return
    view.webContents.send('find_in_page_result', {
      activeMatchOrdinal: result.activeMatchOrdinal,
      matches: result.matches,
      finalUpdate: result.finalUpdate,
    })
  })

  browserWindow.on('blur', () => {
    windowBlurred(windowId)
    globalShortcut.unregister('CommandOrControl+F')
    globalShortcut.unregister('CommandOrControl+B')

    // Unregister numbered shortcuts
    for (let i = 1; i <= 5; i++) {
      globalShortcut.unregister(`CommandOrControl+${i}`)
    }
  })

  windowFocused(windowId)
  lastFocusedWindowId = windowId

  // and load the index.html of the app.
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    browserWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL)
  } else {
    // Use local server to avoid file:// CORS restrictions with iframes
    const serverPort = (global as any).localServerPort
    if (serverPort) {
      browserWindow.loadURL(`http://localhost:${serverPort}/${MAIN_WINDOW_VITE_NAME}/index.html`)
    } else {
      // The app CSP and origin checks require the local HTTP server.
      browserWindow.close()
      throw new Error('Cannot load the app without its local renderer server')
    }
  }

  // Show immediately so the inline HTML skeleton paints before the renderer bundle finishes
  // loading (Electron's guidance for complex apps: show with a matching backgroundColor). The
  // BrowserWindow is created with show:false; showWhenAllowed is idempotent so the later
  // ready-to-show / windowIsReady calls are no-ops when the window is already visible.
  showWhenAllowed()

  return browserWindow
}

function updateFindInPageView(win: BrowserWindow) {
  const view = findViews.get(win)
  if (!view || !win.contentView.children.includes(view)) return
  positionFindView(win, view)
}

function positionFindView(win: BrowserWindow, view: WebContentsView) {
  // Use content size (not getBounds().width) so the view stays inside the
  // contentView coordinate space — getBounds() can include window chrome on
  // some platforms and push the right edge past where child views render.
  const [contentWidth] = win.getContentSize()
  view.setBounds({
    x: Math.max(FIND_VIEW_MARGIN, contentWidth - FIND_VIEW_WIDTH - FIND_VIEW_MARGIN),
    y: FIND_VIEW_TOP_OFFSET,
    width: FIND_VIEW_WIDTH,
    height: FIND_VIEW_HEIGHT,
  })
}

function createFindView(win: BrowserWindow): WebContentsView {
  const findView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload-find-in-page.js'),
    },
  })

  // Set transparent background so the card rounded corners blend with the page.
  findView.setBackgroundColor('#00000000')

  findView.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
    warn('[FIND-VIEW]: Failed to load', {errorCode, errorDescription})
  })
  findView.webContents.on('console-message', (event) => {
    const details = event as RendererConsoleMessageDetails
    info('[FIND-VIEW console]:', {
      level: details.level,
      message: details.message,
      sourceId: details.sourceId,
      lineNumber: details.lineNumber,
    })
  })

  info('[FIND-VIEW]: Loading find view', {
    devServerUrl: FIND_IN_PAGE_VITE_DEV_SERVER_URL,
    viteName: FIND_IN_PAGE_VITE_NAME,
  })

  if (FIND_IN_PAGE_VITE_DEV_SERVER_URL) {
    const url = `${FIND_IN_PAGE_VITE_DEV_SERVER_URL}/find.html`
    info('[FIND-VIEW]: Loading URL', {url})
    findView.webContents.loadURL(url)
  } else {
    const filePath = path.join(__dirname, `../renderer/${FIND_IN_PAGE_VITE_NAME}/find.html`)
    info('[FIND-VIEW]: Loading file', {filePath})
    findView.webContents.loadFile(filePath)
  }

  findViews.set(win, findView)
  return findView
}

export function showFindView(win: BrowserWindow) {
  if (win.isDestroyed()) return
  let view = findViews.get(win)
  const darkColors = shouldUseDarkColors()

  if (!view || view.webContents.isDestroyed()) {
    view = createFindView(win)
    const attach = () => {
      if (win.isDestroyed() || !view) return
      if (!win.contentView.children.includes(view)) {
        win.contentView.addChildView(view)
      }
      positionFindView(win, view)
      view.webContents.send('darkMode', darkColors)
      view.webContents.focus()
      view.webContents.send('appWindowEvent', {type: 'find_in_page'})
    }
    if (view.webContents.isLoading()) {
      view.webContents.once('did-finish-load', attach)
    } else {
      attach()
    }
    return
  }

  if (!win.contentView.children.includes(view)) {
    win.contentView.addChildView(view)
  }
  positionFindView(win, view)
  view.webContents.send('darkMode', darkColors)
  // Give the view focus on the next tick so keyboard targets the input.
  setTimeout(() => {
    if (view && !view.webContents.isDestroyed()) {
      view.webContents.focus()
      view.webContents.send('appWindowEvent', {type: 'find_in_page'})
    }
  }, 10)
}

export function hideFindView(win: BrowserWindow) {
  if (win.isDestroyed()) return
  const view = findViews.get(win)
  if (view && win.contentView.children.includes(view)) {
    win.contentView.removeChildView(view)
  }
  if (!win.webContents.isDestroyed()) {
    getPageWebContents(win).stopFindInPage('clearSelection')
  }
  // Return focus to the host page so typing doesn't fall into a detached view.
  if (!win.webContents.isDestroyed()) {
    getPageWebContents(win).focus()
  }
}

function destroyFindView(win: BrowserWindow) {
  const view = findViews.get(win)
  if (!view) return
  findViews.delete(win)
  if (!win.isDestroyed() && win.contentView.children.includes(view)) {
    win.contentView.removeChildView(view)
  }
  if (!view.webContents.isDestroyed()) {
    view.webContents.close()
  }
}

let loadingWindow: BrowserWindow | null = null

export function createLoadingWindow(): BrowserWindow {
  if (!app.isReady()) {
    throw new Error('Cannot create BrowserWindow before app is ready')
  }

  // If loading window already exists, return it
  if (loadingWindow && !loadingWindow.isDestroyed()) {
    return loadingWindow
  }

  // Get primary display to center the window
  const primaryDisplay = screen.getPrimaryDisplay()
  const {width: screenWidth, height: screenHeight} = primaryDisplay.workAreaSize

  // Keep the loading window compact and frameless; its content provides the
  // drag region so users can move it during a long-running migration.
  const windowWidth = 400
  const windowHeight = 480

  loadingWindow = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    x: Math.floor((screenWidth - windowWidth) / 2),
    y: Math.floor((screenHeight - windowHeight) / 2),
    title: 'Seed — Loading',
    show: true, // Show immediately for testing
    frame: false,
    transparent: false,
    resizable: false,
    movable: true,
    minimizable: true,
    maximizable: false,
    closable: true,
    alwaysOnTop: false,
    skipTaskbar: false,
    backgroundColor: '#1e1e1e',
    webPreferences: {
      preload: path.join(__dirname, 'preload-loading.js'),
      disableDialogs: true,
      nodeIntegration: false,
      contextIsolation: true,
    },
  })

  // Setup IPC handlers for loading window
  loadingWindow.webContents.ipc.on('initWindow', (e) => {
    e.returnValue = {
      daemonState: getDaemonState(),
      forceLoadingWindow: typeof __FORCE_LOADING_WINDOW__ !== 'undefined' && __FORCE_LOADING_WINDOW__ === 'true',
    }
  })

  // Note: forceActiveState IPC handler is in main.ts

  // Subscribe to daemon state changes and broadcast to loading window
  const releaseDaemonListener = subscribeDaemonState((goDaemonState) => {
    if (loadingWindow && !loadingWindow.isDestroyed()) {
      loadingWindow.webContents.send('goDaemonState', goDaemonState)
    }
  })

  // Handle windowIsReady IPC call
  loadingWindow.webContents.ipc.on('windowIsReady', () => {
    if (loadingWindow && !loadingWindow.isDestroyed()) {
      loadingWindow.show()
      markStartup('first-window-shown')
      markStartup('loading-window-shown')
    }
  })

  // Cleanup daemon listener when window is closed
  loadingWindow.on('closed', () => {
    releaseDaemonListener()
  })

  // Enable console logging from loading window
  if (!quietNodeLogs) {
    const loadingWindowLogger = childLogger('seed/loading-window')
    loadingWindow.webContents.on('console-message', (event) => {
      logRendererConsoleMessage(loadingWindowLogger, event, '[LOADING WINDOW]: ')
    })
  }

  // Load the loading window renderer
  // Debug: log what constants we have
  info(
    `LOADING_WINDOW_VITE_DEV_SERVER_URL: ${
      typeof LOADING_WINDOW_VITE_DEV_SERVER_URL !== 'undefined' ? LOADING_WINDOW_VITE_DEV_SERVER_URL : 'undefined'
    }`,
  )
  info(
    `LOADING_WINDOW_VITE_NAME: ${
      typeof LOADING_WINDOW_VITE_NAME !== 'undefined' ? LOADING_WINDOW_VITE_NAME : 'undefined'
    }`,
  )
  info(
    `MAIN_WINDOW_VITE_DEV_SERVER_URL: ${
      typeof MAIN_WINDOW_VITE_DEV_SERVER_URL !== 'undefined' ? MAIN_WINDOW_VITE_DEV_SERVER_URL : 'undefined'
    }`,
  )

  // In development mode, Electron Forge might not start a separate dev server for loading_window
  // So we load loading.html directly from the source directory
  if (typeof MAIN_WINDOW_VITE_DEV_SERVER_URL !== 'undefined' && MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    // Development mode - load loading.html directly
    const loadingHtmlPath = path.join(__dirname, '../../loading.html')
    info(`Development: Loading from file: ${loadingHtmlPath}`)
    loadingWindow.loadFile(loadingHtmlPath)
  } else {
    // Production mode - load from built files
    const prodPath = path.join(
      __dirname,
      `../renderer/${
        typeof LOADING_WINDOW_VITE_NAME !== 'undefined' ? LOADING_WINDOW_VITE_NAME : 'loading_window'
      }/loading.html`,
    )
    info(`Production: Loading from: ${prodPath}`)
    loadingWindow.loadFile(prodPath)
  }

  info('Loading window created and visible')

  return loadingWindow
}

export function closeLoadingWindow(): void {
  if (loadingWindow && !loadingWindow.isDestroyed()) {
    info('Closing loading window')
    loadingWindow.close()
    loadingWindow = null
  }
}
