// @vitest-environment jsdom
import type {HMDocumentInfo, HMResourceTombstone} from '@seed-hypermedia/client/hm-types'
import {hmId} from '@shm/shared'
import {DocumentActionsProvider, type DocumentActionsContextValue} from '@shm/shared/document-actions-context'
import {latestId} from '@shm/shared/utils/entity-id-url'
import {pinItemsFromStored, pinKeyFromUrl, type PinItem} from '@shm/shared/models/pins'
import {UniversalAppContext} from '@shm/shared/routing'
import {PendingDocumentHighlightContext} from '@shm/shared/pending-document-highlight'
import {useContext, type ReactNode} from 'react'
import {act} from 'react-dom/test-utils'
import {createRoot, type Root} from 'react-dom/client'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {SiteFileBrowser} from '../site-file-browser'
import {TooltipProvider} from '../tooltip'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

const useDirectoryMock = vi.hoisted(() => vi.fn())
const useDraftsMock = vi.hoisted(() => vi.fn())
const useNavigationDocumentInfosMock = vi.hoisted(() => vi.fn())
const useResourcesMock = vi.hoisted(() => vi.fn(() => []))
const useAccountsMock = vi.hoisted(() => vi.fn(() => []))
const useNavRouteOrNullMock = vi.hoisted(() => vi.fn(() => null))
const dndState = vi.hoisted(() => ({draggables: [] as any[], dropTargets: [] as any[]}))
/** Domain-based IDs and the account IDs they resolve to. */
const domains = vi.hoisted(() => new Map<string, ReturnType<typeof hmId>>())
vi.mock('@atlaskit/pragmatic-drag-and-drop/element/adapter', () => ({
  draggable: vi.fn((config: any) => {
    dndState.draggables.push(config)
    return () => dndState.draggables.splice(dndState.draggables.indexOf(config), 1)
  }),
  dropTargetForElements: vi.fn((config: any) => {
    dndState.dropTargets.push(config)
    return () => dndState.dropTargets.splice(dndState.dropTargets.indexOf(config), 1)
  }),
}))

vi.mock('@shm/shared/models/entity', () => ({
  useDirectory: useDirectoryMock,
  useNavigationDocumentInfos: useNavigationDocumentInfosMock,
  useResources: useResourcesMock,
  useAccounts: useAccountsMock,
}))
vi.mock('@shm/shared/draft-breadcrumb-context', async () => ({
  ...(await vi.importActual<typeof import('@shm/shared/draft-breadcrumb-context')>(
    '@shm/shared/draft-breadcrumb-context',
  )),
  useDraftsForAccountSafe: useDraftsMock,
}))
vi.mock('@shm/shared/utils/navigation', async () => ({
  ...(await vi.importActual<typeof import('@shm/shared/utils/navigation')>('@shm/shared/utils/navigation')),
  useNavRouteOrNull: useNavRouteOrNullMock,
}))

if (typeof PointerEvent === 'undefined') vi.stubGlobal('PointerEvent', MouseEvent)
let container: HTMLDivElement
let root: Root
/** Indexed document info by ID. An ID without an entry fails to load, as an unknown document does. */
let infos: Map<string, HMDocumentInfo | HMResourceTombstone>
let directory: HMDocumentInfo[]
const openRoute = vi.fn()
function Routing({children}: {children: ReactNode}) {
  const context = useContext(UniversalAppContext)
  return (
    <UniversalAppContext.Provider value={{...context, originHomeId: hmId('site'), openRoute}}>
      {children}
    </UniversalAppContext.Provider>
  )
}
const refetchInfo = vi.fn()

/** Indexes a document's info, with the navigation Cards the backend derives, and returns it. */
function makeDoc(
  path: string[],
  name: string,
  visibility: 'DEFAULT' | 'PRIVATE' = 'DEFAULT',
  {space = 'site', navigationCards = []}: {space?: string; navigationCards?: string[]} = {},
) {
  const id = hmId(space, {path})
  const info = {type: 'document', id, path, metadata: {name}, visibility, navigationCards} as unknown as HMDocumentInfo
  infos.set(id.id, info)
  return info
}

/** Indexes a redirect from one address to another, as a moved or republished document leaves behind. */
function redirect(from: string, to: string, republish = false) {
  const id = hmId('site', {path: from.split('/').slice(3)})
  infos.set(id.id, {
    type: 'document',
    id,
    path: id.path,
    metadata: {},
    visibility: 'DEFAULT',
    redirectInfo: {type: 'redirect', target: to, republish},
  } as unknown as HMDocumentInfo)
}

/** Indexes a tombstone at a path, as a deleted document leaves behind. */
function tombstone(from: string) {
  const id = hmId('site', {path: from.split('/').slice(3)})
  infos.set(id.id, {type: 'tombstone', id} as HMResourceTombstone)
}

/** Sets the published documents title search can find, and the local drafts. */
function setDirectory({directory: docs, drafts}: {directory: HMDocumentInfo[]; drafts: unknown[]}) {
  directory = docs
  useDraftsMock.mockReturnValue({data: drafts, isLoading: false})
}

/** The space-wide listing used only by title search. */
function listDirectory(id: ReturnType<typeof hmId> | null) {
  return {data: id ? directory.filter((doc) => doc.id.uid === id.uid) : undefined, isInitialLoading: false}
}

/** Sets the navigation Cards the backend derived for a document. */
function setCards(parent: string, links: string[]) {
  const info = infos.get(parent)
  if (!info || info.type !== 'document') throw new Error(`Missing fixture ${parent}`)
  infos.set(parent, {...info, navigationCards: links})
}

