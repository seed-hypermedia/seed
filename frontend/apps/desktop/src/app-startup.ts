import type {GoDaemonState} from './daemon'

export type StartupDeps = {
  isVersionChanged(): boolean
  draftsNeedDaemon(): Promise<boolean>
  startDaemon(): Promise<void> // resolves when the daemon is ACTIVE
  subscribeDaemonState(handler: (s: GoDaemonState) => void): () => void
  loadDrafts(): Promise<void>
  restoreWindows(): Promise<{restoredSaved: boolean}>
  listAccountIds(): Promise<string[]>
  applyAccounts(accountIds: string[], restoredSaved: boolean): Promise<void>
  openWindowsForAccounts(accountIds: string[]): Promise<void>
  onDaemonReady(): void
  showLoadingWindow(): void
  closeLoadingWindow(): void
  holdAppWindows(): void
  releaseAppWindows(): void
  openGate(): void
}

/**
 * Startup orchestration. Pure except for the injected deps, so it is unit-testable.
 *
 * Fast path (no legacy migration): drafts and saved windows are restored first, and only then is
 * the daemon spawned. Spawning the daemon is synchronous on the main thread (libuv), and on a first
 * launch a virus scan can hold the fresh 200 MB daemon exe for over a second — doing it after the
 * windows are restored keeps window creation off the critical path. The main window opens
 * immediately showing the startup shell; the gate opens once the daemon is ready and accounts are
 * reconciled.
 *
 * Legacy path (version changed or drafts need the daemon): the loading window is shown, the daemon
 * is started immediately, and drafts and windows are deferred until after the daemon is ready,
 * then the main windows open.
 *
 * A `migrating` daemon state mid-fast-path holds the app windows (hides them) and shows the
 * loading window until the daemon reaches ACTIVE.
 */
export async function runStartup(deps: StartupDeps): Promise<void> {
  const legacy = deps.isVersionChanged() || (await deps.draftsNeedDaemon())
  if (legacy) deps.showLoadingWindow()

  let held = false
  const unsubscribe = legacy
    ? () => {}
    : deps.subscribeDaemonState((s) => {
        if (s.t === 'migrating' && !held) {
          held = true
          deps.holdAppWindows()
          deps.showLoadingWindow()
        }
      })

  let daemon: Promise<void> | undefined
  if (legacy) {
    daemon = deps.startDaemon()
    // Keep a noop catch so a rejection while drafts are loading is not reported as unhandled.
    daemon.catch(() => {})
  }

  let restored = {restoredSaved: false}
  try {
    if (legacy) {
      await daemon!
    } else {
      await deps.loadDrafts()
      restored = await deps.restoreWindows()
      await deps.startDaemon()
    }
  } finally {
    unsubscribe()
  }

  if (legacy) await deps.loadDrafts()
  deps.onDaemonReady()

  const accountIds = await deps.listAccountIds()
  deps.openGate()

  if (legacy) {
    deps.closeLoadingWindow()
    await deps.openWindowsForAccounts(accountIds)
  } else {
    await deps.applyAccounts(accountIds, restored.restoredSaved)
    if (held) {
      deps.releaseAppWindows()
      deps.closeLoadingWindow()
    }
  }
}
