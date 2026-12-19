import {describe, expect, it, vi} from 'vitest'
import {runStartup, type StartupDeps} from '../app-startup'
import type {GoDaemonState} from '../daemon'

/** A deferred promise so tests can control when startDaemon resolves. */
function deferred<Value>() {
  let resolve!: (value: Value) => void
  let reject!: (error: Error) => void
  const promise = new Promise<Value>((res, rej) => {
    resolve = res
    reject = rej
  })
  return {promise, resolve, reject}
}

/** Builds a fake deps object that records the order of every call. */
function makeDeps(overrides: Partial<StartupDeps> = {}): StartupDeps & {
  calls: string[]
  daemonDeferred: {promise: Promise<void>; resolve: () => void; reject: (e: Error) => void}
  states: GoDaemonState[]
  emitState: (s: GoDaemonState) => void
} {
  const calls: string[] = []
  const daemonDeferred = deferred<void>()
  const states: GoDaemonState[] = []
  let stateHandler: ((s: GoDaemonState) => void) | null = null

  const deps: StartupDeps = {
    isVersionChanged: () => {
      calls.push('isVersionChanged')
      return false
    },
    draftsNeedDaemon: async () => {
      calls.push('draftsNeedDaemon')
      return false
    },
    startDaemon: () => {
      calls.push('startDaemon')
      return daemonDeferred.promise
    },
    subscribeDaemonState: (handler) => {
      calls.push('subscribeDaemonState')
      stateHandler = handler
      return () => {
        calls.push('unsubscribe')
        stateHandler = null
      }
    },
    loadDrafts: async () => {
      calls.push('loadDrafts')
    },
    restoreWindows: async () => {
      calls.push('restoreWindows')
      return {restoredSaved: true}
    },
    listAccountIds: async () => {
      calls.push('listAccountIds')
      return ['account-1']
    },
    applyAccounts: async (accountIds, restoredSaved) => {
      calls.push(`applyAccounts(${JSON.stringify(accountIds)},${restoredSaved})`)
    },
    openWindowsForAccounts: async (accountIds) => {
      calls.push(`openWindowsForAccounts(${JSON.stringify(accountIds)})`)
    },
    onDaemonReady: () => {
      calls.push('onDaemonReady')
    },
    showLoadingWindow: () => {
      calls.push('showLoadingWindow')
    },
    closeLoadingWindow: () => {
      calls.push('closeLoadingWindow')
    },
    holdAppWindows: () => {
      calls.push('holdAppWindows')
    },
    releaseAppWindows: () => {
      calls.push('releaseAppWindows')
    },
    openGate: () => {
      calls.push('openGate')
    },
    ...overrides,
  }
  return {...deps, calls, daemonDeferred, states, emitState: (s: GoDaemonState) => stateHandler?.(s)}
}

