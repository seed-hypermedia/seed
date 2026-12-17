// @vitest-environment node
// The SSR pipeline runs headless in Node: schema built via getSchema, DOM via
// happy-dom, React node views via renderToString. Visual parity against the
// live editor is verified separately by apps/web/scripts/ssr-parity-check.mjs.
import type {HMBlockNode} from '@seed-hypermedia/client/hm-types'
import {queryAccount, queryResource, queryQueryBlock} from '@shm/shared/models/queries'
import {QueryClient} from '@tanstack/react-query'
import {describe, expect, it, vi} from 'vitest'
import {hmBlockToEditorBlock} from '@seed-hypermedia/client/hmblock-to-editorblock'
import {getQueryBlockInput} from './query-block-input'
import {renderDocumentToHTML} from './ssr-render'
import {unpackHmId} from '@shm/shared'

const APP_CONTEXT = {
  origin: 'http://localhost:3000',
  originHomeId: null,
  universalClient: {request: async () => null},
  ipfsFileUrl: 'http://localhost:58001/ipfs',
  openUrl: () => {},
}

function render(blocks: HMBlockNode[], queryClient = new QueryClient()) {
  return renderDocumentToHTML(blocks, {
    queryClient,
    appContext: APP_CONTEXT,
    editorWidth: 668,
    renderHref: (url) => url.replace('hm://uid1', 'http://localhost:3000'),
  })
}

