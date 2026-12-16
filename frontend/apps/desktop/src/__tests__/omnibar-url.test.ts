import {hmId, routeToUrl, unpackHmId} from '@shm/shared/utils/entity-id-url'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const {resolveHypermediaUrlMock} = vi.hoisted(() => ({
  resolveHypermediaUrlMock: vi.fn(),
}))

vi.mock('@seed-hypermedia/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@seed-hypermedia/client')>()),
  resolveHypermediaUrl: resolveHypermediaUrlMock,
}))

import {
  agentSessionUrl,
  agentTriggerUrl,
  isOmnibarRouteUrlShareable,
  agentUrl,
  resolveOmnibarNavigation,
  resolveOmnibarUrlToHypermediaUrl,
  resolveOmnibarUrlToRoute,
  parseBrowserAddress,
  selectValidatedOmnibarSiteUrl,
} from '../omnibar-url'

describe('omnibar url resolution', () => {
  afterEach(() => vi.restoreAllMocks())

  it.each(['hm://uid1/path', 'https://gateway.example/hm/uid1/path'])(
    'preserves the selected reply in directly parsed URLs: %s',
    async (base) => {
      await expect(
        resolveOmnibarUrlToHypermediaUrl(`${base}?panel=comments/author/root&reply=author%2Freply`),
      ).resolves.toBe('hm://uid1/path?panel=comments/author/root&reply=author/reply')
    },
  )

  it.each(['cached', 'http'] as const)(
    'preserves reply selection through real %s site resolution and HM serialization',
    async (resolution) => {
      const actual = await vi.importActual<typeof import('@seed-hypermedia/client')>('@seed-hypermedia/client')
      resolveHypermediaUrlMock.mockImplementation(actual.resolveHypermediaUrl)
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(null, {
          status: 200,
          headers: {'x-hypermedia-id': 'hm://uid1/path'},
        }),
      )
      const opts = resolution === 'cached' ? {domainResolver: async () => 'uid1'} : undefined
      for (const suffix of [
        '?panel=comments/author/root&reply=author%2Freply',
        '/:comments/author/root?reply=author%2Freply',
      ]) {
        const url = `https://site.example/path${suffix}`
        const route = await resolveOmnibarUrlToRoute(url, opts)
        const comments = route?.key === 'comments' ? route : route && 'panel' in route ? route.panel : null
        expect(comments).toMatchObject({openComment: 'author/root', replyCommentId: 'author/reply'})
        const hmUrl = await resolveOmnibarUrlToHypermediaUrl(url, opts)
        expect(hmUrl).toContain('reply=author/reply')
        const roundTrip = await resolveOmnibarUrlToRoute(hmUrl!)
        const roundTripComments =
          roundTrip?.key === 'comments' ? roundTrip : roundTrip && 'panel' in roundTrip ? roundTrip.panel : null
        expect(roundTripComments).toMatchObject({openComment: 'author/root', replyCommentId: 'author/reply'})
      }
    },
  )

  it('accepts full URLs and bare domains without turning search text or unsafe schemes into websites', () => {
    expect(parseBrowserAddress(' example.com/path?q=seed#section ')).toBe('https://example.com/path?q=seed#section')
    expect(parseBrowserAddress('https://example.com/path')).toBe('https://example.com/path')
    expect(parseBrowserAddress('localhost:3000/page')).toBe('http://localhost:3000/page')
    for (const value of [
      'some search text',
      'a document.txt',
      'javascript:location.href',
      'file:///tmp/test.html',
      'hm://alice/docs',
      'https://user:password@example.com',
    ]) {
      expect(parseBrowserAddress(value)).toBeNull()
    }
  })
  beforeEach(() => {
    resolveHypermediaUrlMock.mockReset()
  })

  it('sends a website typed into the omnibar to the integrated browser when on, else to the system browser', async () => {
    resolveHypermediaUrlMock.mockResolvedValue(null)
    const off = {isWebBrowserEnabled: async () => false}
    const on = {isWebBrowserEnabled: async () => true}
    await expect(resolveOmnibarNavigation('https://example.com/page', off)).resolves.toEqual({
      externalUrl: 'https://example.com/page',
    })
    await expect(resolveOmnibarNavigation('https://example.com/page', on)).resolves.toEqual({
      route: {key: 'web', url: 'https://example.com/page'},
    })
    // Not a web address at all: nothing to open.
    await expect(resolveOmnibarNavigation('some search text', off)).resolves.toBeNull()
    // A Hypermedia address resolves either way, and a site that resolves to a document is never a web route.
    await expect(resolveOmnibarNavigation('hm://uid1/docs', off)).resolves.toMatchObject({route: {key: 'document'}})
    resolveHypermediaUrlMock.mockResolvedValue({hmId: unpackHmId('hm://uid1/path'), panel: null})
    await expect(resolveOmnibarNavigation('https://example.com/path', off)).resolves.toMatchObject({
      route: {key: 'document'},
    })
  })

  it('returns hm urls unchanged when they are already parseable', async () => {
    await expect(resolveOmnibarUrlToHypermediaUrl('hm://uid1/:comments/comment123')).resolves.toBe(
      'hm://uid1/:comments/comment123',
    )
  })

  it('resolves trigger detail paths on custom domains', async () => {
    resolveHypermediaUrlMock.mockResolvedValue({hmId: unpackHmId('hm://uid1/helper')})
    await expect(
      resolveOmnibarUrlToRoute('https://example.com/helper/:triggers/trigger-2?trigger=old'),
    ).resolves.toMatchObject({
      key: 'document',
      id: {id: 'hm://uid1/helper'},
      agentView: 'triggers',
      agentTriggerId: 'trigger-2',
    })
  })

  it('resolves mounted agent views on a custom site without dropping the suffix', async () => {
    resolveHypermediaUrlMock.mockResolvedValue({hmId: unpackHmId('hm://uid1/helper'), panel: null})
    await expect(resolveOmnibarUrlToRoute('https://example.com/helper/:session/session-1')).resolves.toMatchObject({
      key: 'document',
      agentView: 'session',
      agentSessionId: 'session-1',
      id: {id: 'hm://uid1/helper'},
    })
    await expect(resolveOmnibarUrlToRoute('https://example.com/helper/:settings')).resolves.toMatchObject({
      key: 'document',
      agentView: 'settings',
    })
  })

  it('returns inspect hm urls unchanged when they are already parseable', async () => {
    await expect(resolveOmnibarUrlToHypermediaUrl('hm://inspect/uid1/:comments/comment123')).resolves.toBe(
      'hm://inspect/uid1/:comments/comment123',
    )
  })

  it('resolves web urls into hm urls using omnibar route logic', async () => {
    resolveHypermediaUrlMock.mockResolvedValue({
      hmId: unpackHmId('hm://uid1/path#blk1'),
      panel: null,
    })

    await expect(resolveOmnibarUrlToHypermediaUrl('https://example.com/doc/:activity/citations#blk1')).resolves.toBe(
      'hm://uid1/path/:activity/citations#blk1',
    )
  })

  it('preserves omnibar panel handling when resolving web urls', async () => {
    resolveHypermediaUrlMock.mockResolvedValue({
      hmId: unpackHmId('hm://uid1/path'),
      panel: 'comments/abc123',
    })

    await expect(resolveOmnibarUrlToHypermediaUrl('https://example.com/doc?panel=comments/abc123')).resolves.toBe(
      'hm://uid1/path?panel=comments/abc123',
    )
  })

  it('applies attribute view terms with exact keys to direct and resolved routes', async () => {
    await expect(resolveOmnibarUrlToRoute('hm://uid1/path/:attributes/delivery%20date')).resolves.toMatchObject({
      key: 'metadata',
      id: unpackHmId('hm://uid1/path'),
      attribute: 'delivery date',
    })

    resolveHypermediaUrlMock.mockResolvedValue({
      hmId: unpackHmId('hm://uid1/path'),
      panel: null,
    })
    await expect(
      resolveOmnibarUrlToRoute('https://example.com/doc/:attributes/delivery%20date'),
    ).resolves.toMatchObject({
      key: 'metadata',
      id: unpackHmId('hm://uid1/path'),
      attribute: 'delivery date',
    })
  })

  it('applies view terms to the resolved route', async () => {
    resolveHypermediaUrlMock.mockResolvedValue({
      hmId: unpackHmId('hm://uid1/path'),
      panel: null,
    })

    await expect(resolveOmnibarUrlToRoute('https://example.com/doc/:collaborators')).resolves.toEqual({
      key: 'collaborators',
      id: unpackHmId('hm://uid1/path'),
    })
  })

  it('wraps resolved web urls in inspect routes when using inspect urls', async () => {
    resolveHypermediaUrlMock.mockResolvedValue({
      hmId: unpackHmId('hm://uid1/path'),
      panel: null,
    })

    await expect(resolveOmnibarUrlToRoute('https://example.com/inspect/doc/:comments/comment123')).resolves.toEqual({
      key: 'inspect',
      id: unpackHmId('hm://uid1/path'),
      targetView: 'comments',
      targetOpenComment: 'comment123',
    })
  })

  it('parses inspect ipfs urls without resolution', async () => {
    await expect(resolveOmnibarUrlToRoute('hm://inspect/ipfs/bafy123/path/to/node')).resolves.toEqual({
      key: 'inspect-ipfs',
      ipfsPath: 'bafy123/path/to/node',
    })
  })

  it('returns null when the web url cannot be resolved', async () => {
    resolveHypermediaUrlMock.mockResolvedValue(null)

    await expect(resolveOmnibarUrlToHypermediaUrl('https://example.com/missing')).resolves.toBeNull()
  })

  it('builds and resolves agent urls', async () => {
    const url = agentUrl('http://localhost:3050/', 'agent 1')

    expect(url).toBe('http://localhost:3050/agents/agent%201')
    await expect(resolveOmnibarUrlToRoute(url)).resolves.toEqual({
      key: 'agent',
      serverUrl: 'http://localhost:3050',
      agentId: 'agent 1',
    })
  })

  it('builds and resolves agent session urls', async () => {
    const url = agentSessionUrl('https://agents.example/agents', 'agent-1', 'session 2')

    expect(url).toBe('https://agents.example/agents/agent-1/sessions/session%202')
    await expect(resolveOmnibarUrlToRoute(url)).resolves.toEqual({
      key: 'agent-session',
      serverUrl: 'https://agents.example',
      agentId: 'agent-1',
      sessionId: 'session 2',
    })
  })

  it('builds and resolves agent trigger urls', async () => {
    const url = agentTriggerUrl('https://agents.example/agents', 'agent-1', 'trigger 2')

    expect(url).toBe('https://agents.example/agents/agent-1/:triggers/trigger%202')
    await expect(resolveOmnibarUrlToRoute(url)).resolves.toEqual({
      key: 'agent',
      serverUrl: 'https://agents.example',
      agentId: 'agent-1',
      tab: 'triggers',
      triggerId: 'trigger 2',
    })
  })

  it('still resolves legacy agent trigger urls', async () => {
    await expect(
      resolveOmnibarUrlToRoute('https://agents.example/agents/agent-1/triggers/trigger%202'),
    ).resolves.toEqual({
      key: 'agent',
      serverUrl: 'https://agents.example',
      agentId: 'agent-1',
      tab: 'triggers',
      triggerId: 'trigger 2',
    })
  })

  it('builds and resolves agent tab urls', async () => {
    const url = agentUrl('https://agents.example', 'agent-1', 'permissions')

    expect(url).toBe('https://agents.example/agents/agent-1/:permissions')
    await expect(resolveOmnibarUrlToRoute(url)).resolves.toEqual({
      key: 'agent',
      serverUrl: 'https://agents.example',
      agentId: 'agent-1',
      tab: 'permissions',
    })
  })

  it('treats the sessions tab as the bare agent url', async () => {
    expect(agentUrl('https://agents.example', 'agent-1', 'sessions')).toBe('https://agents.example/agents/agent-1')
  })

  it('builds and resolves agent memory file urls', async () => {
    const url = agentUrl('https://agents.example', 'agent-1', 'memory', 'notes/todo list.md')

    expect(url).toBe('https://agents.example/agents/agent-1/:memory/notes/todo%20list.md')
    await expect(resolveOmnibarUrlToRoute(url)).resolves.toEqual({
      key: 'agent',
      serverUrl: 'https://agents.example',
      agentId: 'agent-1',
      tab: 'memory',
      memoryPath: 'notes/todo list.md',
    })
  })

  it('resolves memory tab urls without a file', async () => {
    await expect(resolveOmnibarUrlToRoute('https://agents.example/agents/agent-1/:memory')).resolves.toEqual({
      key: 'agent',
      serverUrl: 'https://agents.example',
      agentId: 'agent-1',
      tab: 'memory',
    })
  })

  it('rejects unknown agent tab urls', async () => {
    await expect(resolveOmnibarUrlToRoute('https://agents.example/agents/agent-1/:bogus')).resolves.toBeNull()
  })
})

