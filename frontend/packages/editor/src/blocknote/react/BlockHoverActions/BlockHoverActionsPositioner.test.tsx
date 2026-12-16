import {createRoot, Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {BlockHoverActionsState} from '../../core/extensions/BlockHoverActions/BlockHoverActionsPlugin'
import {BlockHoverActionsPositioner} from './BlockHoverActionsPositioner'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

if (typeof PointerEvent === 'undefined') {
  class PolyfillPointerEvent extends MouseEvent {
    public readonly pointerType: string
    public readonly pointerId: number
    constructor(type: string, init?: MouseEventInit & {pointerType?: string; pointerId?: number}) {
      super(type, init)
      this.pointerType = init?.pointerType ?? 'mouse'
      this.pointerId = init?.pointerId ?? 0
    }
  }
  ;(globalThis as any).PointerEvent = PolyfillPointerEvent
}

vi.mock('@shm/shared/models/use-document-machine', () => ({
  useHideOnDocumentScroll: vi.fn(),
}))

type Listener = (state: BlockHoverActionsState) => void

let container: HTMLDivElement
let root: Root
let listeners: Listener[]
let editorDom: HTMLDivElement

beforeEach(() => {
  listeners = []
  editorDom = document.createElement('div')
  container = document.createElement('div')
  document.body.appendChild(editorDom)
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => {
    root.unmount()
  })
  editorDom.remove()
  container.remove()
})

function rect(top: number, right: number): DOMRect {
  return {
    top,
    right,
    bottom: top + 20,
    left: right - 100,
    width: 100,
    height: 20,
    x: right - 100,
    y: top,
    toJSON: () => ({}),
  } as DOMRect
}

function appendPublishedContent(block: HTMLElement) {
  const content = document.createElement('div')
  content.dataset.contentType = 'paragraph'
  content.dataset.revision = 'rev-1'
  block.appendChild(content)
}

function createDocFromEditorDom() {
  return {
    descendants: (callback: (node: any) => void | false) => {
      for (const block of Array.from(editorDom.querySelectorAll('[data-id]'))) {
        const revision = block.querySelector('[data-revision]')?.getAttribute('data-revision') || ''
        const shouldStop = callback({
          type: {name: 'blockNode'},
          attrs: {id: (block as HTMLElement).dataset.id},
          forEach: (childCallback: (child: any) => void) => {
            childCallback({type: {spec: {group: 'block'}}, attrs: {revision}})
          },
        })
        if (shouldStop === false) return
      }
    },
  }
}

function renderPositioner({
  onCopyBlockLink = () => {},
  onStartComment = () => {},
  isBlockReferenceable,
  getCommentCount,
  getCitationCount,
  onOpenCitations,
  doc,
}: {
  onCopyBlockLink?: (blockId: string) => void
  onStartComment?: (blockId: string) => void
  isBlockReferenceable?: (blockId: string) => boolean
  getCommentCount?: (blockId: string) => number | undefined
  getCitationCount?: (blockId: string) => number | undefined
  onOpenCitations?: (blockId: string) => void
  doc?: {descendants: (callback: (node: any) => void | false) => void}
} = {}) {
  const plugin = {
    onUpdate: (listener: Listener) => {
      listeners.push(listener)
      return () => {
        listeners = listeners.filter((item) => item !== listener)
      }
    },
    freeze: vi.fn(),
    unfreeze: vi.fn(),
  }
  const editor = {
    blockHoverActions: plugin,
    prosemirrorView: {dom: editorDom, state: {doc: doc ?? createDocFromEditorDom()}},
  } as any

  act(() => {
    root.render(
      <BlockHoverActionsPositioner
        editor={editor}
        onCopyBlockLink={onCopyBlockLink}
        onStartComment={onStartComment}
        isBlockReferenceable={isBlockReferenceable}
        getCommentCount={getCommentCount}
        getCitationCount={getCitationCount}
        onOpenCitations={onOpenCitations}
      />,
    )
  })

  return {plugin}
}

