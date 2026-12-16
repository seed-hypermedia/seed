// @vitest-environment jsdom
/**
 * The `/hm/create-site` page, where web creates every space: an account that
 * already has a space must not be offered a form that would replace its home.
 */
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const state = vi.hoisted(() => ({
  keyPair: null as {id: string; delegatedAccountUid?: string} | null,
  home: {type: 'not-found'} as {type: string; document?: {metadata?: {siteUrl?: string | null}}},
  navigate: vi.fn(),
  createDraft: vi.fn(),
  logout: vi.fn(),
  redirectToVault: vi.fn(),
}))

vi.mock('@/auth', () => ({
  useLocalKeyPair: () => state.keyPair,
  logout: state.logout,
  redirectToVaultSignIn: state.redirectToVault,
}))
vi.mock('@remix-run/react', () => ({useNavigate: () => state.navigate}))
vi.mock('@/universal-client', () => ({webUniversalClient: {request: async () => state.home}}))
vi.mock('@/document-edit/web-create-space-draft', () => ({createSpaceHomeDraft: state.createDraft}))
vi.mock('@/document-edit/web-image-upload', () => ({makeWebFileUpload: () => vi.fn()}))
vi.mock('@/local-db', () => ({setPendingIntent: vi.fn()}))
vi.mock('@shm/ui/create-space-form', () => ({
  CreateSpaceForm: ({onComplete}: {onComplete: (formState: unknown) => void}) => (
    <button onClick={() => onComplete({name: 'My space', cover: null, logo: null, favicon: null})}>Create space</button>
  ),
}))
vi.mock('@shm/ui/create-space-platform', () => ({createSpaceMetadata: () => ({name: 'My space'})}))

import {isSpaceSettingsTipQueued} from '@shm/ui/space-settings-tip'
import CreateSiteRoute from '../routes/hm.create-site'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let container: HTMLDivElement

beforeEach(() => {
  localStorage.clear()
  state.keyPair = null
  state.home = {type: 'not-found'}
  for (const fn of [state.navigate, state.createDraft, state.logout, state.redirectToVault]) fn.mockReset()
  state.createDraft.mockResolvedValue({webPath: '/hm/new/-draft1'})
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function render() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <CreateSiteRoute />
      </QueryClientProvider>,
    )
  })
  // The space check of a signed-in account resolves after the first paint.
  await vi.waitFor(() => expect(usableButtons().length).toBeGreaterThan(0))
}

/** Buttons a person can use; the blurred Home preview behind the panel is only a picture. */
function usableButtons() {
  return Array.from(container.querySelectorAll('button')).filter((b) => !b.closest('[aria-hidden]'))
}

function button(label: string) {
  return usableButtons().find((b) => b.textContent === label)
}

describe('/hm/create-site', () => {
  it('lets someone not signed in fill the form and opens the new home draft', async () => {
    await render()
    await act(async () => button('Create space')!.click())

    expect(state.createDraft).toHaveBeenCalledWith({name: 'My space'}, null)
    expect(state.navigate).toHaveBeenCalledWith('/hm/new/-draft1')
  })

  it('previews the new Home behind the panel, out of reach of keyboard and screen readers', async () => {
    await render()
    const preview = container.querySelector('[aria-hidden]')!
    expect(preview.textContent).toContain('How do you want to start?')
    expect(preview.hasAttribute('inert')).toBe(true)
  })

  it("has a signed-in account's new space point out its settings gear", async () => {
    state.keyPair = {id: 'z6MkNew'}
    await render()
    await act(async () => button('Create space')!.click())

    expect(state.createDraft).toHaveBeenCalledWith({name: 'My space'}, 'z6MkNew')
    expect(isSpaceSettingsTipQueued('z6MkNew')).toBe(true)
  })

  it('shows the form to a signed-in account without a space', async () => {
    state.keyPair = {id: 'z6MkNew'}
    await render()

    expect(button('Create space')).toBeDefined()
    expect(container.textContent).not.toContain('You already have a space')
  })

  it('offers an account that already has a space its space or a different account, not the form', async () => {
    state.keyPair = {id: 'z6MkOwner'}
    state.home = {type: 'document', document: {metadata: {siteUrl: null}}}
    await render()

    expect(container.textContent).toContain('You already have a space')
    expect(button('Create space')).toBeUndefined()

    await act(async () => button('Go to your space')!.click())
    expect(state.navigate).toHaveBeenCalledWith('/hm/z6MkOwner')

    await act(async () => button('Use a different account')!.click())
    expect(state.logout).toHaveBeenCalledOnce()
    expect(state.redirectToVault).toHaveBeenCalledOnce()
  })
})
