// @vitest-environment jsdom
import {useState} from 'react'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {act} from 'react-dom/test-utils'
import {createRoot, type Root} from 'react-dom/client'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {UniversalAppProvider} from '@shm/shared/routing'
import {queryKeys} from '@shm/shared/models/query-keys'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {CreateSpaceProvider} from '../create-space-context'
import {SiteSidebar} from '../site-sidebar'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
const viewer = vi.hoisted(() => ({
  uid: 'own',
  desktop: false,
  joined: ['joined', 'joined', 'older', 'missing'],
  hasSpace: true,
  privateSpaces: [] as string[],
}))
vi.mock('@shm/shared/constants', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  get IS_DESKTOP() {
    return viewer.desktop
  },
}))
vi.mock('@shm/shared/models/entity', () => ({
  useDirectory: () => ({data: undefined}),
  useSelectedAccountId: () => viewer.uid || null,
  useResource: (id?: {uid: string}) => ({
    data: id ? {type: id.uid === viewer.uid && !viewer.hasSpace ? 'not-found' : 'document'} : undefined,
    isFetching: false,
  }),
  useAccount: (uid: string) => ({
    data: {metadata: {name: uid}, ...(viewer.privateSpaces.includes(uid) ? {isPrivate: true} : {})},
  }),
  useAccounts: (uids: string[]) => uids.map((uid) => ({data: {metadata: {name: uid}}})),
  useResources: (ids: any[]) =>
    ids.map((id) => ({
      data: {type: 'document', document: {metadata: {name: id.uid}}},
      isLoading: false,
    })),
  useSpacesHomeMetadata: (uids: string[]) => ({
    data: uids.map((uid) => ({name: uid, ...(uid === 'joined' ? {siteUrl: 'https://joined.example.com'} : {})})),
    isLoading: false,
  }),
}))
vi.mock('@shm/shared/models/contacts', () => ({
  useSelectedAccountContacts: () => ({
    data: [
      ...viewer.joined.map((subject) => ({subject, subscribe: {site: true}})),
      {subject: 'person', subscribe: {profile: true}},
    ],
  }),
}))
const leaving = vi.hoisted(() => ({leaveSite: vi.fn<(uid: string) => Promise<void>>(), isPending: false}))
vi.mock('@shm/shared/models/join-site', () => ({
  useLeaveSite: ({siteUid}: {siteUid: string}) => ({
    isPending: leaving.isPending,
    leaveSite: () => leaving.leaveSite(siteUid),
  }),
}))
const copyHmLink = vi.hoisted(() =>
  vi.fn<(input: {id: {uid: string}; gatewayUrl?: string | null}) => Promise<string>>(),
)
vi.mock('../use-copy-hm-link', () => ({useCopyHmLink: () => copyHmLink}))
const toasts = vi.hoisted(() => ({
  success: vi.fn<(message: string) => void>(),
  error: vi.fn<(message: string) => void>(),
}))
vi.mock('../toast', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  toast: toasts,
}))
vi.mock('../hm-icon', () => ({HMIcon: ({size}: {size?: number}) => <span data-icon-size={size} />}))
vi.mock('../site-file-browser', () => ({SiteFileBrowser: () => null}))

// Space rows, without the options button each row carries.
const SPACE_ITEMS = '[role="menuitem"]:not([aria-haspopup])'

let queryClient: QueryClient
let activityOrder: string[]
let activityRequests: number
let unread: Record<string, number>
let createSpace: ReturnType<typeof vi.fn<() => void>>
let pushReference: ReturnType<typeof vi.fn<(id: {uid: string}) => void>>
let container: HTMLDivElement
let root: Root
beforeEach(() => {
  queryClient = new QueryClient({defaultOptions: {queries: {retry: false}}})
  activityOrder = []
  activityRequests = 0
  unread = {}
  viewer.uid = 'own'
  viewer.desktop = false
  viewer.joined = ['joined', 'joined', 'older', 'missing']
  viewer.hasSpace = true
  viewer.privateSpaces = []
  createSpace = vi.fn<() => void>()
  pushReference = vi.fn<(id: {uid: string}) => void>()
  leaving.leaveSite.mockReset().mockResolvedValue(undefined)
  leaving.isPending = false
  copyHmLink.mockReset().mockResolvedValue('')
  toasts.success.mockReset()
  toasts.error.mockReset()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  HTMLElement.prototype.scrollIntoView = () => {}
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  queryClient.clear()
})

