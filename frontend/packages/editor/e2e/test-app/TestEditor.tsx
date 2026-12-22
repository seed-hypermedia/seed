import {useCitationSourceNavigation} from '@shm/ui/citation-sources'
import {SelectedAccountContactsProvider} from '@shm/shared/models/contacts'
import {DocumentActionsProvider} from '@shm/shared/document-actions-context'
import {useStream} from '@shm/shared/use-stream'
import '@/blocknote/core/style.css'
import '@/editor.css'
import '@shm/ui/hm-prose.css'
import {HMFormattingToolbar} from '@shm/editor/hm-formatting-toolbar'
import {HypermediaLinkPreview} from '@shm/editor/hm-link-preview'
import {hmId, SearchResultItem, UniversalAppProvider, writeableStateStream} from '@shm/shared'
import {NavContextProvider} from '@shm/shared/utils/navigation'
import {buildInlineDraftWrite} from '@shm/shared/utils/inline-draft'
import {DocumentMachineProvider, useDocumentMachineRef} from '@shm/shared/models/use-document-machine'
import {DocumentEditor} from '../../src/document-editor'
import {CommentEditor} from '../../src/comment-editor'
import {DraftActionsContext, type DraftActions} from '../../src/draft-actions-context'
import {TooltipProvider} from '@shm/ui/tooltip'
import {useBlockScroll} from '@shm/ui/use-block-scroll'
import {processImage, CONTENT_IMAGE_POLICY} from '@shm/ui/image-processing'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {Extension} from '@tiptap/core'
import {createMachine} from 'xstate'
import {type ReactNode, useEffect, useRef, useState} from 'react'
import {
  BlockNoteView,
  FormattingToolbarPositioner,
  HyperlinkToolbarPositioner,
  SideMenuPositioner,
  SlashMenuPositioner,
  useBlockNote,
} from '../../src/blocknote'
import {fullBlockSelectionPluginKey} from '../../src/blocknote/core/extensions/FullBlockSelection/FullBlockSelectionPlugin'
import type {Block} from '../../src/blocknote/core/extensions/Blocks/api/blockTypes'
import type {HMBlockSchema} from '../../src/schema'
import {hmBlockSchema} from '../../src/schema'
import {getSlashMenuItems} from '../../src/slash-menu-items'
import {selectAllEditorContent} from '../../src/utils'

// Create a dummy gateway URL stream for testing
const [, gwUrl] = writeableStateStream<string | null>('https://hyper.media')

// Minimal navigation context so embed cards (EmbedWrapper → useNavRoute) can render.
const [, navStateStream] = writeableStateStream<any>({
  routes: new URLSearchParams(window.location.search).has('citations')
    ? [{key: 'document', id: hmId('bafy-doc-uid')}]
    : [],
  routeIndex: 0,
  lastAction: 'push',
})
const navContext = {state: navStateStream, dispatch: () => {}} as any

// Minimal document machine forced into the `editing` state with edit permission, so
// `useEditorGate()` reports canEdit=true / isEditing=true. This reproduces the real
// editing scenario (embed cards render as selectable divs, not navigation links).
// Enabled via `?edit=1`.
function makeMockMachine(startEditing: boolean) {
  return createMachine({
    id: 'mockDoc',
    initial: startEditing ? 'editing' : 'idle',
    context: {canEdit: true} as any,
    states: {
      // "editable but viewing" — canEdit=true, isEditing=false. Cards render as links.
      idle: {on: {'edit.start': {target: 'editing'}}},
      // active editing — canEdit=true, isEditing=true. Cards render as selectable divs.
      editing: {},
    },
  }) as any
}

const editModeId = {
  id: 'hm://bafy-doc-uid',
  uid: 'bafy-doc-uid',
  path: [],
  version: null,
  blockRef: null,
  blockRange: null,
  hostname: null,
  scheme: 'hm',
  latest: true,
} as any

// Mock hypermedia document for document search tests
const mockHmDoc: SearchResultItem = {
  type: 'document',
  title: 'Test HM Doc',
  icon: '',
  parentNames: ['Root', 'Notes'],
  searchQuery: 'test',
  id: {
    id: 'hm://seed.test/doc/test-hm-doc',
    uid: 'bafy-doc-uid',
    path: ['Root', 'Notes', 'Test HM Doc'],
    version: null,
    blockRef: null,
    blockRange: null,
    hostname: 'seed.test',
    scheme: 'hm',
    latest: true,
  },
}

// Mock query client for document search tests
const mockQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      staleTime: Infinity,
    },
  },
})

