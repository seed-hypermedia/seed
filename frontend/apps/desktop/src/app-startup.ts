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
 * Fast path (no legacy migration): drafts and saved windows are restored in parallel with the
 * daemon starting; the main window opens immediately showing the startup shell, and the gate
 * opens once the daemon is ready and accounts are reconciled.
 *
 * Legacy path (version changed or drafts need the daemon): the loading window is shown, drafts and
 * windows are deferred until after the daemon is ready, then the main windows open.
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

  const daemon = deps.startDaemon()
  // Keep a noop catch so a rejection while restoreWindows is pending is not reported as unhandled.
  daemon.catch(() => {})

  let restored = {restoredSaved: false}
  try {
    if (!legacy) {
      await deps.loadDrafts()
      restored = await deps.restoreWindows()
    }
    await daemon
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