function Page({isGateway = true, initialSite = 'current'}: {isGateway?: boolean; initialSite?: string}) {
  const [site, setSite] = useState(initialSite)
  return (
    <QueryClientProvider client={queryClient}>
      <UniversalAppProvider
        isGateway={isGateway}
        origin="https://gateway.test"
        onPushReference={pushReference}
        openRoute={() => {}}
        openUrl={() => {}}
        universalClient={
          {
            // The desktop reads the order through its main process, which keeps it fresh without a timer.
            listAccountActivityOrder: viewer.desktop ? async () => (activityRequests++, activityOrder) : undefined,
            listAccounts: async ({pageToken}: {pageToken: string}) => ({
              ...(pageToken ? {} : (activityRequests++, {})),
              accounts: (pageToken ? activityOrder.slice(1) : activityOrder.slice(0, 1)).map((id) => ({id})),
              nextPageToken: !pageToken && activityOrder.length > 1 ? 'next' : '',
            }),
          } as any
        }
      >
        <CreateSpaceProvider open={createSpace}>
          <SiteSidebar siteId={hmId(site)} unreadNotificationsBySite={unread} onNavigate={(id) => setSite(id.uid)}>
            <main>{site} home</main>
          </SiteSidebar>
        </CreateSpaceProvider>
      </UniversalAppProvider>
    </QueryClientProvider>
  )
}
function openSelector(initialSite?: string) {
  act(() => root.render(<Page initialSite={initialSite} />))
  act(() =>
    container
      .querySelector('[aria-label="Select space"]')!
      .dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowDown', bubbles: true})),
  )
}