// Minimal document resource so embed Card/Content views render the real
// DocumentCard/EmbedWrapper DOM (loaded state) instead of an error box.
function mockDocumentResource(id: any) {
  const name = id?.path?.at(-1) || (id?.uid === 'another-space' ? 'Other Space' : 'Mock Doc')
  const metadata = {
    name,
    summary: name === 'Projects' ? 'Product development workflow' : undefined,
    cover: name === 'Design' ? 'ipfs://test-cover' : undefined,
  }
  return {
    type: 'document',
    id,
    document: {
      version: 'v-mock',
      account: id?.uid ?? 'bafy-doc-uid',
      path: id?.path?.length ? '/' + id.path.join('/') : '/',
      metadata,
      authors: [],
      content:
        name === 'Assets'
          ? [{block: {id: 'query', type: 'Query', attributes: {query: {includes: []}}}, children: []}]
          : [],
      createTime: {seconds: 0, nanos: 0},
      updateTime: {seconds: 0, nanos: 0},
      genesis: 'v-mock',
      visibility: 'DEFAULT',
    },
  }
}

// Minimal HMDocumentInfo entries so query blocks render real DocumentCards.
function mockQueryDocInfo(name: string, metadata: Record<string, string> = {}) {
  return {
    type: 'document',
    id: {...editModeId, id: `hm://bafy-doc-uid/${name}`, path: [name]},
    path: [name],
    authors: [],
    createTime: {seconds: 0, nanos: 0},
    updateTime: {seconds: 0, nanos: 0},
    sortTime: new Date(0),
    genesis: 'genesis',
    version: 'v-mock',
    breadcrumbs: [],
    activitySummary: {latestCommentId: '', commentCount: 0, latestChangeTime: {seconds: 0, nanos: 0}, isUnread: false},
    generationInfo: {genesis: 'genesis', generation: 1},
    metadata: {name, ...metadata},
    visibility: 'DEFAULT',
  }
}

// Cards whose covers, icons and summary lengths differ, to compare the heights of query cards.
const mixedQueryCardAuthor = 'bafy-card-author'
const mixedQueryCardFields = {authors: [mixedQueryCardAuthor], updateTime: {seconds: 1797000000, nanos: 0}}
const mixedQueryCards = [
  mockQueryDocInfo('Stories', {cover: 'ipfs://cover-warm.svg', summary: 'User tasks and stories per activity'}),
  mockQueryDocInfo('Research', {
    cover: 'ipfs://cover-cool.svg',
    summary: 'Constantly talking to users and understanding the product better, one interview at a time',
  }),
  mockQueryDocInfo('Workflows'),
  mockQueryDocInfo('Onboarding guide for new team members joining the design and engineering groups', {
    summary:
      'Everything a new person needs in their first two weeks: accounts, rituals, who to ask, and where the documents live',
  }),
  {...mockQueryDocInfo('Release notes', {cover: 'ipfs://cover-cool.svg'}), version: 'bafy-head-a.bafy-head-b'},
  mockQueryDocInfo('Glossary', {summary: 'Shared terms used across Seed'}),
].map((item) => ({...item, ...mixedQueryCardFields}))

const [selectMentionAccount, mentionAccount] = writeableStateStream<string | null>(
  new URLSearchParams(window.location.search).get('petnames') === '1' ? 'viewer-a' : null,
)
;(window as any).TEST_SELECT_MENTION_ACCOUNT = selectMentionAccount

