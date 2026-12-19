/**
 * Pure utility functions for account selection logic.
 * These functions have no dependencies on Electron or other modules,
 * making them easy to unit test.
 */

import {defaultRoute, type NavRoute} from '@shm/shared/routes'
import {hmId} from '@shm/shared/utils/entity-id-url'

export type WindowNavState = {
  routes: any[]
  routeIndex: number
  sidebarLocked: boolean
  sidebarWidth: number
  accessoryWidth: number
  selectedIdentity?: string | null
  /** Space uid shown in the window's sidebar, reported by the renderer; null when no space is selected. */
  sidebarSpaceUid?: string | null
  assistantOpen?: boolean
  assistantSessionId?: string | null
}

/**
 * Picks the account a window should start with, without mutating other windows.
 * Explicit input is assumed to be the opener's focused-window selection; if it
 * is missing we inherit focused state before falling back to persisted state.
 */
export function resolveSelectedIdentityForWindow(input: {
  availableAccountIds?: readonly string[] | null
  inputSelectedIdentity?: string | null
  focusedSelectedIdentity?: string | null
  persistedSelectedIdentity?: string | null
}): string | null {
  const availableAccountIds = input.availableAccountIds
  const canValidate = Array.isArray(availableAccountIds)
  const availableSet = canValidate ? new Set(availableAccountIds) : null

  function validAccount(accountId: string | null | undefined) {
    if (!accountId) return null
    if (!availableSet) return accountId
    return availableSet.has(accountId) ? accountId : null
  }

  const candidates =
    input.inputSelectedIdentity !== undefined
      ? [input.inputSelectedIdentity, input.persistedSelectedIdentity, input.focusedSelectedIdentity]
      : [input.focusedSelectedIdentity, input.persistedSelectedIdentity]

  for (const candidate of candidates) {
    const selected = validAccount(candidate)
    if (selected) return selected
  }

  return availableAccountIds?.[0] ?? null
}

/**
 * Pure function to get selected identity from window nav state.
 * Returns the selected identity for a given window ID, or null if not found.
 */
export function getSelectedIdentityFromWindowState(
  windowNavState: Record<string, WindowNavState>,
  windowId: string | null | undefined,
): string | null {
  if (!windowId) return null
  const windowState = windowNavState[windowId]
  return windowState?.selectedIdentity || null
}

/**
 * Pure function to merge a partial window nav update with the current state.
 * Preserves assistant state when navigation updates omit assistant fields.
 */
export function mergeWindowNavState(
  currentState: WindowNavState | undefined,
  nextState: Partial<WindowNavState>,
): WindowNavState {
  return {
    routes: nextState.routes ?? currentState?.routes ?? [],
    routeIndex: nextState.routeIndex ?? currentState?.routeIndex ?? 0,
    sidebarLocked: nextState.sidebarLocked ?? currentState?.sidebarLocked ?? true,
    sidebarWidth: nextState.sidebarWidth ?? currentState?.sidebarWidth ?? 15,
    accessoryWidth: nextState.accessoryWidth ?? currentState?.accessoryWidth ?? 20,
    selectedIdentity:
      nextState.selectedIdentity !== undefined ? nextState.selectedIdentity : currentState?.selectedIdentity ?? null,
    sidebarSpaceUid:
      nextState.sidebarSpaceUid !== undefined ? nextState.sidebarSpaceUid : currentState?.sidebarSpaceUid ?? null,
    assistantOpen:
      nextState.assistantOpen !== undefined ? nextState.assistantOpen : currentState?.assistantOpen ?? false,
    assistantSessionId:
      nextState.assistantSessionId !== undefined
        ? nextState.assistantSessionId
        : currentState?.assistantSessionId ?? null,
  }
}

/**
 * Route for a user-requested new window: the home document of the focused
 * window's sidebar space, or the default route when no space is selected.
 */
export function getNewWindowRoute(sidebarSpaceUid: string | null | undefined): NavRoute {
  return sidebarSpaceUid ? {key: 'document', id: hmId(sidebarSpaceUid)} : defaultRoute
}

/**
 * Plans which windows need their selected identity updated once the daemon's account list is known.
 *
 * For each saved window, resolves the identity against the now-known account list and the globally
 * persisted identity. Only windows whose identity actually changes are returned. A window whose
 * resolved identity equals its current `selectedIdentity` (treating undefined as null) is omitted.
 */
export function planWindowIdentityReconciliation(
  windowNavState: Record<string, WindowNavState>,
  accountIds: string[],
  persistedSelectedIdentity: string | null,
): Array<{windowId: string; selectedIdentity: string | null}> {
  const changes: Array<{windowId: string; selectedIdentity: string | null}> = []
  for (const [windowId, nav] of Object.entries(windowNavState)) {
    const current = nav.selectedIdentity ?? null
    const next = resolveSelectedIdentityForWindow({
      availableAccountIds: accountIds,
      inputSelectedIdentity: nav.selectedIdentity ?? null,
      persistedSelectedIdentity,
    })
    if (next !== current) {
      changes.push({windowId, selectedIdentity: next})
    }
  }
  return changes
}