describe('site selector', () => {
  it('offers to create a space instead of listing one the account does not have', () => {
    viewer.hasSpace = false
    openSelector()
    const options = Array.from(document.querySelectorAll<HTMLElement>(SPACE_ITEMS))
    expect(options.map((option) => option.textContent)).toEqual(['Create space', 'joined', 'older', 'missing'])
    act(() => options[0]!.click())
    expect(createSpace).toHaveBeenCalledTimes(1)
    expect(container.querySelector('main')?.textContent).toBe('current home')
  })

  it('replaces the missing own space with a call to action', () => {
    viewer.hasSpace = false
    act(() => root.render(<Page initialSite="own" />))
    expect(container.querySelector('main')).toBeNull()
    expect(container.querySelector('[aria-label="Select space"]')?.textContent).toContain('Select a space')
    const button = Array.from(container.querySelectorAll('button')).find((el) => el.textContent === 'Create my space')
    act(() => button!.click())
    expect(createSpace).toHaveBeenCalledTimes(1)
  })

  it.each(['own', ''])('hides site switching on personal domains for viewer %s', (uid) => {
    viewer.uid = uid
    act(() => root.render(<Page isGateway={false} />))
    expect(container.querySelector('[aria-label="Select space"]')).toBeNull()
    expect(container.querySelector('main')?.textContent).toBe('current home')
    expect(container.textContent).toContain('Explore')
  })

  it('keeps site switching available in desktop even without a web gateway', () => {
    viewer.desktop = true
    act(() => root.render(<Page isGateway={false} />))
    expect(container.querySelector('[aria-label="Select space"]')).not.toBeNull()
  })

  it('includes the selected account and joined sites once and navigates to the selected home', () => {
    openSelector()
    const options = Array.from(document.querySelectorAll<HTMLElement>(SPACE_ITEMS))
    expect(options.map((option) => option.textContent)).toEqual(['own', 'joined', 'older', 'missing'])
    act(() => options.find((option) => option.textContent === 'joined')!.click())
    expect(container.querySelector('main')?.textContent).toBe('joined home')
    expect(container.querySelector('[aria-label="Select space"]')?.textContent).toBe('joined')
  })

  it('shows the own space avatar at the same size as joined spaces', () => {
    openSelector()
    const rows = Array.from(document.querySelectorAll<HTMLElement>(SPACE_ITEMS))
    const sizes = rows.map((row) => row.querySelector<HTMLElement>('[data-icon-size]')?.dataset.iconSize)
    expect(rows.length).toBeGreaterThan(0)
    expect(sizes).toEqual(sizes.map(() => '24'))
  })

  it('labels private spaces as Private in the selector and its list', () => {
    viewer.privateSpaces = ['current', 'older']
    openSelector()
    expect(container.querySelector('[aria-label="Select space"]')?.textContent).toBe('currentPrivate')
    const options = Array.from(document.querySelectorAll<HTMLElement>(SPACE_ITEMS))
    expect(options.map((option) => option.textContent)).toEqual(['own', 'joined', 'olderPrivate', 'missing'])
  })

  it('keeps the own space first, sorts joined spaces by latest activity, and keeps missing sites last', async () => {
    activityOrder = ['other-own', 'older', 'own', 'joined']
    openSelector()
    await vi.waitFor(async () => {
      await act(async () => {})
      expect(Array.from(document.querySelectorAll(SPACE_ITEMS)).map((item) => item.textContent)).toEqual([
        'own',
        'older',
        'joined',
        'missing',
      ])
    })
    const groups = Array.from(document.querySelectorAll('[role="group"]'))
    expect(groups.map((group) => group.firstElementChild?.textContent)).toEqual(['My Space', 'Joined Spaces'])
    expect(groups[0]?.querySelectorAll(SPACE_ITEMS)).toHaveLength(1)
    expect(container.querySelector('[aria-label="Select space"]')?.textContent).toBe('current')
    act(() => (document.querySelectorAll(SPACE_ITEMS)[1] as HTMLElement).click())
    expect(container.querySelector('main')?.textContent).toBe('older home')
    expect(container.querySelector('[aria-label="Select space"]')?.textContent).toBe('older')
  })

  describe('activity order freshness', () => {
    const settle = () => act(() => vi.advanceTimersByTimeAsync(100))
    const menuItems = () => Array.from(document.querySelectorAll(SPACE_ITEMS)).map((item) => item.textContent)
    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('never asks on a timer on the desktop, and reorders as soon as the order is invalidated', async () => {
      viewer.desktop = true
      activityOrder = ['joined', 'older']
      openSelector()
      await settle()
      expect(menuItems()).toEqual(['own', 'joined', 'older', 'missing'])
      expect(activityRequests).toBe(1)

      await act(() => vi.advanceTimersByTimeAsync(10 * 60_000))
      expect(activityRequests).toBe(1)

      // What the desktop main process broadcasts when a document change, comment or profile arrives. A window in
      // the background is kept current too.
      const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
      act(() => void window.dispatchEvent(new Event('blur')))
      activityOrder = ['older', 'joined']
      await act(() => queryClient.invalidateQueries({queryKey: [queryKeys.LIST_ACCOUNTS]}))
      await settle()
      hasFocus.mockRestore()
      expect(menuItems()).toEqual(['own', 'older', 'joined', 'missing'])
      expect(activityRequests).toBe(2)
    })

    it('reads the order once more when a window is shown again after a long time', async () => {
      viewer.desktop = true
      act(() => root.render(<Page />))
      await settle()
      await act(() => vi.advanceTimersByTimeAsync(10 * 60_000))
      expect(activityRequests).toBe(1)
      act(() => root.unmount())
      root = createRoot(container)
      act(() => root.render(<Page />))
      await settle()
      expect(activityRequests).toBe(2)
    })

    it('still polls on the web, which has no signal for the order', async () => {
      act(() => root.render(<Page />))
      await settle()
      expect(activityRequests).toBe(1)
      await act(() => vi.advanceTimersByTimeAsync(15_000))
      expect(activityRequests).toBe(2)
    })
  })

  it('updates membership when switching accounts and leaving sites', () => {
    openSelector()
    viewer.uid = 'other-own'
    viewer.joined = ['current']
    act(() => root.render(<Page />))
    const options = Array.from(document.querySelectorAll<HTMLElement>(SPACE_ITEMS))
    expect(options.map((option) => option.textContent)).toEqual(['other-own', 'current'])
    expect(options[1]?.getAttribute('aria-current')).toBe('true')
    viewer.joined = []
    act(() => root.render(<Page />))
    expect(Array.from(document.querySelectorAll(SPACE_ITEMS)).map((item) => item.textContent)).toEqual(['other-own'])
    expect(container.querySelector('[aria-label="Select space"]')?.textContent).toBe('current')
  })

  it('shows the own site only once when it is also joined', () => {
    viewer.joined = ['own', 'own']
    openSelector()
    const options = Array.from(document.querySelectorAll<HTMLElement>(SPACE_ITEMS))
    expect(options.map((option) => option.textContent)).toEqual(['own'])
    act(() => options[0]!.click())
    expect(container.querySelector('main')?.textContent).toBe('own home')
  })

  it('clears a site notification indicator when its unread count is cleared', () => {
    unread = {joined: 2}
    openSelector()
    expect(document.querySelector('[role="menu"]')?.textContent).toContain('2 unread notifications')
    unread = {}
    act(() => root.render(<Page />))
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain('unread notifications')
  })

  it('shows no sites when signed out, even with cached contacts', () => {
    viewer.uid = ''
    unread = {current: 3}
    openSelector()
    expect(Array.from(document.querySelectorAll(SPACE_ITEMS)).map((option) => option.textContent)).toEqual([])
  })
})