// Mock universal context client for document search tests
const mockUniversalClient = {
  request: async (method: string, params: any) => {
    if (method === 'ListAccounts') return {accounts: [{id: hmId('author-a'), metadata: {name: 'Alice'}}]}
    if (method === 'ListComments') return {comments: (window as any).CITATION_TEST_COMMENTS ?? [], authors: {}}
    if (method === 'AccountContacts') {
      const name = params === 'viewer-a' ? 'Burdi' : params === 'viewer-b' ? 'Buddy' : ''
      return name
        ? [{id: params + '/contact', account: params, subject: 'bafy-mention-account', name, signer: params}]
        : []
    }
    if (method === 'MentionCandidates') {
      const account = params.mode === 'account'
      const petname =
        account &&
        (params.perspectiveAccountUid === 'viewer-a'
          ? 'Burdi'
          : params.perspectiveAccountUid === 'viewer-b'
            ? 'Buddy'
            : undefined)
      return [
        {
          id: hmId('bafy-mention-account', account ? {} : {version: 'v-current'}),
          type: params.mode,
          title: petname || (account ? 'Alice' : 'Home document'),
          petname: petname || undefined,
          publicName: account ? 'Alice Public' : undefined,
          icon: '',
          parentNames: [],
          searchQuery: params.query,
          sameSite: true,
          issuedContact: account,
          activityTime: Date.now() - 120_000,
          activityType: 'publication',
          accountRole: account ? 'site-editor' : undefined,
        },
      ].filter((candidate) => candidate.title.toLowerCase().includes(params.query.toLowerCase()))
    }
    if (method === 'GetDomain') {
      return params.domain === 'seed.test' ? {registeredAccountUid: 'bafy-doc-uid', isGateway: false} : null
    }
    if (method === 'Account') {
      return {id: hmId(params), metadata: {name: 'Alice'}}
    }
    if (method === 'Search') {
      if (params.query === 'Other Space') {
        return {entities: [{...mockHmDoc, type: 'profile', title: 'Other Space', id: hmId('another-space')}]}
      }
      if (params.query === 'Projects' && params.iriFilter === 'hm://another-space*') {
        return {entities: [{...mockHmDoc, title: 'Projects', id: hmId('another-space', {path: ['Projects']})}]}
      }
      if (params.query === 'many') {
        const spaces = params.entityKindFilter?.length === 1
        return {
          entities: Array.from({length: 50}, (_, i) => ({
            ...mockHmDoc,
            type: spaces ? 'profile' : 'document',
            id: spaces ? hmId('space-' + i) : hmId('bafy-doc-uid', {path: ['Page-' + i]}),
            title: (spaces ? 'Space ' : 'Page ') + i,
            parentNames: spaces ? [] : ['Root', 'Notes'],
          })),
        }
      }
      return {entities: [mockHmDoc]}
    }
    if (method === 'Resource') {
      const citationDocument = (window as any).CITATION_TEST_DOCUMENTS?.[params.id]
      if (citationDocument) {
        const resource = mockDocumentResource(params)
        return {...resource, document: {...resource.document, ...citationDocument}}
      }
      return mockDocumentResource(params)
    }
    if (method === 'ListChanges') return {changes: [], latestVersion: 'v1'}
    if (method === 'Interaction' || method === 'InteractionSummary') {
      if (params.id?.path?.at(-1) === 'Assets')
        return {children: 30, comments: 0, citations: 0, changes: 1, authorUids: [], blocks: {}}
      if (params.id?.path?.at(-1) === 'Projects') {
        return {children: 6, comments: 5, citations: 12, changes: 1, authorUids: [], blocks: {}}
      }
      return {comments: 0, children: 0}
    }
    if (method === 'QueryBlock' && getFixtureFromUrl() === 'queryCards') {
      return {
        queryTargetName: 'Mock Space',
        in: editModeId,
        results: mixedQueryCards,
        interactionSummaries: {[mixedQueryCards[0]!.id.id]: {comments: 14, children: 0, authorUids: []}},
        accountsMetadata: {[mixedQueryCardAuthor]: {id: hmId(mixedQueryCardAuthor), metadata: {name: 'Alice'}}},
      }
    }
    if (method === 'QueryBlock') {
      return {
        queryTargetName: 'Mock Space',
        totalMatches: 30,
        in: editModeId,
        results: [mockQueryDocInfo('QueryDocOne'), mockQueryDocInfo('QueryDocTwo')],
        interactionSummaries: {},
        accountsMetadata: {},
      }
    }
    // Unknown methods resolve empty rather than throwing so a card render never crashes the harness.
    return null
  },
  publish: async () => ({cids: []}),
}

// Editor initial content fixtures for link tests
type FixtureName =
  | 'empty'
  | 'withExternalLink'
  | 'withHmLink'
  | 'withStyledLinks'
  | 'withEmbed'
  | 'withTwoEmbeds'
  | 'mentionTargets'
  | 'embedCard'
  | 'embedDiscussion'
  | 'embedCover'
  | 'draftAndPublished'
  | 'allBlocks'
  | 'queryAtEnd'
  | 'externalQueryAtEnd'
  | 'longText'
  | 'longFragment'
  | 'headingSizes'
  | 'queryCards'

const text = (text: string) =>
  ({
    type: 'text',
    text,
    styles: {},
  }) as any

const link = (href: string, label: string) =>
  ({
    type: 'link',
    href,
    content: [text(label)],
  }) as any

const p = (id: string, content: any[]) =>
  ({
    id,
    type: 'paragraph',
    props: {},
    content,
    children: [],
  }) satisfies Block<HMBlockSchema> as any

const embed = (id: string, url: string, view: 'Card' | 'Content' | 'Link' | 'Comments' = 'Card') =>
  ({
    id,
    type: 'embed',
    props: {url, view},
    content: [],
    children: [],
  }) as any

