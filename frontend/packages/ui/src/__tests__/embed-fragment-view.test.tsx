// @vitest-environment jsdom
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import type {HMBlockNode} from '@seed-hypermedia/client/hm-types'
import {hmId, packHmId, unpackHmId} from '@shm/shared/utils/entity-id-url'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {BlockEmbedContent} from '../embed-views'
import {ContentEmbed} from '../content-embed'
import {CommentContentContext, ReadOnlyViewerProvider} from '@shm/shared/readonly-viewer-context'
import {CommentContent, QuotedDocBlock} from '../comments'
import type {HMComment, HMDocument} from '@seed-hypermedia/client/hm-types'
import type {NavRoute} from '@shm/shared'
import {TooltipProvider} from '../tooltip'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
;(globalThis as typeof globalThis & {React?: typeof React; IS_REACT_ACT_ENVIRONMENT?: boolean}).React = React
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

const {source, navigated} = vi.hoisted(() => ({
  source: {
    metadata: {},
    authors: [],
    version: 'version-1',
    content: [
      {block: {id: 'source', type: 'Paragraph', text: 'Before fragment after', attributes: {}, annotations: []}},
    ],
  },
  navigated: {href: '', route: null as NavRoute | null, newWindow: false},
}))

vi.mock('@shm/shared/models/entity', () => ({
  useResolvedHmId: (url: string) => ({id: unpackHmId(url), isLoading: false, error: null}),
  useResource: (id: ReturnType<typeof hmId> | undefined) => ({
    data: id?.path?.[0] === 'comment' ? {type: 'comment', comment} : {type: 'document', id, document: source},
    isLoading: false,
  }),
  useAccount: () => ({}),
}))
vi.mock('@shm/shared/utils/navigation', () => ({
  useNavigate: () => () => {},
  useNavRoute: () => ({key: 'document', id: hmId('parent')}),
}))
vi.mock('@shm/shared/routing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shm/shared/routing')>()
  return {
    ...actual,
    useUniversalAppContext: () => ({}),
    useRouteLink: (route: NavRoute | null) => {
      const href =
        route?.key === 'comments'
          ? actual.routeToHref(route)
          : route?.key === 'document'
            ? packHmId(route.id)
            : undefined
      return {
        href,
        onClick: (event: React.MouseEvent) => {
          event.preventDefault()
          navigated.href = href || ''
          navigated.route = route
          navigated.newWindow = event.ctrlKey || event.metaKey || event.shiftKey
        },
      }
    },
  }
})
vi.mock('../highlight-context', () => ({useHighlighter: () => () => ({})}))

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  navigated.href = ''
  navigated.route = null
  navigated.newWindow = false
  container = document.createElement('div')
  document.body.appendChild(container)
  // BlockEmbedContent reads the query client (to look up the newest version holding a quoted block).
  const reactRoot = createRoot(container)
  const queryClient = new QueryClient({defaultOptions: {queries: {retry: false}}})
  root = {
    render: (node: React.ReactNode) =>
      reactRoot.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>),
    unmount: () => reactRoot.unmount(),
  } as Root
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  window.getSelection()?.removeAllRanges()
})

function renderFragment(start = 7, end = 15, inComment = true) {
  const id = hmId('author', {
    path: ['document'],
    version: 'version-1',
    latest: false,
    blockRef: 'source',
    blockRange: {start, end},
  })
  act(() => {
    root.render(
      <CommentContentContext.Provider value={inComment}>
        <TooltipProvider>
          <ReadOnlyViewerProvider value={TestCommentViewer}>
            <BlockEmbedContent
              block={{id: 'embed', type: 'Embed', link: packHmId(id), attributes: {view: 'Content'}}}
              parentBlockId={null}
            />
          </ReadOnlyViewerProvider>
        </TooltipProvider>
      </CommentContentContext.Provider>,
    )
  })
  return id
}

