// @vitest-environment jsdom
import {act} from 'react-dom/test-utils'
import {createRoot, type Root} from 'react-dom/client'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {useDocumentLayout} from '../layout'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../use-media', () => ({useMedia: () => ({gtSm: true})}))

class ResizeObserverStub {
  observe() {}
  disconnect() {}
}

globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver

let container: HTMLDivElement
let root: Root

beforeEach(() => {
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
})