const fixtures: Record<FixtureName, Block<HMBlockSchema>[]> = {
  longFragment: [p('long-fragment', [text('A long paragraph with emoji 😊 and text. '.repeat(400))])],
  empty: [p('p-empty', [])],

  withExternalLink: [p('p-ext', [text('Hello '), link('https://example.com', 'Link')])],

  withHmLink: [p('p-hm', [text('Hello '), link('hm://bafy-doc-uid/Root/Notes/Test HM Doc?l', 'Link')])],

  withStyledLinks: [
    p('p-styled', [
      link('https://example.com', 'First'),
      text(' and '),
      {
        type: 'link',
        href: 'hm://bafy-doc-uid/Notes?v=pinned&l#block123',
        content: [{...text('styled'), styles: {bold: true}}, text(' words')],
      },
      text(' remain.'),
    ]),
  ],

  withEmbed: [
    p('p-top', [text('Above the card')]),
    embed('embed-1', 'hm://bafy-doc-uid/Root', 'Card'),
    p('p-bottom', [text('Below the card')]),
  ],

  withTwoEmbeds: [
    p('p-top', [text('Above the cards')]),
    embed('embed-1', 'hm://bafy-doc-uid/Root', 'Card'),
    embed('embed-2', 'hm://bafy-doc-uid/Notes', 'Card'),
    p('p-bottom', [text('Below the cards')]),
  ],

  mentionTargets: [
    p('mention-targets', [
      text('See '),
      {type: 'inline-embed', link: 'hm://bafy-mention-account/:profile', mentionKind: 'account'},
      text(' in '),
      {type: 'inline-embed', link: 'hm://bafy-doc-uid/Projects?v=v1', mentionKind: 'document'},
      text(' today'),
    ]),
  ],
  embedCard: [embed('embed-projects', 'hm://bafy-doc-uid/Projects', 'Card'), p('p-bottom', [text('Below the card')])],
  embedDiscussion: [embed('embed-comments', 'hm://bafy-doc-uid/Projects', 'Comments')],
  embedCover: [embed('embed-design', 'hm://bafy-doc-uid/Design', 'Card'), p('p-bottom', [text('Below the card')])],

  // Mirrors the issue-857 test doc: an unpublished draft card directly above a
  // published card (no paragraphs between).
  draftAndPublished: [
    {
      id: 'embed-draft',
      type: 'embed',
      props: {url: '', view: 'Content', draftId: 'draft-1'},
      content: [],
      children: [],
    } as any,
    embed('embed-pub', 'hm://bafy-doc-uid/Root', 'Card'),
    p('p-bottom', [text('Below the cards')]),
  ],

  // One block of every selectable node type (selectable-node-types.ts) plus
  // text blocks, for the cross-block-type selection-consistency suite.
  // A tiny 1x1 gif data URL keeps the image offline-renderable.
  allBlocks: [
    p('p-top', [text('First paragraph')]),
    {
      id: 'blk-image',
      type: 'image',
      props: {url: 'data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', name: ''},
      content: [text('the caption')],
      children: [],
    } as any,
    {
      id: 'blk-video',
      type: 'video',
      props: {url: '', displaySrc: '/lightbox-test.mp4', name: 'lightbox-test.mp4'},
      content: [],
      children: [],
    } as any,
    {
      id: 'blk-file',
      type: 'file',
      props: {url: 'ipfs://bafyfilefixture', name: 'notes.txt', size: '123'},
      content: [],
      children: [],
    } as any,
    embed('blk-embed', 'hm://bafy-doc-uid/Root', 'Card'),
    {
      id: 'blk-draft',
      type: 'embed',
      props: {url: '', view: 'Content', draftId: 'draft-2'},
      content: [],
      children: [],
    } as any,
    {
      id: 'blk-web',
      type: 'web-embed',
      props: {url: 'https://x.com/seed/status/1'},
      content: [],
      children: [],
    } as any,
    {
      id: 'blk-button',
      type: 'button',
      props: {url: 'hm://bafy-doc-uid/Root', name: 'Click me', alignment: 'center'},
      content: [],
      children: [],
    } as any,
    {
      id: 'blk-math',
      type: 'math',
      props: {},
      content: [text('x^2 + y^2 = z^2')],
      children: [],
    } as any,
    {
      id: 'blk-query',
      type: 'query',
      props: {
        style: 'Card',
        columnCount: '1',
        queryLimit: '',
        queryIncludes: JSON.stringify([{space: 'bafy-doc-uid', path: '', mode: 'Children'}]),
        querySort: JSON.stringify([{term: 'updated', reverse: true}]),
        banner: 'false',
      },
      content: [],
      children: [],
    } as any,
    p('p-bottom', [text('Last paragraph')]),
  ],

  // A published document ending in a query has no trailing paragraph in its
  // saved content. Entering edit mode must preserve its block identities.
  externalQueryAtEnd: [
    {id: 'query-heading', type: 'heading', props: {level: '2'}, content: [text('Issues')], children: []} as any,
    {
      id: 'query-at-end',
      type: 'query',
      props: {
        style: 'Card',
        columnCount: '3',
        queryIncludes: JSON.stringify([{space: 'bafy-doc-uid', path: 'Projects', mode: 'Children'}]),
        querySort: JSON.stringify([{term: 'created', reverse: true}]),
        banner: 'false',
      },
      content: [],
      children: [],
    } as any,
  ],
  queryAtEnd: [
    {id: 'query-heading', type: 'heading', props: {level: '2'}, content: [text('Issues')], children: []} as any,
    {
      id: 'query-at-end',
      type: 'query',
      props: {
        style: 'Card',
        columnCount: '3',
        queryIncludes: JSON.stringify([{space: 'bafy-doc-uid', path: '', mode: 'Children'}]),
        querySort: JSON.stringify([{term: 'updated', reverse: true}]),
        banner: 'false',
      },
      content: [],
      children: [],
    } as any,
  ],

  // The same mixed documents in a three column card grid and in single column horizontal cards.
  queryCards: (
    [
      ['query-grid', '3'],
      ['query-rows', '1'],
    ] as const
  ).map(
    ([id, columnCount]) =>
      ({
        id,
        type: 'query',
        props: {
          style: 'Card',
          columnCount,
          queryIncludes: JSON.stringify([{space: 'bafy-doc-uid', path: '', mode: 'Children'}]),
          querySort: JSON.stringify([{term: 'updated', reverse: true}]),
          banner: 'false',
        },
        content: [],
        children: [],
      }) as any,
  ),

  longText: Array.from({length: 30}, (_, i) => p(`p-long-${i + 1}`, [text(`Paragraph ${i + 1}`)])),

  // Top-level and nested headings that share an explicit text size, so their rendered sizes can be compared.
  headingSizes: (['small', 'medium', 'big'] as const).map((size) => ({
    id: `h-top-${size}`,
    type: 'heading',
    props: {level: '2'},
    content: [{type: 'text', text: `Top ${size}`, styles: {textSize: size}}],
    children: [
      {
        id: `h-nested-${size}`,
        type: 'heading',
        props: {level: '3'},
        content: [{type: 'text', text: `Nested ${size}`, styles: {textSize: size}}],
        children: [
          {
            id: `h-deep-${size}`,
            type: 'heading',
            props: {level: '4'},
            content: [{type: 'text', text: `Deep ${size}`, styles: {textSize: size}}],
            children: [],
          },
        ],
      },
    ],
  })) as any,
}

