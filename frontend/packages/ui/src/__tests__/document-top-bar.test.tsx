// @vitest-environment jsdom
import {UniversalAppProvider} from '@shm/shared/routing'
import {hmId} from '@shm/shared/utils/entity-id-url'
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
;(globalThis as typeof globalThis & {React?: typeof React; IS_REACT_ACT_ENVIRONMENT?: boolean}).React = React
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../tooltip', async () => {
  const React = await import('react')
  return {
    Tooltip: ({children}: {children: React.ReactNode}) => React.createElement(React.Fragment, null, children),
  }
})

vi.mock('@shm/shared/models/entity', () => ({
  useAccount: (uid: string) => ({data: {metadata: {name: uid}}}),
}))

vi.mock('@shm/shared/utils/navigation', () => ({
  useNavRoute: () => ({key: 'document'}),
}))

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

import {HM_APP_TYPE, HM_TOOL_TYPE, HM_TRIGGER_TYPE} from '@seed-hypermedia/client/apps'
import {AGENT_DOCUMENT_TYPE} from '../site-agents'
import {DocumentTopBar} from '../document-top-bar'
import {SiteSidebarProvider} from '../site-sidebar-context'

let availableWidth = 800
let trailWidth = 350
let statusWidth = 0
let resizeCallbacks: Array<() => void>
let container: HTMLDivElement
let root: Root
const openRoute = vi.fn()
let observers: Array<{
  target?: Element
  emit: (isIntersecting: boolean) => void
  disconnected: boolean
}>

beforeEach(() => {
  platform.desktop = false
  openRoute.mockClear()
  availableWidth = 800
  trailWidth = 350
  statusWidth = 0
  resizeCallbacks = []
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const width = this.hasAttribute('data-breadcrumb-space')
      ? availableWidth
      : this.hasAttribute('data-breadcrumb-trail')
        ? trailWidth
        : this.hasAttribute('data-document-status')
          ? statusWidth
          : 0
    return {width, height: 32, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 32, toJSON() {}} as DOMRect
  })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resizeCallbacks.push(callback)
      }
      observe() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('PointerEvent', MouseEvent)
  observers = []
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      target?: Element
      disconnected = false
      constructor(private callback: IntersectionObserverCallback) {
        observers.push(this)
      }
      observe(target: Element) {
        this.target = target
      }
      disconnect() {
        this.disconnected = true
      }
      emit(isIntersecting: boolean) {
        this.callback(
          [{target: this.target, isIntersecting} as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        )
      }
    },
  )
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => {
    root.unmount()
  })
  container.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function render(node: React.ReactNode) {
  act(() => {
    root.render(
      <UniversalAppProvider
        openRoute={openRoute}
        openUrl={vi.fn()}
        universalClient={{request: vi.fn(), publish: vi.fn()} as any}
      >
        {node}
      </UniversalAppProvider>,
    )
  })
}

function openPathMenu() {
  act(() => {
    container
      .querySelector('[aria-label="Document path"]')!
      .dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, cancelable: true, button: 0, ctrlKey: false}))
  })
}

