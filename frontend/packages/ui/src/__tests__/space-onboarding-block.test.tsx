// @vitest-environment jsdom
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {SpaceOnboardingBlock} from '../space-onboarding-block'
;(globalThis as typeof globalThis & {React?: typeof React}).React = React
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  localStorage.clear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function render(spaceUid: string, handlers = {onImport: vi.fn(), onStartFromScratch: vi.fn(), onCreate: vi.fn()}) {
  act(() => root.render(<SpaceOnboardingBlock spaceUid={spaceUid} {...handlers} />))
  return handlers
}

/** Unmounts and renders again, as coming back to the same Home does. */
function remount(spaceUid: string) {
  act(() => root.unmount())
  root = createRoot(container)
  return render(spaceUid)
}

function card(title: string) {
  const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.startsWith(title))
  if (!button) throw new Error(`Missing card ${title}`)
  return button
}

describe('SpaceOnboardingBlock', () => {
  it('first asks how to start', () => {
    render('space-a')
    expect(container.querySelector('h2')?.textContent).toBe('How do you want to start?')
    expect(card('Import').textContent).toContain('Bring in the documents you already have.')
    expect(card('Start from scratch').textContent).toContain('Home is where members land.')
  })

  it('runs Import and shows nothing more for that space', () => {
    const {onImport, onStartFromScratch} = render('space-a')
    act(() => card('Import').click())
    expect(onImport).toHaveBeenCalledOnce()
    expect(onStartFromScratch).not.toHaveBeenCalled()
    expect(container.textContent).toBe('')

    remount('space-a')
    expect(container.textContent).toBe('')
  })

  it('offers a document or a collection after Start from scratch', () => {
    const {onStartFromScratch, onCreate} = render('space-a')
    act(() => card('Start from scratch').click())
    expect(onStartFromScratch).toHaveBeenCalledOnce()
    expect(container.querySelector('h2')?.textContent).toBe('Need a starting point? Try a document or a collection')

    act(() => card('Document').click())
    expect(onCreate).toHaveBeenLastCalledWith('document')
    act(() => card('Collection').click())
    expect(onCreate).toHaveBeenLastCalledWith('collection')
  })

  it('remembers the choice per space', () => {
    render('space-a')
    act(() => card('Start from scratch').click())

    remount('space-a')
    expect(container.querySelector('h2')?.textContent).toBe('Need a starting point? Try a document or a collection')

    render('space-b')
    expect(container.querySelector('h2')?.textContent).toBe('How do you want to start?')
  })
})