function render(
  activeDocumentId: ReturnType<typeof hmId> | null = null,
  pendingId: ReturnType<typeof hmId> | null = null,
) {
  act(() =>
    root.render(
      <TooltipProvider>
        <Routing>
          <PendingDocumentHighlightContext.Provider value={pendingId}>
            <SiteFileBrowser siteId={hmId('site')} activeDocumentId={activeDocumentId} />
          </PendingDocumentHighlightContext.Provider>
        </Routing>
      </TooltipProvider>,
    ),
  )
}

function click(label: string) {
  const button = Array.from(container.querySelectorAll<HTMLElement>('button, a')).find((b) => b.textContent === label)
  if (!button) throw new Error(`Missing button ${label}`)
  act(() => button.click())
}

beforeEach(() => {
  domains.clear()
  infos = new Map()
  makeDoc([], 'Home')
  makeDoc(['guides'], 'Guides')
  setDirectory({directory: [], drafts: []})
  useDirectoryMock.mockImplementation(listDirectory)
  useNavigationDocumentInfosMock.mockImplementation(
    (frontiers: ReturnType<typeof hmId>[][]) =>
      new Map(
        frontiers.flat().map((target) => {
          const id = target.uid.includes('.') ? domains.get(target.id) : target
          return [
            target.id,
            {id: id ? latestId(id) : null, info: id ? infos.get(id.id) ?? null : null, retry: refetchInfo},
          ]
        }),
      ),
  )
  ;(useResourcesMock as any).mockImplementation((ids: unknown[]) => ids.map(() => ({data: null, isLoading: false})))
  ;(useAccountsMock as any).mockImplementation((ids: unknown[]) =>
    ids.map((id) => ({data: id ? {metadata: {name: `Author ${id}`}} : null, isLoading: false})),
  )
  dndState.draggables = []
  dndState.dropTargets = []
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.clearAllMocks()
})

