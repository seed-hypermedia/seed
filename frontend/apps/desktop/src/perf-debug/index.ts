import {COMMIT_HASH, VERSION} from '@shm/shared/constants'
import path from 'node:path'
import {getSyncStats} from '../app-sync'
import {getAllWindows, getWindowNavState} from '../app-windows'
import {recordApp} from './recorder'

/** Records what the app does into `dir`, next to the daemon's capture of the same slowdown. */
export function recordAppForPerfDebug(dir: string) {
  return recordApp({
    dir,
    version: {version: VERSION, commit: COMMIT_HASH},
    appState: getSyncStats,
    windows: () => {
      const navState = getWindowNavState()
      return Array.from(getAllWindows(), ([id, window]) => {
        const state = navState[id]
        return {id, window, route: describeRoute(state?.routes[state.routeIndex])}
      })
    },
    scriptFile,
  })
}

/** Names what a window shows: the kind of page and its address, not what is written there. */
function describeRoute(route: unknown) {
  const {key, id, accessory, panel} = (route ?? {}) as Record<string, any>
  return {key, id: typeof id === 'string' ? id : id?.id, panel: accessory?.key ?? panel?.key}
}

/** The file behind a script a window loaded, or null when the development server made it. */
function scriptFile(url: string): string | null {
  const {pathname} = new URL(url)
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL || pathname.includes('..')) return null
  return path.join(__dirname, '../renderer', pathname)
}
