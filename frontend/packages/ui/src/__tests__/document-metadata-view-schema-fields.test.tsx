// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {UniversalAppProvider} from '@shm/shared/routing'
import type {ReactNode} from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {DocumentMetadataView} from '../document-metadata-view'
import {HM_SCHEMAS} from '../schema/engine'
import {metadataSchemaOf} from '../schema/schema-resolve'
import {TooltipProvider} from '../tooltip'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  vi.setConfig({testTimeout: 20_000})
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const testClient = new QueryClient({defaultOptions: {queries: {retry: false}}})
function AppShell({children}: {children: ReactNode}) {
  return (
    <QueryClientProvider client={testClient}>
      <UniversalAppProvider openUrl={() => {}} openRoute={null} universalClient={{request: async () => null} as any}>
        <TooltipProvider>{children}</TooltipProvider>
      </UniversalAppProvider>
    </QueryClientProvider>
  )
}

// example/character-doc: born + role required; died, home, faction (…) optional.
const character = () => metadataSchemaOf(HM_SCHEMAS['example/character-doc'])!

describe('DocumentMetadataView: fields the attributes schema declares', () => {
  it('shows the optional schema fields to a writer without adding them, and stages nothing', () => {
    const onMetadata = vi.fn()
    act(() =>
      root.render(
        <AppShell>
          <DocumentMetadataView
            metadata={{name: 'Ada', born: '1815-12-10'} as any}
            canEdit
            onMetadata={onMetadata}
            conformanceSchema={character()}
          />
        </AppShell>,
      ),
    )
    const text = container.textContent ?? ''
    for (const key of ['born', 'role', 'died', 'home', 'faction']) expect(text).toContain(key)
    // required first, then optional in schema order
    expect(text.indexOf('role')).toBeLessThan(text.indexOf('died'))
    expect(text.indexOf('died')).toBeLessThan(text.indexOf('home'))
    expect(onMetadata.mock.calls).toEqual([])
  })

  it('highlights the exact URL-targeted attribute and scrolls it into view', () => {
    const scrollIntoView = vi.fn()
    const original = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = scrollIntoView
    try {
      act(() =>
        root.render(
          <AppShell>
            <DocumentMetadataView
              metadata={{status: 'In Progress', other: 'unchanged'} as any}
              canEdit
              onMetadata={vi.fn()}
              highlightAttribute="status"
            />
          </AppShell>,
        ),
      )
      const row = container.querySelector('[data-attribute-key="status"]')
      expect(row).not.toBeNull()
      expect(row?.className).toContain('bg-highlight')
      expect(container.querySelector('[data-attribute-key="other"]')).toBeNull()
      expect(scrollIntoView).toHaveBeenCalledWith({block: 'center'})
    } finally {
      HTMLElement.prototype.scrollIntoView = original
    }
  })

  it('does not highlight a differently-cased attribute key', () => {
    act(() =>
      root.render(
        <AppShell>
          <DocumentMetadataView metadata={{status: 'In Progress'} as any} highlightAttribute="Status" />
        </AppShell>,
      ),
    )
    expect(container.querySelector('[data-attribute-key]')).toBeNull()
  })

  it('shows readers every schema field, with "not set" for the missing ones', () => {
    act(() =>
      root.render(
        <AppShell>
          <DocumentMetadataView metadata={{name: 'Ada', born: '1815-12-10'} as any} conformanceSchema={character()} />
        </AppShell>,
      ),
    )
    const labels = [...container.querySelectorAll('dt')].map((dt) => dt.textContent)
    expect(labels).toEqual(expect.arrayContaining(['born', 'role', 'died', 'home', 'faction']))
    expect(container.textContent).toContain('1815-12-10')
    expect(container.textContent).toContain('not set')
  })
})
