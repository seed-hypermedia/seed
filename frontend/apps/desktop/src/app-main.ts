// Type declarations
declare const MAIN_WINDOW_VITE_DEV_SERVER_URL: string | undefined
declare const MAIN_WINDOW_VITE_NAME: string | undefined

// Environment variables type declaration
declare global {
  namespace NodeJS {
    interface ProcessEnv {
      NODE_ENV: 'development' | 'production' | 'test'
      VITE_DESKTOP_SENTRY_DSN?: string
      SENTRY_ENVIRONMENT?: string
      SEED_NO_DAEMON_SPAWN?: string
      VITE_DESKTOP_HTTP_PORT?: string
      VITE_DESKTOP_GRPC_PORT?: string
      VITE_DESKTOP_API_PORT?: string
      VITE_DESKTOP_P2P_PORT?: string
      CI?: string
    }
  }
}
import {markStartup} from './startup-trace'
import * as Sentry from '@sentry/electron/main'
import {app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, OpenDialogOptions, session, shell} from 'electron'
import {performance} from 'perf_hooks'

import contextMenu from 'electron-context-menu'
import squirrelStartup from 'electron-squirrel-startup'
import fs from 'fs'
import mime from 'mime'
import path from 'node:path'

import {
  dispatchFocusedWindowAppEvent,
  getDefaultStartupRoute,
  handleSecondInstance,
  handleUrlOpen,
  openInitialWindows,
  restoreSavedWindows,
  trpc,
} from './app-api'
import {grpcClient} from './app-grpc'
import {createAppMenu} from './app-menu'
import {initPaths, userDataPath} from './app-paths'
import {
  closeLoadingWindow,
  createLoadingWindow,
  deleteWindowsState,
  getAllWindows,
  getAppWindowPolicy,
  getFocusedWindow,
  getFocusedWindowNewWindowRoute,
  holdAppWindows,
  releaseAppWindows,
  reconcileWindowIdentities,
} from './app-windows'
import autoUpdate from './auto-update'
import {startMainDaemon, subscribeDaemonState} from './daemon'
import {startLocalAgentsServer, stopLocalAgentsServer} from './agents-server-process'
import {startApiServer, stopApiServer} from './app-http-server'
import {startLocalServer, stopLocalServer} from './local-server'
import {installAppSessionGuards, openAppExternalLink} from './app-window-security'
import {installDocumentPageProtocol, registerDocumentPageScheme} from './app-document-pages'
import * as logger from './logger'
import {saveCidAsFile} from './save-cid-as-file'
import {saveMarkdownFile} from './save-markdown-file'

import {IS_PROD_DESKTOP, OS_PROTOCOL_SCHEME, VERSION} from '@shm/shared/constants'
import {initDerivedSubscriptions} from './derived-subscriptions'
import {initCommentDrafts} from './app-comments'
import {draftsNeedDaemonMigration, initDrafts} from './app-drafts'
import {placeDraftFilesOnce} from './app-drafts-placement'
import {getStoredEmbeddingEnabled} from './app-experiments'
import {getStoredNetworkConfig} from './app-settings'
import {setupOnboardingHandlers} from './app-onboarding-store'
import {memoryMonitor, setupMemoryMonitorLifecycle} from './memory-monitor'
import {getSubscriptionCount, getDiscoveryStreamCount} from './app-sync'
import {
  isProfilerEnabled,
  createProfilerWindow,
  setupProfilerQuitHandler,
  logWindowOpen,
  logWindowClose,
} from './memory-profiler-window'
import {runStartup} from './app-startup'
import {openStartupGate} from './app-startup-gate'
import {appStore} from './app-store.mts'
import {startShapeHome} from './app-shape-home'

markStartup('main-modules-loaded')

// Use 'hm' in production for OS protocol registration
const OS_REGISTER_SCHEME = OS_PROTOCOL_SCHEME
// @ts-ignore
global.electronTRPC = {}

// Track startup phase to prevent premature quit when loading window closes
let isStartingUp = true

// Store deep link URL from cold start (passed via process.argv)
let coldStartDeepLinkUrl: string | null = null

const sentryDsn = process.env.VITE_DESKTOP_SENTRY_DSN
const sentryEnvironment = process.env.SENTRY_ENVIRONMENT || (app.isPackaged ? 'production' : 'development')

