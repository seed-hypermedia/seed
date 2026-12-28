import {CreateSpaceProvider, PageNotFoundOrCreateSpace} from '@shm/ui/create-space-context'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {screen} from '@testing-library/dom'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, expect, it, vi} from 'vitest'
import {DesktopPrivateSpace} from '../desktop-private-space'

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  rediscover: vi.fn(),
  add: vi.fn(),
  accounts: [] as string[],
  siteUrl: '',
}))
vi.mock('@/grpc-client', () => ({grpcClient: {daemon: {authenticateToSite: mocks.authenticate}}}))
vi.mock('@/trpc', () => ({client: {sync: {rediscover: {mutate: mocks.rediscover}}}}))
vi.mock('@/models/daemon', () => ({useListKeys: () => ({data: mocks.accounts.map((publicKey) => ({publicKey}))})}))
vi.mock('../desktop-auth-dialog', () => ({useDesktopAuthDialog: () => ({open: mocks.add})}))
vi.mock('@shm/shared', () => ({hmId: vi.fn()}))
vi.mock('@shm/shared/draft-breadcrumb-context', () => ({useDraftsForAccountSafe: () => ({})}))
vi.mock('@shm/shared/models/entity', () => ({
  useSelectedAccountId: () => null,
  useResource: () => ({}),
  useAccount: () => ({data: {isPrivate: true, metadata: {siteUrl: mocks.siteUrl}}}),
  useAccounts: () => [],
}))

const docId = hmId('space', {path: ['nested', 'document'], version: 'original'})
let root: Root
beforeEach(() => {
  vi.clearAllMocks()
  mocks.accounts = ['alice']
  mocks.siteUrl = 'https://site.example:8443/'
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
})

function render(desktop = true, searching = false, target = docId) {
  act(() =>
    root.render(
      <CreateSpaceProvider open={vi.fn()} privateSpace={desktop ? DesktopPrivateSpace : undefined}>
        <PageNotFoundOrCreateSpace docId={target} searching={searching} />
      </CreateSpaceProvider>,
    ),
  )
}
async function click(name: string) {
  await act(async () => screen.getByRole('button', {name}).click())
}

it('keeps the web and in-progress discovery states and requires confirmation even with one account', async () => {
  render(false)
  expect(screen.queryByRole('button')).toBeNull()
  render(true, true)
  expect(screen.queryByRole('button')).toBeNull()
  render()
  expect(screen.getByText(mocks.siteUrl)).toBeTruthy()
  expect(screen.getByRole('radio', {name: 'alice', checked: true})).toBeTruthy()
  expect(mocks.authenticate).not.toHaveBeenCalled()
  mocks.siteUrl = 'https://changed.example'
  render()
  expect(screen.getByText('https://changed.example/')).toBeTruthy()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(mocks.authenticate).not.toHaveBeenCalled()
})

it('requires a choice, retries a failed sign-in, then retries only discovery for the same link', async () => {
  mocks.accounts.push('bob')
  mocks.authenticate.mockRejectedValueOnce(new Error('offline'))
  mocks.rediscover.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  render()
  expect((screen.getByRole('button', {name: 'Sign in to this server'}) as HTMLButtonElement).disabled).toBe(true)
  act(() => screen.getByRole('radio', {name: 'bob'}).click())
  expect(mocks.authenticate).not.toHaveBeenCalled()
  await click('Sign in to this server')
  expect(screen.getByRole('alert')).toBeTruthy()
  expect(mocks.rediscover).not.toHaveBeenCalled()
  await click('Sign in to this server')
  expect(mocks.authenticate).toHaveBeenLastCalledWith({account: 'bob', siteUrl: mocks.siteUrl})
  expect(mocks.rediscover).toHaveBeenCalledWith(docId)
  expect(screen.getByText('bob')).toBeTruthy()
  expect(screen.getByText(mocks.siteUrl)).toBeTruthy()
  await click('Retry opening document')
  expect(screen.queryByText('Document unavailable')).toBeNull()
  expect(mocks.rediscover).toHaveBeenCalledTimes(2)
  expect(mocks.authenticate).toHaveBeenCalledTimes(2)
})

it('requires a new choice when switching accounts', async () => {
  mocks.accounts.push('bob')
  mocks.rediscover.mockResolvedValueOnce(false)
  render()
  act(() => screen.getByRole('radio', {name: 'bob'}).click())
  await click('Sign in to this server')
  await click('Use a different account')
  expect(screen.queryByRole('radio', {checked: true})).toBeNull()
  expect(mocks.authenticate).toHaveBeenCalledTimes(1)
  act(() => screen.getByRole('radio', {name: 'alice'}).click())
  await click('Sign in to this server')
  expect(mocks.authenticate).toHaveBeenLastCalledWith({account: 'alice', siteUrl: mocks.siteUrl})
})

it('can sign in again after a disconnect, but only after confirming the account again', async () => {
  mocks.rediscover.mockRejectedValueOnce(new Error('disconnected')).mockResolvedValueOnce(true)
  render()
  await click('Sign in to this server')
  await click('Back to sign-in')
  expect(mocks.authenticate).toHaveBeenCalledTimes(1)
  await click('Sign in to this server')
  expect(mocks.authenticate).toHaveBeenCalledTimes(2)
  expect(mocks.rediscover).toHaveBeenLastCalledWith(docId)
})

it('offers account setup without signing in', async () => {
  mocks.accounts = []
  render()
  await click('Add an account')
  expect(mocks.add).toHaveBeenCalled()
  expect(mocks.authenticate).not.toHaveBeenCalled()
})

it.each(['', 'https://user@other.example', 'not a URL'])(
  'cannot sign in with an unusable Profile server: %s',
  (url) => {
    mocks.siteUrl = url
    render()
    expect(screen.getByText(/hasn’t listed a valid sign-in server/)).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
    expect(mocks.authenticate).not.toHaveBeenCalled()
  },
)

it.each([hmId('space'), docId])('shows the Profile server and reopens $id after consent', async (target) => {
  render(true, false, target)
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.getByText(mocks.siteUrl)).toBeTruthy()
  expect(mocks.authenticate).not.toHaveBeenCalled()
  await click('Sign in to this server')
  expect(mocks.authenticate).toHaveBeenCalledWith({account: 'alice', siteUrl: mocks.siteUrl})
  expect(mocks.rediscover).toHaveBeenCalledWith(target)
})
