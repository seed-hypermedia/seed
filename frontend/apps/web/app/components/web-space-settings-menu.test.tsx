// @vitest-environment jsdom
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
const state = vi.hoisted(() => ({identity: null as any, home: undefined as any, navigate: vi.fn()}))
vi.mock('@/auth', () => ({useLocalKeyPair: () => state.identity}))
vi.mock('@/models/site', () => ({useUpdateHomeDocument: () => ({mutateAsync: vi.fn(), isPending: false})}))
vi.mock('@shm/ui/space-settings', () => ({useSpaceHome: () => state.home}))
vi.mock('@shm/ui/space-settings-navigation', () => ({
  HeaderAddLink: () => <button>Add or edit links</button>,
}))
vi.mock('@shm/ui/universal-dialog', () => ({useAppDialog: vi.fn()}))
vi.mock('@shm/shared/utils/navigation', () => ({
  useNavRoute: () => ({key: 'document'}),
  useNavigate: () => state.navigate,
}))
vi.mock('@shm/ui/space-settings-button', () => ({
  SpaceSettingsButton: ({onOpen}: {onOpen: () => void}) => <button onClick={onOpen}>Space settings gear</button>,
}))
vi.mock('@shm/ui/components/dropdown-menu', () => ({
  DropdownMenuItem: ({onSelect, children}: any) => (
    <button role="menuitem" onClick={onSelect}>
      {children}
    </button>
  ),
}))
import {WebHeaderAddLink, WebSpaceSettingsButton, WebSpaceSettingsMenuItem} from './web-space-settings-menu'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
let root: Root
let container: HTMLDivElement
beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})
describe.each([false, true])('Space Settings account menu (mobile=%s)', (mobile) => {
  it('opens settings for the effective delegated owner rather than the session key', () => {
    state.identity = {id: 'device-key', delegatedAccountUid: 'owner'}
    const open = vi.fn()
    act(() => root.render(<WebSpaceSettingsMenuItem siteUid="owner" mobile={mobile} onSelect={open} />))
    expect(container.textContent).toBe('Space settings')
    act(() => container.querySelector('button')!.click())
    expect(open).toHaveBeenCalledOnce()
  })
  it.each([
    [null, 'owner'],
    [{id: 'owner'}, 'owner'],
    [{id: 'owner', delegatedAccountUid: 'another-account'}, 'owner'],
    [{id: 'key', delegatedAccountUid: 'owner'}, 'another-space'],
  ])('hides settings for anonymous, legacy, and other-space readers', (identity, siteUid) => {
    state.identity = identity
    act(() => root.render(<WebSpaceSettingsMenuItem siteUid={siteUid} mobile={mobile} onSelect={vi.fn()} />))
    expect(container.textContent).toBe('')
    expect(container.querySelector('button')).toBeNull()
  })
})
describe('Space settings gear', () => {
  it("opens the owner's space settings", () => {
    state.identity = {id: 'device-key', delegatedAccountUid: 'owner'}
    state.navigate.mockReset()
    act(() => root.render(<WebSpaceSettingsButton siteUid="owner" />))
    act(() => container.querySelector('button')!.click())
    expect(state.navigate).toHaveBeenCalledWith({key: 'site-settings', id: expect.objectContaining({uid: 'owner'})})
  })
  it.each([
    [null, 'owner'],
    [{id: 'key', delegatedAccountUid: 'owner'}, 'another-space'],
  ])('is not offered to anyone else', (identity, siteUid) => {
    state.identity = identity
    act(() => root.render(<WebSpaceSettingsButton siteUid={siteUid} />))
    expect(container.querySelector('button')).toBeNull()
  })
})
describe('Header add-link button', () => {
  it('offers the owner the add-link button once the home document loads', () => {
    state.identity = {id: 'device-key', delegatedAccountUid: 'owner'}
    state.home = {metadata: {name: 'Owner'}}
    act(() => root.render(<WebHeaderAddLink siteUid="owner" />))
    expect(container.textContent).toBe('Add or edit links')
  })
  it.each([
    ['another space', {id: 'key', delegatedAccountUid: 'someone-else'}, {metadata: {}}],
    ['a reader who is not signed in', null, {metadata: {}}],
    ['a home document that is still loading', {id: 'key', delegatedAccountUid: 'owner'}, undefined],
  ])('offers nothing for %s', (_case, identity, home) => {
    state.identity = identity
    state.home = home
    act(() => root.render(<WebHeaderAddLink siteUid="owner" />))
    expect(container.textContent).toBe('')
  })
})