describe('SiteFileBrowser', () => {
  it('builds navigation from indexed Cards', () => {
    makeDoc([], 'Home', 'DEFAULT', {navigationCards: ['hm://site/zebra', 'hm://site/alpha']})
    makeDoc(['zebra'], 'Zebra', 'DEFAULT', {navigationCards: ['hm://site/zebra/child']})
    makeDoc(['alpha'], 'Alpha')
    makeDoc(['zebra', 'child'], 'Child')
    render(hmId('site', {path: ['zebra', 'child']}))
    const links = Array.from(container.querySelectorAll('[role="treeitem"] > div > a'))
    expect(links.map((link) => link.textContent)).toEqual(['Zebra', 'Child', 'Alpha'])
  })

  it('highlights the pending nested document without changing the committed route or remounting the branch', () => {
    makeDoc(['product'], 'Product', 'DEFAULT', {navigationCards: ['hm://site/product/stories']})
    makeDoc(['product', 'stories'], 'Stories')
    setCards('hm://site', ['hm://site/product'])
    const home = hmId('site')
    const stories = hmId('site', {path: ['product', 'stories']})
    render(home)
    act(() => container.querySelector<HTMLElement>('[aria-label="Expand Product"]')!.click())
    const branch = container.querySelector('[role="treeitem"] [role="group"]')
    expect(container.querySelector('a[aria-current="page"]')?.textContent).toBe('Home')
    render(home, stories)
    expect(container.querySelector('[role="treeitem"] [role="group"]')).toBe(branch)
    expect(container.querySelector('a[aria-current="page"]')?.textContent).toBe('Stories')
    expect(openRoute).not.toHaveBeenCalled()
    render(stories)
    expect(container.querySelector('[role="treeitem"] [role="group"]')).toBe(branch)
    expect(container.querySelector('a[aria-current="page"]')?.textContent).toBe('Stories')
  })

  it('resolves a domain-based Card target before loading it', () => {
    setCards('hm://site', ['hm://example.com/guides', 'hm://unknown.example/page'])
    domains.set('hm://example.com/guides', hmId('site', {path: ['guides']}))
    render()
    expect(container.textContent).toContain('Guides')
    expect(container.textContent).toContain('Could not resolve hm://unknown.example/page.')
  })

  it('uses Card order instead of path order and does not include unembedded pages', () => {
    const alpha = makeDoc(['alpha'], 'Alpha')
    const zebra = makeDoc(['elsewhere', 'zebra'], 'Zebra')
    const hidden = makeDoc(['hidden'], 'Hidden')
    setDirectory({directory: [alpha, hidden, zebra], drafts: []})
    setCards('hm://site', [zebra.id.id, alpha.id.id])
    render()
    const links = Array.from(container.querySelectorAll('[role="treeitem"] > div > a'))
    expect(links.map((link) => link.textContent)).toEqual(['Zebra', 'Alpha'])
    expect(container.textContent).not.toContain('Hidden')
  })

  it('reads and navigates latest versions even when the active page names a version', () => {
    makeDoc(['page'], 'Latest title')
    setCards('hm://site', ['hm://site/page'])
    render(hmId('site', {path: ['page'], version: 'old'}))
    expect(
      useNavigationDocumentInfosMock.mock.calls
        .flatMap(([frontiers]) => frontiers.flat())
        .every((id) => !id.version && !id.blockRef),
    ).toBe(true)
    expect(container.querySelector('[aria-current="page"]')?.textContent).toContain('Latest title')
    click('Latest title')
    expect(openRoute).toHaveBeenCalledWith({key: 'document', id: latestId(hmId('site', {path: ['page']}))}, undefined)
  })

  it('does not overlay unpublished edits on published navigation', () => {
    const guide = makeDoc(['guides'], 'Published guide')
    setDirectory({
      directory: [guide],
      drafts: [{id: 'edit', editId: guide.id, metadata: {name: 'Draft title'}}],
    })
    setCards('hm://site', [guide.id.id])
    render()
    expect(container.textContent).toContain('Published guide')
    expect(container.textContent).not.toContain('Draft title')
  })

  it('updates navigation when the latest published parent changes', () => {
    makeDoc(['new'], 'New page')
    setCards('hm://site', ['hm://site/guides'])
    render()
    expect(container.textContent).toContain('Guides')
    setCards('hm://site', ['hm://site/new'])
    render()
    expect(container.textContent).toContain('New page')
    expect(container.textContent).not.toContain('Guides')
  })

  it('follows cross-path Cards lazily and stops cycles', () => {
    makeDoc(['group'], 'Group')
    makeDoc(['elsewhere', 'child'], 'Child')
    makeDoc(['deep'], 'Deep page')
    setCards('hm://site', ['hm://site/group'])
    setCards('hm://site/group', ['hm://site', 'hm://site/elsewhere/child'])
    setCards('hm://site/elsewhere/child', ['hm://site/group', 'hm://site/deep'])
    render()
    expect(
      useNavigationDocumentInfosMock.mock.calls
        .flatMap(([frontiers]) => frontiers.flat())
        .some((id) => id.id === 'hm://site/elsewhere/child'),
    ).toBe(false)
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Expand Group"]')!.click())
    expect(container.textContent).toContain('Child')
    expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(2)
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Expand Child"]')!.click())
    expect(container.textContent).toContain('Deep page')
    expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(3)
  })

  it('opens the target of a moved Card and shows its Cards', () => {
    const moved = makeDoc(['new', 'page'], 'Moved page', 'DEFAULT', {navigationCards: ['hm://site/guides']})
    redirect('hm://site/old/page', moved.id.id)
    setCards('hm://site', ['hm://site/old/page'])
    render(hmId('site', {path: ['old', 'page']}))
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('Moved page')
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Expand Moved page"]')!.click())
    expect(container.textContent).toContain('Guides')
    click('Moved page')
    expect(openRoute).toHaveBeenCalledWith({key: 'document', id: latestId(moved.id)}, undefined)
  })

  it('keeps a republished Card on its own address while showing the target', () => {
    const target = makeDoc(['target'], 'Target page', 'DEFAULT', {navigationCards: ['hm://site/guides']})
    redirect('hm://site/republished', target.id.id, true)
    setCards('hm://site', ['hm://site/republished'])
    render()
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Expand Target page"]')!.click())
    expect(container.textContent).toContain('Guides')
    click('Target page')
    expect(openRoute).toHaveBeenCalledWith(
      {key: 'document', id: latestId(hmId('site', {path: ['republished']}))},
      undefined,
    )
  })

  it('follows redirect chains and gives up on cycles', () => {
    makeDoc(['final'], 'Final page')
    redirect('hm://site/first', 'hm://site/second')
    redirect('hm://site/second', 'hm://site/final')
    redirect('hm://site/loop-a', 'hm://site/loop-b')
    redirect('hm://site/loop-b', 'hm://site/loop-a')
    setCards('hm://site', ['hm://site/first', 'hm://site/loop-a'])
    render()
    expect(container.textContent).toContain('Final page')
    expect(container.textContent).toContain('Could not load page.')
  })

  it('stops a moved address that resolves back to an ancestor', () => {
    redirect('hm://site/old-home', 'hm://site')
    setCards('hm://site', ['hm://site/old-home'])
    render()
    expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(0)
  })

  it('follows Cards into another space', () => {
    const step = makeDoc(['guide', 'step'], 'Other step', 'DEFAULT', {space: 'other'})
    const guide = makeDoc(['guide'], 'Other guide', 'DEFAULT', {space: 'other', navigationCards: [step.id.id]})
    setCards('hm://site', [guide.id.id])
    render()
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Expand Other guide"]')!.click())
    click('Other step')
    expect(openRoute).toHaveBeenCalledWith({key: 'document', id: latestId(step.id)}, undefined)
  })

  it('marks a row whose document lives outside the document that links it', () => {
    const marker = (title: string) =>
      Array.from(container.querySelectorAll<HTMLElement>('[role="treeitem"] a'))
        .find((row) => row.querySelector('.truncate')?.textContent === title)
        ?.querySelector('[data-testid="navigation-link-marker"]')
        ?.getAttribute('aria-label')
    makeDoc(['guides', 'intro'], 'Intro')
    makeDoc(['tools', 'convert'], 'Convert')
    makeDoc(['deep', 'page'], 'Deep page')
    const theirs = makeDoc(['tools', 'datalab'], 'Datalab', 'DEFAULT', {space: 'other'})
    const otherHome = makeDoc([], 'Other space', 'DEFAULT', {space: 'other'})
    // A tool that moved from this space into another one.
    redirect('hm://site/moved', theirs.id.id)
    setCards('hm://site', ['hm://site/guides', 'hm://site/deep/page', 'hm://site/moved', otherHome.id.id])
    setCards('hm://site/guides', ['hm://site/guides/intro', 'hm://site/tools/convert'])
    render()
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Expand Guides"]')!.click())

    // Everything in the space lives under its home, at any depth, and a child lives under its parent.
    expect(marker('Guides')).toBeUndefined()
    expect(marker('Deep page')).toBeUndefined()
    expect(marker('Intro')).toBeUndefined()
    // A document from elsewhere in the space, shown under a document that only links it.
    expect(marker('Convert')).toBe('This is a link. The document lives at /tools/convert.')
    // A document that lives in another space, also when the Card names the address it moved from.
    expect(marker('Datalab')).toBe('This is a link. The document lives in another space, at /tools/datalab.')
    expect(marker('Other space')).toBe('This is a link to another space.')
  })

  it('shows retry for a Card target without document info', () => {
    setCards('hm://site', ['hm://site/guides', 'hm://other/guide'])
    render()
    expect(container.textContent).toContain('Guides')
    expect(container.textContent).toContain('Could not load page.')
  })

  it('hides a Card whose target was deleted', () => {
    makeDoc(['live'], 'Live page')
    tombstone('hm://site/deleted')
    setCards('hm://site', ['hm://site/deleted', 'hm://site/live'])
    render()
    expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(1)
    expect(container.querySelector('[role="treeitem"]')?.textContent).toBe('Live page')
    expect(container.textContent).not.toContain('deleted')
    expect(container.textContent).not.toContain('Could not load page.')
  })

  it('hides a moved Card whose new address was deleted', () => {
    makeDoc(['live'], 'Live page')
    // The Card points at the old path; the move redirects to a path that is a tombstone.
    redirect('hm://site/old', 'hm://site/new')
    tombstone('hm://site/new')
    setCards('hm://site', ['hm://site/old', 'hm://site/live'])
    render()
    expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(1)
    expect(container.querySelector('[role="treeitem"]')?.textContent).toBe('Live page')
    expect(container.textContent).not.toContain('old')
    expect(container.textContent).not.toContain('Could not load page.')
  })

  it('opens the Drafts section when the active document is an unpublished draft', () => {
    const draftId = hmId('site', {path: ['unlinked', '-draft-1']})
    setDirectory({
      directory: [],
      drafts: [
        {id: 'draft-1', locationId: hmId('site', {path: ['unlinked']}), editId: draftId, metadata: {name: 'New draft'}},
      ],
    })
    render(draftId)
    expect(container.querySelector('[aria-label="Unpublished drafts"]')?.textContent).toContain('New draft')
  })

  it('keeps unlinked unpublished drafts accessible without creating path-tree entries', () => {
    setDirectory({
      directory: [],
      drafts: [
        {
          id: 'draft-1',
          locationId: hmId('site', {path: ['unlinked']}),
          editId: hmId('site', {path: ['unlinked', '-draft-1']}),
          metadata: {name: 'New draft'},
        },
        {id: 'draft-2', locationId: hmId('site'), metadata: {}},
      ],
    })
    render()
    expect(container.querySelector('[aria-label="Unpublished drafts"]')).toBeNull()
    click('Drafts')
    expect(container.querySelector('[aria-label="Unpublished drafts"]')?.textContent).toContain('New draft')
    expect(container.textContent).toContain('Untitled Document')
    expect(container.textContent).not.toContain('-draft-2')
    click('New draft')
    expect(openRoute).toHaveBeenCalledWith(
      {key: 'document', id: hmId('site', {path: ['unlinked', '-draft-1']})},
      undefined,
    )
  })

  it('shows retry when navigation cannot be loaded', () => {
    infos.delete('hm://site')
    render()
    expect(container.textContent).toContain('Could not load navigation')
    expect(container.querySelector('[role="treeitem"]')).toBeNull()
    click('Retry')
    expect(refetchInfo).toHaveBeenCalledOnce()
  })

  it('tells where categories will appear while Home has never been published', () => {
    infos.delete('hm://site')
    setDirectory({directory: [], drafts: [{id: 'home-draft', editId: hmId('site'), metadata: {name: 'My space'}}]})
    render()
    expect(container.textContent).toContain('Categories you create on Home will appear here.')
    expect(container.textContent).not.toContain('Could not load navigation')
    expect(container.textContent).not.toContain('No pages in navigation')
  })

  it('drops the categories hint once Home is published', () => {
    setDirectory({directory: [], drafts: [{id: 'home-draft', editId: hmId('site'), metadata: {name: 'My space'}}]})
    render()
    expect(container.textContent).toContain('No pages in navigation')
    expect(container.textContent).not.toContain('Categories you create on Home')
  })

  it('shows loading rather than an empty sidebar while the root is loading', () => {
    useNavigationDocumentInfosMock.mockReturnValue(new Map())
    render()
    expect(container.querySelector('[aria-label="Loading navigation"]')).not.toBeNull()
    expect(container.textContent).not.toContain('No pages in navigation')
  })

  it('marks Home active only when the home document is selected', () => {
    render()
    expect(container.querySelector('[aria-current="page"]')).toBeNull()
    render(hmId('site'))
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('Home')
  })

  it('preserves document kinds and private indicators', () => {
    const collection = makeDoc(['collection'], 'Collection')
    collection.isCollection = true
    const agent = makeDoc(['helper'], 'Helper')
    agent.metadata.type = 'hm://hyper.media/agent'
    const privatePage = makeDoc(['private'], 'Private', 'PRIVATE')
    setDirectory({
      directory: [collection, agent, privatePage],
      drafts: [],
    })
    setCards('hm://site', [collection.id.id, agent.id.id, privatePage.id.id])
    render()
    expect(container.querySelector('[aria-label="Collection"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Agent"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Private document"]')).not.toBeNull()
  })

  it('expands a row whose Card target is the active page', () => {
    makeDoc(['group'], 'Group')
    const child = makeDoc(['elsewhere', 'child'], 'Child')
    setCards('hm://site', ['hm://site/group'])
    setCards('hm://site/group', [child.id.id])
    render(child.id)
    expect(container.querySelector('[aria-label="Collapse Group"]')).not.toBeNull()
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('Child')
  })

  it('reads the space listing only while searching', () => {
    setCards('hm://site', ['hm://site/guides'])
    act(() => root.render(<SiteFileBrowser siteId={hmId('site')} activeDocumentId={null} searchVisible />))
    // The All documents count always fetches with siteId; the search query uses null until typing.
    expect(useDirectoryMock.mock.calls.some(([id]) => id !== null)).toBe(true)
    const input = container.querySelector('input')!
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setValue?.call(input, 'guides')
      input.dispatchEvent(new Event('input', {bubbles: true}))
    })
    expect(useDirectoryMock).toHaveBeenLastCalledWith(hmId('site'), {mode: 'AllDescendants'})
  })

  it('shows title matches as a flat list and navigates', () => {
    const install = makeDoc(['guides', 'install'], 'Install Seed')
    install.id = hmId('site', {path: ['guides', 'install'], version: 'listed-version', latest: false})
    const onPrefetch = vi.fn()
    setDirectory({
      directory: [makeDoc(['guides'], 'Guides'), install],
      drafts: [],
    })

    act(() => {
      root.render(
        <Routing>
          <SiteFileBrowser siteId={hmId('site')} activeDocumentId={null} onPrefetch={onPrefetch} searchVisible />
        </Routing>,
      )
    })
    const input = container.querySelector('input')!
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setValue?.call(input, 'INSTALL')
      input.dispatchEvent(new Event('input', {bubbles: true}))
    })

    expect(container.textContent).not.toContain('Guides')
    const result = Array.from(container.querySelectorAll('a')).find(
      (link) => link.textContent?.includes('Install Seed'),
    )!
    act(() => result.dispatchEvent(new MouseEvent('pointerover', {bubbles: true})))
    act(() => result.focus())
    expect(onPrefetch).toHaveBeenNthCalledWith(1, latestId(install.id))
    expect(onPrefetch).toHaveBeenNthCalledWith(2, latestId(install.id))
    act(() => result.click())
    expect(openRoute).toHaveBeenCalledWith({key: 'document', id: latestId(install.id)}, undefined)
  })

  it('hides search by default and focuses it when revealed', () => {
    setDirectory({directory: [], drafts: []})
    const props = {siteId: hmId('site'), activeDocumentId: null}

    act(() => root.render(<SiteFileBrowser {...props} />))
    expect(container.querySelector('[aria-label="Filter documents"]')).toBeNull()

    act(() => root.render(<SiteFileBrowser {...props} searchVisible />))
    expect(container.querySelector('[aria-label="Filter documents"]')).toBe(document.activeElement)
  })

  it('clears and closes document filtering from the input', () => {
    setDirectory({
      directory: [makeDoc(['guides'], 'Guides')],
      drafts: [],
    })
    setCards('hm://site', ['hm://site/guides'])
    const onSearchVisibleChange = vi.fn()
    act(() =>
      root.render(
        <SiteFileBrowser
          siteId={hmId('site')}
          activeDocumentId={null}
          searchVisible
          onSearchVisibleChange={onSearchVisibleChange}
        />,
      ),
    )

    const input = container.querySelector<HTMLInputElement>('[aria-label="Filter documents"]')!
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setValue?.call(input, 'missing')
      input.dispatchEvent(new Event('input', {bubbles: true}))
    })
    expect(container.textContent).toContain('No documents found')

    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Close document search"]')?.click())

    expect(onSearchVisibleChange).toHaveBeenCalledWith(false)
    expect(container.textContent).toContain('Guides')
  })

  it('closes document filtering with Escape while the input is focused', () => {
    setDirectory({directory: [], drafts: []})
    const onSearchVisibleChange = vi.fn()
    act(() =>
      root.render(
        <SiteFileBrowser
          siteId={hmId('site')}
          activeDocumentId={null}
          searchVisible
          onSearchVisibleChange={onSearchVisibleChange}
        />,
      ),
    )

    const input = container.querySelector<HTMLInputElement>('[aria-label="Filter documents"]')!
    const escapeEvent = new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true})
    act(() => input.dispatchEvent(escapeEvent))

    expect(onSearchVisibleChange).toHaveBeenCalledWith(false)
    expect(escapeEvent.defaultPrevented).toBe(true)
  })

  it('keeps Home above filtered documents and navigates to the site root', () => {
    setDirectory({
      directory: [makeDoc(['guides'], 'Guides')],
      drafts: [],
    })
    act(() =>
      root.render(
        <Routing>
          <SiteFileBrowser siteId={hmId('site')} activeDocumentId={hmId('site', {path: ['guides']})} searchVisible />
        </Routing>,
      ),
    )

    const input = container.querySelector<HTMLInputElement>('[aria-label="Filter documents"]')!
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setValue?.call(input, 'missing')
      input.dispatchEvent(new Event('input', {bubbles: true}))
    })
    const home = Array.from(container.querySelectorAll('a')).find((link) => link.textContent === 'Home')!
    expect(home).toBeTruthy()
    act(() => home.click())
    expect(openRoute).toHaveBeenCalledWith({key: 'document', id: latestId(hmId('site'))}, undefined)
  })

  it('shows root creation actions only when a creation menu is provided', () => {
    setDirectory({directory: [], drafts: []})
    const createDocument = vi.fn()
    const props = {siteId: hmId('site'), activeDocumentId: null}

    act(() => root.render(<SiteFileBrowser {...props} />))
    expect(container.querySelector('[aria-label="Create root document"]')).toBeNull()

    act(() =>
      root.render(
        <SiteFileBrowser
          {...props}
          createMenuItem={{
            key: 'new',
            label: 'New',
            icon: null,
            children: [
              {key: 'new-document', label: 'Document', icon: null, onClick: createDocument},
              {key: 'new-document-collection', label: 'Collection', icon: null, onClick: vi.fn()},
              {key: 'new-private-document', label: 'Private', icon: null, onClick: vi.fn()},
            ],
          }}
        />,
      ),
    )
    expect(container.querySelector('[aria-label="Create root document"]')).toBeTruthy()
  })

  it('offers Agent and Tool from the root creation menu when the New menu has them', () => {
    setDirectory({directory: [], drafts: []})
    const createAgent = vi.fn()
    const createTool = vi.fn()
    act(() =>
      root.render(
        <SiteFileBrowser
          siteId={hmId('site')}
          activeDocumentId={null}
          createMenuItem={{
            key: 'new',
            label: 'New',
            icon: null,
            children: [
              {key: 'new-document', label: 'Document', icon: null, onClick: vi.fn()},
              {key: 'new-agent', label: 'Agent', icon: null, onClick: createAgent},
              // A tool can be made anywhere a document can, so the root of a space offers one too.
              {key: 'new-standalone-tool', label: 'Tool', icon: null, onClick: createTool},
              {key: 'import', label: 'Import', icon: null, onClick: vi.fn()},
            ],
          }}
        />,
      ),
    )
    const trigger = container.querySelector('[aria-label="Create root document"]') as HTMLElement
    act(() => {
      trigger.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, cancelable: true, button: 0}))
    })
    const items = Array.from(document.querySelectorAll('[role="menuitem"]')).map((item) => item.textContent?.trim())
    expect(items).toEqual(['Document', 'Agent', 'Tool'])
    act(() => (document.querySelectorAll('[role="menuitem"]')[1] as HTMLElement).click())
    expect(createAgent).toHaveBeenCalledTimes(1)
    expect(createTool).not.toHaveBeenCalled()
  })

  it('renders the All documents entry with a count', () => {
    setDirectory({directory: [makeDoc(['a'], 'A'), makeDoc(['b'], 'B')], drafts: []})
    render()
    const entry = Array.from(container.querySelectorAll('a')).find((a) => a.textContent?.includes('Library'))
    expect(entry).toBeTruthy()
    expect(entry?.getAttribute('href')).toContain(':all-documents')
    expect(entry?.textContent).toContain('2')
  })

  it('sidebar count excludes the home doc and drafts of published docs', () => {
    // Home doc (empty path) + two published docs + a draft editing an already-published doc + a new draft
    setDirectory({
      directory: [makeDoc([], 'Home'), makeDoc(['a'], 'A'), makeDoc(['b'], 'B')],
      drafts: [
        {
          id: 'draft-edit',
          locationId: hmId('site', {path: ['a']}),
          editId: hmId('site', {path: ['a']}),
          metadata: {name: 'A (edited)'},
        },
        {
          id: 'draft-new',
          locationId: hmId('site', {path: []}),
          editId: hmId('site', {path: ['-draft-new']}),
          metadata: {name: 'New draft'},
        },
      ],
    })
    render()
    const entry = Array.from(container.querySelectorAll('a')).find((a) => a.textContent?.includes('Library'))
    // Count = 2 published (A, B) + 1 new draft (draft-new) = 3
    // Home excluded; draft-edit (editing published A) excluded because it's not a placeholder path
    expect(entry?.textContent).toContain('3')
  })

  it('highlights All documents and not Home when on the all-documents route', () => {
    useNavRouteOrNullMock.mockReturnValue({key: 'all-documents', id: hmId('site')} as never)
    render()
    const allDocumentsEntry = Array.from(container.querySelectorAll('a')).find(
      (a) => a.textContent?.includes('Library'),
    )
    expect(allDocumentsEntry?.getAttribute('aria-current')).toBe('page')
    const homeEntry = Array.from(container.querySelectorAll('a')).find((a) => a.textContent?.trim() === 'Home')
    expect(homeEntry?.getAttribute('aria-current')).toBeNull()
  })
})

