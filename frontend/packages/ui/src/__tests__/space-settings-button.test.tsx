// @vitest-environment jsdom
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {SpaceSettingsButton} from '../space-settings-button'
import {isSpaceSettingsTipQueued, queueSpaceSettingsTip} from '../space-settings-tip'
import {TooltipProvider} from '../tooltip'
;(globalThis as typeof globalThis & {React?: typeof React}).React = React
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  // jsdom has no ResizeObserver; the tip's arrow measures itself with one.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  localStorage.clear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function render(spaceUid: string, onOpen = vi.fn()) {
  act(() =>
    root.render(
      <TooltipProvider>
        <SpaceSettingsButton spaceUid={spaceUid} onOpen={onOpen} />
      </TooltipProvider>,
    ),
  )
  return onOpen
}

const tipText = 'Your space settings live here'
const gear = () => container.querySelector<HTMLButtonElement>('button[aria-label="Space settings"]')!
const gotIt = () => Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent === 'Got it')

describe('SpaceSettingsButton', () => {
  it('shows no tip on a space that was not just created', () => {
    queueSpaceSettingsTip('new-space')
    render('older-space')
    expect(gear()).not.toBeNull()
    expect(document.body.textContent).not.toContain(tipText)
  })

  it('points itself out on a space just created, until Got it', () => {
    queueSpaceSettingsTip('new-space')
    render('new-space')
    expect(document.body.textContent).toContain(tipText)

    act(() => gotIt()!.click())
    expect(document.body.textContent).not.toContain(tipText)
    expect(isSpaceSettingsTipQueued('new-space')).toBe(false)
  })

  it('opens settings from the gear, which also retires the tip', () => {
    queueSpaceSettingsTip('new-space')
    const onOpen = render('new-space')
    act(() => gear().click())
    expect(onOpen).toHaveBeenCalledOnce()
    expect(document.body.textContent).not.toContain(tipText)
    expect(isSpaceSettingsTipQueued('new-space')).toBe(false)
  })
})
