// @vitest-environment jsdom
/**
 * The footer invites visitors to get the app or create a space, and stops
 * offering a space to an account that already has one. Spaces are created on
 * a gateway, the only kind of site where their owner can edit them.
 */
import {DEFAULT_GATEWAY_URL} from '@shm/shared/constants'
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const state = vi.hoisted(() => ({
  isGateway: true,
  keyPair: null as {id: string; delegatedAccountUid?: string} | null,
  existingSpace: {isLoading: false, data: undefined as {exists: boolean} | undefined},
}))

vi.mock('@shm/shared', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {...actual, useUniversalClient: () => ({}), useUniversalAppContext: () => ({isGateway: state.isGateway})}
})
vi.mock('./auth', () => ({AccountFooterActions: () => null, useLocalKeyPair: () => state.keyPair}))
vi.mock('./client-lazy', () => ({ClientOnly: ({children}: {children: React.ReactNode}) => <>{children}</>}))
vi.mock('./web-create-space-dialog', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {...actual, useHasExistingSpace: () => state.existingSpace}
})
vi.mock('./local-db', () => ({setPendingIntent: vi.fn()}))

import {PageFooter} from './page-footer'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let container: HTMLDivElement

beforeEach(() => {
  state.isGateway = true
  state.keyPair = null
  state.existingSpace = {isLoading: false, data: undefined}
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function render(element: React.ReactElement) {
  act(() => root.render(element))
}

function link(label: string) {
  return Array.from(container.querySelectorAll<HTMLAnchorElement>('a')).find((el) => el.textContent === label)
}

describe('PageFooter', () => {
  it('links to the download page', () => {
    render(<PageFooter />)
    expect(link('Download app')?.getAttribute('href')).toBe('/hm/download')
  })

  it('leaves out Download app where the page itself is the download page', () => {
    render(<PageFooter hideDownloadApp />)
    expect(link('Download app')).toBeUndefined()
    expect(link('Create space')).toBeDefined()
  })

  it("creates a space on this host's create-site page when the site is a gateway", () => {
    render(<PageFooter />)
    expect(link('Create space')?.getAttribute('href')).toBe('/hm/create-site')
  })

  it("creates a space on the gateway's create-site page from any other site", () => {
    state.isGateway = false
    render(<PageFooter />)
    expect(link('Create space')?.getAttribute('href')).toBe(`${DEFAULT_GATEWAY_URL}/hm/create-site`)
  })

  it('offers no space to an account that already has one, or before that is known', () => {
    state.keyPair = {id: 'z6MkOwner'}
    state.existingSpace = {isLoading: true, data: undefined}
    render(<PageFooter />)
    expect(link('Create space')).toBeUndefined()

    state.existingSpace = {isLoading: false, data: {exists: true}}
    render(<PageFooter />)
    expect(link('Create space')).toBeUndefined()

    state.existingSpace = {isLoading: false, data: {exists: false}}
    render(<PageFooter />)
    expect(link('Create space')).toBeDefined()
  })
})
