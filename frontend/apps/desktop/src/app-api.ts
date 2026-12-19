import {reconcileSavedWindows} from './utils/window-session'
import {parseDeepLink} from '@/utils/deep-links'
import {getPageWebContents} from './app-web-browser'
import {setupBrowserSessionPolicy} from './browser-session-policy'
import type {AppWindowEvent} from '@/utils/window-events'

import {DAEMON_HTTP_URL, OS_PROTOCOL_SCHEME} from '@shm/shared/constants'

import {grpcClient} from '@/grpc-client'
import {HMHostConfigSchema, SiteDiscoverRequest} from '@seed-hypermedia/client/hm-types'
import {defaultRoute, NavRoute, navRouteSchema} from '@shm/shared/routes'
import {hypermediaUrlToRoute} from '@shm/shared/utils/url-to-route'
import {app, BrowserWindow, dialog, ipcMain, NativeImage} from 'electron'
import {createIPCHandler} from 'electron-trpc/main'
import {writeFile} from 'fs-extra'
import path from 'path'
import z from 'zod'
import {deleteAccount} from './app-account-management'
import {getDaemonState, restartDaemon, subscribeDaemonState} from './daemon'
import {isStartupGateOpen} from './app-startup-gate'
import {commentsApi} from './app-comments'
import {diagnosisApi} from './app-diagnosis'
import {documentCardCleanupApi, startDocumentCardCleanupCoordinator} from './app-document-card-cleanup'
import {draftsApi, getListedDraft} from './app-drafts'
import {experimentsApi} from './app-experiments'
import {pinsApi} from './app-pins'
import {shapeHomeApi, startShapeHome} from './app-shape-home'
import {notificationConfigApi} from './app-notification-config'
import {notificationReadApi, startNotificationReadBackgroundSync} from './app-notification-read-state'
import {notificationInboxApi, startNotificationInboxBackgroundIngestor} from './app-notification-inbox'
import {gatewaySettingsApi} from './app-gateway-settings'
import {hostApi} from './app-host'
import {appInvalidateQueries} from './app-invalidation'
import {userDataPath} from './app-paths'
import {promptingApi} from './app-prompting'
import {providerOAuthApi} from './app-provider-oauth'
import {recentSignersApi} from './app-recent-signers'
import {recentsApi} from './app-recents'
import {secureStorageApi} from './app-secure-storage'
import {
  getAgentsServerState,
  getLocalAgentsServerUrl,
  getLocalAppEnvironmentFeatures,
  setLocalAgentsServerEnabled,
  setLocalAppEnvironmentFeatures,
} from './agents-server-process'
import {appSettingsApi, getStoredNetworkConfig, networkConfigSchema, writeNetworkConfig} from './app-settings'
import {sitesApi} from './app-sites'
import {syncApi} from './app-sync'
import {t} from './app-trpc'
import {extractMetaTags, uploadFile, webImportingApi} from './app-web-importing'
import {welcomingApi} from './app-welcoming'
import {getOnboardingState} from './app-onboarding-store'
import {
  closeAppWindow,
  beginWindowSessionRestore,
  finishWindowSessionRestore,
  openRouteInWindow,
  createAppWindow,
  createAppWindowInputSchema,
  dispatchAllWindowsAppEvent,
  ensureFocusedWindowVisible,
  focusWindowForRoute,
  getAllWindows,
  getFocusedWindow,
  getLastFocusedWindow,
  getSelectedIdentityFromWindowState,
  getWindowNavState,
  getWindowsState,
  hideFindView,
  setAvailableAccountIds,
  updateWindowState,
} from './app-windows'
import * as log from './logger'
ipcMain.on('invalidate_queries', (event, info) => {
  // The sender invalidated its own query client before forwarding the key
  // (root.tsx); only the other windows need it.
  appInvalidateQueries(info, {except: event.sender})
})

ipcMain.on('focusedWindowAppEvent', (_event, info) => {
  dispatchFocusedWindowAppEvent(info)
})

ipcMain.on('broadcastWindowEvent', (_event, info) => {
  dispatchAllWindowsAppEvent(info)
})

ipcMain.on('minimize_window', (_event, _info) => {
  getFocusedWindow()?.minimize()
})

ipcMain.on('hide_window', (_event, _info) => {
  getFocusedWindow()?.hide()
})