function getFixtureFromUrl(): FixtureName {
  const sp = new URLSearchParams(window.location.search)
  const name = sp.get('fixture') as FixtureName | null
  return name && name in fixtures ? name : 'empty'
}

// Expose editor state for test assertions
declare global {
  interface Window {
    TEST_EDITOR: {
      editor: ReturnType<typeof useBlockNote<HMBlockSchema>> | null
      getBlocks: () => Block<HMBlockSchema>[]
      getSelection: () => ReturnType<ReturnType<typeof useBlockNote<HMBlockSchema>>['getSelection']>
      getSelectedText: () => string
      isEditable: () => boolean
      focus: () => void
      /** Raw ProseMirror selection summary. */
      pmSelection: () => {kind: string; from: number; to: number; nodeType: string | null; blockId: string | null}
      /** Block id the SideMenu (drag handle) is currently showing for, or null if hidden. */
      blockToolsBlockId: () => string | null
      /** Block id the hover-actions card (copy-link + comment block tools) is anchored to, or null if hidden. */
      hoverActionsBlockId: () => string | null
      /** Block ids the FullBlockSelection plugin considers fully selected (the block-tools source). */
      fullBlockIds: () => string[]
      /** Block ids currently showing the blue selection outline in the DOM. */
      outlinedBlockIds: () => string[]
    }
  }
}

// Wraps children in a document machine forced into editing (canEdit=true, isEditing=true)
// so useEditorGate() reports edit mode. Passthrough when disabled.
function MaybeEditMode({mode, children}: {mode: 'off' | 'editing' | 'idle'; children: ReactNode}) {
  if (mode === 'off') return <>{children}</>
  const machine = makeMockMachine(mode === 'editing')
  return (
    <DocumentMachineProvider machine={machine} input={{documentId: editModeId, canEdit: true} as any}>
      {children}
    </DocumentMachineProvider>
  )
}

/** Builds the window.TEST_EDITOR API shared by raw and real harness modes. */
function buildTestEditorApi(editor: any) {
  return {
    editor,
    getBlocks: () => editor.topLevelBlocks,
    getSelection: () => editor.getSelection(),
    getSelectedText: () => editor.getSelectedText(),
    isEditable: () => editor.isEditable,
    focus: () => editor.focus(),
    pmSelection: () => {
      const s = editor._tiptapEditor.state.selection as any
      let blockId: string | null = null
      try {
        // Nearest containing blockNode id (works for text carets and
        // NodeSelections alike).
        const $pos = editor._tiptapEditor.state.doc.resolve(s.from)
        for (let d = $pos.depth; d >= 0; d--) {
          const n = $pos.node(d)
          if (n.type?.name === 'blockNode' && n.attrs?.id) {
            blockId = n.attrs.id
            break
          }
        }
        if (!blockId) blockId = $pos.parent?.attrs?.id ?? null
      } catch {}
      return {
        kind: s.node ? 'NodeSelection' : s.empty ? 'TextSelection(empty)' : s.constructor?.name ?? 'unknown',
        from: s.from,
        to: s.to,
        nodeType: s.node?.type?.name ?? null,
        blockId,
      }
    },
    // Which block the RENDERED block tools (side menu) are attached to, derived
    // purely from the visible DOM: the tools are vertically anchored to their
    // block's first line. Returns null when the tools are not visibly shown.
    blockToolsBlockId: () => {
      const menu = document.querySelector('.side-menu') as HTMLElement | null
      if (!menu) return null
      const menuRect = menu.getBoundingClientRect()
      if (menuRect.width === 0 || menuRect.height === 0) return null
      const menuCenterY = menuRect.y + menuRect.height / 2
      let best: {id: string; dist: number} | null = null
      document.querySelectorAll('[data-node-type="blockNode"][data-id]').forEach((el) => {
        const r = el.getBoundingClientRect()
        if (r.height === 0) return
        const dist = Math.abs(r.y + Math.min(r.height, 40) / 2 - menuCenterY)
        const id = el.getAttribute('data-id')!
        if (!best || dist < best.dist) best = {id, dist}
      })
      return best && (best as any).dist < 60 ? (best as any).id : null
    },
    // Which block the RENDERED hover-actions card (copy-link + comment) is
    // anchored to, derived purely from visible DOM geometry: the card is
    // top-aligned with its block's content element and placed just right of it.
    hoverActionsBlockId: () => {
      const card = document.querySelector('[data-bn-block-hover-actions="true"]') as HTMLElement | null
      if (!card) return null
      const cardRect = card.getBoundingClientRect()
      if (cardRect.width === 0 || cardRect.height === 0) return null
      let best: {id: string; score: number} | null = null
      document.querySelectorAll('[data-node-type="blockNode"][data-id]').forEach((el) => {
        // Mirror the plugin's findDirectContentElement: direct child or one
        // wrapper level down.
        const content = el.querySelector(
          ':scope > [data-content-type], :scope > :not([data-node-type="blockChildren"]) > [data-content-type]',
        )
        const r = (content ?? el).getBoundingClientRect()
        if (r.height === 0) return
        const score = Math.abs(r.top - cardRect.top) + Math.abs(r.right + 8 - cardRect.left)
        const id = el.getAttribute('data-id')!
        if (!best || score < best.score) best = {id, score}
      })
      return best && (best as any).score < 60 ? (best as any).id : null
    },
    fullBlockIds: () => {
      const st = fullBlockSelectionPluginKey.getState(editor._tiptapEditor.state)
      return st?.blockIds ?? []
    },
    outlinedBlockIds: () => {
      return Array.from(document.querySelectorAll('.bn-media-selected'))
        .map((el) => el.closest('[data-node-type="blockNode"][data-id]')?.getAttribute('data-id'))
        .filter((id): id is string => !!id)
    },
  }
}