describe('runStartup', () => {
  it('opens windows without waiting for the daemon (cold-start guard): restoreWindows runs before daemon resolves; showLoadingWindow/openGate/listAccountIds not called until it does', async () => {
    const d = makeDeps()
    const promise = runStartup(d)
    // Let microtasks flush so the synchronous prefix runs.
    await Promise.resolve()
    await Promise.resolve()

    // Before the daemon resolves, drafts and windows should have been restored.
    expect(d.calls).toContain('loadDrafts')
    expect(d.calls).toContain('restoreWindows')
    expect(d.calls).not.toContain('showLoadingWindow')
    expect(d.calls).not.toContain('openGate')
    expect(d.calls).not.toContain('listAccountIds')
    // startDaemon was called but never resolves.
    expect(d.calls).toContain('startDaemon')

    // Let the daemon never resolve; the promise stays pending (no unhandled rejection).
    const settled = await Promise.race([promise.then(() => true), Promise.resolve(false)])
    expect(settled).toBe(false)
  })

  it('fast path happy order: loadDrafts → restoreWindows before daemon; onDaemonReady → listAccountIds → openGate → applyAccounts after', async () => {
    const d = makeDeps()
    const promise = runStartup(d)
    await Promise.resolve()
    await Promise.resolve()

    const before = d.calls.slice()
    expect(before).toContain('loadDrafts')
    expect(before).toContain('restoreWindows')

    // Now resolve the daemon.
    d.daemonDeferred.resolve()
    await promise

    const after = d.calls.slice()
    const onReadyIdx = after.indexOf('onDaemonReady')
    const listIdx = after.indexOf('listAccountIds')
    const gateIdx = after.indexOf('openGate')
    const applyIdx = after.findIndex((c) => c.startsWith('applyAccounts'))
    expect(onReadyIdx).toBeGreaterThan(-1)
    expect(listIdx).toBeGreaterThan(onReadyIdx)
    expect(gateIdx).toBeGreaterThan(listIdx)
    expect(applyIdx).toBeGreaterThan(gateIdx)
    expect(after).toContain('applyAccounts(["account-1"],true)')
    // No loading window on the fast happy path.
    expect(after).not.toContain('showLoadingWindow')
    expect(after).not.toContain('closeLoadingWindow')
    expect(after).not.toContain('holdAppWindows')
    expect(after).not.toContain('releaseAppWindows')
  })

  it('fast path migration: a migrating state holds windows and shows the loading window once; after ACTIVE releases and closes', async () => {
    const d = makeDeps()
    const promise = runStartup(d)
    await Promise.resolve()
    await Promise.resolve()

    // Emit several migrating states; hold/showLoading should only happen once.
    d.emitState({t: 'migrating', completed: 1, total: 5})
    d.emitState({t: 'migrating', completed: 2, total: 5})
    d.emitState({t: 'migrating', completed: 3, total: 5})

    expect(d.calls.filter((c) => c === 'holdAppWindows')).toHaveLength(1)
    expect(d.calls.filter((c) => c === 'showLoadingWindow')).toHaveLength(1)

    d.daemonDeferred.resolve()
    await promise

    expect(d.calls).toContain('releaseAppWindows')
    expect(d.calls).toContain('closeLoadingWindow')
  })

  it('legacy via isVersionChanged: showLoadingWindow before daemon, restoreWindows never called; after: loadDrafts, onDaemonReady, listAccountIds, openGate, closeLoadingWindow, openWindowsForAccounts', async () => {
    const d = makeDeps({isVersionChanged: () => true})
    const promise = runStartup(d)
    await Promise.resolve()
    await Promise.resolve()

    expect(d.calls).toContain('showLoadingWindow')
    expect(d.calls).not.toContain('restoreWindows')
    expect(d.calls).not.toContain('loadDrafts')

    d.daemonDeferred.resolve()
    await promise

    const after = d.calls
    expect(after).toContain('loadDrafts')
    const onReadyIdx = after.indexOf('onDaemonReady')
    const listIdx = after.indexOf('listAccountIds')
    const gateIdx = after.indexOf('openGate')
    const closeIdx = after.indexOf('closeLoadingWindow')
    const openIdx = after.findIndex((c) => c.startsWith('openWindowsForAccounts'))
    expect(onReadyIdx).toBeGreaterThan(-1)
    expect(listIdx).toBeGreaterThan(onReadyIdx)
    expect(gateIdx).toBeGreaterThan(listIdx)
    expect(closeIdx).toBeGreaterThan(gateIdx)
    expect(openIdx).toBeGreaterThan(closeIdx)
    expect(after).toContain('openWindowsForAccounts(["account-1"])')
    expect(after).not.toContain('restoreWindows')
    expect(after).not.toContain('applyAccounts')
    expect(after).not.toContain('holdAppWindows')
  })

  it('legacy via draftsNeedDaemon: same legacy flow', async () => {
    const d = makeDeps({draftsNeedDaemon: async () => true})
    const promise = runStartup(d)
    await Promise.resolve()
    await Promise.resolve()

    expect(d.calls).toContain('showLoadingWindow')
    expect(d.calls).not.toContain('restoreWindows')

    d.daemonDeferred.resolve()
    await promise

    expect(d.calls).toContain('loadDrafts')
    expect(d.calls).toContain('openWindowsForAccounts(["account-1"])')
    expect(d.calls).not.toContain('applyAccounts')
  })

  it('startDaemon rejects → runStartup rejects; no unhandled rejection', async () => {
    const d = makeDeps()
    const promise = runStartup(d)
    await Promise.resolve()
    await Promise.resolve()

    d.daemonDeferred.reject(new Error('daemon boom'))
    await expect(promise).rejects.toThrow('daemon boom')
  })
})
