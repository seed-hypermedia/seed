import {beforeEach, describe, expect, it, vi} from 'vitest'

const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  loadSiteResource: vi.fn(),
}))

vi.mock('@/client-lazy', () => ({
  WebCommenting: () => null,
}))

vi.mock('@/instrumentation.server', () => ({
  createInstrumentationContext: () => ({enabled: false}),
  instrument: (_ctx: unknown, _name: string, fn: () => unknown) => fn(),
  printInstrumentationSummary: vi.fn(),
  setRequestInstrumentationContext: vi.fn(),
}))

vi.mock('@/hypermedia-metadata', () => ({
  createResourceMetadata: vi.fn(),
  metadataToPageMeta: () => [],
}))

vi.mock('@/loaders', () => ({
  GRPCError: class GRPCError extends Error {},
  loadSiteHeaderData: vi.fn(),
  loadSiteResource: mocks.loadSiteResource,
  loadWebDraftPlaceholderResource: vi.fn(),
}))

vi.mock('@/site-settings-emails-content', () => ({
  SiteSettingsEmailsScreen: () => null,
}))

vi.mock('@/meta', () => ({
  defaultPageMeta: () => () => [],
}))

vi.mock('@/not-registered', () => ({
  NoSitePage: () => null,
  NotRegisteredPage: () => null,
}))

vi.mock('@/providers', () => ({
  WebSiteProvider: ({children}: {children: unknown}) => children,
}))

vi.mock('@/site-config.server', () => ({
  getConfig: mocks.getConfig,
}))

vi.mock('@/wrapping', () => ({
  unwrap: <T>(value: T) => value,
}))

vi.mock('@/daemon-auth.server', () => ({
  getDaemonAuthToken: async () => null,
  withDaemonAuthToken: (_token: unknown, fn: () => unknown) => fn(),
}))

vi.mock('@/web-feed-page', () => ({
  WebFeedPage: () => null,
}))

vi.mock('@/web-resource-page', () => ({
  WebInspectorPage: () => null,
  WebResourcePage: () => null,
}))

vi.mock('@/wrapping.server', () => ({
  wrapJSON: (data: unknown, init?: unknown) => ({data, init}),
}))

vi.mock('@shm/shared/utils/navigation', () => ({
  useNavigationState: () => null,
}))

vi.mock('@shm/ui/inspect-ipfs-page', () => ({
  InspectIpfsPage: () => null,
}))

vi.mock('@shm/shared/translation', () => ({
  useTx: () => (key: string, fallback?: string) => fallback || key,
}))

vi.mock('@shm/ui/spinner', () => ({
  Spinner: () => null,
}))

vi.mock('@shm/ui/text', () => ({
  SizableText: ({children}: {children: unknown}) => children,
}))

import {loader} from '../routes/_document.$'

