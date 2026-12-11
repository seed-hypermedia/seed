// @vitest-environment jsdom
import {act} from 'react-dom/test-utils'
import {createRoot, type Root} from 'react-dom/client'
import {afterEach, beforeEach, expect, it} from 'vitest'
import {CommentDraftReferenceProvider, useCommentDraftReferences} from './comments-service-provider'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
let queue: ReturnType<typeof useCommentDraftReferences>
function SidebarAndQueue() {
  queue = useCommentDraftReferences()
  return (
    <aside data-testid="sidebar">
      <div data-testid="viewport" />
    </aside>
  )
}
function Page({documentId}: {documentId: string}) {
  return (
    <CommentDraftReferenceProvider documentId={documentId}>
      <SidebarAndQueue />
    </CommentDraftReferenceProvider>
  )
}
beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

it('keeps the sidebar and viewport while resetting only another document’s pending references', () => {
  act(() => root.render(<Page documentId="site/one" />))
  const aside = container.querySelector('aside')!
  const viewport = container.querySelector('[data-testid="viewport"]') as HTMLElement
  viewport.scrollTop = 140
  act(() => queue!.appendReference({documentId: 'site/one', link: 'hm://site/one'}))
  expect(queue!.references).toHaveLength(1)

  act(() => root.render(<Page documentId="site/two" />))
  expect(container.querySelector('aside')).toBe(aside)
  expect(container.querySelector('[data-testid="viewport"]')).toBe(viewport)
  expect(viewport.scrollTop).toBe(140)
  expect(queue!.references).toEqual([])
  act(() => queue!.appendReference({documentId: 'site/two', link: 'hm://site/two'}))
  expect(queue!.references).toEqual([{documentId: 'site/two', link: 'hm://site/two'}])
})

it('discards unconsumed references when leaving and returning to a document', () => {
  act(() => root.render(<Page documentId="site/one" />))
  const sidebar = container.querySelector('aside')!
  const oldQueue = queue!
  act(() => oldQueue.appendReference({documentId: 'site/one', link: 'hm://site/old'}))
  expect(queue!.references).toHaveLength(1)

  act(() => root.render(<Page documentId="site/two" />))
  expect(queue!.references).toEqual([])
  act(() => root.render(<Page documentId="site/one" />))
  expect(queue!.references).toEqual([])
  expect(container.querySelector('aside')).toBe(sidebar)

  const fresh = {documentId: 'site/one', link: 'hm://site/new'}
  act(() => queue!.appendReference(fresh))
  act(() => oldQueue.consumeReference(fresh))
  act(() => oldQueue.appendReference({documentId: 'site/one', link: 'hm://site/late'}))
  expect(queue!.references).toEqual([fresh])
  act(() => queue!.consumeReference(fresh))
  expect(queue!.references).toEqual([])
})