describe('fragment embed interactions', () => {
  it('keeps document embeds expanded outside comments', () => {
    renderFragment(7, 15, false)
    expect(container.querySelector('p')?.textContent).toBe('Before fragment after')
    expect(container.querySelector('button')).toBeNull()
  })

  it('opens the exact fragment source in a new tab on middle-click', () => {
    const id = renderFragment()
    const event = new MouseEvent('auxclick', {bubbles: true, cancelable: true, button: 1})
    act(() => {
      container.querySelector('p')!.dispatchEvent(event)
    })
    expect(navigated.href).toBe(packHmId(id))
    expect(navigated.newWindow).toBe(true)
    expect(event.defaultPrevented).toBe(true)
  })

  it('does not open the source for selected text, nested links, or right-clicks', () => {
    renderFragment()
    const paragraph = container.querySelector('p')!
    const range = document.createRange()
    range.selectNodeContents(paragraph)
    window.getSelection()!.addRange(range)
    act(() => {
      paragraph.dispatchEvent(new MouseEvent('auxclick', {bubbles: true, cancelable: true, button: 1}))
    })
    expect(navigated.href).toBe('')
    window.getSelection()!.removeAllRanges()

    const nestedLink = document.createElement('a')
    nestedLink.href = 'https://example.com/nested'
    nestedLink.textContent = 'Nested source'
    paragraph.appendChild(nestedLink)
    const nestedEvent = new MouseEvent('auxclick', {bubbles: true, cancelable: true, button: 1})
    act(() => {
      nestedLink.dispatchEvent(nestedEvent)
    })
    expect(navigated.href).toBe('')
    expect(nestedEvent.defaultPrevented).toBe(false)

    act(() => {
      paragraph.dispatchEvent(new MouseEvent('auxclick', {bubbles: true, cancelable: true, button: 2}))
    })
    expect(navigated.href).toBe('')
  })

  it('expands and collapses without navigating, then opens the original fragment link', () => {
    const id = renderFragment(7, 15)
    expect(container.querySelector('p')?.textContent).toBe('fragment')
    const caret = container.querySelector('button')!
    expect(caret.closest('a')).toBeNull()
    act(() => caret.click())
    expect(container.querySelector('p')?.textContent).toBe('Before fragment after')
    expect(caret.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('p')?.getAttribute('data-focus')).toBe('source')
    expect(container.querySelector('p')?.getAttribute('data-range')).toBe(JSON.stringify({start: 7, end: 15}))
    expect(navigated.href).toBe('')
    act(() => caret.click())
    expect(container.querySelector('p')?.textContent).toBe('fragment')
    expect(caret.getAttribute('aria-expanded')).toBe('false')
    const link = container.querySelector('a')!
    expect(link.getAttribute('href')).toBe(packHmId(id))
    act(() => container.querySelector('p')!.click())
    expect(navigated.href).toBe(packHmId(id))
  })

  it('starts collapsed when an existing embed changes to a different fragment', () => {
    renderFragment()
    act(() => container.querySelector('button')!.click())
    renderFragment(0, 6)
    expect(container.querySelector('p')?.textContent).toBe('Before')
    expect(container.querySelector('button')?.getAttribute('aria-expanded')).toBe('false')
  })

  it('keeps the full block visible when the fragment is outside its text', () => {
    renderFragment(50, 60)
    expect(container.querySelector('p')?.textContent).toBe('Before fragment after')
    expect(container.querySelector('button')).toBeNull()
  })
})

const comment: HMComment = {
  id: 'author/comment',
  version: 'comment-version',
  author: 'author',
  targetAccount: 'site',
  targetPath: '/document',
  targetVersion: 'document-version',
  content: [
    ...source.content,
    {block: {id: 'second', type: 'Paragraph', text: 'Another comment paragraph', attributes: {}, annotations: []}},
  ] as HMBlockNode[],
  visibility: 'DEFAULT',
  createTime: {seconds: 0, nanos: 0},
  updateTime: {seconds: 0, nanos: 0},
}

function TestCommentViewer({
  blocks,
  focusBlockId,
  blockRange,
}: {
  blocks: HMBlockNode[]
  focusBlockId?: string
  blockRange?: {start?: number; end?: number}
}) {
  return (
    <>
      <p data-focus={focusBlockId} data-range={JSON.stringify(blockRange)}>
        {blocks.map((node) => ('text' in node.block ? node.block.text : '')).join('')}
      </p>
    </>
  )
}

function renderCommentFragment(wholeComment = false, wholeBlock = false) {
  const id = hmId('author', {
    path: ['comment'],
    version: 'comment-version',
    blockRef: wholeComment ? null : 'source',
    blockRange: wholeComment || wholeBlock ? null : {start: 7, end: 15},
  })
  act(() =>
    root.render(
      <CommentContentContext.Provider value={true}>
        <TooltipProvider>
          <ReadOnlyViewerProvider value={TestCommentViewer}>
            <BlockEmbedContent
              parentBlockId={null}
              depth={0}
              block={{id: 'embed', type: 'Embed', link: packHmId(id), attributes: {view: 'Content'}}}
            />
          </ReadOnlyViewerProvider>
        </TooltipProvider>
      </CommentContentContext.Provider>,
    ),
  )
  return id
}

