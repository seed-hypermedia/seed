// @vitest-environment jsdom
import {hmId, type NavRoute} from '@shm/shared'
import {createRoot, type Root} from 'react-dom/client'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {ResourcePage} from '../resource-page-common'
import {act} from 'react-dom/test-utils'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

// All shared state and constants live in vi.hoisted so the hoisted vi.mock
// factories can reference them. The real IDs come from the reported bug: the
// comment lives in Bea's space but targets a document in the "Develop Seed"
// space.
const shared = vi.hoisted(() => {
  const AUTHOR_UID = 'z6MkkGNjfnikRkxK9EaxMPYy3HYxNGkRyXTWxxRtynB2kyeb'
  const COMMENT_TSID = 'z6KkbC12FmBFJ9'
  const TARGET_UID = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno'
  const COMMENT_ID = `${AUTHOR_UID}/${COMMENT_TSID}`
  // packBaseId prepends the hm:// scheme, so the packed id is hm://<uid>/<path>.
  const commentDocIdPacked = `hm://${AUTHOR_UID}/${COMMENT_TSID}`
  return {
    AUTHOR_UID,
    COMMENT_TSID,
    TARGET_UID,
    COMMENT_ID,
    commentDocIdPacked,
    route: null as NavRoute | null,
    replaceSpy: vi.fn(),
  }
})

const {AUTHOR_UID, COMMENT_TSID, TARGET_UID, COMMENT_ID} = shared
const commentDocId = hmId(AUTHOR_UID, {path: [COMMENT_TSID]})

vi.mock('../use-media', () => ({useMedia: () => ({xs: false})}))

vi.mock('../site-header', () => ({
  SiteHeader: () => <div data-testid="site-header" />,
}))

vi.mock('../site-file-browser-layout', () => ({
  SiteFileBrowserLayout: ({children}: {children: React.ReactNode}) => (
    <div data-testid="file-browser-layout">{children}</div>
  ),
}))

vi.mock('@shm/shared/utils/navigation', async () => {
  const actual = await vi.importActual<typeof import('@shm/shared/utils/navigation')>('@shm/shared/utils/navigation')
  return {
    ...actual,
    useNavigate: () => shared.replaceSpy,
    useNavRoute: () => shared.route,
    useNavRouteOrNull: () => shared.route,
  }
})

// Mock useResource so the comment id resolves to a comment resource and every
// other id (site home, latest, target doc) stays loading. useIsLatest calls
// useResource internally, so it picks up the same mock.
vi.mock('@shm/shared/models/entity', async () => {
  const actual = await vi.importActual<typeof import('@shm/shared/models/entity')>('@shm/shared/models/entity')
  const loadingResource = {
    data: undefined,
    isInitialLoading: true,
    isFetching: true,
    isLoading: true,
    isDiscovering: false,
    isTombstone: false,
    error: null,
    refetch: vi.fn(),
  }
  const commentResource = {
    data: {
      type: 'comment' as const,
      comment: {
        id: shared.COMMENT_ID,
        version: 'bafycommentversion',
        author: shared.AUTHOR_UID,
        targetAccount: shared.TARGET_UID,
        targetPath: '/i/separate-documents-and-apps',
        targetVersion: 'bafydocversion',
        content: [],
        createTime: 0,
        updateTime: 0,
        visibility: 'PUBLIC' as const,
      },
      id: {id: shared.commentDocIdPacked, uid: shared.AUTHOR_UID, path: [shared.COMMENT_TSID]},
    },
    isInitialLoading: false,
    isFetching: false,
    isLoading: false,
    isDiscovering: false,
    isTombstone: false,
    error: null,
    refetch: vi.fn(),
  }
  return {
    ...actual,
    useResource: vi.fn((id: {id: string} | null | undefined) =>
      id && id.id === shared.commentDocIdPacked ? commentResource : loadingResource,
    ),
    useIsLatest: () => true,
    useAccount: () => ({data: null}),
  }
})

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  shared.route = {key: 'document', id: commentDocId}
  shared.replaceSpy = vi.fn()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.clearAllMocks()
})

describe('ResourcePage comment route re-rooting', () => {
  it('replaces the route with the target document comments route (unversioned)', () => {
    act(() => {
      root.render(<ResourcePage docId={commentDocId} />)
    })

    const expectedRoute: NavRoute = {
      key: 'comments',
      id: hmId(TARGET_UID, {path: ['i', 'separate-documents-and-apps']}),
      openComment: COMMENT_ID,
    }
    expect(shared.replaceSpy).toHaveBeenCalled()
    expect(shared.replaceSpy.mock.calls[0]![0]).toEqual(expectedRoute)
  })
})
