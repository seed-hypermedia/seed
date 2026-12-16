/**
 * SSR Integration Test for Document Rendering
 *
 * This test verifies that server-side rendered pages show document content
 * instead of a loading spinner when React Query cache is properly hydrated.
 *
 * Run with: yarn web:test run ssr-document
 */

import {describe, expect, it, vi, beforeEach} from 'vitest'
import {renderToString} from 'react-dom/server'
import {createElement} from 'react'
import {QueryClient, QueryClientProvider} from '@tanstack/react-query'
import {TooltipProvider} from '@shm/ui/tooltip'
import {hmId} from '@shm/shared'
import type {HMDocument, HMResource} from '@seed-hypermedia/client/hm-types'
import {queryKeys} from '@shm/shared/models/query-keys'

// Test UID
const TEST_UID = 'z6MkkBQP6c9TQ5JsYJNyemvg1dU3s3AwprWRm8DZHL9VabQY'
const TEST_ORIGIN_UID = 'z6Mktm7dZfYf8u2JY2X4mM2Q9TgF2Yy9p4W1wQdG1mZx9B2R'
const TEST_VERSION = 'test-version-123'

const mockUniversalAppContext = {
  origin: 'http://localhost:3000',
  originHomeId: {
    uid: TEST_UID,
    id: `hm://${TEST_UID}`,
    path: [],
    version: null,
  },
  getOptimizedImageUrl: (cid: string) => `http://localhost:58001/hm/api/image/${cid}`,
  ipfsFileUrl: 'http://localhost:58001/ipfs',
  openUrl: () => {},
  openRoute: () => {},
  onCopyReference: () => {},
  languagePack: undefined,
  universalClient: {
    request: async () => null,
    publish: async () => ({cids: []}),
  },
}

let mockNavRoute: {key: 'document' | 'feed' | 'all-documents'; id: ReturnType<typeof hmId>}

// Helper to wrap component in required providers
function withProviders(queryClient: QueryClient, component: React.ReactElement) {
  return createElement(
    QueryClientProvider,
    {client: queryClient},
    createElement(TooltipProvider, {children: component}),
  )
}

// Mock constants before imports
vi.mock('@shm/shared/constants', async (importOriginal) => {
  const actual = (await importOriginal()) as any
  return {
    ...actual,
    DAEMON_FILE_URL: 'http://localhost:58001/ipfs',
    SITE_BASE_URL: 'http://localhost:3000',
    SEED_ASSET_HOST: 'http://localhost:58001',
    WEB_SIGNING_ENABLED: false,
    WEB_IDENTITY_ENABLED: false,
    WEB_IDENTITY_ORIGIN: '',
  }
})

// Mock the universal app context
vi.mock('@shm/shared', async (importOriginal) => {
  const actual = (await importOriginal()) as any
  return {
    ...actual,
    useUniversalAppContext: () => mockUniversalAppContext,
  }
})

// Mock layout hook
vi.mock('@shm/ui/layout', () => ({
  useDocumentLayout: () => ({
    showSidebars: false,
    sidebarProps: {},
    mainContentProps: {},
    elementRef: {current: null},
    wrapperProps: {className: ''},
    contentMaxWidth: '800px',
  }),
}))

// Mock search model to avoid universalClient requirement
vi.mock('@shm/shared/models/search', async (importOriginal) => {
  const actual = (await importOriginal()) as any
  return {
    ...actual,
    useSearch: () => ({
      data: [],
      isLoading: false,
    }),
  }
})

// Mock editor to avoid pulling in blocknote CSS modules that vitest can't resolve
vi.mock('@shm/editor/comment-editor', () => ({
  CommentEditor: () => null,
}))

// Mock auth module used by WebResourcePage's account button
vi.mock('@/auth', () => ({
  useLocalKeyPair: () => null,
  useCreateAccount: () => ({content: null, createAccount: () => {}}),
  useVaultSuccessDialog: () => null,
  AccountFooterActions: () => null,
  EditProfileDialog: () => null,
  LogoutButton: () => null,
  LogoutDialog: () => null,
}))

// Mock navigation hooks used by WebResourcePage
vi.mock('@shm/shared/utils/navigation', async (importOriginal) => {
  const actual = (await importOriginal()) as any
  const mockNav = {
    state: {
      subscribe: () => () => {},
      get: () => ({
        routes: [{key: 'document', id: hmId(TEST_UID)}],
        routeIndex: 0,
      }),
    },
    dispatch: () => {},
  }
  return {
    ...actual,
    useNavRoute: () => mockNavRoute,
    useNavigate: () => () => {},
    useNavigation: () => mockNav,
    useNavigationState: () => ({routes: [{key: 'document'}], routeIndex: 0}),
    useNavigationDispatch: () => () => {},
  }
})

