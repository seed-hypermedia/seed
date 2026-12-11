// @vitest-environment jsdom
import {hmId} from '@shm/shared'
import React from 'react'
import {act} from 'react-dom/test-utils'
import {createRoot, type Root} from 'react-dom/client'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {SiteSidebarProvider} from '../site-sidebar-context'
import {SiteHeader, SiteHeaderMenu} from '../site-header'
import {TooltipProvider} from '../tooltip'
;(globalThis as typeof globalThis & {React?: typeof React}).React = React
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

const platform = vi.hoisted(() => ({desktop: false}))
vi.mock('@shm/shared/constants', async () => {
  const actual = await vi.importActual<typeof import('@shm/shared/constants')>('@shm/shared/constants')
  return {
    ...actual,
    get IS_DESKTOP() {
      return platform.desktop
    },
  }
})

const account = vi.hoisted(() => ({isPrivate: false}))
vi.mock('@shm/shared/models/entity', () => ({
  useAccount: () => ({data: account.isPrivate ? {isPrivate: true} : {}}),
}))

vi.mock('@shm/shared/home-draft-context', () => ({
  useIsHomeDraftOverride: () => null,
}))

vi.mock('@shm/shared', async () => {
  const actual = await vi.importActual<typeof import('@shm/shared')>('@shm/shared')
  return {
    ...actual,
    useRouteLink: (route: {key: string; id?: {id?: string}}) => ({
      href: `/${route.key}`,
      'data-resourceid': route.id?.id,
    }),
    useValidatedWebRouteLink: (target: unknown, opts?: {onClick?: () => void; newWindow?: boolean}) => ({
      href: '#',
      onClick: opts?.onClick,
    }),
  }
})

vi.mock('../assistant-panel-toggle', () => ({
  AssistantPanelHeaderButton: () => null,
  AssistantPanelMenuItem: () => null,
}))

vi.mock('../document-maintenance', () => ({
  DocumentMaintenanceTrigger: () => null,
}))

vi.mock('../navigation', () => ({
  DocumentSmallListItem: () => null,
  useNodesOutline: () => ({nodes: []}),
  DocumentOutline: () => null,
}))

vi.mock('../search', () => ({
  MobileSearch: () => null,
}))

vi.mock('../use-responsive-items', () => ({
  useResponsiveItems: ({items}: {items: {key: string}[]}) => ({
    containerRef: {current: null},
    itemRefs: {current: new Map()},
    visibleItems: items,
    overflowItems: [],
  }),
}))

vi.mock('../get-file-url', () => ({
  useImageUrl: () => () => null,
}))

vi.mock('../highlight-context', () => ({
  useHighlighter: () => () => ({}),
}))

vi.mock('../hm-icon', () => ({
  HMIcon: ({icon}: {icon?: string}) => <span data-testid="site-icon" data-icon={icon ?? ''} />,
}))

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  platform.desktop = false
  localStorage.clear()
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const SITE_HOME_ID = hmId('site')

function renderHeader({open = false, setOpen = vi.fn()}: {open?: boolean; setOpen?: (open: boolean) => void} = {}) {
  act(() => {
    root.render(
      <TooltipProvider>
        <SiteSidebarProvider open={open} setOpen={setOpen}>
          <SiteHeader
            siteHomeId={SITE_HOME_ID}
            docId={SITE_HOME_ID}
            items={[]}
            siteHomeDocument={null}
            document={undefined}
          />
        </SiteSidebarProvider>
      </TooltipProvider>,
    )
  })
}

describe('SiteHeader sidebar toggle', () => {
  it('renders the Open sidebar toggle before the site logo link on web', () => {
    renderHeader({open: false})

    const toggle = container.querySelector('[aria-label="Open sidebar"]')
    const logo = container.querySelector('a[data-resourceid]')
    expect(toggle).not.toBeNull()
    expect(logo).not.toBeNull()
    // Toggle precedes the logo in document order.
    expect(toggle!.compareDocumentPosition(logo!) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
  })

  it('calls setOpen(true) when the Open sidebar toggle is clicked', () => {
    const setOpen = vi.fn()
    renderHeader({open: false, setOpen})

    act(() => {
      container.querySelector<HTMLButtonElement>('[aria-label="Open sidebar"]')!.click()
    })

    expect(setOpen).toHaveBeenCalledWith(true)
  })

  it('does not render a sidebar toggle in the header on desktop', () => {
    platform.desktop = true
    renderHeader({open: false})

    expect(container.querySelector('[aria-label="Open sidebar"]')).toBeNull()
    expect(container.querySelector('[aria-label="Close sidebar"]')).toBeNull()
  })
})

describe('SiteHeader home draft metadata', () => {
  it('renders the draft icon and name when draftMetadata carries in-flight overrides', () => {
    const homeDoc = {
      id: SITE_HOME_ID.id,
      version: 'bafypublished',
      metadata: {name: 'Old', icon: 'ipfs://old'},
    } as any

    act(() => {
      root.render(
        <TooltipProvider>
          <SiteSidebarProvider open={false} setOpen={vi.fn()}>
            <SiteHeader
              siteHomeId={SITE_HOME_ID}
              docId={SITE_HOME_ID}
              items={[]}
              document={homeDoc}
              siteHomeDocument={null}
              draftMetadata={{name: 'New name', icon: 'ipfs://new'}}
            />
          </SiteSidebarProvider>
        </TooltipProvider>,
      )
    })

    const icon = container.querySelector('[data-testid="site-icon"]')
    expect(icon).not.toBeNull()
    expect(icon?.getAttribute('data-icon')).toBe('ipfs://new')
    expect(container.textContent).toContain('New name')
    expect(container.textContent).not.toContain('Old')
  })
})

describe('SiteHeaderMenu external links', () => {
  it('marks a link that opens another website, and no document link', () => {
    act(() => {
      root.render(
        <TooltipProvider>
          <SiteHeaderMenu
            siteHomeId={SITE_HOME_ID}
            docId={SITE_HOME_ID}
            items={[
              {key: 'team', id: hmId('site', {path: ['team']}), metadata: {name: 'Team'}},
              {key: 'facebook', webUrl: 'https://facebook.com', metadata: {name: 'Facebook'}},
            ]}
          />
        </TooltipProvider>,
      )
    })

    // Each link renders twice: once to measure, once to show.
    const linkRow = (name: string) =>
      Array.from(container.querySelectorAll('a')).find((a) => a.textContent === name)!.parentElement!
    expect(linkRow('Facebook').querySelector('.lucide-arrow-up-right')).not.toBeNull()
    expect(linkRow('Team').querySelector('.lucide-arrow-up-right')).toBeNull()
  })
})

describe('SiteHeader private space label', () => {
  afterEach(() => {
    account.isPrivate = false
  })

  it('labels a private space as Private next to its name', () => {
    account.isPrivate = true
    renderHeader()

    expect(container.textContent).toContain('Private')
  })

  it('shows no label for a public space', () => {
    renderHeader()

    expect(container.textContent).not.toContain('Private')
  })
})