describe('comment fragment embeds', () => {
  it('collapses whole comments and restores the full content when expanded', () => {
    renderCommentFragment(true)
    expect(container.querySelector('p')?.textContent).toBe('Before fragment after Another comment paragraph')
    const caret = container.querySelector('button')!
    act(() => caret.click())
    expect(container.querySelector('p')?.textContent).toBe('Before fragment afterAnother comment paragraph')
    expect(navigated.href).toBe('')
    act(() => caret.click())
    expect(container.querySelector('p')?.textContent).toBe('Before fragment after Another comment paragraph')
  })

  it('shows only the comment fragment, expands without selecting the source, and collapses without navigation', () => {
    renderCommentFragment()
    expect(container.querySelector('p')?.textContent).toBe('fragment')
    expect(container.querySelector('p')?.getAttribute('data-focus')).toBeNull()
    const caret = container.querySelector('button')!
    act(() => caret.click())
    expect(container.querySelector('p')?.textContent).toBe('Before fragment afterAnother comment paragraph')
    expect(container.querySelector('p')?.getAttribute('data-focus')).toBe('source')
    expect(container.querySelector('p')?.getAttribute('data-range')).toBe(JSON.stringify({start: 7, end: 15}))
    expect(navigated.href).toBe('')
    act(() => caret.click())
    expect(container.querySelector('p')?.textContent).toBe('fragment')
    act(() => container.querySelector('p')!.click())
    expect(navigated.href).toBe('/hm/site/document/:comments/author/comment?v=comment-version#source[7:15]')
    expect(navigated.route).toMatchObject({
      key: 'comments',
      openComment: comment.id,
      openCommentVersion: comment.version,
      blockId: 'source',
      blockRange: {start: 7, end: 15},
    })
  })

  it('highlights the selected fragment when opening its source comment', () => {
    act(() =>
      root.render(
        <ReadOnlyViewerProvider value={TestCommentViewer}>
          <CommentContent comment={comment} selection={{blockId: 'source', blockRange: {start: 7, end: 15}}} />
        </ReadOnlyViewerProvider>,
      ),
    )
    expect(container.querySelector('p')?.textContent).toBe('Before fragment afterAnother comment paragraph')
    expect(container.querySelector('p')?.getAttribute('data-focus')).toBe('source')
    expect(container.querySelector('p')?.getAttribute('data-range')).toBe('{"start":7,"end":15}')
  })
})

