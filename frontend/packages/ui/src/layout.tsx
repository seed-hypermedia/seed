import {HMMetadata} from '@seed-hypermedia/client/hm-types'
import {getDocumentContentWidth} from '@shm/shared/utils/document-layout'
import {useIsomorphicLayoutEffect} from '@shm/shared/utils/use-isomorphic-layout-effect'
import {forwardRef, useMemo, useRef, useState} from 'react'
import {ScrollArea} from './components/scroll-area'
import {useMedia} from './use-media'

export const MainWrapper = forwardRef<any, {noScroll?: boolean; children?: React.ReactNode}>(function MainWrapper(
  {children, noScroll = false, ...props},
  ref,
) {
  return (
    <div ref={ref} className="content-wrapper flex flex-1 flex-col" {...props}>
      {noScroll ? (
        children
      ) : (
        // TODO: we cannot remove this ID here because the SlashMenu is referencing this!
        <ScrollArea id="scroll-page-wrapper">{children}</ScrollArea>
      )}
    </div>
  )
})

export type LayoutMode = 'mobile' | 'tablet' | 'desktop'
export type BreakpointConfig = {
  mobileBreakpoint: number
  tabletBreakpoint: number
}

export {documentWidthValues as widthValues} from '@shm/shared/utils/document-layout'

/** Assumed layout width for the desktop viewport class (see {@link useDocumentLayout}). */
export const DESKTOP_ASSUMED_WIDTH = 1440

/** Pure rule shared by the initializer and the ResizeObserver update. */
function computeLayoutBooleans(width: number, contentMaxWidth: number, showSidebarsConfig: boolean | undefined) {
  return {
    showSidebars: Boolean(showSidebarsConfig && width > contentMaxWidth + 100),
    showCollapsed: width < contentMaxWidth + 700,
  }
}

export const useDocumentLayout = (
  config: Partial<
    BreakpointConfig & {
      contentWidth: HMMetadata['contentWidth']
      showSidebars: boolean
      /** Home uses a wider column for the same Small/Medium/Large setting. */
      isHomeDocument: boolean
    }
  > = {},
) => {
  // Always call hooks in the same order
  const elementRef = useRef<HTMLDivElement>(null)
  const media = useMedia()

  // Get content width configuration
  const contentMaxWidth = useMemo(
    () => getDocumentContentWidth(config.contentWidth, config.isHomeDocument),
    [config.contentWidth, config.isHomeDocument],
  )

  // State for layout booleans - only updates when crossing breakpoints
  const [layoutState, setLayoutState] = useState(() => {
    // Initialize from an assumed width derived from the (hinted) first-render
    // media so SSR and the first client paint already use the right layout.
    // When no hint is present (Electron, or the existing layout.test.tsx mock
    // which only returns {gtSm: true}), keep today's {false, true}.
    const assumedWidth = media.gtLg ? DESKTOP_ASSUMED_WIDTH : media.xs ? 390 : null
    if (assumedWidth === null) {
      return {showSidebars: false, showCollapsed: true}
    }
    return computeLayoutBooleans(assumedWidth, contentMaxWidth, config.showSidebars)
  })

  // Keep current width in ref for performance (no re-renders on every pixel change)
  const currentWidthRef = useRef<number>(contentMaxWidth)

  useIsomorphicLayoutEffect(() => {
    // Check if we're in a browser environment
    if (typeof window === 'undefined') {
      console.log('useDocumentLayout: window undefined, skipping effect')
      return
    }

    let element = elementRef.current

    // Function to calculate and update layout if needed
    const updateLayoutIfNeeded = (width: number) => {
      currentWidthRef.current = width

      const {showSidebars: newShowSidebars, showCollapsed: newShowCollapsed} = computeLayoutBooleans(
        width,
        contentMaxWidth,
        config.showSidebars,
      )

      // Only update state if layout actually changed (crossing breakpoints)
      setLayoutState((prevState) => {
        if (prevState.showSidebars !== newShowSidebars || prevState.showCollapsed !== newShowCollapsed) {
          return {
            showSidebars: newShowSidebars,
            showCollapsed: newShowCollapsed,
          }
        }
        return prevState // No change, don't trigger re-render
      })
    }

    // Set initial width if element exists
    if (element) {
      const initialWidth = element.getBoundingClientRect().width
      updateLayoutIfNeeded(initialWidth)
    }

    // Create ResizeObserver to track element size changes
    const resizeObserver = new ResizeObserver((entries) => {
      const observedElement = entries[0]
      if (observedElement) {
        const newWidth = observedElement.contentRect.width
        updateLayoutIfNeeded(newWidth)
      }
    })

    // Set up mutation observer to detect when the element is added to the DOM
    const mutationObserver = new MutationObserver(() => {
      if (elementRef.current && !element) {
        element = elementRef.current

        // Observe the newly found element
        resizeObserver.observe(element)

        // Get initial dimensions and update layout
        const initialWidth = element.getBoundingClientRect().width
        updateLayoutIfNeeded(initialWidth)

        // Once we find the element, no need to continue observing mutations
        mutationObserver.disconnect()
      }
    })

    // Start observing the document for mutations
    mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
    })

    // If element is already available, start observing it immediately
    if (element) {
      resizeObserver.observe(element)
    }

    return () => {
      // Clean up both observers
      resizeObserver.disconnect()
      mutationObserver.disconnect()
    }
  }, [config.contentWidth, config.showSidebars, contentMaxWidth])

  // Return layout properties - now properly reactive to state changes
  return useMemo(
    () => ({
      elementRef,
      width: currentWidthRef,

      showSidebars: layoutState.showSidebars,
      showCollapsed: layoutState.showCollapsed,
      contentMaxWidth,
      sidebarProps: {
        // Empty sidebars balance the layout without blocking block action buttons.
        className: `document-aside flex-1 w-full pt-4 empty:pointer-events-none ${
          layoutState.showCollapsed ? 'px-2' : 'pr-10 pl-4'
        }`,
        style: {
          maxWidth: layoutState.showCollapsed ? 40 : 280,
        },
      },
      mainContentProps: {
        className: 'w-full',
        style: {
          maxWidth: contentMaxWidth,
        },
      },
      wrapperProps: {
        className: `flex mx-auto w-full flex-1 ${layoutState.showSidebars ? 'justify-between' : 'justify-center'}`,
        style: {
          // The 44px adds room for the per-block comment/citation buttons on
          // wider viewports. For sidebar-less layouts (centered, e.g. home
          // docs) it must come from a CSS media query (--doc-gtsm-bonus in
          // hm-prose.css) so the server-rendered center matches the hydrated
          // one; useMedia is false during SSR. Sidebar'd layouts keep the JS
          // value: their main column is edge-anchored by justify-between, so
          // the SSR/first-paint widths already align.
          maxWidth: config.showSidebars
            ? contentMaxWidth +
              (layoutState.showSidebars ? (layoutState.showCollapsed ? 100 : 700) : 0) +
              (media.gtSm ? 44 : 0)
            : `calc(${contentMaxWidth}px + var(--doc-gtsm-bonus, 0px))`,
        },
      },
    }),
    [layoutState.showSidebars, layoutState.showCollapsed, contentMaxWidth, config.showSidebars, media.gtSm],
  )
}