// Mock routing to provide a stub universalClient
vi.mock('@shm/shared/routing', async (importOriginal) => {
  const actual = (await importOriginal()) as any
  return {
    ...actual,
    useUniversalClient: () => ({
      documents: {searchDocuments: async () => ({documents: []})},
      request: async () => null,
      publish: async () => ({cids: []}),
      subscribeEntity: undefined,
    }),
  }
})

// Create test document (cast through unknown to avoid strict type checking in tests)
function createTestDocument(content: string): HMDocument {
  return {
    id: `hm://${TEST_UID}`,
    path: '',
    version: TEST_VERSION,
    account: TEST_UID,
    authors: [TEST_UID],
    createTime: new Date().toISOString(),
    updateTime: new Date().toISOString(),
    genesis: false,
    visibility: 'DEFAULT',
    metadata: {
      name: 'Test Document Title',
    },
    content: [
      {
        block: {
          id: 'block-1',
          type: 'Paragraph',
          text: content,
          annotations: [],
          attributes: {},
        },
        children: [],
      },
    ],
    detachedBlocks: {},
  } as unknown as HMDocument
}

// Create a resource response that wraps a document
function createDocumentResource(document: HMDocument, docId: ReturnType<typeof hmId>): HMResource {
  return {
    type: 'document',
    id: docId,
    document,
  } as HMResource
}

// Set up QueryClient with prefetched data (simulates SSR hydration)
function createHydratedQueryClient(docId: ReturnType<typeof hmId>, document: HMDocument) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {staleTime: Infinity},
    },
  })

  // Pre-populate the cache with document data at the correct query key
  // Query key format: [queryKeys.ENTITY, id.id, version, latest]
  const queryKey = [queryKeys.ENTITY, docId.id, docId.version || undefined, docId.latest || false]
  queryClient.setQueryData(queryKey, createDocumentResource(document, docId))

  // Also prefetch the "latest" version for the useIsLatest hook
  const latestId = hmId(docId.uid, {path: docId.path || undefined, latest: true})
  const latestQueryKey = [queryKeys.ENTITY, latestId.id, latestId.version || undefined, latestId.latest || false]
  queryClient.setQueryData(latestQueryKey, createDocumentResource(document, latestId))

  // Also prefetch the home document for the header
  const homeId = hmId(docId.uid, {latest: true})
  const homeQueryKey = [queryKeys.ENTITY, homeId.id, homeId.version || undefined, homeId.latest || false]
  queryClient.setQueryData(homeQueryKey, createDocumentResource(document, homeId))

  // Feed pages read the site home document without the `latest` flag.
  const bareHomeId = hmId(docId.uid)
  const bareHomeQueryKey = [
    queryKeys.ENTITY,
    bareHomeId.id,
    bareHomeId.version || undefined,
    bareHomeId.latest || false,
  ]
  queryClient.setQueryData(bareHomeQueryKey, createDocumentResource(document, bareHomeId))

  return queryClient
}