describe('renderDocumentToHTML', () => {
  it('renders text scaffolding with the schema classes and marks', () => {
    const html = render([
      {
        block: {id: 'h1', type: 'Heading', text: 'Hello World', annotations: [], attributes: {}},
        children: [
          {
            block: {
              id: 'p1',
              type: 'Paragraph',
              text: 'Some bold text',
              annotations: [{type: 'Bold', starts: [5], ends: [9]}],
              attributes: {},
            },
            children: [],
          },
        ],
      },
    ] as any)
    expect(html).toBeTruthy()
    // Heading tag IS the blockContent, exactly like the editor's renderHTML.
    expect(html).toMatch(/<h2[^>]*data-content-type="heading"/)
    expect(html).toContain('data-content-type="paragraph"')
    expect(html).toContain('<strong>bold</strong>')
    expect(html).toContain('ProseMirror')
    // Real hashed CSS-module classes, not imitations.
    expect(html).toMatch(/class="[^"]*_blockNode_/)
  })

  it('keeps line height for empty paragraphs (ProseMirror trailing break)', () => {
    const html = render([
      {block: {id: 'p1', type: 'Paragraph', text: '', annotations: [], attributes: {}}, children: []},
    ] as any)
    expect(html).toContain('ProseMirror-trailingBreak')
  })

  it('renders a published empty list paragraph as an invisible Slot without changing signed data', () => {
    const legacy = {
      block: {id: 'heading', type: 'Heading', text: 'H', annotations: [], attributes: {childrenType: 'Group'}},
      children: [
        {
          block: {
            id: 'legacy-list',
            type: 'Paragraph',
            text: '',
            annotations: [],
            attributes: {childrenType: 'Unordered'},
          },
          children: ['a', 'b'].map((text) => ({
            block: {id: text, type: 'Paragraph', text, annotations: [], attributes: {}},
            children: [],
          })),
        },
        {block: {id: 'tail', type: 'Paragraph', text: 'After para.', annotations: [], attributes: {}}, children: []},
      ],
    }
    const html = render([legacy] as any)
    expect(html).toContain('data-content-type="slot"')
    expect(html.match(/data-content-type="paragraph"/g)).toHaveLength(3)
    expect(html).toContain('After para.')
    expect(html).toContain('>a<')
    expect(html).toContain('>b<')
    expect(legacy.children[0]!.block.type).toBe('Paragraph')
  })

  it('renders an image block through its React node view, caption included', () => {
    const html = render([
      {
        block: {
          id: 'img1',
          type: 'Image',
          text: 'the caption',
          annotations: [],
          link: 'ipfs://bafyimagecid',
          attributes: {width: 400},
        },
        children: [],
      },
    ] as any)
    expect(html).toContain('react-renderer node-image')
    expect(html).toContain('bafyimagecid')
    expect(html).toContain('the caption')
  })

  it('keeps native controls on autoplay videos', () => {
    const html = render([
      {
        block: {
          id: 'video1',
          type: 'Video',
          text: '',
          annotations: [],
          link: 'ipfs://bafyvideocid',
          attributes: {
            name: 'demo.mp4',
            autoplay: true,
            loop: true,
            muted: true,
          },
        },
        children: [],
      },
    ] as any)
    const videoTag = html.match(/<video[^>]*>/)?.[0]

    expect(videoTag).toContain('controls=""')
    expect(videoTag).toContain('autoplay=""')
    expect(videoTag).toContain('loop=""')
    expect(videoTag).toContain('muted=""')
  })

  it('renders code blocks with the shared chrome and highlight spans', () => {
    const html = render([
      {
        block: {
          id: 'c1',
          type: 'Code',
          text: 'const x = 1\n',
          annotations: [],
          attributes: {language: 'javascript'},
        },
        children: [],
      },
    ] as any)
    expect(html).toContain('node-code-block')
    expect(html).toContain('hljs language-javascript')
    expect(html).toContain('hljs-keyword')
    // Text ends with \n → the editor shows a trailing empty line.
    expect(html).toContain('ProseMirror-trailingBreak')
  })

  it('renders multiline code even when highlighting finds no tokens', () => {
    const html = render([
      {
        block: {
          id: 'c2',
          type: 'Code',
          text: 'Entity\nAttribute\nValue',
          annotations: [],
          attributes: {language: 'text'},
        },
        children: [],
      },
    ] as any)
    expect(html).toContain('Entity\nAttribute\nValue')
  })

  it('renders table query blocks from the prefetched cache', () => {
    const hmBlock = {
      id: 'q-table',
      type: 'Query',
      text: '',
      annotations: [],
      attributes: {
        style: 'Table',
        columnCount: 1,
        banner: false,
        query: {includes: [{space: 'z6Mkuid', path: 'notes', mode: 'Children'}]},
        table: {columns: [{id: 'title', visible: true}]},
      },
    }
    const item = {
      type: 'document',
      id: {
        id: 'z6Mkuid/notes/table-row',
        uid: 'z6Mkuid',
        path: ['notes', 'table-row'],
        version: 'v1',
        latest: true,
        blockRef: null,
        blockRange: null,
        hostname: null,
        scheme: null,
      },
      path: ['notes', 'table-row'],
      authors: ['z6Mkuid'],
      createTime: {seconds: 1700000000n, nanos: 0},
      updateTime: {seconds: 1700000000n, nanos: 0},
      sortTime: new Date(1700000000000),
      genesis: 'g',
      version: 'v1',
      breadcrumbs: [],
      activitySummary: {
        latestComment: null,
        latestChangeTime: {seconds: 1700000000n, nanos: 0},
        isUnread: false,
        latestCommentTime: null,
        latestCommentId: '',
        commentCount: 0,
      },
      generationInfo: {genesis: 'g', generation: 1n},
      metadata: {name: 'Table Note'},
      visibility: 'DEFAULT',
    }
    const queryClient = new QueryClient()
    const input = getQueryBlockInput(hmBlockToEditorBlock(hmBlock as any).props as any)
    const key = queryQueryBlock({request: async () => null} as any, input as any).queryKey
    queryClient.setQueryData(key, {
      queryTargetName: 'Notes',
      in: item.id,
      results: [item],
      mode: 'Children',
      interactionSummaries: {},
      accountsMetadata: {z6Mkuid: {id: item.id, metadata: {name: 'Someone'}}},
    })

    const html = render([{block: hmBlock, children: []}] as any, queryClient)

    expect(html).toContain('Search documents')
    expect(html).toContain('Table Note')
    expect(html).not.toContain('data-ssr-error')
  })

  it('renders an empty-source query block from the loader key for its containing document', () => {
    const hmBlock = {
      id: 'q2',
      type: 'Query',
      text: '',
      annotations: [],
      attributes: {
        style: 'List',
        columnCount: 1,
        banner: false,
        query: {includes: [{space: '', path: '', mode: 'Children'}]},
      },
    }
    const documentId = unpackHmId('hm://z6Mkhome')!
    const queryClient = new QueryClient()
    // The loader derives the key with the document it is rendering.
    const input = getQueryBlockInput(hmBlockToEditorBlock(hmBlock as any).props as any, documentId)
    expect(input?.query.includes[0]).toMatchObject({space: 'z6Mkhome', path: ''})
    const item = {
      type: 'document',
      id: {
        id: 'hm://z6Mkhome/talks',
        uid: 'z6Mkhome',
        path: ['talks'],
        version: 'v1',
        latest: true,
        blockRef: null,
        blockRange: null,
        hostname: null,
        scheme: null,
      },
      path: ['talks'],
      authors: ['z6Mkhome'],
      createTime: {seconds: 1700000000n, nanos: 0},
      updateTime: {seconds: 1700000000n, nanos: 0},
      sortTime: new Date(1700000000000),
      genesis: 'g',
      version: 'v1',
      breadcrumbs: [],
      activitySummary: {
        latestComment: null,
        latestChangeTime: {seconds: 1700000000n, nanos: 0},
        isUnread: false,
        latestCommentTime: null,
        latestCommentId: '',
        commentCount: 0,
      },
      generationInfo: {genesis: 'g', generation: 1n},
      metadata: {name: 'Team Talks'},
      visibility: 'DEFAULT',
    }
    queryClient.setQueryData(queryQueryBlock({request: async () => null} as any, input as any).queryKey, {
      queryTargetName: 'Home',
      in: documentId,
      results: [item],
      mode: 'Children',
      interactionSummaries: {},
      accountsMetadata: {},
    })
    const html = renderDocumentToHTML([{block: hmBlock, children: []}] as any, {
      queryClient,
      appContext: APP_CONTEXT,
      editorWidth: 668,
      documentId,
    })
    expect(html).toContain('Team Talks')
    expect(html).not.toContain('Searching for documents')
  })

  it('renders query blocks from the prefetched cache with the exact component key', () => {
    const hmBlock = {
      id: 'q1',
      type: 'Query',
      text: '',
      annotations: [],
      attributes: {
        style: 'List',
        columnCount: 1,
        banner: false,
        query: {includes: [{space: 'z6Mkuid', path: 'notes', mode: 'Children'}]},
      },
    }
    const item = {
      type: 'document',
      id: {
        id: 'z6Mkuid/notes/a',
        uid: 'z6Mkuid',
        path: ['notes', 'a'],
        version: 'v1',
        latest: true,
        blockRef: null,
        blockRange: null,
        hostname: null,
        scheme: null,
      },
      path: ['notes', 'a'],
      authors: ['z6Mkuid'],
      createTime: {seconds: 1700000000n, nanos: 0},
      updateTime: {seconds: 1700000000n, nanos: 0},
      sortTime: new Date(1700000000000),
      genesis: 'g',
      version: 'v1',
      breadcrumbs: [],
      activitySummary: {
        latestComment: null,
        latestChangeTime: {seconds: 1700000000n, nanos: 0},
        isUnread: false,
        latestCommentTime: null,
        latestCommentId: '',
        commentCount: 0,
      },
      generationInfo: {genesis: 'g', generation: 1n},
      metadata: {name: 'A Note'},
      visibility: 'DEFAULT',
    }
    const queryClient = new QueryClient()
    const input = getQueryBlockInput(hmBlockToEditorBlock(hmBlock as any).props as any)
    expect(input).toBeTruthy()
    const key = queryQueryBlock({request: async () => null} as any, input as any).queryKey
    queryClient.setQueryData(key, {
      queryTargetName: 'Notes',
      in: item.id,
      results: [item],
      mode: 'Children',
      interactionSummaries: {},
      accountsMetadata: {z6Mkuid: {id: item.id, metadata: {name: 'Someone'}}},
    })
    const html = render([{block: hmBlock, children: []}] as any, queryClient)
    expect(html).toContain('react-renderer node-query')
    expect(html).toContain('A Note')
    expect(html).not.toContain('data-ssr-error')
  })

  it('renders unknown block types through the real error component', () => {
    const html = render([
      {block: {id: 'u1', type: 'FancyNewType', text: '', annotations: [], attributes: {}}, children: []},
    ] as any)
    expect(html).toContain('data-content-type="unknown"')
    expect(html).toContain('Unsupported Block:')
  })

  it('rewrites hm:// link hrefs via renderHref', () => {
    const html = render([
      {
        block: {
          id: 'p1',
          type: 'Paragraph',
          text: 'linked',
          annotations: [{type: 'Link', starts: [0], ends: [6], link: 'hm://uid1/docs/page'}],
          attributes: {},
        },
        children: [],
      },
    ] as any)
    expect(html).toContain('href="http://localhost:3000/docs/page"')
    expect(html).toContain('data-hm-link="hm://uid1/docs/page"')
  })
})