/** Exposes window.TEST_EDITOR for the given editor. */
function useExposeTestEditor(editor: any | null) {
  useEffect(() => {
    if (!editor) return
    window.TEST_EDITOR = buildTestEditorApi(editor)
    return () => {
      // @ts-expect-error - cleanup
      window.TEST_EDITOR = null
    }
  }, [editor])
}

/**
 * Faithful desktop reproduction: the REAL DocumentEditor driven by the REAL
 * documentMachine. The machine starts in `loading`; we resolve document+draft
 * so it reaches `loaded`, exactly like desktop-resource does via queries.
 * Tests then send `edit.start` via window.TEST_MACHINE to enter editing —
 * running the real entry actions (setEditable / applyInitialContent / placeCursor).
 */
function RealModeInner({fixtureName}: {fixtureName: FixtureName}) {
  const actorRef = useDocumentMachineRef()
  const [editor, setEditor] = useState<any>(null)
  const [fragmentTarget, setFragmentTarget] = useState(editModeId)
  useBlockScroll(fragmentTarget.blockRef, {blockRange: fragmentTarget.blockRange, navigationKey: fragmentTarget})
  useExposeTestEditor(editor)

  useEffect(() => {
    actorRef.send({type: 'document.loaded', document: mockDocumentResource(editModeId).document} as any)
    actorRef.send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null} as any)
    ;(window as any).TEST_MACHINE = {
      state: () => actorRef.getSnapshot().value,
      matches: (s: string) => actorRef.getSnapshot().matches(s as any),
      send: (e: any) => actorRef.send(e),
    }
    return () => {
      ;(window as any).TEST_MACHINE = null
    }
  }, [actorRef])

  // Optional saved-draft cursor position, to exercise the edit-start placeCursor path.
  const sp = new URLSearchParams(window.location.search)
  const cursorParam = sp.get('cursor')
  const draftCursorPosition = cursorParam ? Number(cursorParam) : undefined

  // `?published=none` marks every block as draft-only, so block-tool actions
  // hit the publish-required interception. Default: everything published.
  const publishedParam = sp.get('published') ?? 'all'
  const isBlockInPublishedVersion = publishedParam === 'none' ? () => false : () => true

  // `?badges=1` gives every fixture block a mock citation/comment count so
  // `.bn-supernumber-badge` widgets render (useful for mobile demos).
  const citationNavigation = useCitationSourceNavigation((window as any).CITATION_TEST_RECORDS)
  const useCitationNavigation = sp.get('citations') === '1'
  const badgesParam = sp.get('badges') === '1'
  const blockCitations = badgesParam
    ? (Object.fromEntries(fixtures[fixtureName].map((b: any) => [b.id, {citations: 0, comments: 1}])) as any)
    : undefined

  return (
    <div className="test-harness" data-testid="editor-harness">
      {fixtureName === 'longFragment' && (
        <button
          type="button"
          style={{position: 'fixed', top: 0, left: 0, zIndex: 100}}
          onClick={() =>
            setFragmentTarget({...editModeId, blockRef: 'long-fragment', blockRange: {start: 8000, end: 8100}})
          }
        >
          Open quoted fragment
        </button>
      )}
      <div
        data-testid="editor-container"
        style={sp.get('scroll') === 'nested' ? {height: 500, overflowY: 'auto'} : undefined}
      >
        <DocumentEditor
          blocks={fixtures[fixtureName] as any}
          resourceId={fragmentTarget}
          focusBlockId={fragmentTarget.blockRef ?? undefined}
          focusBlockRange={fragmentTarget.blockRange ?? undefined}
          blockCitations={useCitationNavigation ? citationNavigation.blockCitations : blockCitations}
          citationFragmentHighlights={useCitationNavigation ? citationNavigation.fragmentHighlights : undefined}
          onCitationFragmentClick={citationNavigation.onCitationClick}
          onEditorReady={setEditor}
          draftCursorPosition={draftCursorPosition}
          isUnpublishedDraft={publishedParam === 'none'}
          isBlockInPublishedVersion={isBlockInPublishedVersion}
          linkExtensionOptions={
            {
              universalClient: mockUniversalClient as any,
              gwUrl,
              checkWebUrl: async () => null,
            } as any
          }
          onBlockSelect={(blockId: string, opts: any) => {
            blockToolCalls.copyLink.push({blockId, opts})
          }}
          onBlockCommentClick={(blockId?: string | null, range?: any, startNew?: boolean) => {
            blockToolCalls.comment.push({blockId, range, startNew})
          }}
          onBlockCitationClick={
            useCitationNavigation
              ? citationNavigation.onBlockCitationClick
              : (blockId) => blockToolCalls.citations.push(blockId)
          }
        />
      </div>
      {citationNavigation.popover}
    </div>
  )
}