describe('DocumentTopBar', () => {
  it('shows Collapse only while the inline control is offscreen and performs the collapse action', () => {
    const inlineButton = document.createElement('button')
    function Page() {
      const [expanded, setExpanded] = React.useState(true)
      return (
        <>
          <DocumentTopBar
            collapseAction={
              expanded
                ? {
                    inlineButton,
                    title: 'Comments',
                    onCollapse: () => setExpanded(false),
                  }
                : undefined
            }
          />
          <div>{expanded ? 'Expanded comments' : 'Document with comments panel'}</div>
        </>
      )
    }
    render(<Page />)
    const collapse = () => container.querySelector<HTMLButtonElement>('[aria-label="Collapse Comments"]')
    expect(collapse()).toBeNull()
    act(() => observers[0]!.emit(true))
    expect(collapse()).toBeNull()
    act(() => observers[0]!.emit(false))
    expect(collapse()).not.toBeNull()
    act(() => observers[0]!.emit(true))
    expect(collapse()).toBeNull()
    act(() => observers[0]!.emit(false))
    act(() => collapse()!.click())
    expect(container.textContent).toContain('Document with comments panel')
    expect(collapse()).toBeNull()
    expect(observers[0]!.disconnected).toBe(true)
  })

  it('does not carry offscreen state over to a different inline button', () => {
    const action = {inlineButton: document.createElement('button'), title: 'Comments', onCollapse: () => {}}
    render(<DocumentTopBar collapseAction={action} />)
    act(() => observers[0]!.emit(false))
    expect(container.querySelector('[aria-label="Collapse Comments"]')).not.toBeNull()
    render(
      <DocumentTopBar collapseAction={{...action, title: 'People', inlineButton: document.createElement('button')}} />,
    )
    expect(container.querySelector('[aria-label="Collapse People"]')).toBeNull()
    expect(observers[0]!.disconnected).toBe(true)
    act(() => observers[1]!.emit(false))
    expect(container.querySelector('[aria-label="Collapse People"]')).not.toBeNull()
    render(<DocumentTopBar />)
    expect(container.querySelector('[aria-label="Collapse People"]')).toBeNull()
  })

  it('renders the location trail and the page actions', () => {
    render(
      <DocumentTopBar
        breadcrumbs={[
          {id: hmId('site'), metadata: {name: 'Home'}},
          {id: hmId('site', {path: ['doc']}), metadata: {name: 'Doc'}},
        ]}
        actions={<button type="button">Publish</button>}
      />,
    )

    expect(container.querySelector('nav[aria-label="Breadcrumb"]')).not.toBeNull()
    expect(container.querySelector('[data-document-top-bar]')?.className).toContain('z-40')
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('Doc')
    expect(Array.from(container.querySelectorAll('button')).some((b) => b.textContent === 'Publish')).toBe(true)
  })

  it('renders document status beside breadcrumbs and before page actions', () => {
    render(
      <DocumentTopBar
        breadcrumbs={[{id: hmId('site'), metadata: {name: 'Site'}}]}
        status={<span>Private</span>}
        actions={<button type="button">Publish</button>}
      />,
    )

    const status = container.querySelector('[data-document-status]')
    const breadcrumbs = container.querySelector('nav[aria-label="Breadcrumb"]')
    expect(container.querySelector('[data-document-top-bar]')?.className).toContain('relative')
    expect(container.querySelector('[data-document-top-bar]')?.className).toContain('z-40')
    expect(status?.textContent).toBe('Private')
    expect(status?.parentElement?.contains(breadcrumbs)).toBe(true)
    expect(breadcrumbs?.className).not.toContain('flex-1')
    expect(status!.compareDocumentPosition(container.querySelector('button')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
  })

  it('renders a home document as its own single crumb', () => {
    render(<DocumentTopBar breadcrumbs={[{id: hmId('site'), metadata: {name: 'Site'}}]} />)

    expect(container.querySelector('nav[aria-label="Breadcrumb"]')).not.toBeNull()
    expect(container.querySelectorAll('a')).toHaveLength(0)
  })

  it('replaces overflowing crumbs with a path menu in hierarchy order and marks the current document', () => {
    availableWidth = 120
    render(
      <DocumentTopBar
        isMobile
        breadcrumbs={[
          {id: hmId('site'), metadata: {name: 'Site'}},
          {id: hmId('site', {path: ['projects']}), metadata: {name: 'Projects'}},
          {id: hmId('site', {path: ['projects', 'mobile']}), metadata: {name: 'Mobile'}},
          {id: hmId('site', {path: ['projects', 'mobile', 'navigation']}), metadata: {name: 'Navigation guidelines'}},
        ]}
      />,
    )
    expect(container.querySelector('nav[aria-label="Breadcrumb"]')?.closest('[aria-hidden="true"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Document path"]')).not.toBeNull()
    openPathMenu()
    const items = Array.from(document.querySelectorAll('[role="menuitem"]'))
    expect(items.map((item) => item.textContent)).toEqual(['Home', 'Projects', 'Mobile', 'Navigation guidelines'])
    expect(items.slice(0, 3).every((item) => item.tagName === 'A')).toBe(true)
    expect(items.map((item) => (item as HTMLElement).style.paddingLeft)).toEqual(['8px', '20px', '32px', '44px'])
    const current = items[3]!
    expect(current.getAttribute('aria-current')).toBe('page')
    expect(current.tagName).toBe('DIV')
    expect(current.className).toContain('font-semibold')
    expect(current.querySelector('svg.lucide-check')).not.toBeNull()
    act(() => (items[2] as HTMLElement).click())
    expect(openRoute).toHaveBeenCalledWith(
      {key: 'document', id: hmId('site', {path: ['projects', 'mobile']})},
      undefined,
    )
  })

  it('omits the mobile path button at home and for empty breadcrumbs', () => {
    for (const breadcrumbs of [[], [{id: hmId('site'), metadata: {name: 'Site'}}]]) {
      render(<DocumentTopBar isMobile breadcrumbs={breadcrumbs} />)
      expect(container.querySelector('[aria-label="Document path"]')).toBeNull()
      expect(container.querySelectorAll('nav[aria-label="Breadcrumb"]')).toHaveLength(breadcrumbs.length ? 1 : 0)
    }
  })

  it('preserves draft, loading, missing and error labels in the mobile menu', () => {
    platform.desktop = true
    availableWidth = 120
    render(
      <DocumentTopBar
        isMobile
        breadcrumbs={[
          {id: hmId('site'), metadata: {}},
          {id: hmId('site', {path: ['loading']}), metadata: {}, isLoading: true},
          {id: hmId('site', {path: ['missing']}), metadata: {}, isNotFound: true, fallbackName: 'Missing parent'},
          {id: hmId('site', {path: ['error']}), metadata: {name: 'Unavailable'}, isError: true},
          {id: hmId('site', {path: ['draft']}), metadata: {name: 'Draft parent'}, draftId: 'draft-parent'},
          {label: 'Unpublished section'},
          {
            id: hmId('site', {path: ['current']}),
            metadata: {name: 'Private draft'},
            isUnpublishedDraft: true,
            draftId: 'current',
          },
        ]}
      />,
    )
    openPathMenu()
    expect(Array.from(document.querySelectorAll('[role="menuitem"]')).map((item) => item.textContent)).toEqual([
      'Home',
      'Loading…',
      'Missing parent',
      'Unavailable',
      'Draft parent',
      'Unpublished section',
      'Private draft',
    ])
    expect(document.querySelector('[role="menuitem"][aria-current="page"] .italic')).not.toBeNull()
    const draftParent = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent === 'Draft parent',
    )!
    act(() => draftParent.click())
    expect(openRoute).toHaveBeenCalledWith({key: 'draft', id: 'draft-parent'}, undefined)
  })

  it('switches on available space, including status and title changes, regardless of mobile viewport', () => {
    const breadcrumbs = [
      {id: hmId('site'), metadata: {}},
      {id: hmId('site', {path: ['doc']}), metadata: {name: 'Document'}},
    ]
    render(<DocumentTopBar isMobile breadcrumbs={breadcrumbs} status={<span>Private</span>} />)
    const menu = () => container.querySelector('[aria-label="Document path"]')
    expect(menu()).toBeNull()
    availableWidth = 300
    act(() => resizeCallbacks.forEach((callback) => callback()))
    expect(menu()).not.toBeNull()
    availableWidth = 400
    act(() => resizeCallbacks.forEach((callback) => callback()))
    expect(menu()).toBeNull()
    statusWidth = 60
    act(() => resizeCallbacks.forEach((callback) => callback()))
    expect(menu()).not.toBeNull()
    statusWidth = 0
    trailWidth = 420
    act(() => resizeCallbacks.forEach((callback) => callback()))
    expect(menu()).not.toBeNull()
    trailWidth = 200
    act(() => resizeCallbacks.forEach((callback) => callback()))
    expect(menu()).toBeNull()
  })

  it.each([
    [{}, false, 'Document'],
    [{}, true, 'Collection'],
    [{type: AGENT_DOCUMENT_TYPE}, true, 'Agent'],
    [{type: HM_APP_TYPE}, false, 'App'],
    [{type: HM_TOOL_TYPE}, false, 'Tool'],
    [{type: HM_TRIGGER_TYPE}, false, 'Trigger'],
  ] as const)(
    'uses the document kind icon for ancestors and the current page (%s)',
    (metadata, isCollection, label) => {
      availableWidth = 120
      render(
        <DocumentTopBar
          isMobile
          breadcrumbs={[
            {id: hmId('site'), metadata: {}},
            {id: hmId('site', {path: ['parent']}), metadata: {...metadata, name: 'Parent'}, isCollection},
            {id: hmId('site', {path: ['parent', 'child']}), metadata: {...metadata, name: 'Child'}, isCollection},
          ]}
        />,
      )
      openPathMenu()
      const items = Array.from(document.querySelectorAll('[role="menuitem"]'))
      expect(items[1]?.querySelector(`svg[aria-label="${label}"]`)).not.toBeNull()
      expect(items[2]?.querySelector(`svg[aria-label="${label}"]`)).not.toBeNull()
      expect(document.querySelector('svg.lucide-folder')).toBeNull()
    },
  )

  it('leaves the sidebar toggle to the site header', () => {
    render(
      <SiteSidebarProvider open={false} setOpen={() => {}}>
        <DocumentTopBar
          breadcrumbs={[{id: hmId('site'), metadata: {name: 'Site'}}]}
          actions={<button type="button">Publish</button>}
        />
      </SiteSidebarProvider>,
    )

    expect(container.querySelector('[aria-label="Open sidebar"]')).toBeNull()
  })
})
