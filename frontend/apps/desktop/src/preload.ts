import {createRendererIPC} from './preload-ipc'
import {AppWindowEvent} from '@/utils/window-events'
import '@sentry/electron/preload'
import {contextBridge, ipcRenderer} from 'electron'
import {exposeElectronTRPC} from 'electron-trpc/main'
// import directly from this deep path for shared/utils/stream! Bad things happen if you try to directly import from @shm/shared
import {eventStream, writeableStateStream} from '@shm/shared/utils/stream'
import {bufferedEventStream} from './utils/buffered-event-stream'
import type {OnboardingFormData, OnboardingState, OnboardingStep} from './app-onboarding'
import {GoDaemonState} from './daemon'
import {UpdateStatus} from './types/updater-types'
import type {BrowserCommand} from '@seed-hypermedia/apps-protocol'

// Declare global window extension for TypeScript
declare global {
  interface Window {
    isWindowMaximized?: boolean
    documentPages: {
      open: (input: {id: string; cid: string; account: string | null}) => Promise<string>
      close: (url: string) => Promise<void>
    }
    webBrowser: {
      create: (options?: {private?: boolean}) => Promise<{browserId: number}>
      destroy: (input: {browserId: number}) => Promise<void>
      blockingState: (input: {browserId: number}) => void
      allowTrackers: (input: {browserId: number; origin: string; allowed: boolean}) => Promise<void>
      setBounds: (input: {
        browserId: number
        visible: boolean
        bounds?: {x: number; y: number; width: number; height: number}
      }) => void
      control: (input: {browserId: number; action: 'reload' | 'stop'}) => void
      navigate: (input: {browserId: number; requestId: number; url: string; historyIndex?: number}) => void
    }
    browserAgent: {
      access: (input: {
        connectionId: string
        browserId: number
        accountUid: string
        enabled: boolean
        origins?: {origin: string; level: 'read' | 'act'}[]
      }) => Promise<void>
      execute: (connectionId: string, command: BrowserCommand) => Promise<Record<string, unknown>>
    }
  }
}

process.once('loaded', async () => {
  exposeElectronTRPC()
})

// const [updateInitNavState, initNavState] =
//   writeableStateStream<NavState | null>(null)

// appWindowEvents uses a buffered stream so events the main process sends before the renderer
// subscribes (while the renderer bundle is still loading) are queued and flushed in order to the
// first subscriber. chatStreamEvents stays unbuffered (it is only consumed after the app is up).
const [dispatchAppWindow, appWindowEvents] = bufferedEventStream<AppWindowEvent>()
const [dispatchChatStream, chatStreamEvents] = eventStream<any>()

contextBridge.exposeInMainWorld('appWindowEvents', appWindowEvents)
contextBridge.exposeInMainWorld('chatStreamEvents', chatStreamEvents)

const AppInfo = {
  platform: () => process.platform,
  arch: () => process.arch,
} as const
export type AppInfoType = typeof AppInfo
contextBridge.exposeInMainWorld('appInfo', AppInfo)

const windowInfo = ipcRenderer.sendSync('initWindow')
// Custom HTML pages: the renderer asks the main process for the page URL of a document's HTML folder.
contextBridge.exposeInMainWorld('documentPages', {
  open: (input: unknown) => ipcRenderer.invoke('document-page-open', input),
  close: (url: string) => ipcRenderer.invoke('document-page-close', url),
})
// The web pane: the renderer never holds a web view, it asks the main process for one.
contextBridge.exposeInMainWorld('webBrowser', {
  create: (options?: {private?: boolean}) => ipcRenderer.invoke('web-browser-create', options ?? {}),
  destroy: (input: unknown) => ipcRenderer.invoke('web-browser-destroy', input),
  blockingState: (input: unknown) => ipcRenderer.send('web-browser-blocking-state', input),
  allowTrackers: (input: unknown) => ipcRenderer.invoke('web-browser-trackers', input),
  setBounds: (input: unknown) => ipcRenderer.send('web-browser-bounds', input),
  control: (input: unknown) => ipcRenderer.send('web-browser-control', input),
  navigate: (input: unknown) => ipcRenderer.send('web-browser-navigate', input),
})
contextBridge.exposeInMainWorld('browserAgent', {
  access: (input: unknown) => ipcRenderer.invoke('browser-agent-access', input),
  execute: (connectionId: string, command: BrowserCommand) =>
    ipcRenderer.invoke('browser-agent-execute', {connectionId, command}),
})

