import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {unpackHmId} from '@shm/shared/utils/entity-id-url'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const mockState = vi.hoisted(() => ({
  externalOpen: vi.fn(),
  ipcSend: vi.fn(),
  browserEnabled: false,
  pushNavigate: vi.fn(),
  spawnNavigate: vi.fn(),
  latestOpenUrl: null as null | ((url?: string, newWindow?: boolean) => void),
}))

vi.mock('../app-context', () => ({
  useAppContext: () => ({
    externalOpen: mockState.externalOpen,
    ipc: {send: mockState.ipcSend},
  }),
}))

vi.mock('../models/experiments', () => ({
  readWebBrowserEnabled: async () => mockState.browserEnabled,
}))

vi.mock('../grpc-client', () => ({
  grpcClient: {
    daemon: {
      getDomain: vi.fn(async (req: {domain: string}) => {
        if (req.domain === 'pizza.hyper.media') return {registeredAccountUid: 'z6Mksite', isGateway: false}
        throw new Error('not found')
      }),
    },
  },
}))

vi.mock('../utils/useNavigate', () => ({
  useNavigate: (mode?: string) => (mode === 'spawn' ? mockState.spawnNavigate : mockState.pushNavigate),
}))

import {useOpenUrl} from '../open-url'

function OpenUrlHarness() {
  mockState.latestOpenUrl = useOpenUrl()
  return null
}

function renderHarness() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)

  act(() => {
    root.render(<OpenUrlHarness />)
  })

  return {container, root}
}

function cleanupRendered(root: Root, container: HTMLDivElement) {
  act(() => {
    root.unmount()
  })
  container.remove()
}