ipcMain.on('maximize_window', (_event, info) => {
  const window = getFocusedWindow()
  if (!window) return

  // Handle the force flags if they're provided
  if (info && typeof info === 'object') {
    if (info.forceMaximize) {
      window.maximize()
      return
    }
    if (info.forceUnmaximize) {
      window.unmaximize()
      return
    }
  }

  // Default toggle behavior if no force flags
  if (window.isMaximized()) {
    window.unmaximize()
  } else {
    window.maximize()
  }
})

ipcMain.on('close_window', (_event, _info) => {
  getFocusedWindow()?.close()
})

ipcMain.on('find_in_page_query', (_event, info: {query: string; findNext?: boolean; forward?: boolean}) => {
  const focusedWindow = getFocusedWindow()
  if (!focusedWindow || focusedWindow.webContents.isDestroyed()) return
  getPageWebContents(focusedWindow).findInPage(info.query, {
    findNext: info.findNext,
    forward: info.forward,
  })
})

ipcMain.on('find_in_page_cancel', () => {
  const focusedWindow = getFocusedWindow()
  if (!focusedWindow) return
  hideFindView(focusedWindow)
})

// duplicated logic with app-windows
// nativeTheme.addListener('updated', () => {
//   if (getAppTheme() === 'system') {
//     getAllWindows().forEach((window) => {
//       window.webContents.send('darkMode', nativeTheme.shouldUseDarkColors)
//     })
//   }
// })

log.info('App User Data', {path: userDataPath})

// Wait for daemon to be ready before starting notification services
function startNotificationServicesWhenReady() {
  if (getDaemonState().t === 'ready') {
    startNotificationReadBackgroundSync()
    startNotificationInboxBackgroundIngestor()
    startDocumentCardCleanupCoordinator()
    return
  }
  const unsub = subscribeDaemonState((state) => {
    if (state.t === 'ready') {
      unsub()
      startNotificationReadBackgroundSync()
      startNotificationInboxBackgroundIngestor()
      startDocumentCardCleanupCoordinator()
    }
  })
}
startNotificationServicesWhenReady()

/** Returns the route the app should open when there is no saved window state. */
export function getDefaultStartupRoute(): NavRoute {
  const onboardingState = getOnboardingState()
  if (!onboardingState.hasCompletedOnboarding && !onboardingState.hasSkippedOnboarding) {
    return {key: 'onboarding'}
  }
  return defaultRoute
}

export async function openInitialWindows() {
  await getFirstAvailableAccount()
  await restoreSavedWindows()
  void startShapeHome()
}

/**
 * Restores saved windows from the persisted session without resolving accounts or starting shape
 * home. Returns restoredSaved = true when there were saved entries and they were restored without
 * error. Used by the fast startup path to open windows before the daemon is ready.
 */
export async function restoreSavedWindows(): Promise<{restoredSaved: boolean}> {
  const windowsState = getWindowsState()
  try {
    // Resolve all identities before changing the saved session or mounting any editor.
    const reconciled = reconcileSavedWindows(windowsState, getListedDraft)
    beginWindowSessionRestore()
    const entries = Object.entries(reconciled.windows)
    if (!entries.length) {
      await trpc.createAppWindow({routes: [getDefaultStartupRoute()]})
      return {restoredSaved: false}
    }
    // Stable restoration order also reserves ownership before the next window is created.
    for (const [windowId, window] of entries) {
      await trpc.createAppWindow({...window, bounds: window.bounds ?? undefined, id: windowId})
    }
    finishWindowSessionRestore(Array.from(getAllWindows().keys()))
    if (reconciled.removed.length) log.info('[MAIN]: Reconciled duplicate saved windows', {removed: reconciled.removed})
    return {restoredSaved: true}
  } catch (error) {
    log.error('[MAIN]: Could not restore saved windows; original session retained', {error: String(error)})
    // Keep the saved session recoverable even when an old draft cannot be resolved.
    beginWindowSessionRestore()
    await trpc.createAppWindow({routes: [getDefaultStartupRoute()]})
    dialog.showErrorBox(
      'Could not restore windows',
      'Your saved session has been preserved for the next restart. ' + String(error),
    )
    return {restoredSaved: false}
  }
}

export function dispatchFocusedWindowAppEvent(event: AppWindowEvent) {
  const focusedWindow = getFocusedWindow()
  if (focusedWindow) {
    focusedWindow.webContents.send('appWindowEvent', event)
  }
}