describe('space options', () => {
  function openOptions(name: string) {
    act(() => (document.querySelector(`[aria-label="${name} options"]`) as HTMLElement).click())
    return Array.from(
      document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-content"] [role="menuitem"]'),
    )
  }
  const dialog = () => document.querySelector('[role="alertdialog"]')
  const dialogButton = (label: string) =>
    Array.from(dialog()!.querySelectorAll('button')).find((button) => button.textContent === label)!

  it('offers leaving for joined spaces but not for the own space', () => {
    openSelector()
    expect(openOptions('own').map((item) => item.textContent)).toEqual(['Copy link'])
    act(() => root.unmount())
    root = createRoot(container)
    openSelector()
    expect(openOptions('joined').map((item) => item.textContent)).toEqual(['Copy link', 'Leave space…'])
  })

  it('moves between spaces with ↑ and ↓ past the options buttons, and opens a space’s options with →', () => {
    openSelector()
    const row = (name: string) =>
      Array.from(document.querySelectorAll<HTMLElement>(SPACE_ITEMS)).find((item) => item.textContent === name)!
    const press = (key: string) =>
      act(() => {
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', {key, bubbles: true}))
      })
    act(() => row('own').focus())
    press('ArrowDown')
    expect(document.activeElement).toBe(row('joined'))
    press('ArrowDown')
    expect(document.activeElement).toBe(row('older'))
    press('ArrowUp')
    expect(document.activeElement).toBe(row('joined'))
    press('End')
    expect(document.activeElement).toBe(row('missing'))

    act(() => row('joined').focus())
    press('ArrowRight')
    const options = document.querySelector('[data-slot="dropdown-menu-sub-content"]')
    expect(options?.contains(document.activeElement)).toBe(true)
    press('ArrowLeft')
    expect(document.querySelector('[data-slot="dropdown-menu-sub-content"]')).toBeNull()
    expect(document.activeElement).toBe(row('joined'))
  })

  it('copies the link of a space with its own web address from that address', async () => {
    openSelector()
    const copyLink = openOptions('joined')[0]!
    await act(async () => copyLink.click())
    expect(copyHmLink).toHaveBeenCalledWith({
      id: expect.objectContaining({uid: 'joined', hostname: 'https://joined.example.com'}),
      gatewayUrl: 'https://gateway.test',
    })
  })

  it('copies the link of a space without its own address from the gateway, and shares the space with it', async () => {
    openSelector()
    const copyLink = openOptions('older')[0]!
    await act(async () => copyLink.click())
    expect(copyHmLink).toHaveBeenCalledWith({
      id: expect.objectContaining({uid: 'older', hostname: null}),
      gatewayUrl: 'https://gateway.test',
    })
    expect(pushReference).toHaveBeenCalledWith(expect.objectContaining({uid: 'older'}))
    expect(container.querySelector('main')?.textContent).toBe('current home')
  })

  it('leaves the space being viewed after confirming, and stays on it', async () => {
    openSelector('joined')
    const leave = openOptions('joined')[1]!
    act(() => leave.click())
    expect(dialog()?.textContent).toContain('Leave joined?')
    expect(leaving.leaveSite).not.toHaveBeenCalled()
    await act(async () => dialogButton('Leave space').click())
    expect(leaving.leaveSite).toHaveBeenCalledWith('joined')
    expect(toasts.success).toHaveBeenCalledWith('You left joined')
    expect(dialog()).toBeNull()
    expect(container.querySelector('main')?.textContent).toBe('joined home')
  })

  it('does not leave when the dialog is cancelled', () => {
    openSelector()
    const leave = openOptions('joined')[1]!
    act(() => leave.click())
    act(() => dialogButton('Cancel').click())
    expect(dialog()).toBeNull()
    expect(leaving.leaveSite).not.toHaveBeenCalled()
  })

  it('keeps the dialog open and reports the error when leaving fails', async () => {
    leaving.leaveSite.mockRejectedValue(new Error('No signing key available for this contact'))
    openSelector()
    const leave = openOptions('joined')[1]!
    act(() => leave.click())
    await act(async () => dialogButton('Leave space').click())
    expect(toasts.error).toHaveBeenCalledWith('No signing key available for this contact')
    expect(toasts.success).not.toHaveBeenCalled()
    expect(dialog()).not.toBeNull()
  })
})
