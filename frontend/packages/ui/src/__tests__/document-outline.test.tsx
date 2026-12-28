// @vitest-environment jsdom
import {hmId} from '@shm/shared'
import type {NodeOutline} from '@shm/shared'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi, type Mock} from 'vitest'
import {DocumentOutline} from '../navigation'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

const openRoute = vi.hoisted(() => vi.fn())
vi.mock('@shm/shared', async () => {
  const actual = await vi.importActual<typeof import('@shm/shared')>('@shm/shared')
  return {
    ...actual,
    useRouteLink: (route: {id: {blockRef: string}}) => ({
      href: `#${route.id.blockRef}`,
      onClick: () => openRoute(route.id.blockRef),
    }),
  }
})

const outline: NodeOutline[] = [
  {id: 'embed-1', title: 'Plan', children: [{id: 'p1', title: 'Goals', embedBlockId: 'embed-1'}]},
]

describe('DocumentOutline with an embedded document', () => {
  let container: HTMLDivElement
  let root: Root
  let onActivateBlock: Mock<(blockId: string) => void>
  let onCloseNav: Mock<() => void>
  let scrollTo: ReturnType<typeof vi.fn>

  beforeEach(() => {
    openRoute.mockClear()
    onActivateBlock = vi.fn<(blockId: string) => void>()
    onCloseNav = vi.fn<() => void>()
    scrollTo = vi.fn()
    vi.stubGlobal('scrollTo', scrollTo)
    container = document.createElement('div')
    document.body.appendChild(container)
    // A copy of the heading elsewhere on the page must not win over the one in the embed.
    document.body.insertAdjacentHTML(
      'beforeend',
      '<main><div id="p1"></div><div id="embed-1"><div data-content-type="embed"><h2 id="p1"></h2></div></div></main>',
    )
    const place = (selector: string, top: number) => {
      document.querySelector(selector)!.getBoundingClientRect = () => ({top}) as DOMRect
    }
    place('main > #p1', 100)
    place('#embed-1', 500)
    place('#embed-1 #p1', 800)
    root = createRoot(container)
    act(() =>
      root.render(
        <DocumentOutline
          outline={outline}
          id={hmId('site')}
          activeBlockId={null}
          onActivateBlock={onActivateBlock}
          onCloseNav={onCloseNav}
        />,
      ),
    )
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    document.querySelector('main')?.remove()
    vi.unstubAllGlobals()
  })

  const entry = (title: string) =>
    Array.from(container.querySelectorAll<HTMLElement>('a, button')).find((el) => el.textContent === title)!
  const click = (title: string) =>
    act(() => void entry(title).dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true})))

  it('opens the embed block from the document title', () => {
    click('Plan')
    expect(openRoute).toHaveBeenCalledWith('embed-1')
    expect(onActivateBlock).toHaveBeenCalledWith('embed-1')
  })

  it('links a heading inside the embed to the embed block and scrolls to the heading', () => {
    expect(entry('Goals').getAttribute('href')).toBe('#embed-1')
    click('Goals')
    expect(scrollTo).toHaveBeenCalledWith({top: 784, behavior: 'smooth'})
    expect(openRoute).not.toHaveBeenCalled()
    expect(onCloseNav).toHaveBeenCalled()
  })
})