export async function openRoute(route: NavRoute) {
  if (!openRouteInWindow(route, getFocusedWindow() ?? undefined)) {
    await getFirstAvailableAccount()
    trpc.createAppWindow({routes: [route], routeIndex: 0})
  }
}

// Helper function to get first available account.
// Before the startup gate opens, skip the daemon round-trip and leave availableAccountIds alone
// (null) so createAppWindow trusts the persisted identity. This removes 3 serialized listKeys
// calls from the window-creation path during cold start.
async function getFirstAvailableAccount(): Promise<string | null> {
  if (!isStartupGateOpen()) return null
  try {
    const keys = await grpcClient.daemon.listKeys({})
    const accountIds = keys.keys.map((key) => key.publicKey).filter(Boolean)
    setAvailableAccountIds(accountIds)
    return accountIds[0] ?? null
  } catch (error) {
    log.error('Failed to get available accounts:', {error})
    return null
  }
}

function getRouteRefocusKey(route: NavRoute): string | null {
  if (route.key === 'document') return null
  if (route.key === 'inspect') return null
  if (route.key === 'inspect-ipfs') return null
  if (route.key === 'draft') return null
  return route.key
}

export const router = t.router({
  drafts: draftsApi,
  experiments: experimentsApi,
  providerOAuth: providerOAuthApi,
  diagnosis: diagnosisApi,
  documentCardCleanup: documentCardCleanupApi,
  welcoming: welcomingApi,
  webImporting: webImportingApi,
  sync: syncApi,
  web: t.router({
    queryMeta: t.procedure.input(z.string()).query(async ({input}) => {
      const res = await fetch(input)
      const html = await res.text()
      const meta = extractMetaTags(html)
      return {meta}
    }),
    configOfHost: t.procedure
      .input(
        z.object({
          host: z.string(),
          timeout: z.number().optional().default(10_000),
        }),
      )
      .query(async ({input}) => {
        const timeout = input.timeout
        const res = await fetch(`${input.host}/hm/api/config`, {
          signal: AbortSignal.timeout(timeout),
        })
        if (res.status !== 200) {
          let message = `Space returned status ${res.status}`
          try {
            const error = await res.json()
            if (error.message) message = error.message
          } catch {
            // Response wasn't JSON (e.g. plain text error from server)
          }
          throw new Error(message)
        }
        let config
        try {
          config = await res.json()
        } catch {
          throw new Error(`Space returned invalid response`)
        }
        return HMHostConfigSchema.parse(config)
      }),
    requestDiscover: t.procedure
      .input(
        z.object({
          uid: z.string(),
          path: z.array(z.string()).nullable(),
          version: z.string().optional().nullable(),
          host: z.string(),
          media: z.boolean().optional(),
        }),
      )
      .mutation(async ({input}) => {
        try {
          const res = await fetch(`${input.host}/hm/api/discover`, {
            method: 'post',
            body: JSON.stringify({
              media: input.media,
              uid: input.uid,
              path: input.path || [],
              version: input.version || undefined,
            } as SiteDiscoverRequest),
            headers: {
              'Content-Type': 'application/json',
            },
          })
          const discoverOutput = await res.json()
          if (res.status !== 200) throw new Error(discoverOutput.message)
          return discoverOutput
        } catch (error: unknown) {
          const e = error as Error
          log.error('error discovering', {error: e.message})
          throw error
        }
      }),
  }),
  pins: pinsApi,
  notificationConfig: notificationConfigApi,
  notificationRead: notificationReadApi,
  notificationInbox: notificationInboxApi,
  host: hostApi,
  recentSigners: recentSignersApi,
  comments: commentsApi,
  gatewaySettings: gatewaySettingsApi,
  secureStorage: secureStorageApi,
  recents: recentsApi,
  sites: sitesApi,
  prompting: promptingApi,
  shapeHome: shapeHomeApi,
  appSettings: appSettingsApi,
  /** Reports the local app environment the desktop spawned or attached to, if any. */
  localAgentsServer: t.procedure.query(async () => {
    return {url: getLocalAgentsServerUrl(), state: getAgentsServerState(), features: getLocalAppEnvironmentFeatures()}
  }),
  /** Persists whether the desktop runs its bundled app environment, and starts or stops it now. */
  setLocalAgentsServerEnabled: t.procedure.input(z.boolean()).mutation(async ({input}) => {
    const url = await setLocalAgentsServerEnabled(input)
    return {url, state: getAgentsServerState()}
  }),
  /** Persists what the bundled app environment runs (tools, apps, agents), and restarts it to apply it. */
  setLocalAppEnvironmentFeatures: t.procedure
    .input(z.array(z.enum(['tools', 'apps', 'agents'])))
    .mutation(async ({input}) => {
      const url = await setLocalAppEnvironmentFeatures(input)
      return {url, state: getAgentsServerState()}
    }),
  closeAppWindow: t.procedure.input(z.string()).mutation(async ({input}) => {
    closeAppWindow(input)
    return null
  }),
  deleteAccount: t.procedure.input(z.string()).mutation(async ({input: accountId}) => {
    return await deleteAccount(accountId)
  }),
  selectIdentityForWindowsWithoutAccount: t.procedure.input(z.string()).mutation(async ({input: accountId}) => {
    const windowNavState = getWindowNavState()
    for (const [windowId, windowState] of Object.entries(windowNavState)) {
      if (windowState?.selectedIdentity) continue
      updateWindowState(windowId, (window) => ({
        ...window,
        selectedIdentity: accountId,
      }))
      const window = getAllWindows().get(windowId)
      window?.webContents.send('appWindowEvent', {
        type: 'selectedIdentityChanged',
        selectedIdentity: accountId,
      })
    }
  }),
  createAppWindow: t.procedure.input(createAppWindowInputSchema).mutation(async ({input}) => {
    log.info(`[MAIN]: will createAppWindow ${JSON.stringify(input.routes)}`)
    if (!app.isReady()) {
      await new Promise<void>((resolve) => {
        app.whenReady().then(() => resolve())
      })
    }
    await getFirstAvailableAccount()
    const browserWindow = createAppWindow(input)

    if (!trpcAttachedWindows.has(browserWindow)) {
      trpcAttachedWindows.add(browserWindow)
      trpcHandlers.attachWindow(browserWindow)
      // electron-trpc detaches on webContents.destroyed.
    }
  }),

  /** Focus the window already showing this route's resource, if any. Used to keep one window per document. */
  focusWindowForRoute: t.procedure
    .input(z.object({windowId: z.string(), route: navRouteSchema}))
    .mutation(({input}) => {
      return focusWindowForRoute(input.route as NavRoute, input.windowId)
    }),

  webQuery: t.procedure
    .input(
      z.object({
        webUrl: z.string(),
      }),
    )
    .mutation(async ({input: {webUrl}}) => {
      // The imported page is untrusted web content: it renders in the web pane's partition with the
      // same isolation and policies, never in the app's own session.
      setupBrowserSessionPolicy()
      const webView = new BrowserWindow({
        show: false,
        width: 1200,
        height: 1200,
        webPreferences: {
          offscreen: true,
          spellcheck: true,
          partition: 'persist:seed-web-browser',
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        },
        icon: process.env.CI
          ? path.resolve(__dirname, '../assets/icons-prod/icon.png')
          : path.resolve(__dirname, '../assets/icons/icon.png'),
      })
      await webView.webContents.loadURL(webUrl)
      const htmlValue = await webView.webContents.executeJavaScript(
        "document.getElementsByTagName('html').item(0).outerHTML",
      )
      const versionRegex = /<meta\s+name="hypermedia-entity-version"\s+content="(.*?)"/
      const versionMatch = htmlValue.match(versionRegex)
      const hmVersion = versionMatch ? versionMatch[1] : null

      const hmIdRegex = /<meta\s+name="hypermedia-entity-id"\s+content="(.*?)"/
      const hmIdMatch = htmlValue.match(hmIdRegex)
      const hmId = hmIdMatch ? hmIdMatch[1] : null

      const hmUrlRegex = /<meta\s+name="hypermedia-url"\s+content="(.*?)"/
      const hmUrlMatch = htmlValue.match(hmUrlRegex)
      const hmUrl = hmUrlMatch ? hmUrlMatch[1] : null

      if (hmId && hmVersion) {
        return {hypermedia: {id: hmId, version: hmVersion, url: hmUrl}}
      }

      const png = await new Promise<Buffer>((resolve, reject) => {
        function paintHandler(event: unknown, dirty: unknown, image: NativeImage) {
          webView.webContents.removeListener('paint', paintHandler)
          resolve(image.toPNG())
        }
        webView.webContents.on('paint', paintHandler)
        setTimeout(() => {
          reject(new Error('paint timeout'))
        }, 500)
      })
      const pdf = await webView.webContents.printToPDF({
        scale: 1,
      })

      await writeFile('/tmp/test.pdf', pdf)
      const uploadedPDF = await uploadFile(new Blob([pdf]))
      const uploadedHTML = await uploadFile(new Blob([htmlValue]))
      await writeFile('/tmp/test.png', png)
      const uploadedPNG = await uploadFile(new Blob([htmlValue]))
      webView.close()
      return {uploadedPNG, uploadedPDF, uploadedHTML, htmlValue}
    }),

  getDaemonInfo: t.procedure.query(async () => {
    const buildInfoUrl = `${DAEMON_HTTP_URL}/debug/buildinfo`
    let daemonVersion = null
    const errors = []
    try {
      const daemonVersionReq = await fetch(buildInfoUrl)
      daemonVersion = await daemonVersionReq.text()
    } catch (error: unknown) {
      const e = error as Error
      errors.push(`Failed to fetch daemon info from ${buildInfoUrl} url. "${e.message}"`)
    }
    return {daemonVersion, errors}
  }),

  getAppInfo: t.procedure.query(() => {
    return {dataDir: userDataPath, loggingDir: log.loggingDir}
  }),

  restartDaemonWithEmbedding: t.procedure.input(z.object({embeddingEnabled: z.boolean()})).mutation(async ({input}) => {
    log.info('Restarting daemon with embedding setting:', input)
    await restartDaemon({embeddingEnabled: input.embeddingEnabled})
    return {success: true}
  }),

  getDaemonNetworkConfig: t.procedure.query(() => {
    return getStoredNetworkConfig()
  }),

  setDaemonNetworkConfig: t.procedure.input(networkConfigSchema).mutation(async ({input}) => {
    log.info('Changing daemon network setting:', input)
    writeNetworkConfig(input)
    await restartDaemon({network: input})
    return {success: true}
  }),
})