if (sentryDsn) {
  Sentry.init({
    debug: false,
    release: VERSION,
    environment: sentryEnvironment,
    dsn: sentryDsn,
    sendDefaultPii: false,
    attachStacktrace: true,
    integrations: [Sentry.startupTracingIntegration({timeoutSeconds: 15})],
    tracesSampler: (samplingContext) => {
      if (samplingContext?.parentSampled !== undefined) {
        return samplingContext.parentSampled ? 1.0 : 0
      }
      return 0.1
    },
    profilesSampleRate: 1.0,
    transportOptions: {
      maxAgeDays: 30,
      maxQueueSize: 30,
    },
  })
  Sentry.setTag('app', 'desktop')
  Sentry.setTag('process', 'main')
  Sentry.setTag('platform', process.platform)
  Sentry.setTag('arch', process.arch)
  Sentry.setTag('electron', process.versions.electron || 'unknown')
}

// Core initialization
initPaths()

// Memory monitoring setup
setupMemoryMonitorLifecycle()

contextMenu({
  showInspectElement: !IS_PROD_DESKTOP,
  // prepend: (defaultActions, params, browserWindow) => {
  //   console.log('context menu triggered at', params.x, params.y)
  //   return []
  // },
})

// Custom HTML pages get an origin of their own; a privileged scheme must be declared before ready.
registerDocumentPageScheme()

if (IS_PROD_DESKTOP) {
  if (squirrelStartup) {
    app.quit()
  }
}

// OS protocol registration is deferred to after startup (see app.whenReady) — on Linux
// setAsDefaultProtocolClient spawns xdg-settings synchronously on every launch, which is
// wasted work during the cold-start window. The squirrelStartup quit check stays at top level
// (before anything else) so an update install exits immediately.
function registerOsProtocolClient() {
  if (!IS_PROD_DESKTOP) return
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(OS_REGISTER_SCHEME, process.execPath, [path.resolve(process.argv[1]!)])
    }
  } else {
    app.setAsDefaultProtocolClient(OS_REGISTER_SCHEME)
  }
}

const gotTheLock = app.requestSingleInstanceLock()
if (!gotTheLock) {
  logger.debug('[MAIN]: Another Seed already running. Quitting..')
  app.quit()
}

// Check process.argv for deep link URL on cold start
// On macOS/Windows, when app is launched via protocol handler while not running,
// the URL is passed as an argument
for (const arg of process.argv) {
  if (arg.startsWith(`${OS_PROTOCOL_SCHEME}://`)) {
    coldStartDeepLinkUrl = arg
    logger.info(`[MAIN]: Cold start deep link detected: ${arg}`)
    break
  }
}

app.on('will-finish-launching', () => {
  app.on('open-url', (_event, url) => handleUrlOpen(url))
  logger.info(`[APP-EVENT]: will-finish-launching`)
})

app.on('before-quit', () => {
  logger.info('[MAIN]: App before-quit - starting cleanup')

  // Stop servers when app quits
  stopApiServer()
  stopLocalServer()
  stopLocalAgentsServer()

  // Stop memory monitoring
  memoryMonitor.stopTracking()

  // Unregister all global shortcuts
  if (app.isReady()) globalShortcut.unregisterAll()

  logger.info('[MAIN]: App before-quit - cleanup complete')
})

/**
 * Starts the daemon and resolves once it is ACTIVE. The loading-window logic that used to live
 * here is now owned by runStartup (app-startup.ts). Keeps the __FORCE_LOADING_WINDOW__ behaviour:
 * when forced, creates the loading window after ACTIVE and never resolves (as before).
 *
 * After ACTIVE, starts the API server → local agents server chain non-blocking exactly as today.
 */