contextBridge.exposeInMainWorld('windowId', windowInfo.windowId)
contextBridge.exposeInMainWorld('windowType', windowInfo.windowType)
contextBridge.exposeInMainWorld('initNavState', windowInfo.navState)

const [updateDarkMode, darkMode] = writeableStateStream<GoDaemonState>(windowInfo.darkMode)
contextBridge.exposeInMainWorld('darkMode', darkMode)

const [updateDaemonState, daemonState] = writeableStateStream<GoDaemonState>(windowInfo.daemonState)
contextBridge.exposeInMainWorld('daemonState', daemonState)

contextBridge.exposeInMainWorld('windowIsReady', () => {
  ipcRenderer.send('windowIsReady')
})
const routeHandlers = new Set<(route: any) => void>()

contextBridge.exposeInMainWorld('routeHandlers', routeHandlers)

contextBridge.exposeInMainWorld('docImport', {
  openMarkdownDirectories: (accountId: string) => {
    return new Promise((resolve, reject) => {
      ipcRenderer.once('directories-content-response', (event, response) => {
        if (response.success) {
          resolve(response.result)
        } else {
          reject(response.error)
        }
      })

      ipcRenderer.send('open-markdown-directory', accountId)
    })
  },

  openMarkdownFiles: (accountId: string) => {
    return new Promise((resolve, reject) => {
      ipcRenderer.once('files-content-response', (event, response) => {
        if (response.success) {
          resolve(response.result)
        } else {
          reject(response.error)
        }
      })

      ipcRenderer.send('open-markdown-file', accountId)
    })
  },

  readMediaFile: (filePath: string) => {
    return new Promise((resolve, reject) => {
      ipcRenderer.once('media-file-content', (event, response) => {
        if (response.success) {
          resolve(response)
        } else {
          reject(response.error)
        }
      })
      ipcRenderer.send('read-media-file', filePath)
    })
  },

  openLatexDirectories: (accountId: string) => {
    return new Promise((resolve, reject) => {
      ipcRenderer.once('latex-directories-content-response', (event, response) => {
        if (response.success) {
          resolve(response.result)
        } else {
          reject(response.error)
        }
      })

      ipcRenderer.send('open-latex-directory', accountId)
    })
  },

  openLatexFiles: (accountId: string) => {
    return new Promise((resolve, reject) => {
      ipcRenderer.once('latex-files-content-response', (event, response) => {
        if (response.success) {
          resolve(response.result)
        } else {
          reject(response.error)
        }
      })

      ipcRenderer.send('open-latex-file', accountId)
    })
  },
})

contextBridge.exposeInMainWorld('docExport', {
  exportDocument: async (
    title: string,
    markdownContent: string,
    mediaFiles: {url: string; filename: string; placeholder: string}[],
  ) => {
    return new Promise((resolve, reject) => {
      ipcRenderer.once('export-completed', (event, response) => {
        if (response.success) {
          resolve(response.message)
        } else {
          reject(response.message)
        }
      })

      ipcRenderer.send('export-document', {title, markdownContent, mediaFiles})
    })
  },

  exportDocuments: async (
    documents: {
      title: string
      markdown: {
        markdownContent: string
        mediaFiles: {url: string; filename: string; placeholder: string}[]
      }
    }[],
  ) => {
    return new Promise((resolve, reject) => {
      ipcRenderer.once('export-completed', (event, response) => {
        if (response.success) {
          resolve(response.message)
        } else {
          reject(response.message)
        }
      })

      ipcRenderer.send('export-multiple-documents', documents)
    })
  },
})

contextBridge.exposeInMainWorld('keyImport', {
  pickFile: () => ipcRenderer.invoke('pick-key-import-file'),
})

contextBridge.exposeInMainWorld('keyExport', {
  pickFile: (defaultFileName: string) => ipcRenderer.invoke('pick-key-export-file', defaultFileName),
})