export const trpc = router.createCaller({})

const trpcHandlers = createIPCHandler({router, windows: []})
const trpcAttachedWindows = new WeakSet<BrowserWindow>()

export type AppRouter = typeof router

export async function handleUrlOpen(url: string) {
  // hm://open just brings the app to the front, e.g. from the "Open desktop
  // app" button shown by the web vault after linking.
  if (/^hm:\/\/open\/?$/i.test(url)) {
    ensureFocusedWindowVisible()
    return
  }

  const deepLinkEvent = parseDeepLink(url)
  if (deepLinkEvent) {
    ensureFocusedWindowVisible()
    dispatchFocusedWindowAppEvent(deepLinkEvent)
    return
  }

  log.info('Deep Link Open', {url: url})
  const appRoute = hypermediaUrlToRoute(url)
  if (appRoute) {
    // Get selectedIdentity from last focused window
    const lastFocusedWindow = getLastFocusedWindow()
    const lastFocusedWindowId = lastFocusedWindow
      ? Array.from(getAllWindows().entries()).find(([_, window]) => window === lastFocusedWindow)?.[0]
      : null

    const selectedIdentity = getSelectedIdentityFromWindowState(getWindowNavState(), lastFocusedWindowId)
    await getFirstAvailableAccount()

    trpc.createAppWindow({
      routes: [appRoute],
      selectedIdentity: selectedIdentity || undefined,
    })
    return
  }

  // Only show error for URLs that look like they were intended as deep links.
  // Silently ignore CLI flags and other non-URL strings (e.g. --fetch-schemes=sentry-ipc).
  if (url.startsWith(`${OS_PROTOCOL_SCHEME}://`)) {
    dialog.showErrorBox('Invalid URL', `We could not parse this URL: ${url}`)
  } else {
    log.warn('Ignoring non-deep-link URL passed to handleUrlOpen', {url})
  }
  return
}

export function handleSecondInstance(
  _event: {defaultPrevented: boolean; preventDefault: () => void},
  args: string[],
  cwd: string,
) {
  log.info('Handling second instance', {args: args, cwd: cwd})

  // Find an actual deep link URL in the args, ignoring CLI flags
  const linkUrl = args.find((arg) => arg.startsWith(`${OS_PROTOCOL_SCHEME}://`))
  if (linkUrl) {
    handleUrlOpen(linkUrl)
  } else {
    // No deep link — just focus the existing window
    ensureFocusedWindowVisible()
  }
}