// Recording block-tool callbacks: mounting these makes DocumentEditor render
// the REAL BlockHoverActionsPositioner (copy-link + comment card), exactly
// like desktop resource-page-common does.
const blockToolCalls: {copyLink: any[]; comment: any[]; citations: any[]} = {copyLink: [], comment: [], citations: []}
;(window as any).TEST_BLOCK_TOOL_CALLS = blockToolCalls

// Recording DraftActions mock: lets DraftEmbedPlaceholder (draft cards) render
// like on desktop, and records navigation calls for tests to assert on.
const draftCalls: {onOpenDraft: any[]; onDeleteDraft: any[]} = {onOpenDraft: [], onDeleteDraft: []}
;(window as any).TEST_DRAFT_CALLS = draftCalls
let createdDraft: ReturnType<typeof buildInlineDraftWrite> | undefined
const mockDraftActions: DraftActions = {
  onCreateInlineDraft: new URLSearchParams(window.location.search).has('documentActions')
    ? async (parentId, options) => {
        createdDraft = buildInlineDraftWrite({parentId, draftId: 'new-child', options})
        mockDraftActions.lastCreatedInlineDraftId = createdDraft.id
        return {draftId: createdDraft.id, draftPath: createdDraft.editPath}
      }
    : undefined,
  clearLastCreatedInlineDraftId: () => {
    mockDraftActions.lastCreatedInlineDraftId = null
  },
  useInlineDraft: (id) => ({
    data: id
      ? id === createdDraft?.id
        ? createdDraft
        : ({
            id,
            metadata: {name: 'Draft card'},
            locationUid: 'bafy-doc-uid',
            locationPath: [],
            editUid: 'bafy-doc-uid',
            editPath: [`-${id}`],
          } as any)
      : null,
  }),
  onOpenDraft: (...args) => draftCalls.onOpenDraft.push(args),
  onDeleteDraft: async (...args) => {
    draftCalls.onDeleteDraft.push(args)
  },
  onUpdateDraftName: () => {},
}

function RealModeApp({fixtureName}: {fixtureName: FixtureName}) {
  const canEdit = !new URLSearchParams(window.location.search).has('readOnly')
  return (
    <DocumentMachineProvider input={{documentId: editModeId, canEdit} as any}>
      <DraftActionsContext.Provider value={mockDraftActions}>
        <RealModeInner fixtureName={fixtureName} />
      </DraftActionsContext.Provider>
    </DocumentMachineProvider>
  )
}

