// @vitest-environment jsdom
import {act} from 'react-dom/test-utils'
import {createRoot, type Root} from 'react-dom/client'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {useDocumentLayout} from '../layout'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

// Default mock keeps today's {gtSm: true} (no gtLg/xs) → {false, true}.
const {useMediaMock, VIEWPORT_CLASS_MEDIA} = vi.hoisted(() => {
  return {
    useMediaMock: vi.fn(() => ({gtSm: true})),
    VIEWPORT_CLASS_MEDIA: {
      mobile: {
        xs: true,
        gtXs: false,
        sm: true,
        gtSm: false,
        md: true,
        gtMd: false,
        lg: true,
        gtLg: false,
        short: false,
        tall: false,
        hoverNone: true,
        pointerCoarse: true,
      },
      desktop: {
        xs: false,
        gtXs: true,
        sm: false,
        gtSm: true,
        md: false,
        gtMd: true,
        lg: false,
        gtLg: true,
        short: false,
        tall: false,
        hoverNone: false,
        pointerCoarse: false,
      },
    },
  }
})
vi.mock('../use-media', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    useMedia: useMediaMock,
    VIEWPORT_CLASS_MEDIA,
  }
})

class ResizeObserverStub {
  observe() {}
  disconnect() {}
}

globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  useMediaMock.mockReturnValue({gtSm: true})
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function LayoutHarness({
  config = {contentWidth: 'M', showSidebars: true},
}: {
  config?: Parameters<typeof useDocumentLayout>[0]
}) {
  const layout = useDocumentLayout(config)

  return (
    <div ref={layout.elementRef}>
      <div data-testid="document-wrapper" {...layout.wrapperProps}>
        <div data-testid="document-column" {...layout.mainContentProps} />
      </div>
    </div>
  )
}

describe('useDocumentLayout', () => {
  it.each([
    {contentWidth: 'S', document: 600, home: 700},
    {contentWidth: 'M', document: 700, home: 900},
    {contentWidth: 'L', document: 900, home: 1100},
    {contentWidth: undefined, document: 700, home: 900},
  ] as const)('uses different home and document widths for $contentWidth', ({contentWidth, document, home}) => {
    for (const isHomeDocument of [false, true, false]) {
      act(() => root.render(<LayoutHarness config={{contentWidth, isHomeDocument, showSidebars: false}} />))
      const column = container.querySelector<HTMLElement>('[data-testid="document-column"]')!
      expect(column.style.maxWidth).toBe(`${isHomeDocument ? home : document}px`)
    }
  })

  it('centers the document column when the viewport has no room for sidebars', () => {
    act(() => root.render(<LayoutHarness />))

    expect(container.querySelector('[data-testid="document-wrapper"]')?.className).toContain('justify-center')
  })

  it('uses the sidebar layout on the first render when a desktop hint is present', () => {
    useMediaMock.mockReturnValue(VIEWPORT_CLASS_MEDIA.desktop)
    // jsdom's getBoundingClientRect returns 0; give the measured element a wide
    // width so the layout effect keeps the sidebar layout from the initializer.
    const originalGBCR = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = function () {
      // The layout effect measures the ref'd container (LayoutHarness's outer div).
      if (this === container.firstChild) {
        return {width: 1440, height: 800, x: 0, y: 0, top: 0, left: 0, bottom: 800, right: 1440, toJSON: () => ({})}
      }
      return originalGBCR.call(this)
    }
    try {
      act(() => root.render(<LayoutHarness />))
      const wrapper = container.querySelector('[data-testid="document-wrapper"]') as HTMLElement
      expect(wrapper.className).toContain('justify-between')
      // Sidebar maxWidth is 280 when not collapsed; the desktop hint (1440 > 700+700) is not collapsed.
      expect(wrapper.style.maxWidth).not.toBe('')
    } finally {
      Element.prototype.getBoundingClientRect = originalGBCR
    }
  })
})
