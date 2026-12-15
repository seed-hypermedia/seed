// @vitest-environment jsdom
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
;(globalThis as typeof globalThis & {React?: typeof React}).React = React
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {DraftBadge} from '../draft-badge'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => {
    root.unmount()
  })
  container.remove()
})

describe('DraftBadge', () => {
  it('renders the draft pill with the new light-yellow background, no border and body text color', () => {
    act(() => {
      root.render(<DraftBadge />)
    })

    const badge = Array.from(container.querySelectorAll<HTMLElement>('*')).find(
      (el) => el.textContent?.trim() === 'Draft',
    )

    expect(badge).toBeDefined()
    const className = badge!.className

    // New design: light yellow background, no border, normal body text color.
    expect(className).toContain('border-transparent')
    expect(className).toContain('bg-[#ffe9a1]')
    expect(className).toContain('text-foreground')
    expect(className).toContain('dark:bg-[#5c4813]')

    // Old warning styling must be gone.
    expect(className).not.toContain('text-yellow-500')
    expect(className).not.toContain('border-current')
  })
})
