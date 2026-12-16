import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const mockState = vi.hoisted(() => ({
  currentRoute: {key: 'onboarding'} as any,
  selectedAccountId: 'acct' as string | null,
  /** useResource data for the sidebar space, or null when no resource is fetched. */
  resourceData: null as null | {type: string; document?: unknown},
  /** Whether useResource is asked to fetch the sidebar space at all. */
  resourceQueried: false,
  pushNavigate: vi.fn(),
  replaceNavigate: vi.fn(),
  ipcSend: vi.fn(),
}))

// AppSidebar's own imports — kept light so the component renders in isolation.
vi.mock('@/grpc-client', () => ({
  grpcClient: {
    subscriptions: {subscribe: vi.fn().mockResolvedValue(undefined)},
  },
}))

vi.mock('@/ipc', () => ({
  ipc: {send: mockState.ipcSend},
}))

vi.mock('@shm/shared/models/query-client', () => ({
  invalidateQueries: vi.fn(),
}))

vi.mock('@shm/shared/models/query-keys', () => ({
  queryKeys: {SUBSCRIPTIONS: ['subscriptions']},
}))

vi.mock('@/models/notification-inbox', () => ({
  useUnreadNotificationsBySpace: () => ({}),
}))

vi.mock('@/selected-account', () => ({
  useSelectedAccountId: () => mockState.selectedAccountId,
}))

vi.mock('@/utils/useNavigate', () => ({
  // The existing sidebar calls useNavigate() (push); the planned fix adds
  // useNavigate('replace'). Both modes return their own spy so the test can
  // assert the replace function specifically.
  useNavigate: (mode?: string) => (mode === 'replace' ? mockState.replaceNavigate : mockState.pushNavigate),
}))

vi.mock('@shm/shared', () => ({
  defaultJoinedSiteUid: 'default-joined',
  hmId: (uid: string) => ({uid, path: []}),
}))

vi.mock('@shm/shared/routes', () => ({
  getRouteSpaceUid: (route: any) => (route?.key === 'document' ? route?.id?.uid ?? null : null),
}))

vi.mock('@shm/shared/utils/navigation', () => ({
  useNavRoute: () => mockState.currentRoute,
}))

vi.mock('@shm/shared/models/entity', () => ({
  // The planned fix fetches the sidebar space only when on the onboarding route
  // with a selected account. Track whether an id was passed so case (d) can prove
  // no fetch happens for a document route.
  useResource: (id: any) => {
    if (id) mockState.resourceQueried = true
    return {data: mockState.resourceData}
  },
}))

vi.mock('@shm/ui/create-space-context', () => ({
  useOwnSpaceMissing: () => false,
}))

vi.mock('@shm/ui/site-sidebar', async () => {
  const React = await import('react')
  return {
    SiteSidebar: ({children}: {children: React.ReactNode}) =>
      React.createElement('div', {'data-testid': 'site-sidebar'}, children),
    SiteSidebarDocuments: () => null,
  }
})

vi.mock('@shm/ui/site-sidebar-context', () => ({
  useSiteSidebar: () => null,
}))

vi.mock('../components/create-doc-button', () => ({
  useCreateDocumentMenuItem: () => ({menuItem: null, content: null}),
}))

vi.mock('../components/document-actions-provider', () => ({
  DesktopDocumentActionsProvider: ({children}: {children: React.ReactNode}) =>
    React.createElement(React.Fragment, null, children),
}))

vi.mock('../components/sidebar-base', () => ({
  GenericSidebarContainer: ({children}: {children: React.ReactNode}) =>
    React.createElement('div', {'data-testid': 'sidebar-container'}, children),
}))

vi.mock('../components/titlebar-common', () => ({
  ExploreButton: () => null,
}))

import {AppSidebar} from '../components/sidebar'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

function renderSidebar() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(<AppSidebar />)
  })
  return {container, root}
}

function flushEffects() {
  return act(async () => {
    await Promise.resolve()
  })
}

describe('AppSidebar onboarding redirect', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    mockState.currentRoute = {key: 'onboarding'}
    mockState.selectedAccountId = 'acct'
    mockState.resourceData = null
    mockState.resourceQueried = false
    mockState.pushNavigate.mockReset()
    mockState.replaceNavigate.mockReset()
    mockState.ipcSend.mockReset()
    localStorage.setItem('seed.sidebar.last-site', 'space-a')
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    localStorage.removeItem('seed.sidebar.last-site')
  })

  it('redirects to the sidebar space home document when onboarding with a selected account and an existing space', async () => {
    mockState.currentRoute = {key: 'onboarding'}
    mockState.selectedAccountId = 'acct'
    mockState.resourceData = {type: 'document', document: {id: 'space-a'}}
    ;({container, root} = renderSidebar())
    await flushEffects()

    expect(mockState.replaceNavigate).toHaveBeenCalledWith({key: 'document', id: {uid: 'space-a', path: []}})
  })

  it('does not redirect when the sidebar space resource is not a document', async () => {
    mockState.currentRoute = {key: 'onboarding'}
    mockState.selectedAccountId = 'acct'
    mockState.resourceData = {type: 'not-found'}
    ;({container, root} = renderSidebar())
    await flushEffects()

    expect(mockState.replaceNavigate).not.toHaveBeenCalled()
  })

  it('does not redirect when no account is selected, even if the sidebar remembers a space', async () => {
    mockState.currentRoute = {key: 'onboarding'}
    mockState.selectedAccountId = null
    mockState.resourceData = {type: 'document', document: {id: 'space-a'}}
    ;({container, root} = renderSidebar())
    await flushEffects()

    expect(mockState.replaceNavigate).not.toHaveBeenCalled()
  })

  it('does not redirect when already on a document route', async () => {
    mockState.currentRoute = {key: 'document', id: {uid: 'space-a', path: []}}
    mockState.selectedAccountId = 'acct'
    mockState.resourceData = {type: 'document', document: {id: 'space-a'}}
    ;({container, root} = renderSidebar())
    await flushEffects()

    expect(mockState.replaceNavigate).not.toHaveBeenCalled()
    expect(mockState.resourceQueried).toBe(false)
  })
})