async function startDaemon(): Promise<void> {
  const forceLoadingWindow = typeof __FORCE_LOADING_WINDOW__ !== 'undefined' && __FORCE_LOADING_WINDOW__ === 'true'
  logger.info(
    `[MAIN]: __FORCE_LOADING_WINDOW__ = ${
      typeof __FORCE_LOADING_WINDOW__ !== 'undefined' ? __FORCE_LOADING_WINDOW__ : 'undefined'
    }`,
  )
  logger.info(`[MAIN]: forceLoadingWindow = ${forceLoadingWindow}`)

  const embeddingEnabled = getStoredEmbeddingEnabled()
  const networkConfig = getStoredNetworkConfig()
  logger.info('[MAIN]: Starting daemon with settings:', {embeddingEnabled, networkConfig})
  await startMainDaemon(embeddingEnabled, networkConfig)
  markStartup('daemon-active')
  logger.info('[MAIN]: Daemon is ACTIVE')

  // Start the API server → local agents server chain non-blocking (ordered after the API server on
  // purpose: the app environment is configured to use it as its HM backend).
  startApiServer()
    .then(() =>
      startLocalAgentsServer().then((url) => {
        logger.info('[MAIN]: Local app environment ' + (url ? `ready at ${url}` : 'not running'))
      }),
    )
    .catch((err) => {
      logger.error('[MAIN]: Failed to start API server: ' + (err as Error).message)
    })

  if (forceLoadingWindow) {
    createLoadingWindow()
    logger.info(
      '[MAIN]: VITE_FORCE_LOADING_WINDOW enabled - daemon started, showing loading window and waiting for debug button',
    )
    // Return a promise that never resolves - wait for debug button click (as before).
    return new Promise(() => {})
  }
}

