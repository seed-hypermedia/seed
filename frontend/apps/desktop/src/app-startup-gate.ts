import type {GoDaemonState} from './daemon'
import {getDaemonState, subscribeDaemonState} from './daemon'

/**
 * Maps the raw daemon state to the state windows should see.
 *
 * Windows must not see daemon `ready` until the startup prerequisites (daemon ACTIVE + drafts
 * loaded + accounts reconciled) are done — i.e. until the startup gate opens. While the gate is
 * closed, a `migrating` state passes through (the loading window and the startup shell both show
 * migration progress), an `error` passes through, and anything else collapses to `{t:'startup'}`
 * so the window keeps showing the startup shell instead of the full app.
 *
 * When the gate is open the state is unchanged.
 */
export function toWindowDaemonState(state: GoDaemonState, gateOpen: boolean): GoDaemonState {
  if (state.t === 'error') return state
  if (!gateOpen) {
    if (state.t === 'migrating') return state
    return {t: 'startup'}
  }
  return state
}

let gateOpen = false
const windowDaemonStateHandlers = new Set<(state: GoDaemonState) => void>()

export function isStartupGateOpen(): boolean {
  return gateOpen
}

/** Opens the gate (idempotent) and notifies subscribers with the mapped current daemon state. */
export function openStartupGate(): void {
  if (gateOpen) return
  gateOpen = true
  const mapped = toWindowDaemonState(getDaemonState(), gateOpen)
  windowDaemonStateHandlers.forEach((handler) => handler(mapped))
}

export function getWindowDaemonState(): GoDaemonState {
  return toWindowDaemonState(getDaemonState(), gateOpen)
}

/**
 * Subscribes to the window-facing daemon state. Fires on raw daemon state changes (mapped through
 * the gate) and on the gate opening. Returns an unsubscribe function.
 */
export function subscribeWindowDaemonState(handler: (state: GoDaemonState) => void): () => void {
  windowDaemonStateHandlers.add(handler)
  const unsubscribeRaw = subscribeDaemonState((raw) => {
    handler(toWindowDaemonState(raw, gateOpen))
  })
  return () => {
    windowDaemonStateHandlers.delete(handler)
    unsubscribeRaw()
  }
}