function makePinItem(url: string, order = 0, spaceUid = 'site', comment?: unknown): PinItem {
  const record: any = {
    key: pinKeyFromUrl(url)!,
    url,
    spaceUid,
    createdAt: '2026-01-01T00:00:00.000Z',
    order,
    ...(comment ? {comment} : {}),
  }
  const [item] = pinItemsFromStored([record])
  if (!item) throw new Error(`Invalid pin fixture ${url}`)
  return item
}

function renderWithPinActions(
  pins: PinItem[],
  overrides: Partial<DocumentActionsContextValue> = {},
  activeDocumentId: ReturnType<typeof hmId> | null = null,
) {
  const actions = {
    pins,
    isPinned: () => false,
    onPinToggle: vi.fn(),
    onUnpinItem: vi.fn(),
    onReorderPins: vi.fn(),
    ...overrides,
  } as DocumentActionsContextValue
  act(() =>
    root.render(
      <TooltipProvider>
        <Routing>
          <PendingDocumentHighlightContext.Provider value={null}>
            <DocumentActionsProvider {...actions}>
              <SiteFileBrowser siteId={hmId('site')} activeDocumentId={activeDocumentId} />
            </DocumentActionsProvider>
          </PendingDocumentHighlightContext.Provider>
        </Routing>
      </TooltipProvider>,
    ),
  )
  return actions
}

