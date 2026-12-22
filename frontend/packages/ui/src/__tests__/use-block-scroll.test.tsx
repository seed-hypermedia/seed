// @vitest-environment jsdom
import {act} from 'react-dom/test-utils'
import {createRoot, type Root} from 'react-dom/client'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {useBlockScroll} from '../use-block-scroll'
import {Toaster, toast} from '../toast'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

/**
 * jsdom performs no layout, so the geometry the hook reads has to be provided
 * explicitly. Everything else (container lookup, scroll math) is the real code.
 */
function stubRect(element: HTMLElement, top: number) {
  element.getBoundingClientRect = () => ({top, bottom: top, left: 0, right: 0, width: 0, height: 0}) as DOMRect
}

describe('useBlockScroll', () => {
  let host: HTMLDivElement
  let root: Root
  let scrollContainer: HTMLDivElement
  let block: HTMLDivElement
  let scrollCalls: ScrollToOptions[]

  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener() {}, removeEventListener() {}}))
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)

    scrollContainer = document.createElement('div')
    scrollContainer.style.overflowY = 'auto'
    Object.defineProperty(scrollContainer, 'scrollHeight', {value: 5000, configurable: true})
    Object.defineProperty(scrollContainer, 'clientHeight', {value: 800, configurable: true})
    scrollContainer.scrollTop = 1000
    scrollCalls = []
    scrollContainer.scrollTo = ((options: ScrollToOptions) => {
      scrollCalls.push(options)
    }) as HTMLElement['scrollTo']
    stubRect(scrollContainer, 100)

    block = document.createElement('div')
    block.id = 'block-1'
    stubRect(block, 400)
    scrollContainer.appendChild(block)
    document.body.appendChild(scrollContainer)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    scrollContainer.remove()
    toast.dismiss()
    vi.unstubAllGlobals()
  })

  it('leaves only a small margin above the target block', () => {
    let scrollToBlock: ((blockId: string) => void) | undefined

    function Harness() {
      scrollToBlock = useBlockScroll(null).scrollToBlock
      return null
    }

    act(() => root.render(<Harness />))
    act(() => scrollToBlock?.('block-1'))

    // scrollTop (1000) + element top (400) - container top (100) - 16px margin
    expect(scrollCalls).toEqual([{top: 1284, behavior: 'smooth'}])
  })

  it('scrolls to editor data-id blocks rather than an embedded copy', () => {
    block.removeAttribute('id')
    block.dataset.nodeType = 'blockNode'
    block.dataset.id = 'block-1'
    const embed = document.createElement('div')
    embed.dataset.contentType = 'embed'
    const copy = block.cloneNode() as HTMLElement
    embed.appendChild(copy)
    scrollContainer.prepend(embed)
    let scrollToBlock: ((blockId: string) => void) | undefined
    function Harness() {
      scrollToBlock = useBlockScroll(null).scrollToBlock
      return null
    }
    act(() => root.render(<Harness />))
    act(() => scrollToBlock?.('block-1'))
    expect(scrollCalls).toEqual([{top: 1284, behavior: 'smooth'}])
  })

  it('scrolls again when a new route selection targets the same block', async () => {
    function Harness({selection}: {selection: object}) {
      useBlockScroll('block-1', {navigationKey: selection})
      return null
    }
    act(() => root.render(<Harness selection={{}} />))
    await vi.waitFor(() => expect(scrollCalls).toHaveLength(1))
    scrollContainer.scrollTop = 500
    act(() => root.render(<Harness selection={{}} />))
    await vi.waitFor(() => expect(scrollCalls).toHaveLength(2))
    expect(scrollCalls[1]?.top).toBe(784)
  })

  function addFragment(start: number, end: number, top: number) {
    block.dataset.blockRange = `${start}:${end}`
    const fragment = document.createElement('span')
    fragment.dataset.rangeFocus = 'true'
    stubRect(fragment, top)
    block.appendChild(fragment)
    return fragment
  }

  it('scrolls to the selected fragment inside a tall block, ignoring citation highlights', async () => {
    const citation = document.createElement('span')
    citation.className = 'bn-range-highlight-focus bn-citation-fragment-highlight'
    block.appendChild(citation)
    addFragment(500, 520, 2000)
    function Harness() {
      useBlockScroll('block-1', {blockRange: {start: 500, end: 520}})
      return null
    }
    act(() => root.render(<Harness />))
    await vi.waitFor(() => expect(scrollCalls).toEqual([{top: 2884, behavior: 'smooth'}]))
  })

  it('ignores a highlighted quoted copy nested inside the source block', async () => {
    const fragment = addFragment(500, 520, 2000)
    const embed = document.createElement('div')
    embed.dataset.contentType = 'embed'
    const copy = fragment.cloneNode() as HTMLElement
    stubRect(copy, 700)
    embed.appendChild(copy)
    block.prepend(embed)
    function Harness() {
      useBlockScroll('block-1', {blockRange: {start: 500, end: 520}})
      return null
    }
    act(() => root.render(<Harness />))
    await vi.waitFor(() => expect(scrollCalls).toEqual([{top: 2884, behavior: 'smooth'}]))
  })

  it('waits for the requested range to render instead of scrolling to an old range', async () => {
    const oldFragment = addFragment(10, 20, 600)
    function Harness() {
      useBlockScroll('block-1', {blockRange: {start: 500, end: 520}})
      return null
    }
    act(() => root.render(<Harness />))
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    expect(scrollCalls).toEqual([])
    oldFragment.remove()
    addFragment(500, 520, 2000)
    await vi.waitFor(() => expect(scrollCalls).toEqual([{top: 2884, behavior: 'smooth'}]))
  })

  it('scrolls when only the fragment range changes within the same block', async () => {
    const fragment = addFragment(10, 20, 600)
    function Harness({start, end}: {start: number; end: number}) {
      useBlockScroll('block-1', {blockRange: {start, end}})
      return null
    }
    act(() => root.render(<Harness start={10} end={20} />))
    await vi.waitFor(() => expect(scrollCalls).toHaveLength(1))
    fragment.remove()
    addFragment(500, 520, 2000)
    act(() => root.render(<Harness start={500} end={520} />))
    await vi.waitFor(() => expect(scrollCalls[1]).toEqual({top: 2884, behavior: 'smooth'}))
  })

  it('falls back to the source block when the rendered range contains no text', async () => {
    block.dataset.blockRange = '500:520'
    function Harness() {
      useBlockScroll('block-1', {blockRange: {start: 500, end: 520}})
      return null
    }
    act(() => root.render(<Harness />))
    await vi.waitFor(() => expect(scrollCalls).toEqual([{top: 1284, behavior: 'smooth'}]))
  })

  it('waits for the source block to mount after navigation', async () => {
    block.remove()
    function Harness() {
      useBlockScroll('block-1')
      return null
    }
    act(() => root.render(<Harness />))
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    expect(scrollCalls).toEqual([])
    scrollContainer.appendChild(block)
    await vi.waitFor(() => expect(scrollCalls).toEqual([{top: 1284, behavior: 'smooth'}]))
  })

  it('does not scroll to a quoted copy when the source block is missing', async () => {
    block.remove()
    const embed = document.createElement('div')
    embed.dataset.contentType = 'embed'
    embed.appendChild(block)
    scrollContainer.appendChild(embed)
    function Harness() {
      useBlockScroll('block-1')
      return null
    }
    act(() => root.render(<Harness />))
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    expect(scrollCalls).toEqual([])
  })

  it('reports a missing block only after content loads, without moving the view', async () => {
    block.remove()
    function Harness({exists}: {exists?: boolean}) {
      useBlockScroll('block-1', {blockExists: exists})
      return <Toaster />
    }
    act(() => root.render(<Harness />))
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    expect(document.body.textContent).not.toContain('Block not found')
    await act(async () => root.render(<Harness exists={false} />))
    await vi.waitFor(() => expect(document.body.textContent).toContain('Block not found'))
    expect(scrollCalls).toEqual([])
    scrollContainer.appendChild(block)
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    expect(scrollCalls).toEqual([])
  })

  it('waits for a nested scroll container to become scrollable', async () => {
    class ResizeObserverMock {
      static instances: ResizeObserverMock[] = []
      observedElements: Element[] = []

      constructor(private callback: ResizeObserverCallback) {
        ResizeObserverMock.instances.push(this)
      }

      observe(element: Element) {
        this.observedElements.push(element)
      }
      unobserve() {}
      disconnect() {}
      trigger() {
        this.callback([], this as unknown as ResizeObserver)
      }
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverMock)
    Object.defineProperty(scrollContainer, 'scrollHeight', {value: 800, configurable: true})
    Object.defineProperty(scrollContainer, 'clientHeight', {value: 800, configurable: true})

    function Harness() {
      useBlockScroll('block-1')
      return null
    }
    act(() => root.render(<Harness />))
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    expect(scrollCalls).toEqual([])
    expect(ResizeObserverMock.instances[0]?.observedElements).toContain(scrollContainer)

    Object.defineProperty(scrollContainer, 'scrollHeight', {value: 5000, configurable: true})
    act(() => ResizeObserverMock.instances[0]?.trigger())
    await vi.waitFor(() => expect(scrollCalls).toEqual([{top: 1284, behavior: 'smooth'}]))
  })

  it('clears the pinned document top bar when the document itself scrolls', () => {
    // Mobile web: no scrolling ancestor, and the top bar is pinned over the page.
    const looseBlock = document.createElement('div')
    looseBlock.id = 'block-2'
    stubRect(looseBlock, 500)
    document.body.appendChild(looseBlock)

    const bar = document.createElement('div')
    bar.setAttribute('data-document-top-bar', '')
    bar.style.position = 'sticky'
    bar.getBoundingClientRect = () => ({top: 0, bottom: 48, left: 0, right: 0, width: 0, height: 48}) as DOMRect
    document.body.appendChild(bar)

    const windowScrollCalls: ScrollToOptions[] = []
    window.scrollTo = ((options: ScrollToOptions) => {
      windowScrollCalls.push(options)
    }) as typeof window.scrollTo
    Object.defineProperty(window, 'scrollY', {value: 200, configurable: true})

    let scrollToBlock: ((blockId: string) => void) | undefined
    function Harness() {
      scrollToBlock = useBlockScroll(null).scrollToBlock
      return null
    }

    act(() => root.render(<Harness />))
    act(() => scrollToBlock?.('block-2'))

    // element top (500) + scrollY (200) - 16px margin - 48px bar
    expect(windowScrollCalls).toEqual([{top: 636, behavior: 'smooth'}])

    looseBlock.remove()
    bar.remove()
  })
})