describe('selectValidatedOmnibarSiteUrl', () => {
  it('returns the custom domain when the check succeeds and account matches', () => {
    expect(
      selectValidatedOmnibarSiteUrl({
        candidateSiteUrl: 'https://alice.example',
        accountUid: 'alice',
        registeredAccountUid: 'alice',
        domainStatus: 'success',
      }),
    ).toBe('https://alice.example')
  })

  it('optimistically returns the candidate URL while the domain lookup is still loading', () => {
    expect(
      selectValidatedOmnibarSiteUrl({
        candidateSiteUrl: 'https://alice.example',
        accountUid: 'alice',
        isDomainLoading: true,
      }),
    ).toBe('https://alice.example')
  })

  it('returns null when the domain check succeeds but resolves to a different account', () => {
    expect(
      selectValidatedOmnibarSiteUrl({
        candidateSiteUrl: 'https://alice.example',
        accountUid: 'alice',
        registeredAccountUid: 'bob',
        domainStatus: 'success',
      }),
    ).toBeNull()
  })

  it('keeps the gateway host when it serves the current account', () => {
    expect(
      selectValidatedOmnibarSiteUrl({
        candidateSiteUrl: 'https://gateway.example',
        accountUid: 'alice',
        registeredAccountUid: 'alice',
        domainStatus: 'success',
      }),
    ).toBe('https://gateway.example')
  })

  it.each(['', '/build/cli', '/:activity'])(
    'preserves a gateway home-space URL %s through desktop routing',
    async (path) => {
      const {resolveHypermediaUrl} =
        await vi.importActual<typeof import('@seed-hypermedia/client')>('@seed-hypermedia/client')
      resolveHypermediaUrlMock.mockImplementation(resolveHypermediaUrl)
      const url = `https://hyper.media${path}`
      const route = await resolveOmnibarUrlToRoute(url, {
        domainResolver: async () => ({registeredAccountUid: 'home', isGateway: true}),
      })
      expect(route).toBeTruthy()
      if (!route || !('id' in route) || typeof route.id !== 'object' || !route.id)
        throw new Error('Expected resource route')
      const siteUrl = selectValidatedOmnibarSiteUrl({
        candidateSiteUrl: route.id.hostname,
        accountUid: route.id.uid,
        registeredAccountUid: 'home',
        domainStatus: 'success',
      })
      expect(siteUrl).toBe('https://hyper.media')
      expect(routeToUrl(route, {hostname: siteUrl, originHomeId: hmId('home')})).toBe(url)
    },
  )

  it('keeps the account prefix for another account served through the gateway', () => {
    const siteUrl = selectValidatedOmnibarSiteUrl({
      candidateSiteUrl: 'https://hyper.media',
      accountUid: 'other',
      registeredAccountUid: 'home',
      domainStatus: 'success',
    })
    expect(siteUrl).toBeNull()
    expect(
      routeToUrl(
        {key: 'document', id: hmId('other', {path: ['notes']})},
        {hostname: siteUrl || 'https://hyper.media', originHomeId: siteUrl ? hmId('other') : undefined},
      ),
    ).toBe('https://hyper.media/hm/other/notes')
  })

  it('keeps the candidate domain when the domain check status is error', () => {
    expect(
      selectValidatedOmnibarSiteUrl({
        candidateSiteUrl: 'https://alice.example',
        accountUid: 'alice',
        registeredAccountUid: undefined,
        domainStatus: 'error',
      }),
    ).toBe('https://alice.example')
  })

  it('keeps the candidate domain when the domain check status is unreachable', () => {
    expect(
      selectValidatedOmnibarSiteUrl({
        candidateSiteUrl: 'https://alice.example',
        accountUid: 'alice',
        registeredAccountUid: undefined,
        domainStatus: 'unreachable',
      }),
    ).toBe('https://alice.example')
  })

  it('keeps the candidate domain when domain query returned null (no data)', () => {
    expect(
      selectValidatedOmnibarSiteUrl({
        candidateSiteUrl: 'https://alice.example',
        accountUid: 'alice',
        registeredAccountUid: undefined,
        domainStatus: undefined,
      }),
    ).toBe('https://alice.example')
  })

  it('returns null when domain check succeeds but no account is registered', () => {
    expect(
      selectValidatedOmnibarSiteUrl({
        candidateSiteUrl: 'https://alice.example',
        accountUid: 'alice',
        registeredAccountUid: undefined,
        domainStatus: 'success',
      }),
    ).toBeNull()
  })
})

describe('isOmnibarRouteUrlShareable', () => {
  it('shares a confirmed published document, whatever the draft lookup says', () => {
    expect(isOmnibarRouteUrlShareable({resourceType: 'document', existingDraft: undefined})).toBe(true)
    expect(isOmnibarRouteUrlShareable({resourceType: 'document', existingDraft: {id: 'd1'}})).toBe(true)
  })

  it('shares the address of a document still being discovered, or not found, once no draft is attached', () => {
    // "Looking for this document…": the resource is not-found while discovery runs.
    expect(isOmnibarRouteUrlShareable({resourceType: 'not-found', existingDraft: false})).toBe(true)
    expect(isOmnibarRouteUrlShareable({resourceType: undefined, existingDraft: false})).toBe(true)
  })

  it('never shares a placeholder path: drafts still loading, or a draft attached to an unpublished route', () => {
    expect(isOmnibarRouteUrlShareable({resourceType: 'not-found', existingDraft: undefined})).toBe(false)
    expect(isOmnibarRouteUrlShareable({resourceType: undefined, existingDraft: undefined})).toBe(false)
    expect(isOmnibarRouteUrlShareable({resourceType: 'not-found', existingDraft: {id: 'd1'}})).toBe(false)
  })
})