export function TestEditor() {
  const selectedMentionAccount = useStream(mentionAccount)
  const fixtureName = getFixtureFromUrl()
  const sp = new URLSearchParams(window.location.search)
  const real = sp.get('real') === '1'
  if (real) {
    return (
      <TooltipProvider>
        <QueryClientProvider client={mockQueryClient}>
          <NavContextProvider value={navContext}>
            <UniversalAppProvider
              selectedIdentity={mentionAccount}
              universalClient={mockUniversalClient as any}
              openUrl={(url?: string, newWindow?: boolean) => {
                const w = window as any
                w.TEST_OPEN_URL = w.TEST_OPEN_URL || []
                w.TEST_OPEN_URL.push({url, newWindow})
              }}
              openRoute={(...args: any[]) => {
                const w = window as any
                w.TEST_OPEN_ROUTE = w.TEST_OPEN_ROUTE || []
                w.TEST_OPEN_ROUTE.push(args)
              }}
            >
              <SelectedAccountContactsProvider>
                {sp.get('comment') === '1' ? (
                  <div data-testid="comment-harness">
                    <CommentEditor
                      hideAvatar
                      focusOnMount
                      submitOnEnter
                      universalClient={mockUniversalClient as any}
                      documentId={editModeId}
                      siteUid={editModeId.uid}
                      perspectiveAccountUid={selectedMentionAccount || 'bafy-writer'}
                      mentionThread={
                        sp.get('thread') === '1'
                          ? {
                              replyAuthorUid: 'bafy-mention-account',
                              participants: [{uid: 'bafy-mention-account', latestCommentTime: Date.now() - 120_000}],
                            }
                          : undefined
                      }
                      handleSubmit={() => {
                        document
                          .querySelector('[data-testid="comment-harness"]')
                          ?.setAttribute('data-submitted', 'true')
                      }}
                      submitButton={() => <button type="button">Submit comment</button>}
                    />
                  </div>
                ) : sp.has('documentActions') ? (
                  <DocumentActionsProvider
                    selectedAccountUid="bafy-doc-uid"
                    onCopyLink={() => {}}
                    onMoveDocument={(_, origin) => {
                      document.body.dataset.moveSource = origin?.parentDocumentId.id + '#' + origin?.embedBlockId
                    }}
                    onRepublishDocument={() => {}}
                    onExportDocument={() => {}}
                    onDeleteDocument={() => document.body.setAttribute('data-deleted', 'true')}
                    onDuplicateDocument={() => {}}
                    onEditDocument={() => {}}
                  >
                    <RealModeApp fixtureName={fixtureName} />
                  </DocumentActionsProvider>
                ) : (
                  <RealModeApp fixtureName={fixtureName} />
                )}
              </SelectedAccountContactsProvider>
            </UniversalAppProvider>
          </NavContextProvider>
        </QueryClientProvider>
      </TooltipProvider>
    )
  }
  return <RawModeApp fixtureName={fixtureName} />
}

function RawModeApp({fixtureName}: {fixtureName: FixtureName}) {
  const editParam = new URLSearchParams(window.location.search).get('edit')
  const editMode: 'off' | 'editing' | 'idle' = editParam === '1' ? 'editing' : editParam === 'idle' ? 'idle' : 'off'

  const [editorContent, setEditorContent] = useState<Block<HMBlockSchema>[]>([])

  const editor = useBlockNote<HMBlockSchema>({
    blockSchema: hmBlockSchema,
    handleFileAttachment: new URLSearchParams(window.location.search).has('imageUpload')
      ? async (file) => {
          const processed = await processImage(file, CONTENT_IMAGE_POLICY)
          const url = URL.createObjectURL(processed)
          return {url, displaySrc: url, name: processed.name, mime: processed.type}
        }
      : undefined,
    getSlashMenuItems: getSlashMenuItems,
    onEditorContentChange: (e) => {
      setEditorContent(e.topLevelBlocks)
    },
    // Link extension options required for paste handler
    linkExtensionOptions: {
      gwUrl,
    } as any,
    // Mirror DocumentEditor/CommentEditor: Mod-a sets AllSelection so
    // trailing non-textblock atoms (embed/query cards) are included.
    _tiptapOptions: {
      extensions: [
        Extension.create({
          name: 'test-editor-select-all',
          priority: 1000,
          addKeyboardShortcuts() {
            return {
              'Mod-a': ({editor}) => {
                return selectAllEditorContent(editor)
              },
            }
          },
        }),
      ],
    },
    initialContent: fixtures[fixtureName],
  })

  // Track SideMenu (block tools) + expose window.TEST_EDITOR.
  useExposeTestEditor(editor)

  return (
    <TooltipProvider>
      <QueryClientProvider client={mockQueryClient}>
        <NavContextProvider value={navContext}>
          <UniversalAppProvider
            universalClient={mockUniversalClient as any}
            openUrl={(url?: string, newWindow?: boolean) => {
              console.log('openUrl', {url, newWindow})
            }}
            openRoute={(...args: any[]) => {
              console.log('openRoute', args)
            }}
          >
            <div className="test-harness" data-testid="editor-harness">
              <div className="test-info" data-testid="editor-info">
                <strong>Block count:</strong> {editorContent.length} | <strong>Editor ready:</strong>{' '}
                {editor.ready ? 'Yes' : 'No'}
              </div>
              <div data-testid="editor-container">
                <MaybeEditMode mode={editMode}>
                  <BlockNoteView editor={editor} theme="light">
                    {/* Block tools (SideMenu) — mirrors desktop editor.tsx (editable only). */}
                    {editMode !== 'off' ? <SideMenuPositioner editor={editor} placement="left" /> : null}
                    <SlashMenuPositioner editor={editor} />
                    <FormattingToolbarPositioner editor={editor} formattingToolbar={HMFormattingToolbar} />
                    <HyperlinkToolbarPositioner
                      editor={editor}
                      openUrl={() => {}}
                      hyperlinkToolbar={HypermediaLinkPreview}
                    />
                  </BlockNoteView>
                </MaybeEditMode>
              </div>
            </div>
          </UniversalAppProvider>
        </NavContextProvider>
      </QueryClientProvider>
    </TooltipProvider>
  )
}
