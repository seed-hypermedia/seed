// @vitest-environment jsdom
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {UniversalAppProvider} from '@shm/shared/routing'
import type {ReactNode} from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {DocumentMetadataView} from '../document-metadata-view'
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

const WHY = 'Set when the thing was created.'
const metadata = {name: 'Zed', server: 'https://agents.example', note: 'free to change'}

function render(onMetadata = vi.fn()) {
  act(() =>
    root.render(
      <AppShell>
        <DocumentMetadataView metadata={metadata as any} canEdit onMetadata={onMetadata} lockedFields={{server: WHY}} />
      </AppShell>,
    ),
  )
  return onMetadata
}

/** Sets a controlled input or textarea the way typing does, so React sees the change. */
function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value)
  act(() => {
    element.dispatchEvent(new Event('input', {bubbles: true}))
  })
}

const button = (label: string) =>
  Array.from(container.querySelectorAll('button')).find(
    (candidate) => candidate.textContent?.includes(label) || candidate.getAttribute('aria-label') === label,
  )

/** A field the caller locks is shown with its reason and cannot be changed from this view. */
describe('DocumentMetadataView: locked fields', () => {
  it('shows a locked field as text with the reason, and leaves the other fields editable', () => {
    render()
    const text = container.textContent ?? ''
    expect(text).toContain('server')
    expect(text).toContain('https://agents.example')
    expect(text).toContain(WHY)
    const values = Array.from(container.querySelectorAll('input, textarea')).map(
      (field) => (field as HTMLInputElement).value,
    )
    expect(values).toContain('free to change')
    expect(values).not.toContain('https://agents.example')
  })

  it('refuses a JSON edit that changes or removes a locked field, with the reason', () => {
    const onMetadata = render()
    act(() => button('Edit as JSON')!.click())
    const area = container.querySelector('textarea')!
    type(area, JSON.stringify({...metadata, server: 'https://elsewhere.example'}))
    expect(container.textContent).toContain(`“server” cannot be changed. ${WHY}`)
    expect(button('Apply changes')).toBeUndefined()
    type(area, JSON.stringify({name: 'Zed', note: 'free to change'}))
    expect(container.textContent).toContain(`“server” cannot be changed. ${WHY}`)
    expect(onMetadata).not.toHaveBeenCalled()
  })

  it('still applies a JSON edit of the other fields', () => {
    const onMetadata = render()
    act(() => button('Edit as JSON')!.click())
    type(container.querySelector('textarea')!, JSON.stringify({...metadata, note: 'changed'}))
    act(() => button('Apply changes')!.click())
    expect(onMetadata.mock.calls).toEqual([[{note: 'changed'}]])
  })
})
