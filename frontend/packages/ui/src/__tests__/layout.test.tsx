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

function LayoutHarness() {
  const layout = useDocumentLayout({contentWidth: 'M', showSidebars: true})

  return (
    <div ref={layout.elementRef}>
      <div data-testid="document-wrapper" {...layout.wrapperProps} />
    </div>
  )
}

describe('useDocumentLayout', () => {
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