/** The pinned section starts collapsed; expand it so row-level assertions can run. */
function expandPinnedItems() {
  const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Expand pinned items"]')
  if (!toggle) throw new Error('Pinned items toggle not found or already expanded')
  act(() => toggle.click())
}

describe('sidebar pins', () => {
  it('renders no pin affordances when the platform supplies no pin actions', () => {
    act(() =>
      root.render(
        <TooltipProvider>
          <Routing>
            <PendingDocumentHighlightContext.Provider value={null}>
              <SiteFileBrowser siteId={hmId('site')} activeDocumentId={null} />
            </PendingDocumentHighlightContext.Provider>
          </Routing>
        </TooltipProvider>,
      ),
    )

    expect(container.querySelector('[aria-label="Pinned items"]')).toBeNull()
    expect(container.querySelector('button[aria-label^="Pin "]')).toBeNull()
  })

  it('renders the pinned section before Library and Home in manual order', () => {
    renderWithPinActions([
      makePinItem('hm://site/zebra/:comments', 0),
      makePinItem('hm://site/alpha', 1),
      makePinItem('hm://other-space/not-in-sidebar', 0, 'other-space'),
    ])
    expandPinnedItems()

    const section = container.querySelector('[aria-label="Pinned items"]')
    expect(section).not.toBeNull()
    const pinLinks = Array.from(section!.querySelectorAll('a')).map((link) => link.textContent)
    expect(pinLinks).toEqual(['zebra', 'alpha'])
    expect(container.textContent!.indexOf('Pinned')).toBeLessThan(container.textContent!.indexOf('Library'))
    expect(container.textContent!.indexOf('Pinned')).toBeLessThan(container.textContent!.indexOf('Home'))
  })

  it('resolves live document titles and marks private pins', () => {
    const guide = hmId('site', {path: ['guide']})
    ;(useResourcesMock as any).mockImplementation((ids: unknown[]) =>
      ids.map(() => ({
        data: {
          type: 'document',
          id: guide,
          document: {metadata: {name: 'Live Guide'}, visibility: 'PRIVATE'},
        },
        isLoading: false,
      })),
    )
    renderWithPinActions([makePinItem('hm://site/guide', 0)])
    expandPinnedItems()

    const row = container.querySelector('[aria-label="Pinned items"] a')!
    expect(row.textContent).toContain('Live Guide')
    expect(row.textContent).not.toContain('Untitled')
    expect(row.querySelector('[aria-label="Private"]')).not.toBeNull()
  })

  it('navigates a pin to its exact view route', () => {
    renderWithPinActions([makePinItem('hm://site/guide/:comments?v=bafy1&l', 0)])
    expandPinnedItems()
    const link = container.querySelector<HTMLAnchorElement>('[aria-label="Pinned items"] a')!
    act(() => link.click())
    expect(openRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'comments',
        id: expect.objectContaining({uid: 'site', path: ['guide'], version: 'bafy1', latest: true}),
      }),
      undefined,
    )
  })

  it('hides the pinned section when the current space has no pins', () => {
    renderWithPinActions([makePinItem('hm://other-space/doc', 0, 'other-space')])

    expect(container.querySelector('[aria-label="Pinned items"]')).toBeNull()
  })

  it('starts collapsed and expands and collapses the pinned section locally', () => {
    renderWithPinActions([makePinItem('hm://site/guide', 0)])

    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Expand pinned items"]')!
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[aria-label="Pinned items"] a')).toBeNull()
    act(() => toggle.click())
    expect(container.querySelector('[aria-label="Pinned items"] a')).not.toBeNull()
    const collapse = container.querySelector<HTMLButtonElement>('button[aria-label="Collapse pinned items"]')!
    expect(collapse.getAttribute('aria-expanded')).toBe('true')
    act(() => collapse.click())
    expect(container.querySelector('[aria-label="Pinned items"] a')).toBeNull()
  })

  it('expands the pinned section when the active document is pinned', () => {
    renderWithPinActions([makePinItem('hm://site/guide?v=v-guide&l', 0)], {}, hmId('site', {path: ['guide']}))

    expect(container.querySelector('button[aria-label="Collapse pinned items"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Pinned items"] a')).not.toBeNull()
  })

  it('renders the pinned toggle with a leading chevron before the Pinned label', () => {
    renderWithPinActions([makePinItem('hm://site/guide', 0)])

    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Expand pinned items"]')!
    const chevronSlot = toggle.firstElementChild
    expect(chevronSlot).not.toBeNull()
    const chevron = chevronSlot!.querySelector('svg')
    expect(chevron).not.toBeNull()
    expect(chevron!.getAttribute('class')).toContain('lucide-chevron-right')
    // The chevron slot precedes the "Pinned" text in DOM order.
    const labelSlot = chevronSlot!.nextElementSibling
    expect(labelSlot).not.toBeNull()
    expect(labelSlot!.textContent).toContain('Pinned')
  })

  it('gives the Drafts and Pinned headers matching typography', () => {
    setDirectory({
      directory: [],
      drafts: [
        {
          id: 'draft-1',
          locationId: hmId('site', {path: ['unlinked']}),
          editId: hmId('site', {path: ['unlinked', '-draft-1']}),
          metadata: {name: 'New draft'},
        },
      ],
    })
    renderWithPinActions([makePinItem('hm://site/guide', 0)])

    const pinnedToggle = container.querySelector<HTMLButtonElement>('button[aria-label="Expand pinned items"]')!
    const draftsToggle = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Drafts',
    )!
    expect(draftsToggle).toBeTruthy()

    for (const toggle of [pinnedToggle, draftsToggle]) {
      expect(toggle.className).toContain('text-sm')
      expect(toggle.className).toContain('text-icon')
      expect(toggle.className).toContain('h-8')
      expect(toggle.className).not.toContain('text-xs')
      expect(toggle.className).not.toContain('text-muted-foreground')
    }
  })

  it('renders comment and profile pins with their distinct navigation targets', () => {
    renderWithPinActions([
      makePinItem('hm://alice/comment-1', 0, 'site', {
        id: 'alice/comment-1',
        title: 'A saved comment',
        targetUrl: 'hm://site/guide',
        authorAccountId: 'alice',
      }),
      makePinItem('hm://alice/:profile', 1, 'site'),
    ])
    expandPinnedItems()

    const links = Array.from(container.querySelectorAll<HTMLAnchorElement>('[aria-label="Pinned items"] a'))
    expect(links[0]!.textContent).toContain('A saved comment')
    expect(links[0]!.querySelector('[data-jdenticon-value="hm://alice"]')).not.toBeNull()
    expect(links[1]!.textContent).toContain('alice')
    act(() => links[0]!.click())
    expect(openRoute).toHaveBeenCalledWith(
      expect.objectContaining({key: 'comments', openComment: 'alice/comment-1'}),
      undefined,
    )
    act(() => links[1]!.click())
    expect(openRoute).toHaveBeenCalledWith(
      expect.objectContaining({key: 'profile', id: expect.objectContaining({uid: 'alice'}), tab: 'profile'}),
      undefined,
    )
  })

  it('marks a plain document pin active for the same document regardless of version context', () => {
    renderWithPinActions([makePinItem('hm://site/guide?v=v-guide&l', 0)], {}, hmId('site', {path: ['guide']}))

    expect(container.querySelector('[aria-label="Pinned items"] a')?.getAttribute('aria-current')).toBe('page')
  })

  it('unpins a row from its hover control', () => {
    const pin = makePinItem('hm://site/guide', 0)
    const actions = renderWithPinActions([pin])
    expandPinnedItems()
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Unpin guide"]')!
    act(() => button.click())
    expect(actions.onUnpinItem).toHaveBeenCalledWith(pin)
  })

  it('reorders pins by dropping one row after another', () => {
    const actions = renderWithPinActions([makePinItem('hm://site/first', 0), makePinItem('hm://site/second', 1)])
    expandPinnedItems()
    const secondRow = container.querySelector('[data-pin-key="hm://site/second"]')!
    const secondDropTarget = dndState.dropTargets[1]

    expect(secondDropTarget).toBeTruthy()
    act(() => {
      secondDropTarget.onDrop({
        source: {data: {type: 'sidebar-pin', pinKey: 'hm://site/first'}},
        self: {data: {edge: 'after'}},
        location: {current: {dropTargets: [{element: secondRow}]}},
      })
    })

    expect(actions.onReorderPins).toHaveBeenCalledWith({spaceUid: 'site', fromIndex: 0, toIndex: 1})
  })

  it('reorders pins with Alt plus arrow keys and announces the move', () => {
    const actions = renderWithPinActions([makePinItem('hm://site/first', 0), makePinItem('hm://site/second', 1)])
    expandPinnedItems()
    const handle = container.querySelector<HTMLButtonElement>('button[aria-label="Reorder first"]')!
    act(() => {
      handle.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowDown', altKey: true, bubbles: true}))
    })
    expect(actions.onReorderPins).toHaveBeenCalledWith({spaceUid: 'site', fromIndex: 0, toIndex: 1})
    expect(container.textContent).toContain('Moved first to position 2 of 2')
  })

  it('hides the pinned section while document filtering is active', () => {
    const guide = makeDoc(['guide'], 'Guide')
    setDirectory({directory: [guide], drafts: []})
    act(() =>
      root.render(
        <TooltipProvider>
          <Routing>
            <DocumentActionsProvider
              pins={[makePinItem('hm://site/guide', 0)]}
              isPinned={() => false}
              onPinToggle={vi.fn()}
              onUnpinItem={vi.fn()}
              onReorderPins={vi.fn()}
            >
              <SiteFileBrowser siteId={hmId('site')} activeDocumentId={null} searchVisible />
            </DocumentActionsProvider>
          </Routing>
        </TooltipProvider>,
      ),
    )
    expect(container.querySelector('[aria-label="Pinned items"]')).not.toBeNull()
    const input = container.querySelector<HTMLInputElement>('[aria-label="Filter documents"]')!
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setValue?.call(input, 'guide')
      input.dispatchEvent(new Event('input', {bubbles: true}))
    })
    expect(container.querySelector('[aria-label="Pinned items"]')).toBeNull()
  })

  it('pins navigation rows, including cross-space links, through the desktop pin action', () => {
    makeDoc(['guide'], 'Guide')
    const external = makeDoc(['research'], 'Research', 'DEFAULT', {space: 'other-space'})
    external.version = 'v-research'
    setCards('hm://site', ['hm://site/guide', external.id.id])
    const actions = renderWithPinActions([])
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button[aria-label^="Pin "]'))
    expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual(['Pin Guide', 'Pin Research'])
    act(() => buttons[1]!.click())
    expect(actions.onPinToggle).toHaveBeenCalledWith('hm://other-space/research?v=v-research&l', {title: 'Research'})
  })

  it('pins matching search-result rows', () => {
    const guide = makeDoc(['guide'], 'Guide')
    guide.version = 'v-guide'
    setDirectory({directory: [guide], drafts: []})
    const actions = renderWithPinActions([])
    act(() =>
      root.render(
        <TooltipProvider>
          <Routing>
            <DocumentActionsProvider
              pins={[]}
              isPinned={() => false}
              onPinToggle={actions.onPinToggle}
              onUnpinItem={vi.fn()}
              onReorderPins={vi.fn()}
            >
              <SiteFileBrowser siteId={hmId('site')} activeDocumentId={null} searchVisible />
            </DocumentActionsProvider>
          </Routing>
        </TooltipProvider>,
      ),
    )
    const input = container.querySelector<HTMLInputElement>('[aria-label="Filter documents"]')!
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setValue?.call(input, 'guide')
      input.dispatchEvent(new Event('input', {bubbles: true}))
    })
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Pin Guide"]')!
    act(() => button.click())
    expect(actions.onPinToggle).toHaveBeenCalledWith('hm://site/guide?v=v-guide&l', {title: 'Guide'})
  })

  it('renders no pinned section or row pin controls when the platform does not supply pin actions', () => {
    const guide = makeDoc(['guide'], 'Guide')
    guide.version = 'v1'
    setCards('hm://site', [guide.id.id])
    render()
    expect(container.textContent).toContain('Guide')
    expect(container.querySelector('[aria-label="Pinned items"]')).toBeNull()
    expect(container.querySelector('[aria-label^="Pin "]')).toBeNull()
    expect(container.querySelector('[aria-label^="Unpin "]')).toBeNull()
  })
})