app.whenReady().then(async () => {
  markStartup('app-ready')
  // Install after native application initialization so macOS keeps the menu and accelerators.
  Menu.setApplicationMenu(createAppMenu())
  logger.debug('[MAIN]: Seed ready')

  // Every packaged build serves its renderer from a local http server, never file://: iframes
  // (embeds) need it, and so does the app's own HM API on API_HTTP_PORT, which forbids cross-site
  // requests — a file:// renderer is cross-site to it, so a NODE_ENV=test package (package:test,
  // package:e2e) that skipped this server had an app whose every API call answered 403.
  if (!MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    try {
      const staticPath = path.join(__dirname, '../renderer')
      const port = await startLocalServer(staticPath)
      ;(global as any).localServerPort = port
      logger.info(`[MAIN]: Local server started on port ${port}`)
      markStartup('local-server-ready')
    } catch (err) {
      logger.error('[MAIN]: Failed to start local server: ' + (err as Error).message)
    }
  }

  installAppSessionGuards(session.defaultSession, getAppWindowPolicy())
  installDocumentPageProtocol(session.defaultSession, () => {
    const origin = getAppWindowPolicy().appOrigin
    return origin ? [origin] : []
  })

  // Memory profiler mode - opens dedicated profiler window
  if (isProfilerEnabled()) {
    logger.info('[MAIN]: Memory profiler mode enabled')
    createProfilerWindow()
    setupProfilerQuitHandler()
  }

  // Register memory monitor resource counters
  memoryMonitor.registerResourceCounter('windows', () => getAllWindows().size)
  memoryMonitor.registerResourceCounter('subscriptions', getSubscriptionCount)
  memoryMonitor.registerResourceCounter('discoveryStreams', getDiscoveryStreamCount)

  // Check if app was launched after update
  const isRelaunchAfterUpdate = process.argv.includes('--relaunch-after-update')
  if (isRelaunchAfterUpdate) {
    logger.info('[MAIN]: App relaunched after update, ensuring window opens')
    // Force open a window
    // Remove the flag from argv to prevent issues on subsequent launches
    process.argv = process.argv.filter((arg) => arg !== '--relaunch-after-update')
  }

  if (!IS_PROD_DESKTOP) {
    performance.mark('app-ready-start')
  }

  // Initialize IPC handlers early so loading window can use them
  initializeIpcHandlers()

  // isVersionChanged: a fresh install (no daemon dir) is never "changed"; otherwise compare the
  // last launched version stored in the app store to the current version.
  const isVersionChanged = () => {
    const fresh = !fs.existsSync(path.join(userDataPath, 'daemon'))
    if (fresh) return false
    return appStore.get('lastLaunchedVersion') !== VERSION
  }

  const loadDrafts = async (): Promise<void> => {
    await Promise.all([
      initDrafts().then(() => {
        logger.info('Drafts ready')
        placeDraftFilesOnce().catch((e) => logger.error('[MAIN]: Failed to place draft files: ' + (e as Error).message))
      }),
      initCommentDrafts().then(() => {
        logger.info('Comment Drafts ready')
      }),
    ])
    markStartup('drafts-loaded')
  }

  const restoreWindows = async (): Promise<{restoredSaved: boolean}> => {
    const result = await restoreSavedWindows()
    markStartup('windows-restored')
    return result
  }

  const listAccountIds = async (): Promise<string[]> => {
    const response = await grpcClient.daemon.listKeys({})
    return response.keys.map((key) => key.publicKey).filter(Boolean)
  }

  // applyAccounts (fast path): reconcile window identities against the now-known account list,
  // then start shape home. When there are no accounts and saved windows were restored, close the
  // restored windows and open the default startup window.
  const applyAccounts = async (accountIds: string[], restoredSaved: boolean) => {
    if (accountIds.length === 0) {
      if (restoredSaved) {
        // deleteWindowsState closes the restored windows; isStartingUp keeps window-all-closed
        // from quitting while the new window is being created.
        await deleteWindowsState()
        try {
          await trpc.createAppWindow({routes: [getDefaultStartupRoute()]})
        } catch (e) {
          logger.error('[MAIN]: Failed to create main window: ' + (e as Error).message)
        }
      }
      // else: restoreSavedWindows already opened the default startup route window, which shows
      // the app once the gate opens.
      return
    }
    reconcileWindowIdentities(accountIds)
    void startShapeHome()
  }

  // openWindowsForAccounts (legacy path): today's two branches verbatim.
  const openWindowsForAccounts = async (accountIds: string[]) => {
    if (accountIds.length === 0) {
      await deleteWindowsState()
      // Awaited on purpose. closeLoadingWindow above leaves the app with zero windows, which
      // queues window-all-closed, and createAppWindow does a daemon round-trip
      // (getFirstAvailableAccount) before it constructs the BrowserWindow. Firing it unawaited
      // cleared isStartingUp while no window existed yet, so the queued event reached the
      // handler with the guard already down and quit the app. The gap is normally too small to
      // lose, but right after a migration the daemon is still settling from the reindex
      // transaction, so the round-trip is slow and the app quit itself the instant reindexing
      // finished.
      try {
        await trpc.createAppWindow({routes: [getDefaultStartupRoute()]})
      } catch (e) {
        logger.error('[MAIN]: Failed to create main window: ' + (e as Error).message)
      }
    } else {
      await openInitialWindows()
    }
  }

  const onDaemonReady = () => {
    initDerivedSubscriptions()
      .then(() => {
        logger.info('InitDerivedSubscriptionsComplete')
      })
      .catch((e) => {
        logger.error('InitDerivedSubscriptionsError ' + e.message)
      })
    autoUpdate()
  }

  if (!IS_PROD_DESKTOP) {
    performance.mark('app-ready-start')
  }

  runStartup({
    isVersionChanged,
    draftsNeedDaemon: draftsNeedDaemonMigration,
    startDaemon,
    subscribeDaemonState,
    loadDrafts,
    restoreWindows,
    listAccountIds,
    applyAccounts,
    openWindowsForAccounts,
    onDaemonReady,
    showLoadingWindow: createLoadingWindow,
    closeLoadingWindow,
    holdAppWindows,
    releaseAppWindows,
    openGate: openStartupGate,
  })
    .then(() => {
      isStartingUp = false
      markStartup('startup-complete')
      logger.debug('[MAIN]: Startup complete')
      appStore.set('lastLaunchedVersion', VERSION)
      // Process cold start deep link if present
      if (coldStartDeepLinkUrl) {
        logger.info(`[MAIN]: Processing cold start deep link: ${coldStartDeepLinkUrl}`)
        handleUrlOpen(coldStartDeepLinkUrl)
        coldStartDeepLinkUrl = null
      }
      // OS protocol registration moved here from module top level (Linux spawns xdg-settings
      // synchronously on every launch — wasted work during the cold-start window).
      registerOsProtocolClient()

      if (!IS_PROD_DESKTOP) {
        performance.mark('app-ready-end')
        performance.measure('app-ready', 'app-ready-start', 'app-ready-end')
      }
    })
    .catch((e) => {
      logger.error('App startup error', {error: e.message})
      app.quit()
    })
})

app.on('activate', () => {
  logger.debug('[MAIN]: Seed Active (activate)')
  if (BrowserWindow.getAllWindows().length === 0) {
    logger.debug('[MAIN]: no windows found. will open the home window')
    trpc.createAppWindow({
      routes: [getDefaultStartupRoute()],
    })
  }
})

app.on('window-all-closed', () => {
  logger.debug('[MAIN]: window-all-closed')
  globalShortcut.unregisterAll()
  // Don't quit during startup (loading window closing before main window opens)
  if (isStartingUp) {
    logger.debug('[MAIN]: Ignoring window-all-closed during startup')
    return
  }
  if (process.platform !== 'darwin') {
    logger.debug('[MAIN]: will quit the app')
    app.quit()
  }
})

