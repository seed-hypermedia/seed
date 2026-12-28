import type {BlockRange} from '@seed-hypermedia/client/hm-types'
import {useCallback, useEffect, useLayoutEffect, useRef} from 'react'
import {toast} from './toast'

// Use useLayoutEffect on client, useEffect on server (SSR safe)
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

/** Controls source-block scrolling and repeated navigation to the same block. */
export type BlockScrollOptions = {
  /** Block position when scrolling ('start' | 'center') */
  block?: ScrollLogicalPosition
  /** Scroll behavior ('smooth' | 'instant') */
  behavior?: ScrollBehavior
  /** A new navigation can select the same block after the reader has scrolled away. */
  navigationKey?: unknown
  /** False only after the source content has loaded and the block is absent. */
  blockExists?: boolean
  /** Text fragment within the source block, resolved by the editor's highlight plugin. */
  blockRange?: BlockRange | null
}

// Breathing room above the target block. Nothing is pinned over the scroll
// container anymore, so this only keeps the block off the very top edge.
const SCROLL_TOP_MARGIN = 16

/**
 * Height the document top bar covers when it is pinned over the scrolling
 * document, which only happens on mobile web where the document itself scrolls.
 */
function pinnedTopBarHeight(): number {
  const bar = document.querySelector<HTMLElement>('[data-document-top-bar]')
  if (!bar || window.getComputedStyle(bar).position !== 'sticky') return 0
  return bar.getBoundingClientRect().height
}

/** Scrolls the window so the element clears both the pinned top bar and the top edge. */
function scrollWindowToElement(element: HTMLElement, behavior: ScrollBehavior | undefined) {
  const top = element.getBoundingClientRect().top + window.scrollY - SCROLL_TOP_MARGIN - pinnedTopBarHeight()
  window.scrollTo({top: Math.max(top, 0), behavior})
}

/** Finds the source block without selecting a quoted copy inside an embed. */
function findSourceBlock(blockId: string): HTMLElement | null {
  for (const element of Array.from(document.querySelectorAll<HTMLElement>('[data-node-type="blockNode"][data-id]'))) {
    if (element.dataset.id === blockId && !element.closest('[data-content-type="embed"]')) return element
  }
  return (
    Array.from(document.querySelectorAll<HTMLElement>('[id]')).find(
      (element) => element.id === blockId && !element.closest('[data-content-type="embed"]'),
    ) ?? null
  )
}

function findOverflowContainer(element: HTMLElement, requireScrollable = false): HTMLElement | null {
  let parent = element.parentElement
  while (parent) {
    const overflowY = window.getComputedStyle(parent).overflowY
    if (
      (overflowY === 'auto' || overflowY === 'scroll') &&
      (!requireScrollable || parent.scrollHeight > parent.clientHeight)
    ) {
      return parent
    }
    parent = parent.parentElement
  }
  return null
}

function isElementVisible(element: HTMLElement, container?: HTMLElement): boolean {
  const elementRect = element.getBoundingClientRect()
  if (container) {
    const containerRect = container.getBoundingClientRect()
    const visibleTop = Math.max(containerRect.top, 0)
    const visibleBottom = Math.min(containerRect.bottom, window.innerHeight)
    return elementRect.bottom > visibleTop && elementRect.top < visibleBottom
  }
  return elementRect.bottom > 0 && elementRect.top < window.innerHeight
}

function scrollContainerToElement(
  scrollContainer: HTMLElement,
  element: HTMLElement,
  behavior: ScrollBehavior | undefined,
) {
  const containerRect = scrollContainer.getBoundingClientRect()
  const elementRect = element.getBoundingClientRect()
  const scrollTop = scrollContainer.scrollTop + elementRect.top - containerRect.top - SCROLL_TOP_MARGIN
  scrollContainer.scrollTo({top: scrollTop, behavior})
}

function scrollElementToPosition(
  element: HTMLElement,
  behavior: ScrollBehavior | undefined,
  block: ScrollLogicalPosition | undefined,
) {
  const scrollContainer = findOverflowContainer(element, true)
  if (scrollContainer) {
    scrollContainerToElement(scrollContainer, element, behavior)
  } else if (block === 'start') {
    scrollWindowToElement(element, behavior)
  } else {
    element.scrollIntoView({behavior, block})
  }
}

/** Scrolls to a block shown inside an embed, or to the embed itself while that block is not on the page. */
export function scrollToEmbeddedBlock(embedBlockId: string, blockId: string) {
  const embed = findSourceBlock(embedBlockId)
  if (!embed) return
  const embedded = Array.from(embed.querySelectorAll<HTMLElement>('[id]')).find((element) => element.id === blockId)
  scrollElementToPosition(embedded ?? embed, 'smooth', 'start')
}

