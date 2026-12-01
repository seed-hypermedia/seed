// @vitest-environment jsdom
import {hmId} from '@shm/shared'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {createElement, useState} from 'react'
import {createRoot} from 'react-dom/client'
import {renderToStaticMarkup} from 'react-dom/server'
import {act} from 'react-dom/test-utils'
import {describe, expect, it} from 'vitest'
import type {DocNavigationItem} from '../navigation'
import {HomeDraftProvider} from '@shm/shared/home-draft-context'
import {getSiteHeaderItems, isSiteHeaderItemActive, MobileMenu, SiteHeader, SiteHeaderMenu} from '../site-header'
import {TooltipProvider} from '../tooltip'

describe('getSiteHeaderItems', () => {
  it('prepends a fixed Home item without changing configured items', () => {
    const siteHomeId = hmId('site')
    const configured = [{key: 'about', id: hmId('site', {path: ['about']}), metadata: {name: 'About'}}]

    const items = getSiteHeaderItems(siteHomeId, configured)

    expect(items.map((item) => item.metadata.name)).toEqual(['Home', 'About'])
    expect(items[0]?.id).toMatchObject({uid: siteHomeId.uid, path: []})
    expect(configured).toHaveLength(1)
  })
})

describe('SiteHeaderMenu', () => {
  it('renders the edit control after document navigation so its appearance does not shift the links', () => {
    const siteHomeId = hmId('site')
    const markup = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        {client: new QueryClient()},
        createElement(
          TooltipProvider,
          null,
          createElement(SiteHeaderMenu, {
            siteHomeId,
            docId: siteHomeId,
            items: getSiteHeaderItems(siteHomeId, [
              {key: 'about', id: hmId('site', {path: ['about']}), metadata: {name: 'About'}},
            ]),
            editNavPane: createElement('span', null, 'Edit navigation'),
          }),
        ),
      ),
    )

    expect(markup.indexOf('Home')).toBeLessThan(markup.indexOf('Edit navigation'))
    expect(markup).toContain('border-b-foreground')
    expect(markup).not.toContain('data-resourceid')
    expect(markup.match(/<a class="([^"]+)"[^>]*>Home/)?.[1]).not.toContain('hover:border-b-accent')
    expect(markup.match(/<a class="([^"]+)"[^>]*>About/)?.[1]).toContain('hover:border-b-accent')
  })
})

describe('SiteHeader logo on a home draft', () => {
  it("shows the space's icon, though the draft page id has a draft path", () => {
    const siteHomeId = hmId('z6MkSpace')
    const markup = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        {client: new QueryClient()},
        createElement(
          TooltipProvider,
          null,
          createElement(
            HomeDraftProvider,
            {value: true},
            createElement(SiteHeader, {
              siteHomeId,
              docId: hmId('z6MkSpace', {path: ['-draft123']}),
              draftMetadata: {name: 'New space'},
            }),
          ),
        ),
      ),
    )

    expect(markup).toContain('data-jdenticon-value="hm://z6MkSpace"')
    expect(markup).toContain('New space')
  })
})

describe('SiteHeaderMenu external links', () => {
  function renderLink(item: Pick<DocNavigationItem, 'id' | 'webUrl'>) {
    const siteHomeId = hmId('site')
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        {client: new QueryClient()},
        createElement(
          TooltipProvider,
          null,
          createElement(SiteHeaderMenu, {
            siteHomeId,
            docId: siteHomeId,
            items: [{key: 'portfolio', ...item, metadata: {name: 'Portfolio'}}],
          }),
        ),
      ),
    )
  }

  it('opens an external link in a new tab', () => {
    expect(renderLink({webUrl: 'https://behance.net/alberti'})).toMatch(
      /<a [^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*>Portfolio/,
    )
  })

  it('opens a document of the space in the same tab', () => {
    expect(renderLink({id: hmId('site', {path: ['portfolio']})})).not.toContain('target="_blank"')
  })
})

describe('isSiteHeaderItemActive', () => {
  const homeId = hmId('site')

  it('activates Home only on the root document', () => {
    const home = getSiteHeaderItems(homeId, [])[0]!

    expect(isSiteHeaderItemActive(home, homeId)).toBe(true)
    expect(isSiteHeaderItemActive(home, hmId('site', {path: ['about']}))).toBe(false)
  })

  it('activates a configured item for its nested documents', () => {
    const item = {key: 'about', id: hmId('site', {path: ['about']}), metadata: {name: 'About'}}

    expect(isSiteHeaderItemActive(item, hmId('site', {path: ['about', 'team']}))).toBe(true)
    expect(isSiteHeaderItemActive(item, hmId('site', {path: ['blog']}))).toBe(false)
  })
})

describe('mobile navigation portal', () => {
  it('escapes the header while retaining navigation state and cleaning up on unmount', () => {
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    const container = document.createElement('header')
    document.body.append(container)
    const root = createRoot(container)
    function Page() {
      const [open, setOpen] = useState(true)
      return createElement(MobileMenu, {
        open,
        onClose: () => setOpen(false),
        renderContent: () => createElement('button', {onClick: () => setOpen(false)}, 'Go home'),
      })
    }
    try {
      act(() => root.render(createElement(Page)))
      const destination = Array.from(document.body.querySelectorAll('button')).find(
        (button) => button.textContent === 'Go home',
      )!
      expect(destination).toBeDefined()
      expect(container.contains(destination)).toBe(false)
      act(() => destination.click())
      expect(document.body.textContent).not.toContain('Go home')
      expect(document.querySelector('[aria-label="Close navigation menu"]')).not.toBeNull()
    } finally {
      act(() => root.unmount())
      container.remove()
    }
    expect(document.querySelector('[aria-label="Close navigation menu"]')).toBeNull()
  })
})
