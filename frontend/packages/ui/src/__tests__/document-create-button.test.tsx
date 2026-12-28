// @vitest-environment jsdom
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {DocumentCreateButton} from '../document-create-button'
;(globalThis as typeof globalThis & {React?: typeof React; IS_REACT_ACT_ENVIRONMENT?: boolean}).React = React
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

if (typeof PointerEvent === 'undefined') {
  vi.stubGlobal('PointerEvent', MouseEvent)
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function openMenu() {
  const trigger = container.querySelector('[aria-label="New"]') as HTMLElement
  act(() => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, cancelable: true, button: 0, ctrlKey: false}))
  })
}

function menuItem(label: string) {
  return Array.from(document.querySelectorAll('[role="menuitem"]')).find(
    (item) => document.getElementById(item.getAttribute('aria-labelledby') || '')?.textContent === label,
  ) as HTMLElement | undefined
}

describe('DocumentCreateButton', () => {
  it('disables the single trigger while resolving or when creation is unavailable', () => {
    act(() => root.render(<DocumentCreateButton disabled onCreate={vi.fn()} onImport={vi.fn()} />))
    const buttons = container.querySelectorAll('button')
    expect(buttons).toHaveLength(1)
    expect(Array.from(buttons).every((button) => button.disabled)).toBe(true)
    act(() => buttons[0]!.click())
    expect(document.querySelector('[role="menu"]')).toBeNull()
  })

  it('opens the menu from New without creating a document', () => {
    const onCreate = vi.fn()
    act(() => root.render(<DocumentCreateButton onCreate={onCreate} onImport={vi.fn()} />))
    expect(container.querySelectorAll('button')).toHaveLength(1)
    expect(container.querySelector('button')?.textContent).toBe('New')
    openMenu()
    expect(onCreate).not.toHaveBeenCalled()
    expect(document.querySelector('[data-slot="dropdown-menu-label"]')?.textContent).toBe('In this document')
    expect(menuItem('Document')?.textContent).toContain('A document that can have children documents')
    expect(menuItem('Collection')?.textContent).toContain('Many documents, shown as table, list or cards')
    expect(menuItem('Import')?.textContent).toContain('Bring in documents you already have')
    expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(3)
    expect(menuItem('App')).toBeUndefined()
    expect(menuItem('Tool')).toBeUndefined()
    expect(menuItem('Agent')).toBeUndefined()
    act(() => menuItem('Document')!.click())
    expect(onCreate).toHaveBeenCalledWith('document')
  })

  it('keeps collection creation available from the menu', () => {
    const onCreate = vi.fn()
    act(() => root.render(<DocumentCreateButton onCreate={onCreate} onImport={vi.fn()} />))
    openMenu()
    act(() => menuItem('Collection')!.click())
    expect(onCreate).toHaveBeenCalledWith('collection')
  })

  it('describes the menu items accessibly', () => {
    act(() => root.render(<DocumentCreateButton onCreate={vi.fn()} onImport={vi.fn()} />))
    openMenu()
    for (const item of document.querySelectorAll('[role="menuitem"]')) {
      expect(document.getElementById(item.getAttribute('aria-describedby') || '')?.textContent).toBeTruthy()
    }
  })

  it('preserves the platform import action and label', () => {
    const onImport = vi.fn()
    act(() =>
      root.render(<DocumentCreateButton onCreate={vi.fn()} onImport={onImport} importLabel="Import Markdown File" />),
    )
    openMenu()
    act(() => menuItem('Import Markdown File')!.click())
    expect(onImport).toHaveBeenCalledTimes(1)
  })

  it('preserves contextual subdocument creation without claiming every option creates a child', () => {
    const onCreate = vi.fn()
    act(() => root.render(<DocumentCreateButton showSubdocument onCreate={onCreate} onImport={vi.fn()} />))
    openMenu()
    expect(document.querySelector('[data-slot="dropdown-menu-label"]')?.textContent).toBe('Create new')
    act(() => menuItem('Sub document')!.click())
    expect(onCreate).toHaveBeenCalledWith('subdocument')
  })

  it('renders nothing when hidden', () => {
    act(() => root.render(<DocumentCreateButton hidden onCreate={vi.fn()} onImport={vi.fn()} />))
    expect(container.innerHTML).toBe('')
  })

  it('opens custom resource options without running the first option immediately', () => {
    const onSelect = vi.fn()
    act(() =>
      root.render(
        <DocumentCreateButton
          onCreate={vi.fn()}
          onImport={vi.fn()}
          options={[{key: 'trigger', label: 'Trigger', description: 'Run on an event', icon: null, onSelect}]}
        />,
      ),
    )
    openMenu()
    expect(onSelect).not.toHaveBeenCalled()
    expect(menuItem('Document')).toBeUndefined()
    act(() => menuItem('Trigger')!.click())
    expect(onSelect).toHaveBeenCalledTimes(1)
  })
})