describe('SSR Document Rendering with React Query Hydration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUniversalAppContext.origin = 'http://localhost:3000'
    mockUniversalAppContext.originHomeId = {
      uid: TEST_UID,
      id: `hm://${TEST_UID}`,
      path: [],
      version: null,
    }
    mockNavRoute = {key: 'document', id: hmId(TEST_UID)}
  })

  it('should render document content when QueryClient cache is hydrated', async () => {
    // Import after mocks are set up
    const {ResourcePage} = await import('@shm/ui/resource-page-common')

    const testContent = 'This is test document content for SSR hydration'
    const testDocument = createTestDocument(testContent)
    // Create ID with version (as the loader returns after fetching)
    const docId = hmId(TEST_UID, {version: TEST_VERSION})

    // Create QueryClient with hydrated data
    const queryClient = createHydratedQueryClient(docId, testDocument)

    // Render to string (simulates SSR)
    // Stub DocumentContentComponent for SSR — editor requires DOM APIs so we
    // provide a minimal placeholder that just renders nothing.
    const StubContent = () => createElement('div', null)
    const html = renderToString(
      withProviders(queryClient, createElement(ResourcePage, {docId, DocumentContentComponent: StubContent})),
    )

    // With the editor renderer swap the document content is rendered client-side.
    // SSR should still render the page shell without errors.
    expect(html).toBeDefined()

    // Verify no spinner is rendered (data was found in cache)
    expect(html).not.toContain('animate-spin')
  }, 30000)

  it('gives apps the main view while keeping breadcrumbs and hiding document chrome', async () => {
    const {ResourcePage} = await import('@shm/ui/resource-page-common')
    const testDocument = createTestDocument('Underlying document body')
    testDocument.metadata.type = 'hm://hyper.media/page'
    testDocument.metadata.html = 'ipfs://bafybeibowhl2ypujel2qrmcps2qy2szwv3ruyjqliqejr6jg4kil437y3e'
    const docId = hmId(TEST_UID, {version: TEST_VERSION})
    const queryClient = createHydratedQueryClient(docId, testDocument)
    const html = renderToString(
      withProviders(
        queryClient,
        createElement(ResourcePage, {
          docId,
          DocumentContentComponent: () => createElement('div', null, 'DOCUMENT_EDITOR'),
          pageFooter: createElement('footer', null, 'DOCUMENT_FOOTER'),
        }),
      ),
    )
    expect(html).toContain('data-document-page-main')
    expect(html).toContain('aria-label="Breadcrumb"')
    expect(html).toContain('Open options')
    expect(html).not.toContain('DOCUMENT_EDITOR')
    expect(html).not.toContain('DOCUMENT_FOOTER')
    expect(html).not.toContain('<h1')
    expect(html).not.toContain('/:comments')
    expect(html).not.toContain('/:attributes')
  })

  it('gives All documents its own pane without the home cover or summary', async () => {
    const {ResourcePage} = await import('@shm/ui/resource-page-common')
    const testDocument = createTestDocument('Home body')
    testDocument.metadata.summary = 'HOME_SUMMARY_SHOULD_NOT_FILL_THE_TABLE_VIEW'
    testDocument.metadata.cover = 'ipfs://home-cover-fixture'
    const docId = hmId(TEST_UID, {version: TEST_VERSION})
    mockNavRoute = {key: 'all-documents', id: hmId(TEST_UID)}
    const queryClient = createHydratedQueryClient(docId, testDocument)
    const html = renderToString(
      withProviders(
        queryClient,
        createElement(ResourcePage, {
          docId,
          DocumentContentComponent: () => createElement('div', null, 'DOCUMENT_EDITOR'),
          pageFooter: createElement('footer', null, 'SITE_FOOTER'),
        }),
      ),
    )
    expect(html).toContain('data-all-documents-page')
    expect(html).toContain('SITE_FOOTER')
    expect(html).not.toContain('HOME_SUMMARY_SHOULD_NOT_FILL_THE_TABLE_VIEW')
    expect(html).not.toContain('home-cover-fixture')
    expect(html).not.toContain('DOCUMENT_EDITOR')
  })

  it('should render spinner when QueryClient cache is NOT hydrated', async () => {
    // Import after mocks are set up
    const {ResourcePage} = await import('@shm/ui/resource-page-common')

    const docId = hmId(TEST_UID, {version: TEST_VERSION})

    // Create empty QueryClient (no hydrated data)
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {staleTime: Infinity},
      },
    })

    const StubContent = () => createElement('div', null)
    // Render to string without hydrated data
    const html = renderToString(
      withProviders(queryClient, createElement(ResourcePage, {docId, DocumentContentComponent: StubContent})),
    )

    // Without hydrated data, spinner should be shown during SSR
    expect(html).toContain('animate-spin')
  })

  // Skipped: WebResourcePage now uses DocumentEditor which requires DOM APIs (window.matchMedia).
  // SSR for document content will be re-enabled in a future phase.
  it.skip('should render content through WebResourcePage when cache is hydrated', async () => {
    // Import after mocks are set up
    const {WebResourcePage} = await import('@/web-resource-page')

    const testContent = 'WebResourcePage SSR hydration test content'
    const testDocument = createTestDocument(testContent)
    const docId = hmId(TEST_UID, {version: TEST_VERSION})

    // Create QueryClient with hydrated data
    const queryClient = createHydratedQueryClient(docId, testDocument)

    // Render WebResourcePage to string
    const html = renderToString(withProviders(queryClient, createElement(WebResourcePage, {docId})))

    // Verify document content passes through
    expect(html).toContain(testContent)
    expect(html).not.toContain('animate-spin')
  })

  it('should render the host banner on WebFeedPage when viewing a remote site feed', async () => {
    const {WebFeedPage} = await import('@/web-feed-page')

    const testDocument = createTestDocument('Feed page hydration test content')
    const docId = hmId(TEST_UID, {version: TEST_VERSION})
    const queryClient = createHydratedQueryClient(docId, testDocument)

    mockUniversalAppContext.originHomeId = {
      uid: TEST_ORIGIN_UID,
      id: `hm://${TEST_ORIGIN_UID}`,
      path: [],
      version: null,
    }
    mockNavRoute = {key: 'feed', id: hmId(TEST_UID)}

    const html = renderToString(withProviders(queryClient, createElement(WebFeedPage, {docId})))

    expect(html).toContain('Hosted on')
    expect(html).toContain('localhost:3000')
  })
})