describe('comment target links', () => {
  function EmbedRenderingViewer({blocks}: {blocks: HMBlockNode[]}) {
    return (
      <CommentContentContext.Provider value={true}>
        {blocks.map((node) =>
          node.block.type === 'Embed' ? (
            <BlockEmbedContent key={node.block.id} block={node.block} parentBlockId={null} />
          ) : (
            <p key={node.block.id}>{'text' in node.block ? node.block.text : ''}</p>
          ),
        )}
      </CommentContentContext.Provider>
    )
  }

  function renderCommentWithEmbed(link: string) {
    const commentWithEmbed: HMComment = {
      ...comment,
      targetAccount: 'author',
      content: [
        {block: {id: 'embed', type: 'Embed', link, text: '', attributes: {view: 'Content'}, annotations: []}},
        {block: {id: 'reply', type: 'Paragraph', text: 'My reply', attributes: {}, annotations: []}},
      ] as HMBlockNode[],
    }
    act(() =>
      root.render(
        <TooltipProvider>
          <ReadOnlyViewerProvider value={EmbedRenderingViewer}>
            <CommentContent comment={commentWithEmbed} />
          </ReadOnlyViewerProvider>
        </TooltipProvider>,
      ),
    )
  }

  it('shows the target block as a link without an expand control', () => {
    const id = hmId('author', {path: ['document'], version: 'version-1', latest: false, blockRef: 'source'})
    renderCommentWithEmbed(packHmId(id))
    expect(container.querySelector('[data-content-type="embed"]')?.textContent).toContain('Before fragment after')
    expect(container.querySelector('button[aria-expanded]')).toBeNull()
    act(() => (container.querySelector('[data-content-type="embed"] p') as HTMLElement).click())
    expect(navigated.route).toMatchObject({key: 'document', id: {id: id.id, blockRef: 'source'}})
  })

  it('keeps the expand control for embeds of other documents', () => {
    renderCommentWithEmbed(packHmId(hmId('author', {path: ['other'], version: 'version-1', blockRef: 'source'})))
    expect(container.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false')
  })
})

describe('quoted document fragments above the reply editor', () => {
  function renderQuote(start = 7, end = 15) {
    act(() =>
      root.render(
        <CommentContentContext.Provider value={true}>
          <TooltipProvider>
            <ReadOnlyViewerProvider value={TestCommentViewer}>
              <QuotedDocBlock
                docId={hmId('site', {path: ['document']})}
                blockId="source"
                blockRange={{start, end}}
                doc={source as unknown as HMDocument}
              />
              <textarea aria-label="Reply" defaultValue="" />
            </ReadOnlyViewerProvider>
          </TooltipProvider>
        </CommentContentContext.Provider>,
      ),
    )
  }

  it('highlights the expanded fragment and preserves the reply during both toggles', () => {
    renderQuote()
    const reply = container.querySelector('textarea')!
    reply.value = 'My unfinished reply'
    expect(container.querySelector('p')?.textContent).toBe('fragment')
    expect(container.querySelector('p')?.getAttribute('data-focus')).toBeNull()
    act(() => container.querySelector('button')!.click())
    expect(container.querySelector('p')?.textContent).toBe('Before fragment after')
    expect(container.querySelector('p')?.getAttribute('data-range')).toBe(JSON.stringify({start: 7, end: 15}))
    expect(container.querySelector('textarea')).toBe(reply)
    expect(reply.value).toBe('My unfinished reply')
    act(() => container.querySelector('button')!.click())
    expect(container.querySelector('p')?.textContent).toBe('fragment')
    expect(reply.value).toBe('My unfinished reply')
    expect(navigated.href).toBe('')
  })

  it('collapses when the selected fragment changes, including a return to the previous range', () => {
    renderQuote()
    act(() => container.querySelector('button')!.click())
    renderQuote(0, 6)
    expect(container.querySelector('p')?.textContent).toBe('Before')
    renderQuote()
    expect(container.querySelector('p')?.textContent).toBe('fragment')
  })

  it('shows the full block without a toggle for an invalid range', () => {
    renderQuote(99, 100)
    expect(container.querySelector('p')?.textContent).toBe('Before fragment after')
    expect(container.querySelector('button')).toBeNull()
  })
})

it('opens a whole comment block with its block anchor', () => {
  renderCommentFragment(false, true)
  act(() => container.querySelector('p')!.click())
  expect(navigated.href).toBe('/hm/site/document/:comments/author/comment?v=comment-version#source')
  expect(navigated.route).toMatchObject({blockId: 'source'})
})

describe('image embed expansion', () => {
  const image = {
    block: {
      id: 'image',
      type: 'Image',
      link: 'https://example.com/image.png',
      text: 'Image caption',
      attributes: {},
      annotations: [],
    },
  } satisfies HMBlockNode
  function renderImage(blocks: HMBlockNode[] = [image], path = 'images') {
    const id = hmId('author', {path: [path], blockRef: 'image'})
    act(() =>
      root.render(
        <CommentContentContext.Provider value={true}>
          <TooltipProvider>
            <ReadOnlyViewerProvider value={TestCommentViewer}>
              <ContentEmbed id={id} blocks={blocks} route={{key: 'document', id}} />
            </ReadOnlyViewerProvider>
          </TooltipProvider>
        </CommentContentContext.Provider>,
      ),
    )
    return id
  }

  it('starts expanded and keeps an image when collapsed without navigating', () => {
    const id = renderImage()
    expect(container.querySelector('button')?.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('img')?.getAttribute('src')).toBe(image.block.link)
    act(() => container.querySelector('button')!.click())
    expect(container.querySelector('button')?.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('img')?.getAttribute('src')).toBe(image.block.link)
    expect(navigated.href).toBe('')
    act(() => container.querySelector('img')!.click())
    expect(navigated.href).toBe(packHmId(id))
  })

  it('preserves a collapse choice on rerender and resets for a different image source', () => {
    renderImage()
    act(() => container.querySelector('button')!.click())
    renderImage()
    expect(container.querySelector('button')?.getAttribute('aria-expanded')).toBe('false')
    renderImage([image], 'other-images')
    expect(container.querySelector('button')?.getAttribute('aria-expanded')).toBe('true')
  })

  it('opens expanded when the image content arrives after the first render', () => {
    renderImage([])
    renderImage()
    expect(container.querySelector('button')?.getAttribute('aria-expanded')).toBe('true')
  })
})
