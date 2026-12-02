// @vitest-environment jsdom
/**
 * A web page cannot know whether the desktop app is installed. Clicking
 * "Open App" still hands the hm:// URL to the browser, and a dialog offers
 * the download for the visitor whose browser had nothing to open.
 */
import {hmId} from '@shm/shared'
import {createElement} from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

vi.mock('@shm/shared/utils/navigation', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {...actual, useNavRouteOrNull: () => null}
})
vi.mock('./auth', () => ({AccountFooterActions: () => null}))
vi.mock('./client-lazy', () => ({ClientOnly: () => null}))

import {PageFooter} from './page-footer'

describe('PageFooter Open App dialog', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => root.render(createElement(PageFooter, {id: hmId('uid1', {path: ['a']})})))
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  const dialog = () => document.querySelector('[data-open-app-dialog]')
  const openAppLink = () => container.querySelector<HTMLAnchorElement>('a[href="hm://uid1/a"]')!

  it('shows no dialog until the link is clicked', () => {
    expect(dialog()).toBeNull()
  })

  it('leaves the click to the browser so it launches the app, and opens the dialog', () => {
    const click = new MouseEvent('click', {bubbles: true, cancelable: true})
    // jsdom would try to navigate to the hm:// URL; the assertion is that React did not cancel it.
    let wasPreventedByApp = false
    container.addEventListener('click', (event) => {
      wasPreventedByApp = event.defaultPrevented
      event.preventDefault()
    })
    act(() => {
      openAppLink().dispatchEvent(click)
    })
    expect(wasPreventedByApp).toBe(false)
    expect(dialog()).not.toBeNull()
  })

  it('offers the download and a retry of the same URL', () => {
    act(() => {
      openAppLink().addEventListener('click', (event) => event.preventDefault())
      openAppLink().click()
    })
    const hrefs = Array.from(dialog()!.querySelectorAll('a')).map((a) => a.getAttribute('href'))
    expect(hrefs).toEqual(['hm://uid1/a', 'https://seed.hyper.media/hm/download'])
  })
})
