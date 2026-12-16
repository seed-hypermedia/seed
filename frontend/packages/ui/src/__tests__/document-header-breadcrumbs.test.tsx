// @vitest-environment jsdom
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {UniversalAppProvider} from '@shm/shared/routing'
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
  useAccount: (uid: string) => ({
    data: {
      metadata: {
        name: uid,
      },
    },
  }),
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

import {Breadcrumbs, DocumentHeader, type BreadcrumbEntry} from '../document-header'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  platform.desktop = false
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => {
    root.unmount()
  })
  container.remove()
})

function renderWithProvider(node: React.ReactNode, openRoute = vi.fn()) {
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
  return {openRoute}
}

function renderBreadcrumbs(breadcrumbs: BreadcrumbEntry[], openRoute = vi.fn()) {
  return renderWithProvider(<Breadcrumbs breadcrumbs={breadcrumbs} />, openRoute)
}

describe('DocumentHeader Breadcrumbs', () => {
  it('links ancestor documents and renders the current document as aria-current text', () => {
    const homeId = hmId('site')
    const parentId = hmId('site', {path: ['parent']})
    const currentId = hmId('site', {path: ['parent', 'child']})
    const {openRoute} = renderBreadcrumbs([
      {id: homeId, metadata: {name: 'Home'}},
      {id: parentId, metadata: {name: 'Parent'}},
      {id: currentId, metadata: {name: 'Child'}},
    ])

    const parentLink = Array.from(container.querySelectorAll('a')).find((link) => link.textContent === 'Parent')
    expect(parentLink).toBeTruthy()
    expect(Array.from(container.querySelectorAll('a')).some((link) => link.textContent === 'Child')).toBe(false)
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('Child')

    act(() => {
      parentLink?.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true}))
    })

    expect(openRoute).toHaveBeenCalledWith({key: 'document', id: parentId}, undefined)
  })

  it('links draft ancestor breadcrumbs to the draft route on desktop', () => {
    platform.desktop = true
    const homeId = hmId('site')
    const draftSectionId = hmId('site', {path: ['-draft-1']})
    const {openRoute} = renderBreadcrumbs([
      {id: homeId, metadata: {name: 'Home'}},
      {
        id: draftSectionId,
        metadata: {name: 'Draft Section'},
        draftId: 'draft-1',
        isUnpublishedDraft: true,
      },
      {label: 'Comments'},
    ])

    const draftLink = Array.from(container.querySelectorAll('a')).find((link) => link.textContent === 'Draft Section')
    expect(draftLink).toBeTruthy()

    act(() => {
      draftLink?.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true}))
    })

    expect(openRoute).toHaveBeenCalledWith({key: 'draft', id: 'draft-1'}, undefined)
  })

  it.each([
    {
      name: 'published parent with a draft',
      crumb: {
        id: hmId('site', {path: ['parent']}),
        metadata: {name: 'Parent'},
        draftId: 'draft-1',
      },
      expectedHref: '/hm/site/parent',
      expectedRouteId: hmId('site', {path: ['parent']}),
    },
    {
      name: 'unpublished placeholder',
      crumb: {
        id: hmId('site', {path: ['-draft-1']}),
        metadata: {name: 'Draft Section'},
        draftId: 'draft-1',
        isUnpublishedDraft: true,
      },
      expectedHref: '/hm/site/-draft-1',
      expectedRouteId: hmId('site', {path: ['-draft-1']}),
    },
  ])('links draft ancestor breadcrumbs to their document on web ($name)', ({crumb, expectedHref, expectedRouteId}) => {
    const homeId = hmId('site')
    const {openRoute} = renderBreadcrumbs([{id: homeId, metadata: {name: 'Home'}}, crumb, {label: 'Comments'}])

    const link = Array.from(container.querySelectorAll('a')).find(
      (anchor) => anchor.textContent === crumb.metadata.name,
    )
    expect(link).toBeTruthy()
    expect(link?.getAttribute('href')).toBe(expectedHref)

    act(() => {
      link?.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true}))
    })

    expect(openRoute).toHaveBeenCalledWith({key: 'document', id: expectedRouteId}, undefined)
  })

  it('does not link the current draft breadcrumb', () => {
    const homeId = hmId('site')
    const draftSectionId = hmId('site', {path: ['-draft-1']})
    renderBreadcrumbs([
      {id: homeId, metadata: {name: 'Home'}},
      {
        id: draftSectionId,
        metadata: {name: 'Draft Section'},
        draftId: 'draft-1',
        isUnpublishedDraft: true,
      },
    ])

    expect(Array.from(container.querySelectorAll('a')).some((link) => link.textContent === 'Draft Section')).toBe(false)
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('Draft Section')
  })

  it('does not show the path fallback while a breadcrumb title is loading', () => {
    const homeId = hmId('site')
    const loadingId = hmId('site', {path: ['path-slug']})
    renderBreadcrumbs([
      {id: homeId, metadata: {name: 'Home'}},
      {id: loadingId, metadata: {}, fallbackName: 'path-slug', isLoading: true},
      {label: 'Current'},
    ])

    expect(container.textContent).toContain('Loading…')
    expect(container.textContent).not.toContain('path-slug')
  })

  it('uses the path fallback only after the loaded title is empty', () => {
    const homeId = hmId('site')
    const untitledId = hmId('site', {path: ['path-slug']})
    renderBreadcrumbs([
      {id: homeId, metadata: {name: 'Home'}},
      {id: untitledId, metadata: {}, fallbackName: 'path-slug'},
      {label: 'Current'},
    ])

    expect(container.textContent).toContain('path-slug')
    expect(container.textContent).not.toContain('Loading…')
  })

  it('renders a lone label crumb as plain text with aria-current', () => {
    renderBreadcrumbs([{label: 'All documents'}])

    expect(container.textContent).toContain('All documents')
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('All documents')
    expect(container.querySelectorAll('a').length).toBe(0)
    expect(container.textContent).not.toContain('>')
  })

  it('deduplicates repeated authors before rendering the author list', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const authorId = hmId('alice')

    try {
      renderWithProvider(
        <DocumentHeader
          docId={hmId('site', {path: ['doc']})}
          docMetadata={{name: 'Doc'} as any}
          authors={[{id: authorId, metadata: null} as any, {id: authorId, metadata: null} as any]}
          updateTime={null}
        />,
      )

      const desktopByline = Array.from(container.querySelectorAll('div')).find(
        (element) => element.className.includes('hidden') && element.className.includes('md:flex'),
      )
      expect(
        Array.from(desktopByline?.querySelectorAll('a') ?? []).filter((link) => link.textContent === 'alice'),
      ).toHaveLength(1)
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it.each([{path: []}, {path: ['doc']}])('renders an editor remove button on the actual icon at $path', ({path}) => {
    const onRemoveIcon = vi.fn()

    renderWithProvider(
      <DocumentHeader
        docId={hmId('site', {path})}
        docMetadata={{name: 'Doc', icon: 'ipfs://icon-cid'} as any}
        authors={[]}
        updateTime={null}
        onRemoveIcon={onRemoveIcon}
      />,
    )

    const removeButton = container.querySelector<HTMLButtonElement>('button[aria-label="Remove document icon"]')
    expect(removeButton).not.toBeNull()

    act(() => {
      removeButton?.dispatchEvent(new MouseEvent('click', {bubbles: true}))
    })

    expect(onRemoveIcon).toHaveBeenCalledOnce()
  })

  it('overlaps the document header with the cover', () => {
    renderWithProvider(
      <DocumentHeader
        docId={hmId('site', {path: ['doc']})}
        docMetadata={{name: 'Doc', cover: 'ipfs://cover-cid', icon: 'ipfs://icon-cid'} as any}
        authors={[]}
        updateTime={null}
      />,
    )

    const header = container.firstElementChild as HTMLElement
    const icon = Array.from(header.querySelectorAll<HTMLElement>('div')).find((element) =>
      element.classList.contains('group/icon'),
    )!

    expect(Number.parseInt(header.style.marginTop)).toBeLessThan(0)
    expect(icon.style.marginTop).toBe('-40px')
  })

  it('removes the gap after a document icon', () => {
    renderWithProvider(
      <DocumentHeader
        docId={hmId('site', {path: ['doc']})}
        docMetadata={{name: 'Doc', icon: 'ipfs://icon-cid'} as any}
        authors={[]}
        updateTime={null}
      />,
    )

    const header = container.firstElementChild as HTMLElement
    const icon = Array.from(header.querySelectorAll<HTMLElement>('div')).find((element) =>
      element.classList.contains('group/icon'),
    )!

    expect(icon.classList.contains('-mb-2')).toBe(true)
    expect(icon.classList.contains('md:-mb-4')).toBe(true)
  })

  it('renders the optional mobile byline action without adding one to read-only headers', () => {
    const docId = hmId('site', {path: ['doc']})
    renderWithProvider(
      <DocumentHeader
        docId={docId}
        docMetadata={{name: 'Doc'} as any}
        authors={[]}
        updateTime={null}
        mobileBylineAction={<button type="button">Add</button>}
      />,
    )
    expect(container.querySelector('button')?.textContent).toBe('Add')

    act(() => {
      root.render(
        <UniversalAppProvider
          openRoute={vi.fn()}
          openUrl={vi.fn()}
          universalClient={{request: vi.fn(), publish: vi.fn()} as any}
        >
          <DocumentHeader docId={docId} docMetadata={{name: 'Doc'} as any} authors={[]} updateTime={null} />
        </UniversalAppProvider>,
      )
    })
    expect(container.querySelector('button')).toBeNull()
  })

  it('leaves document status badges to the top bar', () => {
    renderWithProvider(
      <DocumentHeader
        docId={hmId('site', {path: ['doc']})}
        docMetadata={{name: 'Doc'} as any}
        authors={[]}
        updateTime={null}
        visibility="PRIVATE"
        version="head-one.head-two"
      />,
    )

    expect(container.textContent).not.toContain('Private')
    expect(container.textContent).not.toContain('Merged')
  })

  it('removes the byline divider and bottom padding for folder headers', () => {
    renderWithProvider(
      <DocumentHeader
        docId={hmId('site', {path: ['folder']})}
        docMetadata={{name: 'Folder'} as any}
        authors={[]}
        updateTime={null}
        flushByline
      />,
    )

    expect(container.querySelector('.border-b')).toBeNull()
    expect(container.querySelector('.pb-2')).toBeNull()
  })

  it('treats a temporary home draft path as a home header', () => {
    renderWithProvider(
      <DocumentHeader
        docId={hmId('site', {path: ['temporary-draft']})}
        docMetadata={{}}
        authors={[]}
        updateTime={null}
        isHomeDocument
        showByline={false}
      />,
    )
    expect(container.textContent).toContain('Empty Space Name')
  })

  it('renders the home document title and summary with no byline', () => {
    renderWithProvider(
      <DocumentHeader
        docId={hmId('site')}
        docMetadata={{name: 'My Space', summary: 'A place for things'} as any}
        authors={[{id: hmId('alice'), metadata: {name: 'Alice'}} as any]}
        updateTime={{seconds: 1, nanos: 0} as any}
        showByline={false}
      />,
    )

    expect(container.textContent).toContain('My Space')
    expect(container.textContent).toContain('A place for things')
    // No author byline and no date row.
    expect(container.textContent).not.toContain('Alice')
    expect(container.querySelector('.pb-2')).toBeNull()
  })

  it('titles a home with its space introduction, and with the space name until there is one', () => {
    renderWithProvider(
      <DocumentHeader
        docId={hmId('site')}
        docMetadata={{name: 'My Space', intro: 'Notes from the garden'}}
        authors={[]}
        updateTime={null}
        showByline={false}
      />,
    )
    expect(container.textContent).toContain('Notes from the garden')
    expect(container.textContent).not.toContain('My Space')

    renderWithProvider(
      <DocumentHeader
        docId={hmId('site')}
        docMetadata={{name: 'My Space', intro: ''}}
        authors={[]}
        updateTime={null}
        showByline={false}
      />,
    )
    expect(container.textContent).toContain('My Space')
  })

  it('keeps the mobile metadata action available without the home byline', () => {
    const onAdd = vi.fn()
    renderWithProvider(
      <DocumentHeader
        docId={hmId('site')}
        docMetadata={{name: 'My Space'}}
        authors={[]}
        updateTime={null}
        showByline={false}
        mobileBylineAction={<button onClick={onAdd}>Add document metadata</button>}
      />,
    )

    const actions = Array.from(container.querySelectorAll('button')).filter(
      (button) => button.textContent === 'Add document metadata',
    )
    expect(actions).toHaveLength(1)
    act(() => actions[0]!.click())
    expect(onAdd).toHaveBeenCalledOnce()
  })

  it('renders "Empty Space Name" for a home document with no name', () => {
    renderWithProvider(
      <DocumentHeader
        docId={hmId('site')}
        docMetadata={{summary: 'No name set'} as any}
        authors={[]}
        updateTime={null}
        showByline={false}
      />,
    )

    expect(container.textContent).toContain('Empty Space Name')
    expect(container.textContent).toContain('No name set')
  })
})