describe('useOpenUrl', () => {
  beforeEach(() => {
    ;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true
    mockState.externalOpen.mockReset()
    mockState.ipcSend.mockReset()
    mockState.pushNavigate.mockReset()
    mockState.spawnNavigate.mockReset()
    mockState.latestOpenUrl = null
    mockState.browserEnabled = false
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {})),
    )
  })

  afterEach(() => {
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
  })

  it('opens websites externally unless the user opts in', async () => {
    const {container, root} = renderHarness()
    await act(async () => mockState.latestOpenUrl?.('https://example.com'))
    expect(mockState.externalOpen).toHaveBeenCalledWith('https://example.com')
    expect(mockState.pushNavigate).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    cleanupRendered(root, container)
  })

  it('does not reuse a known HTTPS site for another scheme or port', async () => {
    const {container, root} = renderHarness()
    for (const url of ['http://pizza.hyper.media/notes', 'https://pizza.hyper.media:8443/notes']) {
      await act(async () => mockState.latestOpenUrl?.(url))
      expect(mockState.externalOpen).toHaveBeenCalledWith(url)
    }
    expect(mockState.pushNavigate).not.toHaveBeenCalled()
    cleanupRendered(root, container)
  })

  it('responds to preference changes without restarting and preserves new-window intent', async () => {
    const {container, root} = renderHarness()
    mockState.browserEnabled = true
    act(() => root.render(<OpenUrlHarness />))
    await act(async () => mockState.latestOpenUrl?.('https://example.com'))
    expect(mockState.pushNavigate).toHaveBeenCalledWith({key: 'web', url: 'https://example.com'})
    await act(async () => mockState.latestOpenUrl?.('https://example.com/new', true))
    expect(mockState.spawnNavigate).toHaveBeenCalledWith({key: 'web', url: 'https://example.com/new'})
    expect(mockState.externalOpen).not.toHaveBeenCalled()
    mockState.browserEnabled = false
    act(() => root.render(<OpenUrlHarness />))
    await act(async () => mockState.latestOpenUrl?.('https://example.com/external'))
    expect(mockState.externalOpen).toHaveBeenCalledWith('https://example.com/external')
    expect(fetch).not.toHaveBeenCalled()
    cleanupRendered(root, container)
  })

  it('routes comment URLs through in-app navigation instead of treating them as plain documents', () => {
    const {container, root} = renderHarness()

    act(() => {
      mockState.latestOpenUrl?.('hm://uid1/:comments/comment123')
    })

    expect(mockState.pushNavigate).toHaveBeenCalledWith({
      key: 'comments',
      id: unpackHmId('hm://uid1'),
      openComment: 'comment123',
      panel: null,
    })
    expect(mockState.externalOpen).not.toHaveBeenCalled()

    cleanupRendered(root, container)
  })

  it('preserves block fragments when navigating in-app URLs', () => {
    const {container, root} = renderHarness()

    act(() => {
      mockState.latestOpenUrl?.('hm://uid1/:activity/citations#blk1[5:15]')
    })

    expect(mockState.pushNavigate).toHaveBeenCalledWith({
      key: 'activity',
      id: unpackHmId('hm://uid1#blk1[5:15]'),
      filterEventType: ['comment/Embed', 'doc/Embed', 'doc/Link', 'doc/Button', 'metadata/Link'],
      panel: null,
    })

    cleanupRendered(root, container)
  })

  it('opens internal block-fragment URLs in a new app window when requested', () => {
    const {container, root} = renderHarness()

    act(() => {
      mockState.latestOpenUrl?.('hm://uid1/docs/page#blk1[5:15]', true)
    })

    expect(mockState.spawnNavigate).toHaveBeenCalledWith({
      key: 'document',
      id: unpackHmId('hm://uid1/docs/page#blk1[5:15]'),
    })
    expect(mockState.pushNavigate).not.toHaveBeenCalled()
    expect(mockState.externalOpen).not.toHaveBeenCalled()

    cleanupRendered(root, container)
  })

  it('routes inspect urls through in-app navigation', () => {
    const {container, root} = renderHarness()

    act(() => {
      mockState.latestOpenUrl?.('hm://inspect/uid1/:comments/comment123')
    })

    expect(mockState.pushNavigate).toHaveBeenCalledWith({
      key: 'inspect',
      id: unpackHmId('hm://uid1'),
      targetView: 'comments',
      targetOpenComment: 'comment123',
    })

    cleanupRendered(root, container)
  })

  it('routes inspect ipfs urls through in-app navigation', () => {
    const {container, root} = renderHarness()

    act(() => {
      mockState.latestOpenUrl?.('hm://inspect/ipfs/bafy123/path/to/node')
    })

    expect(mockState.pushNavigate).toHaveBeenCalledWith({
      key: 'inspect-ipfs',
      ipfsPath: 'bafy123/path/to/node',
    })

    cleanupRendered(root, container)
  })

  it.each([false, true])(
    "opens this window's create-space flow for a site's create-space link (new window: %s)",
    async (newWindow) => {
      mockState.browserEnabled = true
      const {container, root} = renderHarness()
      await act(async () => mockState.latestOpenUrl?.('https://hyper.media/hm/create-site', newWindow))
      expect(mockState.ipcSend).toHaveBeenCalledWith('focusedWindowAppEvent', {type: 'open_create_space'})
      expect(mockState.pushNavigate).not.toHaveBeenCalled()
      expect(mockState.spawnNavigate).not.toHaveBeenCalled()
      expect(mockState.externalOpen).not.toHaveBeenCalled()
      cleanupRendered(root, container)
    },
  )

  it('opens Seed site links in-app instead of the system browser', async () => {
    const {container, root} = renderHarness()
    await act(async () => mockState.latestOpenUrl?.('https://pizza.hyper.media/resources/doc?v=bafyv#blk1+'))
    await act(async () => {})
    expect(mockState.pushNavigate).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'document',
        id: expect.objectContaining({uid: 'z6Mksite', path: ['resources', 'doc'], blockRef: 'blk1'}),
      }),
    )
    expect(mockState.externalOpen).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    cleanupRendered(root, container)
  })

  it('opens Seed site links in a new app window when requested', async () => {
    const {container, root} = renderHarness()
    await act(async () => mockState.latestOpenUrl?.('https://pizza.hyper.media/resources/doc?v=bafyv#blk1+', true))
    await act(async () => {})
    expect(mockState.spawnNavigate).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'document',
        id: expect.objectContaining({uid: 'z6Mksite', path: ['resources', 'doc'], blockRef: 'blk1'}),
      }),
    )
    expect(mockState.pushNavigate).not.toHaveBeenCalled()
    expect(mockState.externalOpen).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    cleanupRendered(root, container)
  })
})