describe('server-rendered mention labels', () => {
  it('renders prefixed account labels and unprefixed home document labels before hydration', () => {
    const queryClient = new QueryClient()
    const client = {request: vi.fn(async () => null)} as any
    queryClient.setQueryData(queryAccount(client, 'alice').queryKey, {metadata: {name: 'Alice'}})
    queryClient.setQueryData(queryResource(client, unpackHmId('hm://alice')).queryKey, {
      type: 'document',
      document: {metadata: {name: 'Home document'}},
    })
    const html = renderDocumentToHTML(
      [
        {
          block: {
            id: 'mentions',
            type: 'Paragraph',
            text: '\uFFFC and \uFFFC',
            attributes: {},
            annotations: [
              {
                type: 'Embed',
                link: 'hm://alice/:profile',
                starts: [0],
                ends: [1],
                attributes: {mentionKind: 'account'},
              },
              {type: 'Embed', link: 'hm://alice', starts: [6], ends: [7], attributes: {mentionKind: 'document'}},
            ],
          },
          children: [],
        },
      ] as any,
      {queryClient, appContext: {...APP_CONTEXT, universalClient: client}},
    )
    expect(client.request).not.toHaveBeenCalled()
    expect(html).toContain('>@Alice<')
    expect(html).toContain('>Home document<')
    expect(html).not.toContain('@Home document')
    expect(html).toContain('data-mention-kind="account"')
    expect(html).toContain('href="/hm/alice/:profile"')
    queryClient.clear()
  })
})
