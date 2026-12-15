import type {HMSiteMember} from '@seed-hypermedia/client/hm-types'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {NavContextProvider} from '@shm/shared/utils/navigation'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, expect, it, vi} from 'vitest'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  grant: vi.fn(),
  toast: Object.assign(vi.fn(), {success: vi.fn(), error: vi.fn()}),
  state: {
    isPrivate: true,
    isSiteOwner: true,
    canShare: true,
    isError: false,
    hasHome: true,
    granted: [] as any[],
    members: [] as any[],
  },
}))

vi.mock('@/grpc-client', () => ({domainResolver: vi.fn()}))
vi.mock('@/selected-account', () => ({useSelectedAccountId: () => 'space'}))
vi.mock('@/trpc', () => ({client: {}}))
vi.mock('@/utils/useNavigate', () => ({useNavigate: () => mocks.navigate}))
vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: () => ({data: undefined, isLoading: false, error: null}),
}))
vi.mock('@shm/shared/models/capabilities', () => ({
  useIsSiteOwner: () => ({isSiteOwner: mocks.state.isSiteOwner, isLoading: false}),
  useSelectedAccountCapability: () => (mocks.state.canShare ? {role: 'owner', accountUid: 'space'} : null),
  useAddCapabilities: () => ({mutateAsync: mocks.grant, isLoading: false}),
}))
vi.mock('@shm/shared/models/entity', () => ({
  useResource: () => ({
    data: mocks.state.hasHome ? {type: 'document', document: {metadata: {}}} : {type: 'not-found'},
  }),
  useAccount: () => ({data: {isPrivate: mocks.state.isPrivate}, isLoading: false}),
  useSiteMembers: () => ({
    accounts: Object.fromEntries(
      ['space', 'wendy', 'mark'].map((uid) => [uid, {id: hmId(uid), metadata: {name: uid.toUpperCase()}}]),
    ),
    grantedMembers: mocks.state.granted,
    members: mocks.state.members,
    isInitialLoading: false,
    isError: mocks.state.isError,
  }),
}))
vi.mock('@shm/ui/account-avatar', () => ({AccountAvatar: () => null}))
vi.mock('@shm/ui/toast', () => ({toast: mocks.toast}))
// Finding accounts needs a backend; buttons stand in that pick one.
vi.mock('@shm/ui/collaborators-page', () => ({
  getInviteAccountLabel: (person: any) => person.label,
  AccountSearchInput: ({values, onValuesChange}: any) => (
    <div>
      <output>{values.map((person: any) => person.label).join()}</output>
      {['nina', 'wendy', 'space'].map((uid) => (
        <button key={uid} onClick={() => onValuesChange([...values, {id: hmId(uid), label: uid}])}>
          Pick {uid}
        </button>
      ))}
    </div>
  ),
}))

import {AccessSettings} from '../site-settings-access'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

const person = (uid: string, role: HMSiteMember['role']): HMSiteMember => ({account: hmId(uid), role})
let root: Root
let container: HTMLDivElement

function render(activeTab?: 'access' | 'writers' | 'members') {
  act(() =>
    root.render(
      <NavContextProvider value={{} as any}>
        <AccessSettings siteId={hmId('space')} activeTab={activeTab} />
      </NavContextProvider>,
    ),
  )
}
const button = (label: string, scope: ParentNode = document) =>
  Array.from(scope.querySelectorAll('button')).find(
    (el) => el.textContent === label || el.getAttribute('aria-label') === label,
  )
const dialog = () => document.querySelector('[role="dialog"]')
const rows = () => Array.from(container.querySelectorAll('li')).map((el) => el.textContent)

beforeEach(() => {
  vi.clearAllMocks()
  mocks.grant.mockResolvedValue(undefined)
  Object.assign(mocks.state, {
    isPrivate: true,
    isSiteOwner: true,
    canShare: true,
    isError: false,
    hasHome: true,
    granted: [person('wendy', 'writer')],
    members: [person('mark', 'member')],
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

it('counts only the owner and writers as having access to a private space', () => {
  render()
  expect(container.textContent).toContain('Your space is Private')
  expect(rows()).toEqual(['SPACE (you)Owner', 'WENDYCan write'])
  expect(button('All2')?.getAttribute('aria-pressed')).toBe('true')

  render('members')
  expect(rows()).toEqual(['MARKGive accessMember'])
  expect(container.textContent).toContain("can't see it until you give them access")
})

it('counts members too in a public space', () => {
  mocks.state.isPrivate = false
  render()
  expect(container.textContent).toContain('Your space is Public')
  expect(rows()).toHaveLength(3)
  expect(button('All3')).toBeDefined()
})

it('keeps the chosen filter in the address', () => {
  render()
  act(() => button('Writers2')!.click())
  expect(mocks.navigate).toHaveBeenCalledWith({key: 'site-settings', id: hmId('space'), tab: 'writers'})
})

it('gives picked people write access, after saying it is permanent', async () => {
  render()
  act(() => button('Share access')!.click())
  expect(dialog()!.textContent).toContain('can see and edit everything in this space')
  expect(dialog()!.textContent).toContain("You can't remove their access later")
  expect(button('Give access', dialog()!)!.disabled).toBe(true)

  act(() => button('Pick nina')!.click())
  await act(async () => button('Give access', dialog()!)!.click())

  expect(mocks.grant).toHaveBeenCalledWith(expect.objectContaining({collaboratorAccountIds: ['nina'], role: 'WRITER'}))
  expect(mocks.toast.success).toHaveBeenCalledWith('Access given')
  expect(dialog()).toBeNull()
})

it('ignores the owner, people with access and repeats', () => {
  render()
  act(() => button('Share access')!.click())
  act(() => button('Pick wendy')!.click())
  expect(mocks.toast).toHaveBeenCalledWith('wendy already has access')
  act(() => button('Pick space')!.click())
  expect(dialog()!.querySelector('output')!.textContent).toBe('')
  act(() => button('Pick nina')!.click())
  act(() => button('Pick nina')!.click())
  expect(dialog()!.querySelector('output')!.textContent).toBe('nina')
})

it('keeps the dialog open when giving access fails', async () => {
  mocks.grant.mockRejectedValue(new Error('daemon offline'))
  render()
  act(() => button('Share access')!.click())
  act(() => button('Pick nina')!.click())
  await act(async () => button('Give access', dialog()!)!.click())
  expect(mocks.toast.error).toHaveBeenCalledWith('daemon offline')
  expect(dialog()!.querySelector('output')!.textContent).toBe('nina')
})

it('opens the dialog with a member already picked', () => {
  render('members')
  act(() => button('Give MARK access')!.click())
  expect(dialog()!.querySelector('output')!.textContent).toBe('MARK')
  expect(mocks.grant).not.toHaveBeenCalled()
})

it('offers no sharing without the space key, and nothing to people who are not the owner', () => {
  mocks.state.canShare = false
  render('members')
  expect(button('Share access')).toBeUndefined()
  expect(button('Give MARK access')).toBeUndefined()

  mocks.state.isSiteOwner = false
  render()
  expect(container.textContent).toContain('Only the space owner can manage access')
  expect(rows()).toEqual([])
})

it('says so when the people fail to load or Home is not published', () => {
  mocks.state.isError = true
  render()
  expect(container.textContent).toContain("Couldn't load the people with access")
  expect(rows()).toEqual([])

  mocks.state.hasHome = false
  render()
  expect(container.textContent).toContain("Publish your space's home first")
})