const defaultOptions: BlockScrollOptions = {
  block: 'start',
  behavior: 'smooth',
}

/**
 * Hook for scrolling to blocks with deduplication to prevent double-scrolling.
 *
 * Handles two scenarios:
 * 1. Manual scroll (user clicks block/outline) - call scrollToBlock()
 * 2. Route-based scroll (URL blockRef changes) - handled by useEffect
 *
 * The lastScrolledBlockRef pattern prevents the useEffect from
 * re-scrolling when the URL updates after a manual scroll.
 *
 * @example
 * // In document page component
 * const {scrollToBlock} = useBlockScroll(blockRef)
 *
 * // When user clicks outline item
 * const onActivateBlock = (blockId: string) => {
 *   scrollToBlock(blockId)
 *   navigate({...route, id: {...id, blockRef: blockId}})
 * }
 */
export function useBlockScroll(blockRef: string | null | undefined, options: BlockScrollOptions = {}) {
  const {block, behavior, navigationKey, blockExists, blockRange} = {...defaultOptions, ...options}
  const rangeKey = blockRange && 'start' in blockRange ? `${blockRange.start}:${blockRange.end}` : null
  const lastScrolledBlockRef = useRef<string | null>(null)

  // Scroll to blockRef when it changes via URL (e.g., clicking embed in panel, initial load)
  // Skip if we just scrolled manually via scrollToBlock to avoid double scroll
  // Use layout effect to run as early as possible
  useIsomorphicLayoutEffect(() => {
    if (!blockRef || blockRef === lastScrolledBlockRef.current) {
      lastScrolledBlockRef.current = null
      return
    }

    if (blockExists === false) {
      toast.error('Block not found')
      return
    }

    let resizeObservedElement: HTMLElement | null = null
    let mutationObserver: MutationObserver | null = null
    let resizeObserver: ResizeObserver | null = null

    const disconnectObservers = () => {
      mutationObserver?.disconnect()
      resizeObserver?.disconnect()
    }

    const scrollToElement = () => {
      const sourceBlock = findSourceBlock(blockRef)
      if (!sourceBlock) return false
      // BlockHighlightPlugin marks the resolved range, including empty ranges.
      // Wait for that exact range so a previous highlight cannot win a navigation
      // race. Citation highlights share the visual class but not this marker.
      if (rangeKey && sourceBlock.dataset.blockRange !== rangeKey) return false
      const fragment =
        rangeKey &&
        Array.from(sourceBlock.querySelectorAll<HTMLElement>('[data-range-focus="true"]')).find(
          (element) => !element.closest('[data-content-type="embed"]'),
        )
      const element = fragment || sourceBlock

      if (resizeObserver && resizeObservedElement !== element) {
        resizeObservedElement = element
        resizeObserver.disconnect()
        resizeObserver.observe(element)
        let parent = element.parentElement
        while (parent) {
          resizeObserver.observe(parent)
          parent = parent.parentElement
        }
      }

      const scrollContainer = findOverflowContainer(element)
      if (scrollContainer) {
        if (scrollContainer.scrollHeight <= scrollContainer.clientHeight) {
          return isElementVisible(element, scrollContainer)
        }
        scrollContainerToElement(scrollContainer, element, behavior)
        return true
      }

      if (isElementVisible(element)) return true
      const scrollingElement = document.scrollingElement || document.documentElement
      if (scrollingElement.scrollHeight <= window.innerHeight) return false
      if (block === 'start') {
        scrollWindowToElement(element, behavior)
      } else {
        element.scrollIntoView({behavior, block})
      }
      return true
    }

    const attemptScroll = () => {
      if (scrollToElement()) disconnectObservers()
    }

    // The editor may mount after the route. Observe its arrival instead of
    // stopping after a fixed retry window on slow documents.
    mutationObserver = new MutationObserver(attemptScroll)
    if (typeof ResizeObserver !== 'undefined') resizeObserver = new ResizeObserver(attemptScroll)
    const rafId = requestAnimationFrame(() => {
      if (scrollToElement()) disconnectObservers()
      else mutationObserver?.observe(document.body, {childList: true, subtree: true, attributes: true})
    })
    return () => {
      cancelAnimationFrame(rafId)
      disconnectObservers()
    }
  }, [blockRef, rangeKey, behavior, block, navigationKey, blockExists])

  // Call this when manually scrolling to prevent double-scroll from effect
  const scrollToBlock = useCallback(
    (blockId: string) => {
      lastScrolledBlockRef.current = blockId
      const element = findSourceBlock(blockId)
      if (element) scrollElementToPosition(element, behavior, block)
    },
    [behavior, block],
  )

  return {scrollToBlock}
}