ipcRenderer.addListener('openRoute', (info, route) => {
  routeHandlers.forEach((handler) => handler(route))
})

ipcRenderer.addListener('goDaemonState', (info, state) => {
  updateDaemonState(state)
})

ipcRenderer.addListener('darkMode', (info, state) => {
  updateDarkMode(state)
})

ipcRenderer.addListener('appWindowEvent', (info, event) => {
  dispatchAppWindow(event)
})

ipcRenderer.addListener('find_in_page', (info, event) => {
  dispatchAppWindow(event)
})

ipcRenderer.addListener('chatStreamEvent', (info, event) => {
  dispatchChatStream(event)
})

// Add a state stream for window maximized state
const [updateWindowMaximizedState, windowMaximizedState] = writeableStateStream<boolean>(false)
contextBridge.exposeInMainWorld('windowMaximizedState', windowMaximizedState)

// Add listener for window-state-change event
ipcRenderer.addListener('window-state-change', (info, state: {isMaximized: boolean}) => {
  dispatchAppWindow({type: 'window_state_changed'})
  // Update the window maximized state
  updateWindowMaximizedState(state.isMaximized)
  // Also expose the state directly
  if (typeof state === 'object' && state !== null && 'isMaximized' in state) {
    window.isWindowMaximized = state.isMaximized
  }
})

contextBridge.exposeInMainWorld('ipc', {
  ...createRendererIPC(ipcRenderer),
  broadcast: (event: any) => {
    ipcRenderer.send('broadcastWindowEvent', event)
  },
})

contextBridge.exposeInMainWorld('autoUpdate', {
  onUpdateStatus: (handler: (status: UpdateStatus) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: UpdateStatus) => handler(status)
    ipcRenderer.on('auto-update:status', listener)
    ipcRenderer.send('auto-update:get-status')
    return () => ipcRenderer.removeListener('auto-update:status', listener)
  },
  dismiss: () => {
    ipcRenderer.send('auto-update:dismiss')
  },
  checkForUpdates: () => {
    ipcRenderer.send('auto-update:check-for-updates')
  },
  download: () => {
    ipcRenderer.send('auto-update:download')
  },
  restart: () => {
    ipcRenderer.send('auto-update:restart')
  },
  releaseNotes: () => {
    ipcRenderer.send('auto-update:release-notes')
  },
})

// Expose onboarding methods
const onboarding = {
  getState: (): OnboardingState => ipcRenderer.sendSync('get-onboarding-state'),
  setCompleted: (value: boolean) => ipcRenderer.send('set-onboarding-completed', value),
  setSkipped: (value: boolean) => ipcRenderer.send('set-onboarding-skipped', value),
  setStep: (step: OnboardingStep) => ipcRenderer.send('set-onboarding-step', step),
  setFormData: (data: Partial<OnboardingFormData>) => ipcRenderer.send('set-onboarding-form-data', data),
  resetState: () => ipcRenderer.send('reset-onboarding-state'),
  setInitialAccountIdCount: (count: number) => ipcRenderer.send('set-onboarding-initial-account-id-count', count),
}

contextBridge.exposeInMainWorld('onboarding', onboarding)

// Memory monitoring API (development only)
const memoryMonitor = {
  getReport: () => ipcRenderer.invoke('memory:getReport'),
  takeSnapshot: () => ipcRenderer.invoke('memory:takeSnapshot'),
  takeHeapSnapshot: (filename?: string) => ipcRenderer.invoke('memory:takeHeapSnapshot', filename),
  forceGC: () => ipcRenderer.invoke('memory:forceGC'),
  getHeapStats: () => ipcRenderer.invoke('memory:getHeapStats'),
  startTracking: (intervalMs?: number) => ipcRenderer.invoke('memory:startTracking', intervalMs),
  stopTracking: () => ipcRenderer.invoke('memory:stopTracking'),
  clearHistory: () => ipcRenderer.invoke('memory:clearHistory'),
  getListenerSummary: () => ipcRenderer.invoke('memory:getListenerSummary'),
  getTimerSummary: () => ipcRenderer.invoke('memory:getTimerSummary'),
}

contextBridge.exposeInMainWorld('memoryMonitor', memoryMonitor)
