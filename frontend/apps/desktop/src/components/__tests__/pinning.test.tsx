// @vitest-environment jsdom
import React from 'react'
import {readFileSync} from 'node:fs'
import {hmId} from '@shm/shared'
import {act} from 'react-dom/test-utils'
import {createRoot, type Root} from 'react-dom/client'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {TooltipProvider} from '@shm/ui/tooltip'

const {usePinMock, useNavRouteMock, pinMock, unpinMock} = vi.hoisted(() => ({
  usePinMock: vi.fn(),
  useNavRouteMock: vi.fn(),
  pinMock: vi.fn(),
  unpinMock: vi.fn(),
}))

vi.mock('@/models/pins', () => ({usePin: usePinMock}))
vi.mock('@shm/shared/utils/navigation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shm/shared/utils/navigation')>()
  return {...actual, useNavRoute: useNavRouteMock}
})
;(globalThis as typeof globalThis & {React?: typeof React; IS_REACT_ACT_ENVIRONMENT?: boolean}).React = React
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

import {PinButton} from '../pinning'

describe('PinButton', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    usePinMock.mockReset()
    pinMock.mockReset()
    unpinMock.mockReset()
    useNavRouteMock.mockReturnValue({key: 'document', id: hmId('space', {path: ['doc'], version: 'bafy1'})})
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  function renderButton(id = hmId('space', {path: ['doc'], version: 'bafy1'}), version?: string | null) {
    act(() => {
      root.render(
        <TooltipProvider>
          <PinButton id={id} version={version} />
        </TooltipProvider>,
      )
    })
  }

  it('pins the exact current versioned document URL', () => {
    usePinMock.mockReturnValue({isPinned: false, pin: pinMock, unpin: unpinMock})
    renderButton()

    expect(usePinMock).toHaveBeenCalledWith('hm://space/doc?v=bafy1&l')
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Pin"]')!
    expect(button.querySelector('.lucide-pin')).not.toBeNull()
    act(() => button.click())
    expect(pinMock).toHaveBeenCalledTimes(1)
  })

  it('uses the loaded current document version when the latest route URL has no version', () => {
    useNavRouteMock.mockReturnValue({key: 'document', id: hmId('space', {path: ['doc']})})
    usePinMock.mockReturnValue({isPinned: false, pin: pinMock, unpin: unpinMock})
    renderButton(hmId('space', {path: ['doc']}), 'bafy-current')

    expect(usePinMock).toHaveBeenCalledWith('hm://space/doc?v=bafy-current&l')
  })

  it('preserves the active comments view when pinning from the omnibar', () => {
    useNavRouteMock.mockReturnValue({key: 'comments', id: hmId('space', {path: ['doc'], version: 'bafy1'})})
    usePinMock.mockReturnValue({isPinned: false, pin: pinMock, unpin: unpinMock})
    renderButton()

    expect(usePinMock).toHaveBeenCalledWith('hm://space/doc/:comments?v=bafy1&l')
  })

  it('unpins with filled pin affordance when already pinned', () => {
    usePinMock.mockReturnValue({isPinned: true, pin: pinMock, unpin: unpinMock})
    renderButton()

    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Unpin"]')!
    expect(button.querySelector('.lucide-pin')?.classList.contains('fill-current')).toBe(true)
    act(() => button.click())
    expect(unpinMock).toHaveBeenCalledTimes(1)
  })

  it('does not render on inspector routes', () => {
    useNavRouteMock.mockReturnValue({key: 'inspect', id: hmId('space', {path: ['doc']})})
    usePinMock.mockReturnValue({isPinned: false, pin: pinMock, unpin: unpinMock})
    renderButton(hmId('space', {path: ['doc']}))

    expect(container.querySelector('button')).toBeNull()
  })

  it('is wired into the omnibar and contact rows as the pin control', () => {
    const titlebar = readFileSync('src/components/titlebar-common.tsx', 'utf8')
    const contacts = readFileSync('src/pages/contact-page.tsx', 'utf8')

    expect(titlebar).toContain('<PinButton id={routeId} version={routePinVersion}')
    expect(contacts).toContain('<PinButton active={active} hideUntilItemHover id={id} />')
  })
})