describe('comment permalink route loading', () => {
  beforeEach(() => {
    mocks.getConfig.mockReset()
    mocks.loadSiteResource.mockReset()
    mocks.getConfig.mockResolvedValue({registeredAccountUid: 'site-account'})
    mocks.loadSiteResource.mockResolvedValue({ok: true})
  })

  it.each(['sessions', 'settings/mcp', 'settings', 'session/session-1'])(
    'loads mounted agent %s under the document on gateways and custom domains',
    async (view) => {
      for (const prefix of ['hm/doc-account/', '']) {
        mocks.loadSiteResource.mockClear()
        await loader({
          params: {'*': `${prefix}team/helper/:${view}`},
          request: new Request(`https://seed.example/${prefix}team/helper/:${view}?v=old&trigger=trigger-1`),
        })
        const [, documentId, extraData] = mocks.loadSiteResource.mock.calls[0]!
        expect(documentId).toMatchObject({
          uid: prefix ? 'doc-account' : 'site-account',
          path: ['team', 'helper'],
          version: null,
          latest: true,
        })
        expect(extraData).toMatchObject({
          agentView: view.startsWith('session/') ? 'session' : view.startsWith('settings/') ? view.slice(9) : view,
          agentTriggerId: 'trigger-1',
        })
        if (view.startsWith('session/')) expect(extraData).toMatchObject({agentSessionId: 'session-1'})
      }
    },
  )

  it.each(['hm/doc-account/', ''])('loads trigger detail paths through %s', async (prefix) => {
    await loader({
      params: {'*': `${prefix}team/helper/:triggers/trigger-2`},
      request: new Request(`https://seed.example/${prefix}team/helper/:triggers/trigger-2?trigger=old`),
    })
    const [, documentId, extraData] = mocks.loadSiteResource.mock.calls[0]!
    expect(documentId).toMatchObject({uid: prefix ? 'doc-account' : 'site-account', path: ['team', 'helper']})
    expect(extraData).toMatchObject({agentView: 'triggers', agentTriggerId: 'trigger-2'})
  })

  it('treats ?v on a comment permalink as the comment version, not the document version', async () => {
    await loader({
      params: {'*': 'hm/doc-account/docs/:comments/comment-author/comment-tsid'},
      request: new Request(
        'https://seed.example/hm/doc-account/docs/:comments/comment-author/comment-tsid?v=comment-version-cid',
      ),
    })

    expect(mocks.loadSiteResource).toHaveBeenCalledTimes(1)
    const [, documentId, extraData] = mocks.loadSiteResource.mock.calls[0]!

    expect(documentId).toMatchObject({
      uid: 'doc-account',
      path: ['docs'],
      version: null,
      latest: true,
    })
    expect(extraData).toMatchObject({
      viewTerm: 'comments',
      openComment: 'comment-author/comment-tsid',
      commentVersion: 'comment-version-cid',
    })
  })

  it('keeps ?v on the document when the URL is not a comment permalink', async () => {
    await loader({
      params: {'*': 'hm/doc-account/docs'},
      request: new Request('https://seed.example/hm/doc-account/docs?v=doc-version-cid'),
    })

    expect(mocks.loadSiteResource).toHaveBeenCalledTimes(1)
    const [, documentId, extraData] = mocks.loadSiteResource.mock.calls[0]!

    expect(documentId).toMatchObject({
      uid: 'doc-account',
      path: ['docs'],
      version: 'doc-version-cid',
      latest: false,
    })
    expect(extraData).toMatchObject({commentVersion: null})
  })

  it('loads a comment permalink without ?v with no comment version', async () => {
    await loader({
      params: {'*': 'hm/doc-account/docs/:comments/comment-author/comment-tsid'},
      request: new Request('https://seed.example/hm/doc-account/docs/:comments/comment-author/comment-tsid'),
    })

    expect(mocks.loadSiteResource).toHaveBeenCalledTimes(1)
    const [, documentId, extraData] = mocks.loadSiteResource.mock.calls[0]!

    expect(documentId).toMatchObject({version: null, latest: true})
    expect(extraData).toMatchObject({
      openComment: 'comment-author/comment-tsid',
      commentVersion: null,
    })
  })
  it.each(['hm/doc-account/', ''])('loads an attribute highlight through %s', async (prefix) => {
    await loader({
      // Remix decodes the splat before handing it to the loader; the request keeps the wire encoding.
      params: {'*': `${prefix}docs/guide/:attributes/delivery date`},
      request: new Request(`https://seed.example/${prefix}docs/guide/:attributes/delivery%20date`),
    })

    const [, documentId, extraData] = mocks.loadSiteResource.mock.calls[0]!
    expect(documentId).toMatchObject({
      uid: prefix ? 'doc-account' : 'site-account',
      path: ['docs', 'guide'],
    })
    expect(extraData).toMatchObject({viewTerm: 'metadata', attributeKey: 'delivery date'})
  })

  it('does not decode percent signs in attribute keys twice', async () => {
    await loader({
      params: {'*': 'docs/guide/:attributes/%20'},
      request: new Request('https://seed.example/docs/guide/:attributes/%2520'),
    })

    const [, , extraData] = mocks.loadSiteResource.mock.calls[0]!
    expect(extraData).toMatchObject({viewTerm: 'metadata', attributeKey: '%20'})
  })

  it('keeps slash-containing attribute keys together', async () => {
    await loader({
      params: {'*': 'docs/guide/:attributes/ipfs://bafyschema'},
      request: new Request('https://seed.example/docs/guide/:attributes/ipfs%3A%2F%2Fbafyschema'),
    })

    const [, , extraData] = mocks.loadSiteResource.mock.calls[0]!
    expect(extraData).toMatchObject({viewTerm: 'metadata', attributeKey: 'ipfs://bafyschema'})
  })

  it.each([
    ['hm/doc-account/docs/:comments/author/root', '?reply=author%2Freply'],
    ['hm/doc-account/docs', '?panel=comments%2Fauthor%2Froot&reply=author%2Freply'],
  ])('loads the continuation target for %s', async (path, search) => {
    await loader({params: {'*': path}, request: new Request(`https://seed.example/${path}${search}`)})
    const [, , extraData] = mocks.loadSiteResource.mock.calls[0]!
    expect(extraData.replyCommentId).toBe('author/reply')
  })
})