describe('BlockHoverActionsPositioner', () => {
  it('overlays actions on top of a supernumber badge', () => {
    const block = document.createElement('div')
    block.dataset.id = 'block-1'
    appendPublishedContent(block)
    editorDom.appendChild(block)

    const badge = document.createElement('button')
    badge.className = 'bn-supernumber-badge'
    badge.dataset.blockId = 'block-1'
    Object.defineProperty(badge, 'getBoundingClientRect', {
      value: () => rect(30, 124),
    })
    block.appendChild(badge)

    renderPositioner()

    act(() => {
      listeners[0]({show: true, blockId: 'block-1', referenceRect: rect(30, 100)})
    })

    const copyButton = container.querySelector('[aria-label="Copy block link"]') as HTMLElement
    const card = copyButton.parentElement as HTMLElement
    const wrapper = card.parentElement as HTMLElement

    expect(card.className).toContain('flex-col')
    expect(wrapper.dataset.bnBlockHoverActions).toBe('true')
    expect(wrapper.style.zIndex).toBe('10')
    expect(wrapper.style.left).toBe('24px')
    expect(wrapper.style.paddingLeft).toBe('')
    expect(container.querySelector('[data-bn-block-hover-bridge="true"]')).toBeNull()
    expect(block.classList.contains('bn-block-hover-highlight')).toBe(true)
  })

  it('pins the vertical actions inside the viewport when right placement would overflow', () => {
    Object.defineProperty(window, 'innerWidth', {value: 130, configurable: true})
    const block = document.createElement('div')
    block.dataset.id = 'block-1'
    appendPublishedContent(block)
    editorDom.appendChild(block)

    renderPositioner()

    act(() => {
      listeners[0]({show: true, blockId: 'block-1', referenceRect: rect(30, 100)})
    })

    const copyButton = container.querySelector('[aria-label="Copy block link"]') as HTMLElement
    const wrapper = copyButton.parentElement?.parentElement as HTMLElement

    expect(wrapper.style.right).toBe('4px')
    expect(wrapper.style.left).toBe('')
    expect(wrapper.style.paddingLeft).toBe('')
  })

  it('hides actions when their block scrolls outside the document viewport', () => {
    const viewport = document.createElement('div')
    viewport.dataset.slot = 'scroll-area-viewport'
    Object.defineProperty(viewport, 'getBoundingClientRect', {
      value: () => ({...rect(100, 500), bottom: 500, height: 400}),
    })
    document.body.appendChild(viewport)
    viewport.appendChild(editorDom)

    const block = document.createElement('div')
    block.dataset.id = 'block-1'
    appendPublishedContent(block)
    editorDom.appendChild(block)

    renderPositioner()

    act(() => {
      listeners[0]({show: true, blockId: 'block-1', referenceRect: rect(80, 200)})
    })

    expect(container.querySelector('[data-bn-block-hover-actions="true"]')).toBeNull()
    viewport.remove()
  })

  it('uses ProseMirror block revision state when the DOM has no data-revision attribute', () => {
    const block = document.createElement('div')
    block.dataset.id = 'block-1'
    editorDom.appendChild(block)

    renderPositioner({
      doc: {
        descendants: (callback) => {
          callback({
            type: {name: 'blockNode'},
            attrs: {id: 'block-1'},
            forEach: (childCallback: (child: any) => void) => {
              childCallback({type: {spec: {group: 'block'}}, attrs: {revision: 'rev-1'}})
            },
          })
        },
      },
    })

    act(() => {
      listeners[0]({show: true, blockId: 'block-1', referenceRect: rect(30, 100)})
    })

    expect(container.querySelector('[aria-label="Copy block link"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Start comment"]')).not.toBeNull()
  })

  it('finds ProseMirror revisions inside the normal blockChildren document wrapper', () => {
    const block = document.createElement('div')
    block.dataset.id = 'block-1'
    editorDom.appendChild(block)

    const publishedBlock = {
      type: {name: 'blockNode'},
      attrs: {id: 'block-1'},
      forEach: (childCallback: (child: any) => void) => {
        childCallback({type: {spec: {group: 'block'}}, attrs: {revision: 'rev-1'}})
      },
      children: [],
    }
    const blockChildren = {
      type: {name: 'blockChildren'},
      attrs: {},
      children: [publishedBlock],
    }

    renderPositioner({
      doc: {
        descendants: (callback) => {
          const visit = (node: any) => {
            if (callback(node) === false) return
            node.children?.forEach(visit)
          }
          visit(blockChildren)
        },
      },
    })

    act(() => {
      listeners[0]({show: true, blockId: 'block-1', referenceRect: rect(30, 100)})
    })

    expect(container.querySelector('[aria-label="Copy block link"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Start comment"]')).not.toBeNull()
  })

  it('hides actions for blocks without a revision', () => {
    const block = document.createElement('div')
    block.dataset.id = 'block-1'
    const content = document.createElement('div')
    content.dataset.contentType = 'paragraph'
    block.appendChild(content)
    editorDom.appendChild(block)

    renderPositioner()

    act(() => {
      listeners[0]({show: true, blockId: 'block-1', referenceRect: rect(30, 100)})
    })

    expect(container.querySelector('[aria-label="Copy block link"]')).toBeNull()
    expect(container.querySelector('[aria-label="Start comment"]')).toBeNull()
  })

  it('shows actions for revised blocks that pass the caller-provided referenceable predicate', () => {
    const block = document.createElement('div')
    block.dataset.id = 'block-1'
    appendPublishedContent(block)
    editorDom.appendChild(block)

    renderPositioner({isBlockReferenceable: (blockId) => blockId === 'block-1'})

    act(() => {
      listeners[0]({show: true, blockId: 'block-1', referenceRect: rect(30, 100)})
    })

    expect(container.querySelector('[aria-label="Copy block link"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Start comment"]')).not.toBeNull()
  })

  it('lets the caller-provided predicate allow a block without a current revision', () => {
    const block = document.createElement('div')
    block.dataset.id = 'block-1'
    editorDom.appendChild(block)

    renderPositioner({isBlockReferenceable: () => true})

    act(() => {
      listeners[0]({show: true, blockId: 'block-1', referenceRect: rect(30, 100)})
    })

    expect(container.querySelector('[aria-label="Copy block link"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Start comment"]')).not.toBeNull()
  })

  it('keeps editor focus stable when pressing hover action buttons', () => {
    const block = document.createElement('div')
    block.dataset.id = 'block-1'
    appendPublishedContent(block)
    editorDom.appendChild(block)

    const onCopyBlockLink = vi.fn()
    const onStartComment = vi.fn()
    renderPositioner({onCopyBlockLink, onStartComment})

    act(() => {
      listeners[0]({show: true, blockId: 'block-1', referenceRect: rect(30, 100)})
    })

    const copyButton = container.querySelector('[aria-label="Copy block link"]') as HTMLElement
    const mouseDown = new MouseEvent('mousedown', {bubbles: true, cancelable: true})

    expect(copyButton.dispatchEvent(mouseDown)).toBe(false)
    expect(mouseDown.defaultPrevented).toBe(true)

    copyButton.click()
    ;(container.querySelector('[aria-label="Start comment"]') as HTMLElement).click()

    expect(onCopyBlockLink).toHaveBeenCalledWith('block-1')
    expect(onStartComment).toHaveBeenCalledWith('block-1')
  })

  it('renders the hovered block comment count under the comment button', () => {
    const block = document.createElement('div')
    block.dataset.id = 'block-1'
    appendPublishedContent(block)
    editorDom.appendChild(block)

    renderPositioner({getCommentCount: (blockId) => (blockId === 'block-1' ? 147 : 0)})

    act(() => {
      listeners[0]({show: true, blockId: 'block-1', referenceRect: rect(30, 100)})
    })

    expect(container.querySelector('[aria-label="Start comment"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="147 comments"]')?.textContent).toBe('147')
  })

  it('renders a citation action with the hovered block citation count', () => {
    const block = document.createElement('div')
    block.dataset.id = 'block-1'
    appendPublishedContent(block)
    editorDom.appendChild(block)
    const onOpenCitations = vi.fn()

    renderPositioner({
      getCitationCount: (blockId) => (blockId === 'block-1' ? 14 : 0),
      onOpenCitations,
    })

    act(() => {
      listeners[0]({show: true, blockId: 'block-1', referenceRect: rect(30, 100)})
    })

    const button = container.querySelector('[aria-label="Open 14 citations"]') as HTMLElement
    expect(button).not.toBeNull()
    expect(button.textContent).toContain('14')

    button.click()
    expect(onOpenCitations).toHaveBeenCalledWith('block-1')
  })

  it('stops pointer down on the card so touch taps do not propagate to the editor surface', () => {
    const block = document.createElement('div')
    block.dataset.id = 'block-1'
    appendPublishedContent(block)
    editorDom.appendChild(block)

    const onStartComment = vi.fn()
    renderPositioner({onStartComment})

    act(() => {
      listeners[0]({show: true, blockId: 'block-1', referenceRect: rect(30, 100)})
    })

    const commentButton = container.querySelector('[aria-label="Start comment"]') as HTMLElement
    const pointerDown = new PointerEvent('pointerdown', {bubbles: true, cancelable: true})

    expect(commentButton.dispatchEvent(pointerDown)).toBe(false)
    expect(pointerDown.defaultPrevented).toBe(true)
  })

  it('hides the comment count when the hovered block has no comments', () => {
    const block = document.createElement('div')
    block.dataset.id = 'block-1'
    appendPublishedContent(block)
    editorDom.appendChild(block)

    renderPositioner({getCommentCount: () => 0})

    act(() => {
      listeners[0]({show: true, blockId: 'block-1', referenceRect: rect(30, 100)})
    })

    expect(container.querySelector('[aria-label="Start comment"]')).not.toBeNull()
    expect(container.querySelector('[aria-label$="comments"]')).toBeNull()
  })

  it('pins the vertical actions clear of the scroll-area vertical scrollbar', () => {
    const originalInnerWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', {value: 700, configurable: true})
    try {
      const scrollArea = document.createElement('div')
      scrollArea.dataset.slot = 'scroll-area'
      const viewport = document.createElement('div')
      viewport.dataset.slot = 'scroll-area-viewport'
      Object.defineProperty(viewport, 'getBoundingClientRect', {
        value: () => ({
          top: 0,
          right: 698,
          bottom: 800,
          left: 2,
          width: 696,
          height: 800,
          x: 2,
          y: 0,
          toJSON: () => ({}),
        }),
      })
      const scrollbar = document.createElement('div')
      scrollbar.dataset.slot = 'scroll-area-scrollbar'
      scrollbar.dataset.orientation = 'vertical'
      Object.defineProperty(scrollbar, 'getBoundingClientRect', {
        value: () => ({
          top: 0,
          right: 698,
          bottom: 800,
          left: 688,
          width: 10,
          height: 800,
          x: 688,
          y: 0,
          toJSON: () => ({}),
        }),
      })
      scrollArea.appendChild(viewport)
      scrollArea.appendChild(scrollbar)
      document.body.appendChild(scrollArea)
      viewport.appendChild(editorDom)

      const block = document.createElement('div')
      block.dataset.id = 'block-1'
      appendPublishedContent(block)
      editorDom.appendChild(block)

      renderPositioner()

      act(() => {
        listeners[0]({show: true, blockId: 'block-1', referenceRect: rect(30, 682)})
      })

      const copyButton = container.querySelector('[aria-label="Copy block link"]') as HTMLElement
      const wrapper = copyButton.parentElement?.parentElement as HTMLElement

      expect(wrapper.style.right).toBe('16px')
      expect(wrapper.style.left).toBe('')
      scrollArea.remove()
    } finally {
      Object.defineProperty(window, 'innerWidth', {value: originalInnerWidth, configurable: true})
    }
  })

  it('pins the vertical actions clear of a scroll area narrower than the window', () => {
    const originalInnerWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', {value: 1200, configurable: true})
    try {
      const scrollArea = document.createElement('div')
      scrollArea.dataset.slot = 'scroll-area'
      const viewport = document.createElement('div')
      viewport.dataset.slot = 'scroll-area-viewport'
      Object.defineProperty(viewport, 'getBoundingClientRect', {
        value: () => ({
          top: 0,
          right: 900,
          bottom: 800,
          left: 2,
          width: 898,
          height: 800,
          x: 2,
          y: 0,
          toJSON: () => ({}),
        }),
      })
      const scrollbar = document.createElement('div')
      scrollbar.dataset.slot = 'scroll-area-scrollbar'
      scrollbar.dataset.orientation = 'vertical'
      Object.defineProperty(scrollbar, 'getBoundingClientRect', {
        value: () => ({
          top: 0,
          right: 900,
          bottom: 800,
          left: 890,
          width: 10,
          height: 800,
          x: 890,
          y: 0,
          toJSON: () => ({}),
        }),
      })
      scrollArea.appendChild(viewport)
      scrollArea.appendChild(scrollbar)
      document.body.appendChild(scrollArea)
      viewport.appendChild(editorDom)

      const block = document.createElement('div')
      block.dataset.id = 'block-1'
      appendPublishedContent(block)
      editorDom.appendChild(block)

      renderPositioner()

      act(() => {
        listeners[0]({show: true, blockId: 'block-1', referenceRect: rect(30, 860)})
      })

      const copyButton = container.querySelector('[aria-label="Copy block link"]') as HTMLElement
      const wrapper = copyButton.parentElement?.parentElement as HTMLElement

      expect(wrapper.style.right).toBe('314px')
      expect(wrapper.style.left).toBe('')
      scrollArea.remove()
    } finally {
      Object.defineProperty(window, 'innerWidth', {value: originalInnerWidth, configurable: true})
    }
  })
})
