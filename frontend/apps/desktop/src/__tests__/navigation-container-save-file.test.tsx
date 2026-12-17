import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {useUniversalAppContext} from '@shm/shared/routing'

// The window's initial history, read when the navigation module loads.
const mocks = vi.hoisted(() => {
  ;(window as any).initNavState = {routes: [{key: 'contacts'}], routeIndex: 0, lastAction: 'push'}
  return {
    externalOpen: vi.fn(),
    saveCidAsFile: vi.fn(),
    send: vi.fn(),
    listeners: new Map<string, (event: any) => void>(),
    invoke: vi.fn().mockResolvedValue(undefined),
    saveCidAsFileFromContext: null as null | ((cid: string, name: string) => Promise<void>),
  }
})

vi.mock('../models/experiments', () => ({
  useExperiments: () => ({data: {}}),
  readWebBrowserEnabled: async () => false,
}))
vi.mock('../app-context', () => ({
  useAppContext: () => ({externalOpen: mocks.externalOpen, saveCidAsFile: mocks.saveCidAsFile}),
}))
vi.mock('../ipc', () => ({
  ipc: {
    send: mocks.send,
    invoke: mocks.invoke,
    listen: async (channel: string, handler: (event: any) => void) => {
      mocks.listeners.set(channel, handler)
      return () => mocks.listeners.delete(channel)
    },
  },
}))
vi.mock('../trpc', () => ({client: {}}))
vi.mock('../grpc-client', () => ({domainResolver: {}}))
vi.mock('../desktop-universal-client', () => ({desktopUniversalClient: {}}))
vi.mock('../telemetry', () => ({
  reportTelemetry: vi.fn(),
  TelemetryStage: {LinkClick: 'link-click'},
  telemetryKeyForRoute: () => 'route',
}))
vi.mock('../models/gateway-settings', () => ({useGatewayUrl: () => ({data: 'https://hyper.media'})}))
vi.mock('../models/push-after-action', () => ({usePushAfterAction: () => () => {}}))
vi.mock('@shm/shared/models/contacts', () => ({
  SelectedAccountContactsProvider: ({children}: {children: React.ReactNode}) => children,
}))
vi.mock('@tanstack/react-query-devtools', () => ({ReactQueryDevtoolsPanel: () => null}))

import {NavigationContainer} from '../utils/navigation-container'

function Probe() {
  mocks.saveCidAsFileFromContext = useUniversalAppContext().saveCidAsFile ?? null
  return <output>probe</output>
}

describe('NavigationContainer forwards saveCidAsFile to UniversalAppProvider', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    mocks.saveCidAsFile.mockReset()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() =>
      root.render(
        <NavigationContainer>
          <Probe />
        </NavigationContainer>,
      ),
    )
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it('exposes the desktop saveCidAsFile through the universal context', async () => {
    expect(mocks.saveCidAsFileFromContext).toBe(mocks.saveCidAsFile)
    await act(async () => {
      await mocks.saveCidAsFileFromContext?.('bafycid', 'report.html')
    })
    expect(mocks.saveCidAsFile).toHaveBeenCalledWith('bafycid', 'report.html')
  })
})