app.on('second-instance', handleSecondInstance)

function initializeIpcHandlers() {
  setupOnboardingHandlers()

  // Debug: force active state from loading window (continue app startup)
  ipcMain.on('forceActiveState', () => {
    logger.info('[MAIN]: Force active state requested from loading window')

    // Open the startup gate first so windows see the daemon as ready and the app proceeds.
    openStartupGate()

    // Close loading window
    closeLoadingWindow()
    logger.info('[MAIN]: Loading window closed from debug button')

    // Continue with app initialization (daemon is already started)
    Promise.all([
      initDrafts().then(() => {
        logger.info('Drafts ready')
        placeDraftFilesOnce().catch((e) => logger.error('[MAIN]: Failed to place draft files: ' + (e as Error).message))
      }),
      initCommentDrafts().then(() => {
        logger.info('Comment Drafts ready')
      }),
    ])
      .then(() => {
        initDerivedSubscriptions()
          .then(() => {
            logger.info('InitDerivedSubscriptionsComplete')
          })
          .catch((e: Error) => {
            logger.error('InitDerivedSubscriptionsError ' + e.message)
          })

        grpcClient.daemon.listKeys({}).then(async (response) => {
          if (response.keys.length === 0) {
            deleteWindowsState().then(() => {
              trpc.createAppWindow({routes: [getDefaultStartupRoute()]})
              isStartingUp = false
            })
          } else {
            await openInitialWindows()
            isStartingUp = false
          }
        })

        autoUpdate()
      })
      .catch((e: Error) => {
        logger.error('App startup error from debug button', {error: e.message})
        app.quit()
      })
  })

  // Window management handlers
  ipcMain.on('focusedWindowAppEvent', (_event, info) => {
    dispatchFocusedWindowAppEvent(info)
  })

  ipcMain.on('new_window', () => {
    trpc.createAppWindow({routes: [getFocusedWindowNewWindowRoute()]})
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

  // Development: manually open loading window for testing
  ipcMain.on('open_loading_window', () => {
    logger.info('[MAIN]: Manual loading window open requested')
    createLoadingWindow()
  })

  ipcMain.on('close_loading_window', () => {
    logger.info('[MAIN]: Manual loading window close requested')
    closeLoadingWindow()
  })

  // File and system operation handlers
  ipcMain.on('save-file', saveCidAsFile)
  ipcMain.on('export-document', saveMarkdownFile)
  ipcMain.on('quit_app', () => app.quit())
  ipcMain.on('open_path', (event, path) => shell.openPath(path))
  ipcMain.on('open-external-link', (event, linkUrl) => {
    if (event.senderFrame !== event.sender.mainFrame) return
    const sender = event.sender
    // The omnibar resolves an address over the network before opening it, so the Enter or click
    // that started this may be older than Chromium's transient activation; recent input counts.
    void openAppExternalLink(sender, linkUrl, getAppWindowPolicy(), true, true)
      .then((opened) => {
        if (opened || sender.isDestroyed()) return
        sender.send('appWindowEvent', {type: 'external_open_refused', url: typeof linkUrl === 'string' ? linkUrl : ''})
      })
      .catch(logger.warn)
  })
  ipcMain.on('open-directory', (_event, directory) => shell.openPath(directory))
  ipcMain.handle('pick-key-import-file', async () => {
    const focusedWindow = getFocusedWindow()
    const options: OpenDialogOptions = {
      title: 'Select Seed HM key file (.hmkey.json)',
      properties: ['openFile'],
      filters: [{name: 'Seed HM Key Files (*.hmkey.json)', extensions: ['json']}],
    }

    const result = focusedWindow
      ? await dialog.showOpenDialog(focusedWindow, options)
      : await dialog.showOpenDialog(options)

    if (result.canceled || result.filePaths.length === 0) {
      return null
    }

    return result.filePaths[0] ?? null
  })
  ipcMain.handle('pick-key-export-file', async (_event, defaultFileName?: string) => {
    const focusedWindow = getFocusedWindow()
    const options = {
      title: 'Export Seed HM key file (.hmkey.json)',
      defaultPath: path.join(app.getPath('downloads'), defaultFileName || 'account.hmkey.json'),
      buttonLabel: 'Export',
      filters: [{name: 'Seed HM Key Files (*.hmkey.json)', extensions: ['json']}],
    }

    const result = focusedWindow
      ? await dialog.showSaveDialog(focusedWindow, options)
      : await dialog.showSaveDialog(options)

    if (result.canceled || !result.filePath) {
      return null
    }

    return result.filePath
  })

  // Markdown file handlers
  ipcMain.on('open-markdown-directory', async (event, accountId: string) => {
    const focusedWindow = BrowserWindow.getFocusedWindow()
    if (!focusedWindow) {
      console.error('No focused window found.')
      return
    }

    const options: OpenDialogOptions = {
      title: 'Select directories containing Markdown files',
      properties: ['openDirectory', 'multiSelections'] as OpenDialogOptions['properties'],
    }

    try {
      const result = await dialog.showOpenDialog(focusedWindow, options)
      if (!result.canceled && result.filePaths.length > 0) {
        const directories = result.filePaths
        const validDocuments = []

        const docMap = new Map<string, {relativePath?: string; name: string; path: string}>()

        for (const dirPath of directories) {
          const files = fs.readdirSync(dirPath)
          const isDirectory = fs.lstatSync(dirPath).isDirectory()

          const markdownFiles = files.filter((file) => file.endsWith('.md'))
          if (markdownFiles.length > 0 && isDirectory) {
            for (const markdownFile of markdownFiles) {
              const markdownFilePath = path.join(dirPath, markdownFile)
              const markdownContent = fs.readFileSync(markdownFilePath, 'utf-8')

              const fileName = path.basename(markdownFile, '.md')
              const title = formatTitle(fileName)

              docMap.set('./' + markdownFile, {
                name: title,
                path: path.join(accountId, title.toLowerCase().replace(/\s+/g, '-')),
              })

              validDocuments.push({
                markdownContent,
                title,
                directoryPath: dirPath,
              })
            }
          }
        }

        event.sender.send('directories-content-response', {
          success: true,
          result: {
            documents: validDocuments,
            docMap: docMap,
          },
        })
      } else {
        event.sender.send('directories-content-response', {
          success: false,
          error: 'Directory selection was canceled',
        })
      }
    } catch (err: unknown) {
      console.error('Error selecting directories:', err)
      event.sender.send('directories-content-response', {
        success: false,
        error: err instanceof Error ? err.message : 'Unknown error occurred',
      })
    }
  })

  ipcMain.on('open-markdown-file', async (event, accountId: string) => {
    const focusedWindow = BrowserWindow.getFocusedWindow()
    if (!focusedWindow) {
      console.error('No focused window found.')
      return
    }

    const options: OpenDialogOptions = {
      title: 'Select Markdown files',
      properties: ['openFile', 'multiSelections'],
      filters: [{name: 'Markdown Files', extensions: ['md']}],
    }

    try {
      const result = await dialog.showOpenDialog(focusedWindow, options)
      if (!result.canceled && result.filePaths.length > 0) {
        const files = result.filePaths
        const validDocuments = []
        const docMap = new Map<string, {relativePath?: string; name: string; path: string}>()

        for (const filePath of files) {
          const stats = fs.lstatSync(filePath)
          if (stats.isFile() && filePath.endsWith('.md')) {
            const markdownContent = fs.readFileSync(filePath, 'utf-8')
            const dirName = path.basename(filePath)
            const title = formatTitle(dirName)

            docMap.set('./' + dirName, {
              name: title,
              path: path.join(accountId, title.toLowerCase().replace(/\s+/g, '-')),
            })

            validDocuments.push({
              markdownContent,
              title,
              directoryPath: path.dirname(filePath),
            })
          }
        }

        event.sender.send('files-content-response', {
          success: true,
          result: {documents: validDocuments, docMap: docMap},
        })
      } else {
        event.sender.send('files-content-response', {
          success: false,
          error: 'File selection was canceled',
        })
      }
    } catch (err: unknown) {
      console.error('Error selecting file:', err)
      event.sender.send('files-content-response', {
        success: false,
        error: err instanceof Error ? err.message : 'Unknown error occurred',
      })
    }
  })

  // LaTeX file handlers
  ipcMain.on('open-latex-directory', async (event, accountId: string) => {
    const focusedWindow = BrowserWindow.getFocusedWindow()
    if (!focusedWindow) {
      console.error('No focused window found.')
      return
    }

    const options: OpenDialogOptions = {
      title: 'Select directories containing LaTeX files',
      properties: ['openDirectory', 'multiSelections'] as OpenDialogOptions['properties'],
    }

    try {
      const result = await dialog.showOpenDialog(focusedWindow, options)
      if (!result.canceled && result.filePaths.length > 0) {
        const directories = result.filePaths
        const validDocuments = []

        const docMap = new Map<string, {relativePath?: string; name: string; path: string}>()

        for (const dirPath of directories) {
          const files = fs.readdirSync(dirPath)
          const isDirectory = fs.lstatSync(dirPath).isDirectory()

          const latexFiles = files.filter((file) => file.endsWith('.tex'))
          if (latexFiles.length > 0 && isDirectory) {
            for (const latexFile of latexFiles) {
              const latexFilePath = path.join(dirPath, latexFile)
              const latexContent = fs.readFileSync(latexFilePath, 'utf-8')

              const fileName = path.basename(latexFile, '.tex')
              const title = formatTitle(fileName)

              docMap.set('./' + latexFile, {
                name: title,
                path: path.join(accountId, title.toLowerCase().replace(/\s+/g, '-')),
              })

              validDocuments.push({
                latexContent,
                title,
                directoryPath: dirPath,
              })
            }
          }
        }

        event.sender.send('latex-directories-content-response', {
          success: true,
          result: {
            documents: validDocuments,
            docMap: docMap,
          },
        })
      } else {
        event.sender.send('latex-directories-content-response', {
          success: false,
          error: 'Directory selection was canceled',
        })
      }
    } catch (err: unknown) {
      console.error('Error selecting directories:', err)
      event.sender.send('latex-directories-content-response', {
        success: false,
        error: err instanceof Error ? err.message : 'Unknown error occurred',
      })
    }
  })

  ipcMain.on('open-latex-file', async (event, accountId: string) => {
    const focusedWindow = BrowserWindow.getFocusedWindow()
    if (!focusedWindow) {
      console.error('No focused window found.')
      return
    }

    const options: OpenDialogOptions = {
      title: 'Select LaTeX files',
      properties: ['openFile', 'multiSelections'],
      filters: [{name: 'LaTeX Files', extensions: ['tex']}],
    }

    try {
      const result = await dialog.showOpenDialog(focusedWindow, options)
      if (!result.canceled && result.filePaths.length > 0) {
        const files = result.filePaths
        const validDocuments = []
        const docMap = new Map<string, {relativePath?: string; name: string; path: string}>()

        for (const filePath of files) {
          const stats = fs.lstatSync(filePath)
          if (stats.isFile() && filePath.endsWith('.tex')) {
            const latexContent = fs.readFileSync(filePath, 'utf-8')
            const dirName = path.basename(filePath)
            const title = formatTitle(dirName)

            docMap.set('./' + dirName, {
              name: title,
              path: path.join(accountId, title.toLowerCase().replace(/\s+/g, '-')),
            })

            validDocuments.push({
              latexContent,
              title,
              directoryPath: path.dirname(filePath),
            })
          }
        }

        event.sender.send('latex-files-content-response', {
          success: true,
          result: {documents: validDocuments, docMap: docMap},
        })
      } else {
        event.sender.send('latex-files-content-response', {
          success: false,
          error: 'File selection was canceled',
        })
      }
    } catch (err: unknown) {
      console.error('Error selecting file:', err)
      event.sender.send('latex-files-content-response', {
        success: false,
        error: err instanceof Error ? err.message : 'Unknown error occurred',
      })
    }
  })

  ipcMain.on('read-media-file', async (event, filePath) => {
    try {
      const absoluteFilePath = path.resolve(filePath)

      const fileContent = fs.readFileSync(absoluteFilePath)
      const mimeType = mime.getType(filePath)
      const fileName = path.basename(filePath)
      event.sender.send('media-file-content', {
        success: true,
        filePath,
        content: Buffer.from(fileContent).toString('base64'),
        mimeType,
        fileName,
      })
    } catch (error: unknown) {
      console.error('Error reading media file:', error)
      event.sender.send('media-file-content', {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error occurred',
      })
    }
  })

  logger.debug('[MAIN]: IPC handlers initialized')
}

const formatTitle = (fileName: string) => {
  return fileName
    .replace(/\.md$/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[-_]/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase())
}
