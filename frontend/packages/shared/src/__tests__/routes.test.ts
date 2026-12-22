import {describe, expect, test, vi} from 'vitest'
import {createElement, useContext, type MouseEvent} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {
  commentsRouteSchema,
  createDocumentNavRoute,
  createInspectIpfsNavRoute,
  createInspectNavRoute,
  createRouteFromInspectNavRoute,
  defaultRoute,
  getActivityBellTarget,
  getExpandedDocumentPanel,
  getRecentsRouteEntityUrl,
  isActivityOpen,
  navRouteSchema,
  replaceRouteDocumentId,
  type NavRoute,
} from '../routes'
import {routeToHref, UniversalAppContext, useRouteLink} from '../routing'
import {
  extractViewTermFromUrl,
  hmId,
  routeToHmUrl,
  routeToUrl,
  unpackHmId,
  viewTermToRouteKey,
} from '../utils/entity-id-url'
import {appRouteOfId} from '../utils/navigation'
import {hypermediaUrlToRoute} from '../utils/url-to-route'

const testDocId = hmId('testuid123')
describe('block comments panel navigation', () => {
  const route: NavRoute = {
    key: 'document',
    id: testDocId,
    panel: {key: 'comments', id: testDocId, targetBlockId: 'block123'},
  }

  test('preserves the block filter when validating a route', () => {
    expect(navRouteSchema.parse(route)).toEqual(route)
  })

  test('does not generate the retired block-discussions panel URL', () => {
    const url = new URL(routeToUrl(route, {hostname: 'https://example.com'})!)
    expect(url.searchParams.get('panel')).toBe('comments')
  })
})

describe('expanded document panels', () => {
  const id = hmId('testuid123', {path: ['random', 'path'], version: 'version123'})

  test.each([
    ['comments', 'Comments'],
    ['metadata', 'Attributes'],
    ['collaborators', 'People'],
  ] as const)('collapses %s onto the same document', (key, title) => {
    const expanded = getExpandedDocumentPanel({key, id})
    expect(expanded).toEqual({title, panel: {key, id}})
    const collapsed: NavRoute = {key: 'document', id, panel: expanded!.panel}
    expect(hypermediaUrlToRoute(routeToUrl(collapsed)!)).toMatchObject({
      key: 'document',
      id: {uid: id.uid, path: id.path, version: id.version},
      panel: {key},
    })
  })

  test('preserves the selected comment thread', () => {
    expect(
      getExpandedDocumentPanel({key: 'comments', id, openComment: 'author/root', replyCommentId: 'author/reply'}),
    ).toEqual({
      title: 'Comments',
      panel: {key: 'comments', id, openComment: 'author/root', replyCommentId: 'author/reply'},
    })
  })

  test('preserves the block selected in Connections', () => {
    const filterEventType = ['comment/Embed', 'doc/Embed', 'doc/Link', 'doc/Button', 'metadata/Link']
    const blockId = {...id, blockRef: 'block123'}
    expect(getExpandedDocumentPanel({key: 'activity', id: blockId, filterEventType})).toEqual({
      title: 'Connections',
      panel: {key: 'activity', id: blockId, filterEventType, targetBlockId: 'block123'},
    })
  })

  test('does not replace tools on document and other activity views', () => {
    expect(getExpandedDocumentPanel({key: 'document', id})).toBeNull()
    expect(getExpandedDocumentPanel({key: 'activity', id})).toBeNull()
  })
})

test('mounted agent links open the document route for clicks and new windows', () => {
  const id = hmId('owner', {path: ['helper']})
  const openRoute = vi.fn()
  const openRouteNewWindow = vi.fn()
  let link: ReturnType<typeof useRouteLink> | undefined
  function Link() {
    link = useRouteLink({key: 'agent-session', agentId: id.id, sessionId: 'conversation'})
    return null
  }
  function Harness() {
    const defaults = useContext(UniversalAppContext)
    return createElement(
      UniversalAppContext.Provider,
      {value: {...defaults, openRoute, openRouteNewWindow}},
      createElement(Link),
    )
  }
  renderToStaticMarkup(createElement(Harness))
  expect(link?.href).toBe('/hm/owner/helper/:session/conversation')
  const event = {stopPropagation: vi.fn(), preventDefault: vi.fn()} as unknown as MouseEvent<HTMLElement>
  link?.onClick?.(event)
  link?.onClick?.({...event, metaKey: true})
  const expected = {key: 'document', id: unpackHmId(id.id), agentView: 'session', agentSessionId: 'conversation'}
  expect(openRoute).toHaveBeenCalledWith(expected, undefined)
  expect(openRouteNewWindow).toHaveBeenCalledWith(expected)
})

test('defaults new windows to onboarding', () => {
  expect(defaultRoute).toEqual({key: 'onboarding'})
})

function assertDocumentRoute(route: NavRoute | undefined): Extract<NavRoute, {key: 'document'}> {
  if (!route || route.key !== 'document') {
    throw new Error('Expected document route')
  }
  return route
}

describe('settingsRouteSchema', () => {
  test('accepts a deep-linked settings tab', () => {
    expect(navRouteSchema.parse({key: 'settings', tab: 'sync'})).toEqual({
      key: 'settings',
      tab: 'sync',
    })
  })

  test('opens the default tab for one that no longer exists', () => {
    expect(navRouteSchema.parse({key: 'settings', tab: 'agent-servers'})).toEqual({key: 'settings'})
  })
})

describe('replaceRouteDocumentId', () => {
  test('replaces the main document id and nested panel ids', () => {
    const sourceId = hmId('source', {path: ['old']})
    const targetId = hmId('target', {path: ['new']})
    const route: NavRoute = {
      key: 'document',
      id: sourceId,
      panel: {
        key: 'activity',
        id: sourceId,
        panel: {
          key: 'comments',
          id: sourceId,
          openComment: 'comment-2',
        },
      },
    }

    expect(replaceRouteDocumentId(route, targetId)).toEqual({
      key: 'document',
      id: targetId,
      panel: {
        key: 'activity',
        id: targetId,
        panel: {
          key: 'comments',
          id: targetId,
          openComment: 'comment-2',
        },
      },
    })
  })

  test('leaves non-document routes unchanged', () => {
    const route: NavRoute = {key: 'library'}
    expect(replaceRouteDocumentId(route, hmId('target'))).toEqual(route)
  })
})

describe('createDocumentNavRoute', () => {
  describe('all documents view', () => {
    test('creates all-documents route from view term', () => {
      expect(createDocumentNavRoute(testDocId, 'all-documents')).toEqual({key: 'all-documents', id: testDocId})
    })

    test('accepts all-documents in nav route schema', () => {
      expect(navRouteSchema.parse({key: 'all-documents', id: testDocId})).toEqual({key: 'all-documents', id: testDocId})
    })

    test('creates all-documents hrefs for site and gateway contexts', () => {
      expect(routeToHref({key: 'all-documents', id: testDocId}, {originHomeId: testDocId})).toBe('/:all-documents')
      expect(routeToHref({key: 'all-documents', id: testDocId}, {originHomeId: hmId('home')})).toBe(
        '/hm/testuid123/:all-documents',
      )
    })
  })

  describe('no panel param', () => {
    test('returns document route without panel', () => {
      const route = createDocumentNavRoute(testDocId)
      expect(route).toEqual({key: 'document', id: testDocId, panel: null})
    })

    test('null panelParam returns document route without panel', () => {
      const route = createDocumentNavRoute(testDocId, null, null)
      expect(route).toEqual({key: 'document', id: testDocId, panel: null})
    })
  })

  describe('simple panel keys', () => {
    test('attributes panel survives URL navigation', () => {
      const route: NavRoute = {key: 'document', id: testDocId, panel: {key: 'metadata', id: testDocId}}
      expect(createDocumentNavRoute(testDocId, null, 'metadata')).toEqual(route)
      expect(hypermediaUrlToRoute(routeToUrl(route)!)).toMatchObject({
        key: 'document',
        id: {id: testDocId.id},
        panel: {key: 'metadata', id: {id: testDocId.id}},
      })
    })

    test('collaborators panel', () => {
      const route = createDocumentNavRoute(testDocId, null, 'collaborators')
      expect(route).toEqual({
        key: 'document',
        id: testDocId,
        panel: {key: 'collaborators', id: testDocId},
      })
    })

    test('comments panel', () => {
      const route = createDocumentNavRoute(testDocId, null, 'comments')
      expect(route).toEqual({
        key: 'document',
        id: testDocId,
        panel: {key: 'comments', id: testDocId},
      })
    })

    test('discussions panel (backward compat)', () => {
      const route = createDocumentNavRoute(testDocId, null, 'discussions')
      expect(route).toEqual({
        key: 'document',
        id: testDocId,
        panel: {key: 'comments', id: testDocId},
      })
    })

    test('activity panel', () => {
      const route = createDocumentNavRoute(testDocId, null, 'activity')
      expect(route).toEqual({
        key: 'document',
        id: testDocId,
        panel: {key: 'activity', id: testDocId},
      })
    })

    test('directory panel', () => {
      const route = createDocumentNavRoute(testDocId, null, 'directory')
      expect(route).toEqual({
        key: 'document',
        id: testDocId,
        panel: {key: 'directory', id: testDocId},
      })
    })
  })

  describe('extended panel formats', () => {
    test('comments panel opens document with comments right panel', () => {
      const route = createDocumentNavRoute(testDocId, null, 'comments/block123')
      expect(route).toEqual({
        key: 'document',
        id: testDocId,
        panel: {key: 'comments', id: testDocId, openComment: 'block123'},
      })
    })

    test('discussions/BLOCKID backward compat', () => {
      const route = createDocumentNavRoute(testDocId, null, 'discussions/block123')
      expect(route).toEqual({
        key: 'document',
        id: testDocId,
        panel: {key: 'comments', id: testDocId, targetBlockId: 'block123'},
      })
    })

    test('comments/ panel opens document with comments right panel + openComment', () => {
      const route = createDocumentNavRoute(testDocId, null, 'comments/uid123/path/to/comment')
      expect(route).toEqual({
        key: 'document',
        id: testDocId,
        panel: {key: 'comments', id: testDocId, openComment: 'uid123/path/to/comment'},
      })
    })

    test('comment/ backward compat opens document with comments right panel', () => {
      const route = createDocumentNavRoute(testDocId, null, 'comment/uid123/path/to/comment')
      expect(route).toEqual({
        key: 'document',
        id: testDocId,
        panel: {key: 'comments', id: testDocId, openComment: 'uid123/path/to/comment'},
      })
    })

    test('comments viewTerm + comments panel → comments main only', () => {
      const route = createDocumentNavRoute(testDocId, 'comments', 'comments/uid123/tsid456')
      expect(route).toEqual({
        key: 'comments',
        id: testDocId,
        panel: null,
      })
    })

    test('comments viewTerm + openComment → comments main with highlight', () => {
      const route = createDocumentNavRoute(testDocId, 'comments', null, 'uid123/tsid456')
      expect(route).toEqual({
        key: 'comments',
        id: testDocId,
        openComment: 'uid123/tsid456',
        panel: null,
      })
    })

    test('activity with versions filter', () => {
      const route = createDocumentNavRoute(testDocId, null, 'activity/versions')
      expect(route).toEqual({
        key: 'document',
        id: testDocId,
        panel: {key: 'activity', id: testDocId, filterEventType: ['Ref']},
      })
    })

    test('activity with comments filter', () => {
      const route = createDocumentNavRoute(testDocId, null, 'activity/comments')
      expect(route).toEqual({
        key: 'document',
        id: testDocId,
        panel: {key: 'activity', id: testDocId, filterEventType: ['Comment']},
      })
    })

    test('activity with citations filter', () => {
      const route = createDocumentNavRoute(testDocId, null, 'activity/citations')
      expect(route).toEqual({
        key: 'document',
        id: testDocId,
        panel: {
          key: 'activity',
          id: testDocId,
          filterEventType: ['comment/Embed', 'doc/Embed', 'doc/Link', 'doc/Button', 'metadata/Link'],
        },
      })
    })
  })

  describe('with viewTerm', () => {
    test('activity viewTerm without panel returns activity route', () => {
      const route = createDocumentNavRoute(testDocId, 'activity', null)
      expect(route).toEqual({
        key: 'activity',
        id: testDocId,
        filterEventType: undefined,
        panel: null,
      })
    })

    test('activity viewTerm with activity/versions panelParam applies filter', () => {
      const route = createDocumentNavRoute(testDocId, 'activity', 'activity/versions')
      expect(route).toEqual({
        key: 'activity',
        id: testDocId,
        filterEventType: ['Ref'],
        panel: null,
      })
    })

    test('activity viewTerm with activity/citations panelParam applies citations filter', () => {
      const route = createDocumentNavRoute(testDocId, 'activity', 'activity/citations')
      expect(route).toEqual({
        key: 'activity',
        id: testDocId,
        filterEventType: ['comment/Embed', 'doc/Embed', 'doc/Link', 'doc/Button', 'metadata/Link'],
        panel: null,
      })
    })

    test('comments viewTerm returns comments route', () => {
      const route = createDocumentNavRoute(testDocId, 'comments', null)
      expect(route).toEqual({key: 'comments', id: testDocId, panel: null})
    })

    test('directory viewTerm returns directory route', () => {
      const route = createDocumentNavRoute(testDocId, 'directory', null)
      expect(route).toEqual({key: 'directory', id: testDocId, panel: null})
    })

    test('collaborators viewTerm returns collaborators route', () => {
      const route = createDocumentNavRoute(testDocId, 'collaborators', null)
      expect(route).toEqual({key: 'collaborators', id: testDocId, panel: null})
    })

    test('metadata viewTerm returns metadata route', () => {
      const route = createDocumentNavRoute(testDocId, 'metadata', null)
      expect(route).toEqual({key: 'metadata', id: testDocId, panel: null})
    })

    test('feed viewTerm with panel preserves panel', () => {
      const route = createDocumentNavRoute(testDocId, 'feed', 'collaborators')
      expect(route).toEqual({
        key: 'feed',
        id: testDocId,
        panel: {key: 'collaborators', id: testDocId},
      })
    })

    test('collaborators viewTerm with panel preserves panel', () => {
      const route = createDocumentNavRoute(testDocId, 'collaborators', 'comments/abc123')
      expect(route).toEqual({
        key: 'collaborators',
        id: testDocId,
        panel: {key: 'comments', id: testDocId, openComment: 'abc123'},
      })
    })

    test('directory viewTerm with panel preserves panel', () => {
      const route = createDocumentNavRoute(testDocId, 'directory', 'comments')
      expect(route).toEqual({
        key: 'directory',
        id: testDocId,
        panel: {key: 'comments', id: testDocId},
      })
    })

    test('activity viewTerm with non-activity panel preserves panel', () => {
      const route = createDocumentNavRoute(testDocId, 'activity', 'collaborators')
      expect(route).toEqual({
        key: 'activity',
        id: testDocId,
        filterEventType: undefined,
        panel: {key: 'collaborators', id: testDocId},
      })
    })

    test('comments viewTerm with non-comments panel preserves panel', () => {
      const route = createDocumentNavRoute(testDocId, 'comments', 'activity')
      expect(route).toEqual({
        key: 'comments',
        id: testDocId,
        panel: {key: 'activity', id: testDocId},
      })
    })
  })

  describe('with path in docId', () => {
    test('preserves docId path with panel', () => {
      const docWithPath = hmId('testuid123', {path: ['docs', 'intro']})
      const route = createDocumentNavRoute(docWithPath, null, 'collaborators')
      expect(route).toEqual({
        key: 'document',
        id: docWithPath,
        panel: {key: 'collaborators', id: docWithPath},
      })
    })
  })
})

describe('navRouteSchema', () => {
  test('parses the api inspector route', () => {
    expect(navRouteSchema.parse({key: 'api-inspector'})).toEqual({key: 'api-inspector'})
  })

  test('parses the query documents route', () => {
    expect(navRouteSchema.parse({key: 'query-documents'})).toEqual({key: 'query-documents'})
  })

  test('rejects the removed deleted-content route', () => {
    expect(navRouteSchema.safeParse({key: 'deleted-content'}).success).toBe(false)
  })

  test('parses the graph inspector tab', () => {
    expect(navRouteSchema.parse({key: 'inspect', id: testDocId, inspectTab: 'graph'})).toEqual({
      key: 'inspect',
      id: testDocId,
      inspectTab: 'graph',
    })
  })
})

describe('createRouteFromInspectNavRoute', () => {
  test('opens document changes via the activity route', () => {
    expect(createRouteFromInspectNavRoute({key: 'inspect', id: testDocId}, 'changes')).toEqual({
      key: 'activity',
      id: testDocId,
      filterEventType: ['Ref'],
      panel: null,
    })
  })

  test('opens document graph via the versions activity route', () => {
    expect(createRouteFromInspectNavRoute({key: 'inspect', id: testDocId}, 'graph')).toEqual({
      key: 'activity',
      id: testDocId,
      filterEventType: ['Ref'],
      panel: null,
    })
  })

  test('opens document citations via the activity route', () => {
    expect(createRouteFromInspectNavRoute({key: 'inspect', id: testDocId}, 'citations')).toEqual({
      key: 'activity',
      id: testDocId,
      filterEventType: ['comment/Embed', 'doc/Embed', 'doc/Link', 'doc/Button', 'metadata/Link'],
      panel: null,
    })
  })

  test('opens inspector children via the directory route', () => {
    expect(createRouteFromInspectNavRoute({key: 'inspect', id: testDocId}, 'children')).toEqual({
      key: 'directory',
      id: testDocId,
      panel: null,
    })
  })

  test('opens inspected comment versions via the comments route', () => {
    expect(
      createRouteFromInspectNavRoute(
        {
          key: 'inspect',
          id: testDocId,
          targetView: 'comments',
          targetOpenComment: 'comment-123',
        },
        'versions',
      ),
    ).toEqual({
      key: 'comments',
      id: testDocId,
      openComment: 'comment-123',
      panel: null,
    })
  })
})

describe('routeToHref', () => {
  const originHome = hmId('uid1')

  test.each(['panel', 'expanded'] as const)('reply hrefs preserve selection in %s links', (layout) => {
    const id = hmId('uid1', {path: ['doc']})
    const thread = {key: 'comments' as const, id, openComment: 'author/root', replyCommentId: 'author/reply'}
    const route = layout === 'expanded' ? thread : {key: 'document' as const, id, panel: thread}
    expect(routeToHref(route, {originHomeId: originHome})).toBe(
      layout === 'expanded'
        ? '/doc/:comments/author/root?reply=author/reply'
        : '/doc?panel=comments/author/root&reply=author/reply',
    )
  })

  test.each(['panel', 'expanded'] as const)('retains page input and fragments in %s comment hrefs', (layout) => {
    const id = hmId('uid1', {path: ['doc'], pageParams: {filter: '"active & recent"'}, blockRef: 'block'})
    for (const replyCommentId of [undefined, 'author/reply']) {
      const thread = {key: 'comments' as const, id, openComment: 'author/root', replyCommentId}
      const route = layout === 'expanded' ? thread : {key: 'document' as const, id, panel: thread}
      const url = new URL(routeToHref(route, {originHomeId: originHome})!, 'https://site.example')
      expect(url.pathname).toBe(layout === 'expanded' ? '/doc/:comments/author/root' : '/doc')
      expect(url.searchParams.get('panel')).toBe(layout === 'panel' ? 'comments/author/root' : null)
      expect(url.searchParams.get('reply')).toBe(replyCommentId || null)
      expect(url.searchParams.get('p.filter')).toBe(id.pageParams!.filter)
      expect(url.hash).toBe('#block')
    }
  })

  test('desktop hrefs retain the panel and selected reply', () => {
    const id = hmId('uid1', {path: ['doc']})
    expect(
      routeToHref(
        {key: 'document', id, panel: {key: 'comments', id, openComment: 'root', replyCommentId: 'reply'}},
        {hmUrlHref: true},
      ),
    ).toBe('hm://uid1/doc?panel=comments/root&reply=reply')
  })

  test('comments route generates view-term href', () => {
    const href = routeToHref({key: 'comments', id: hmId('uid1')}, {originHomeId: originHome})
    expect(href).toBe('/:comments')
  })

  test('comments route with openComment includes commentId in path', () => {
    const href = routeToHref({key: 'comments', id: hmId('uid1'), openComment: 'z6Mk/z6FC'}, {originHomeId: originHome})
    expect(href).toBe('/:comments/z6Mk/z6FC')
  })

  test('comments route with blockRef includes fragment', () => {
    const href = routeToHref(
      {key: 'comments', id: hmId('uid1', {blockRef: 'blk1', blockRange: {expanded: true}}), openComment: 'z6Mk/z6FC'},
      {originHomeId: originHome},
    )
    expect(href).toBe('/:comments/z6Mk/z6FC#blk1+')
  })

  test('comments route with blockRef range includes fragment', () => {
    const href = routeToHref(
      {
        key: 'comments',
        id: hmId('uid1', {blockRef: 'blk1', blockRange: {start: 5, end: 10}}),
        openComment: 'z6Mk/z6FC',
      },
      {originHomeId: originHome},
    )
    expect(href).toBe('/:comments/z6Mk/z6FC#blk1[5:10]')
  })

  test('activity route with blockRef includes fragment', () => {
    const href = routeToHref({key: 'activity', id: hmId('uid1', {blockRef: 'blk2'})}, {originHomeId: originHome})
    expect(href).toBe('/:activity#blk2')
  })

  test('activity route with citations filter generates view-term href', () => {
    const href = routeToHref(
      {
        key: 'activity',
        id: hmId('uid1'),
        filterEventType: ['comment/Embed', 'doc/Embed', 'doc/Link', 'doc/Button', 'metadata/Link'],
      },
      {originHomeId: originHome},
    )
    expect(href).toBe('/:activity/citations')
  })

  test('comments route with doc path generates correct href', () => {
    const href = routeToHref(
      {key: 'comments', id: hmId('uid1', {path: ['docs', 'intro']}), openComment: 'z6Mk/z6FC'},
      {originHomeId: originHome},
    )
    expect(href).toBe('/docs/intro/:comments/z6Mk/z6FC')
  })

  test('comments route with different uid generates /hm/ href', () => {
    const href = routeToHref({key: 'comments', id: hmId('uid2'), openComment: 'z6Mk/z6FC'}, {originHomeId: originHome})
    expect(href).toBe('/hm/uid2/:comments/z6Mk/z6FC')
  })

  test('metadata route is surfaced as the :attributes view term', () => {
    const href = routeToHref({key: 'metadata', id: hmId('uid1', {path: ['doc']})}, {originHomeId: originHome})
    expect(href).toBe('/doc/:attributes')
  })

  test('metadata route serializes and parses an exact highlighted attribute key', () => {
    const route = {
      key: 'metadata' as const,
      id: hmId('uid1', {path: ['doc']}),
      attribute: 'delivery date/ipfs://x',
    }
    const href = routeToHref(route, {originHomeId: originHome})
    expect(href).toBe('/doc/:attributes/delivery%20date%2Fipfs%3A%2F%2Fx')
    const hmUrl = routeToHmUrl(route)
    expect(hmUrl).toBe('hm://uid1/doc/:attributes/delivery%20date%2Fipfs%3A%2F%2Fx')
    expect(hypermediaUrlToRoute(hmUrl!)).toMatchObject({
      key: 'metadata',
      attribute: 'delivery date/ipfs://x',
    })
  })

  test('metadata route round-trips literal percent signs in attribute keys', () => {
    const route = {key: 'metadata' as const, id: hmId('uid1', {path: ['doc']}), attribute: '100% complete'}
    const href = routeToHref(route, {originHomeId: originHome})
    expect(href).toBe('/doc/:attributes/100%25%20complete')
    expect(hypermediaUrlToRoute(routeToHmUrl(route)!)).toMatchObject({key: 'metadata', attribute: '100% complete'})
  })

  test('createDocumentNavRoute puts the attribute key on the metadata route', () => {
    expect(createDocumentNavRoute(testDocId, 'metadata', null, null, null, null, null, 'status')).toEqual({
      key: 'metadata',
      id: testDocId,
      panel: null,
      attribute: 'status',
    })
  })

  test('document (Content) route with latest and no version links to the base path (no ?v=)', () => {
    // The Content tab passes a version-stripped, latest id so switching tabs
    // never pins the reader to the resolved snapshot version.
    const href = routeToHref(
      {key: 'document', id: hmId('uid1', {path: ['doc'], version: null, latest: true})},
      {originHomeId: originHome},
    )
    expect(href).toBe('/doc')
  })

  describe('view-term routes preserve panel query param', () => {
    test('collaborators route with comments panel preserves panel', () => {
      const href = routeToHref(
        {key: 'collaborators', id: hmId('uid1'), panel: {key: 'comments', id: hmId('uid1'), openComment: 'abc123'}},
        {originHomeId: originHome},
      )
      expect(href).toBe('/:collaborators?panel=comments/abc123')
    })

    test('comments route with activity panel preserves panel', () => {
      const href = routeToHref(
        {key: 'comments', id: hmId('uid1'), panel: {key: 'activity', id: hmId('uid1')}},
        {originHomeId: originHome},
      )
      expect(href).toBe('/:comments?panel=activity')
    })

    test('activity route with collaborators panel preserves panel', () => {
      const href = routeToHref(
        {key: 'activity', id: hmId('uid1'), panel: {key: 'collaborators', id: hmId('uid1')}},
        {originHomeId: originHome},
      )
      expect(href).toBe('/:activity?panel=collaborators')
    })

    test('directory route with comments panel preserves panel', () => {
      const href = routeToHref(
        {key: 'directory', id: hmId('uid1'), panel: {key: 'comments', id: hmId('uid1')}},
        {originHomeId: originHome},
      )
      expect(href).toBe('/:directory?panel=comments')
    })

    test('feed route with collaborators panel preserves panel', () => {
      const href = routeToHref(
        {key: 'feed', id: hmId('uid1'), panel: {key: 'collaborators', id: hmId('uid1')}},
        {originHomeId: originHome},
      )
      expect(href).toBe('/:feed?panel=collaborators')
    })

    test('view-term route with panel and blockRef preserves both', () => {
      const href = routeToHref(
        {
          key: 'collaborators',
          id: hmId('uid1', {blockRef: 'blk1'}),
          panel: {key: 'comments', id: hmId('uid1'), openComment: 'abc123'},
        },
        {originHomeId: originHome},
      )
      expect(href).toBe('/:collaborators?panel=comments/abc123#blk1')
    })

    test('view-term route without panel does not add query param', () => {
      const href = routeToHref({key: 'collaborators', id: hmId('uid1')}, {originHomeId: originHome})
      expect(href).toBe('/:collaborators')
    })

    test('inspect route generates inspect href', () => {
      const href = routeToHref({key: 'inspect', id: hmId('uid1')}, {originHomeId: originHome})
      expect(href).toBe('/inspect')
    })

    test('inspect route on origin site omits /hm/site prefix', () => {
      const href = routeToHref(
        {key: 'inspect', id: hmId('uid1', {path: ['docs', 'intro']})},
        {originHomeId: originHome},
      )
      expect(href).toBe('/inspect/docs/intro')
    })

    test('inspect route can wrap a nested comments view', () => {
      const href = routeToHref(
        {key: 'inspect', id: hmId('uid1'), targetView: 'comments', targetOpenComment: 'z6Mk/z6FC'},
        {originHomeId: originHome},
      )
      expect(href).toBe('/inspect/:comments/z6Mk/z6FC')
    })

    test('inspect route preserves inspector tabs in query params', () => {
      const href = routeToHref({key: 'inspect', id: hmId('uid1'), inspectTab: 'contacts'}, {originHomeId: originHome})
      expect(href).toBe('/inspect?tab=contacts')
    })

    test('inspect route supports explorer parity tabs in query params', () => {
      const href = routeToHref({key: 'inspect', id: hmId('uid1'), inspectTab: 'versions'}, {originHomeId: originHome})
      expect(href).toBe('/inspect?tab=versions')
    })

    test('inspect route supports graph tabs in query params', () => {
      const href = routeToHref({key: 'inspect', id: hmId('uid1'), inspectTab: 'graph'}, {originHomeId: originHome})
      expect(href).toBe('/inspect?tab=graph')
    })

    test('inspect ipfs route generates inspect ipfs href', () => {
      const href = routeToHref(createInspectIpfsNavRoute('bafy123/path/to/node'), {originHomeId: originHome})
      expect(href).toBe('/inspect/ipfs/bafy123/path/to/node')
    })
  })

  describe('site-profile route', () => {
    test('self profile on same-origin site generates /:profile', () => {
      const href = routeToHref({key: 'site-profile', id: hmId('uid1'), tab: 'profile'}, {originHomeId: originHome})
      expect(href).toBe('/:profile')
    })

    test('self profile on different site generates /hm/uid/:profile', () => {
      const href = routeToHref({key: 'site-profile', id: hmId('uid2'), tab: 'profile'}, {originHomeId: originHome})
      expect(href).toBe('/hm/uid2/:profile')
    })

    test('other person profile within same-origin site uses /:profile/accountUid', () => {
      const href = routeToHref(
        {key: 'site-profile', id: hmId('uid1'), accountUid: 'otherPerson', tab: 'profile'},
        {originHomeId: originHome},
      )
      expect(href).toBe('/:profile/otherPerson')
    })

    test('other person profile on different site (gateway) generates /hm/siteUid/:profile/accountUid', () => {
      const href = routeToHref(
        {key: 'site-profile', id: hmId('uid2'), accountUid: 'otherPerson', tab: 'profile'},
        {originHomeId: originHome},
      )
      expect(href).toBe('/hm/uid2/:profile/otherPerson')
    })

    test('other tabs follow the same pattern', () => {
      const href = routeToHref(
        {key: 'site-profile', id: hmId('uid2'), accountUid: 'otherPerson', tab: 'followers'},
        {originHomeId: originHome},
      )
      expect(href).toBe('/hm/uid2/:followers/otherPerson')
    })
  })
})

describe('createDocumentNavRoute - site-profile', () => {
  test.each([
    ['profile', 'profile'],
    ['membership', 'membership'],
    ['followers', 'followers'],
    ['following', 'following'],
  ] as const)('%s viewTerm returns site-profile route', (viewTerm, tab) => {
    const route = createDocumentNavRoute(testDocId, viewTerm)
    expect(route).toEqual({key: 'site-profile', id: testDocId, accountUid: undefined, tab})
  })

  test('profile-family viewTerm with accountUid returns site-profile route with accountUid', () => {
    const route = createDocumentNavRoute(testDocId, 'profile', null, null, 'otherUid')
    expect(route).toEqual({key: 'site-profile', id: testDocId, accountUid: 'otherUid', tab: 'profile'})
  })
})

describe('site-profile URL round-trip', () => {
  test('gateway URL with profile of another person round-trips correctly', () => {
    const originalUrl = 'https://gw.com/hm/siteUid/:profile/personUid'

    const {url: cleanUrl, viewTerm, accountUid} = extractViewTermFromUrl(originalUrl)
    expect(cleanUrl).toBe('https://gw.com/hm/siteUid')
    expect(viewTerm).toBe(':profile')
    expect(accountUid).toBe('personUid')

    const route = {key: 'site-profile' as const, id: hmId('siteUid'), accountUid, tab: 'profile' as const}
    expect(route).toEqual({
      key: 'site-profile',
      id: hmId('siteUid'),
      accountUid: 'personUid',
      tab: 'profile',
    })

    const regeneratedUrl = routeToUrl(route, {hostname: 'https://gw.com'})
    expect(regeneratedUrl).toBe(originalUrl)
  })

  test('site-domain URL with profile of another person round-trips correctly', () => {
    const originHome = hmId('siteUid')
    const inputUrl = 'https://mysite.com/:profile/personUid'
    const {url: cleanUrl, viewTerm, accountUid} = extractViewTermFromUrl(inputUrl)
    expect(cleanUrl).toBe('https://mysite.com')
    expect(viewTerm).toBe(':profile')
    expect(accountUid).toBe('personUid')

    const route = {key: 'site-profile' as const, id: hmId('siteUid'), accountUid, tab: 'profile' as const}
    const regeneratedUrl = routeToUrl(route, {hostname: 'https://mysite.com', originHomeId: originHome})
    expect(regeneratedUrl).toBe(inputUrl)
  })

  test('self profile URL round-trips correctly', () => {
    const originalUrl = 'https://gw.com/hm/siteUid/:profile'

    const {url: cleanUrl, viewTerm, accountUid} = extractViewTermFromUrl(originalUrl)
    expect(cleanUrl).toBe('https://gw.com/hm/siteUid')
    expect(viewTerm).toBe(':profile')
    expect(accountUid).toBeUndefined()

    const route = {key: 'site-profile' as const, id: hmId('siteUid'), accountUid, tab: 'profile' as const}

    const regeneratedUrl = routeToUrl(route, {hostname: 'https://gw.com'})
    expect(regeneratedUrl).toBe(originalUrl)
  })

  test('routeToHref round-trips for gateway followers URL', () => {
    const originHome = hmId('originUid')
    const route = {
      key: 'site-profile' as const,
      id: hmId('siteUid'),
      accountUid: 'personUid',
      tab: 'followers' as const,
    }
    const href = routeToHref(route, {originHomeId: originHome})
    expect(href).toBe('/hm/siteUid/:followers/personUid')

    const {url: cleanHref, viewTerm, accountUid} = extractViewTermFromUrl(href!)
    expect(cleanHref).toBe('/hm/siteUid')
    expect(viewTerm).toBe(':followers')
    expect(accountUid).toBe('personUid')
  })

  test('non-profile gateway URL is not misidentified', () => {
    const cleanUrl = 'https://gw.com/hm/siteUid/some/path'
    const parsed = extractViewTermFromUrl(cleanUrl)
    expect(parsed).toEqual({url: cleanUrl, isInspect: false, viewTerm: null})
  })

  test('inspect URL round-trips correctly', () => {
    const originalUrl = 'https://gw.com/hm/inspect/siteUid'

    const {url: cleanUrl, isInspect, viewTerm} = extractViewTermFromUrl(originalUrl)
    expect(cleanUrl).toBe('https://gw.com/hm/siteUid')
    expect(isInspect).toBe(true)
    expect(viewTerm).toBeNull()

    const route = createInspectNavRoute(hmId('siteUid'))
    expect(route).toEqual({key: 'inspect', id: hmId('siteUid')})

    const regeneratedUrl = routeToUrl(route, {hostname: 'https://gw.com'})
    expect(regeneratedUrl).toBe(originalUrl)
  })

  test('inspect comments URL round-trips correctly', () => {
    const originalUrl = 'https://gw.com/hm/inspect/siteUid/path/:comments/z6Mk/z6FC'

    const {url: cleanUrl, isInspect, viewTerm, commentId} = extractViewTermFromUrl(originalUrl)
    expect(cleanUrl).toBe('https://gw.com/hm/siteUid/path')
    expect(isInspect).toBe(true)
    expect(viewTerm).toBe(':comments')
    expect(commentId).toBe('z6Mk/z6FC')

    const route = createInspectNavRoute(
      hmId('siteUid', {path: ['path']}),
      viewTermToRouteKey(viewTerm),
      null,
      commentId,
    )
    expect(route).toEqual({
      key: 'inspect',
      id: hmId('siteUid', {path: ['path']}),
      targetView: 'comments',
      targetOpenComment: 'z6Mk/z6FC',
    })

    const regeneratedUrl = routeToUrl(route, {hostname: 'https://gw.com'})
    expect(regeneratedUrl).toBe(originalUrl)
  })

  test('site with custom domain: other tabs use the same site-domain format', () => {
    const siteDomain = 'https://formula-1.dev.hyper.media'
    const route = {
      key: 'site-profile' as const,
      id: hmId('siteUid'),
      accountUid: 'personUid',
      tab: 'following' as const,
    }
    const displayUrl = routeToUrl(route, {hostname: siteDomain, originHomeId: hmId('siteUid')})
    expect(displayUrl).toBe(`${siteDomain}/:following/personUid`)
  })

  test('gateway URL: profile-family URLs include siteUid once', () => {
    const displayUrl = routeToUrl(
      {key: 'site-profile', id: hmId('siteUid'), accountUid: 'personUid', tab: 'membership'},
      {hostname: 'https://dev.hyper.media'},
    )
    expect(displayUrl).toBe('https://dev.hyper.media/hm/siteUid/:membership/personUid')
    expect(displayUrl?.includes('/hm/siteUid/hm/personUid')).toBe(false)
  })
})

describe('search-input gateway shortcut: profile URL via unpackHmId', () => {
  function applyViewTermToRoute(
    route: Extract<NavRoute, {key: 'document'}>,
    routeKey: ReturnType<typeof viewTermToRouteKey>,
    accountUid?: string,
  ): NavRoute {
    if (!routeKey) return route
    if (routeKey === 'profile' || routeKey === 'membership' || routeKey === 'followers' || routeKey === 'following') {
      return {key: 'site-profile', id: route.id, accountUid: accountUid || undefined, tab: routeKey}
    }
    if (routeKey === 'explore') return {key: 'explore', context: {type: 'site', id: route.id}}
    return {key: routeKey, id: route.id}
  }

  test('gateway profile URL is correctly parsed via unpackHmId + view term extraction', () => {
    const inputUrl = 'https://dev.hyper.media/hm/z6MkjYX464/:profile/z6Mkf6sj8W'

    const rawUnpacked = unpackHmId(inputUrl)
    expect(rawUnpacked).not.toBeNull()
    expect(rawUnpacked!.uid).toBe('z6MkjYX464')
    expect(rawUnpacked!.path).toEqual([':profile', 'z6Mkf6sj8W'])

    const {url: cleanUrl, viewTerm, accountUid} = extractViewTermFromUrl(inputUrl)
    expect(cleanUrl).toBe('https://dev.hyper.media/hm/z6MkjYX464')
    expect(viewTerm).toBe(':profile')
    expect(accountUid).toBe('z6Mkf6sj8W')
    const routeKey = viewTermToRouteKey(viewTerm)
    expect(routeKey).toBe('profile')

    const unpacked = unpackHmId(cleanUrl)
    expect(unpacked).not.toBeNull()
    expect(unpacked!.uid).toBe('z6MkjYX464')
    expect(unpacked!.path).toEqual([])

    const docRoute = assertDocumentRoute(appRouteOfId(unpacked!))
    expect(docRoute).not.toBeNull()
    expect(docRoute.key).toBe('document')

    const finalRoute = applyViewTermToRoute(docRoute, routeKey, accountUid)
    expect(finalRoute).toEqual({
      key: 'site-profile',
      id: expect.objectContaining({uid: 'z6MkjYX464', path: []}),
      accountUid: 'z6Mkf6sj8W',
      tab: 'profile',
    })

    const regeneratedUrl = routeToUrl(finalRoute, {hostname: 'https://dev.hyper.media'})
    expect(regeneratedUrl).toBe(inputUrl)
  })

  test('self profile URL via gateway shortcut', () => {
    const inputUrl = 'https://dev.hyper.media/hm/z6MkjYX464/:profile'

    const {url: cleanUrl, viewTerm, accountUid} = extractViewTermFromUrl(inputUrl)
    const routeKey = viewTermToRouteKey(viewTerm)

    const unpacked = unpackHmId(cleanUrl)
    expect(unpacked!.uid).toBe('z6MkjYX464')
    expect(unpacked!.path).toEqual([])
    expect(accountUid).toBeUndefined()

    const docRoute = assertDocumentRoute(appRouteOfId(unpacked!))
    const finalRoute = applyViewTermToRoute(docRoute, routeKey, accountUid)
    expect(finalRoute).toEqual({
      key: 'site-profile',
      id: expect.objectContaining({uid: 'z6MkjYX464'}),
      accountUid: undefined,
      tab: 'profile',
    })

    const regeneratedUrl = routeToUrl(finalRoute, {hostname: 'https://dev.hyper.media'})
    expect(regeneratedUrl).toBe(inputUrl)
  })

  test('without view term extraction, /:profile ends up in path (the bug)', () => {
    const inputUrl = 'https://dev.hyper.media/hm/z6MkjYX464/:profile/z6Mkf6sj8W'

    const unpacked = unpackHmId(inputUrl)
    expect(unpacked!.path).toEqual([':profile', 'z6Mkf6sj8W'])
    const docRoute = assertDocumentRoute(appRouteOfId(unpacked!))
    expect(docRoute.id.path).toEqual([':profile', 'z6Mkf6sj8W'])
  })
})

describe('commentsRouteSchema reply version fields', () => {
  const baseRoute = {key: 'comments' as const, id: testDocId}

  test('accepts replyCommentVersion and rootReplyCommentVersion', () => {
    const route = {
      ...baseRoute,
      openComment: 'author/tsid',
      isReplying: true,
      replyCommentVersion: 'bafyReplyVersion123',
      rootReplyCommentVersion: 'bafyRootVersion456',
    }
    const parsed = commentsRouteSchema.parse(route)
    expect(parsed.replyCommentVersion).toBe('bafyReplyVersion123')
    expect(parsed.rootReplyCommentVersion).toBe('bafyRootVersion456')
    expect(parsed.isReplying).toBe(true)
  })

  test('version fields are optional', () => {
    const parsed = commentsRouteSchema.parse(baseRoute)
    expect(parsed.replyCommentVersion).toBeUndefined()
    expect(parsed.rootReplyCommentVersion).toBeUndefined()
  })

  test('version fields can be set independently', () => {
    const route = {
      ...baseRoute,
      openComment: 'author/tsid',
      replyCommentVersion: 'bafyReplyOnly',
    }
    const parsed = commentsRouteSchema.parse(route)
    expect(parsed.replyCommentVersion).toBe('bafyReplyOnly')
    expect(parsed.rootReplyCommentVersion).toBeUndefined()
  })
})

describe('explore routes', () => {
  test('accepts desktop node and site explore routes', () => {
    expect(navRouteSchema.parse({key: 'explore', context: {type: 'node'}, q: 'roadmap'})).toEqual({
      key: 'explore',
      context: {type: 'node'},
      q: 'roadmap',
    })
    expect(navRouteSchema.parse({key: 'explore', context: {type: 'site', id: testDocId}, sort: 'title'})).toEqual({
      key: 'explore',
      context: {type: 'site', id: testDocId},
      sort: 'title',
    })
  })

  test('serializes site explore route to web and hm urls with query params', () => {
    const route: NavRoute = {
      key: 'explore',
      context: {type: 'site', id: testDocId},
      q: 'roadmap type:block',
      sort: 'title',
    }

    expect(routeToUrl(route, {hostname: null, originHomeId: testDocId})).toBe(
      '/:explore?q=roadmap+type%3Ablock&sort=title',
    )
    expect(routeToHref(route, {originHomeId: hmId('home')})).toBe(
      '/hm/testuid123/:explore?q=roadmap+type%3Ablock&sort=title',
    )
  })

  test('parses hm explore urls into site explore routes', () => {
    expect(hypermediaUrlToRoute('hm://testuid123/:explore?q=roadmap&type=ignored')).toMatchObject({
      key: 'explore',
      context: {type: 'site', id: {uid: testDocId.uid, path: testDocId.path}},
      q: 'roadmap',
    })
  })
})

describe('all documents routes', () => {
  test('round-trips route to url and back with all params', () => {
    const route: NavRoute = {
      key: 'all-documents',
      id: testDocId,
      view: 'tree',
      type: 'collections',
      sort: 'updated',
      order: 'asc',
      q: 'setup',
    }
    const url = routeToUrl(route, {hostname: null, originHomeId: testDocId})
    expect(url).toBe('/:all-documents?view=tree&type=collections&sort=updated&order=asc&q=setup')
    const parsed = hypermediaUrlToRoute(`hm://testuid123${url}`)
    expect(parsed).toMatchObject({
      key: 'all-documents',
      id: {uid: testDocId.uid},
      view: 'tree',
      type: 'collections',
      sort: 'updated',
      order: 'asc',
      q: 'setup',
    })
  })

  test('omits defaults from the url', () => {
    const route: NavRoute = {key: 'all-documents', id: testDocId}
    expect(routeToUrl(route, {hostname: null, originHomeId: testDocId})).toBe('/:all-documents')
    expect(routeToHref(route, {originHomeId: testDocId})).toBe('/:all-documents')
  })

  test('omits order when it matches the column default', () => {
    const route: NavRoute = {key: 'all-documents', id: testDocId, sort: 'title', order: 'asc'}
    expect(routeToUrl(route, {hostname: null, originHomeId: testDocId})).toBe('/:all-documents?sort=title')
  })

  test('drops invalid params when parsing', () => {
    const parsed = hypermediaUrlToRoute('hm://testuid123/:all-documents?view=grid&type=agents&sort=size&order=up&q=x')
    expect(parsed).toMatchObject({key: 'all-documents', q: 'x'})
    expect(parsed && parsed.key === 'all-documents' && parsed.view).toBeUndefined()
    expect(parsed && parsed.key === 'all-documents' && parsed.type).toBeUndefined()
    expect(parsed && parsed.key === 'all-documents' && parsed.sort).toBeUndefined()
    expect(parsed && parsed.key === 'all-documents' && parsed.order).toBeUndefined()
  })

  test('routeToHref (third producer) appends all-documents query params', () => {
    const route: NavRoute = {
      key: 'all-documents',
      id: testDocId,
      view: 'tree',
      type: 'collections',
      sort: 'updated',
      order: 'asc',
      q: 'setup',
    }
    const href = routeToHref(route, {originHomeId: testDocId})
    expect(href).toBe('/:all-documents?view=tree&type=collections&sort=updated&order=asc&q=setup')
  })
})

describe('comment permalink version (?v pins the comment version)', () => {
  test('commentsRouteSchema accepts openCommentVersion', () => {
    const parsed = commentsRouteSchema.parse({
      key: 'comments',
      id: testDocId,
      openComment: 'z6Mk/z6FC',
      openCommentVersion: 'bafyCommentVersion',
    })
    expect(parsed.openCommentVersion).toBe('bafyCommentVersion')
  })

  test('createDocumentNavRoute puts openCommentVersion on the comments route', () => {
    const route = createDocumentNavRoute(testDocId, 'comments', null, 'z6Mk/z6FC', null, 'bafyCommentVersion')
    expect(route).toMatchObject({
      key: 'comments',
      openComment: 'z6Mk/z6FC',
      openCommentVersion: 'bafyCommentVersion',
    })
  })

  test('routeToHref serializes openCommentVersion as ?v', () => {
    const href = routeToHref(
      {key: 'comments', id: hmId('uid1'), openComment: 'z6Mk/z6FC', openCommentVersion: 'bafyCommentVersion'},
      {originHomeId: hmId('uid1')},
    )
    expect(href).toBe('/:comments/z6Mk/z6FC?v=bafyCommentVersion')
  })

  test('routeToHref omits ?v when no openCommentVersion', () => {
    const href = routeToHref(
      {key: 'comments', id: hmId('uid1'), openComment: 'z6Mk/z6FC'},
      {originHomeId: hmId('uid1')},
    )
    expect(href).toBe('/:comments/z6Mk/z6FC')
  })

  test('routeToUrl uses the comment version for ?v, not the document version', () => {
    const url = routeToUrl(
      {
        key: 'comments',
        id: hmId('uid1', {version: 'bafyDocVersion', latest: false}),
        openComment: 'z6Mk/z6FC',
        openCommentVersion: 'bafyCommentVersion',
      },
      {hostname: null, originHomeId: hmId('uid1')},
    )
    expect(url).toBe('/:comments/z6Mk/z6FC?v=bafyCommentVersion')
  })

  test('routeToUrl drops the document version on comment permalinks without a comment version', () => {
    const url = routeToUrl(
      {key: 'comments', id: hmId('uid1', {version: 'bafyDocVersion', latest: false}), openComment: 'z6Mk/z6FC'},
      {hostname: null, originHomeId: hmId('uid1')},
    )
    expect(url).toBe('/:comments/z6Mk/z6FC')
  })

  test('hypermediaUrlToRoute treats ?v on a comment permalink as the comment version', () => {
    const route = hypermediaUrlToRoute('https://example.com/hm/uid1/docs/:comments/z6Mk/z6FC?v=bafyCommentVersion')
    expect(route).toMatchObject({
      key: 'comments',
      id: {uid: 'uid1', path: ['docs'], version: null, latest: true},
      openComment: 'z6Mk/z6FC',
      openCommentVersion: 'bafyCommentVersion',
    })
  })

  test('hypermediaUrlToRoute keeps ?v on the document for non-permalink URLs', () => {
    const route = hypermediaUrlToRoute('https://example.com/hm/uid1/docs/:comments?v=bafyDocVersion')
    expect(route).toMatchObject({
      key: 'comments',
      id: {uid: 'uid1', path: ['docs'], version: 'bafyDocVersion'},
    })
    expect((route as any).openCommentVersion).toBeUndefined()
  })

  test('comment permalink with version round-trips through routeToHref and hypermediaUrlToRoute', () => {
    const route: NavRoute = {
      key: 'comments',
      id: hmId('uid1', {path: ['docs'], version: null, latest: true}),
      openComment: 'z6Mk/z6FC',
      openCommentVersion: 'bafyCommentVersion',
    }
    const href = routeToHref(route, {originHomeId: hmId('home')})
    expect(href).toBe('/hm/uid1/docs/:comments/z6Mk/z6FC?v=bafyCommentVersion')
    const parsed = hypermediaUrlToRoute(`https://example.com${href}`)
    expect(parsed).toMatchObject({
      key: 'comments',
      openComment: 'z6Mk/z6FC',
      openCommentVersion: 'bafyCommentVersion',
    })
  })
})

describe('recent route identity', () => {
  test('keeps profile visits distinct from home documents', () => {
    expect(getRecentsRouteEntityUrl({key: 'profile', id: hmId('alice')})).toBe('hm://alice/:profile')
    expect(getRecentsRouteEntityUrl({key: 'document', id: hmId('alice', {version: 'old'})})).toBe('hm://alice')
  })
  test('records the viewed account, not the hosting site', () => {
    expect(
      getRecentsRouteEntityUrl({key: 'site-profile', id: hmId('site'), accountUid: 'alice', tab: 'following'}),
    ).toBe('hm://alice/:profile')
    expect(getRecentsRouteEntityUrl({key: 'site-profile', id: hmId('site'), tab: 'profile'})).toBe('hm://site/:profile')
  })
  test('ignores document version and panel changes', () => {
    expect(
      getRecentsRouteEntityUrl({
        key: 'document',
        id: hmId('alice', {path: ['post'], version: 'old', blockRef: 'block'}),
      }),
    ).toBe('hm://alice/post')
    expect(getRecentsRouteEntityUrl({key: 'draft', id: 'draft'} as NavRoute)).toBeNull()
  })
})

describe('schemaRouteSchema + inspector draft paths', () => {
  test('parses a schema-by-CID route', () => {
    expect(navRouteSchema.parse({key: 'schema', cid: 'bafySchema'})).toEqual({key: 'schema', cid: 'bafySchema'})
  })

  test('new blobs and new instances are inspector paths, not a separate route', () => {
    expect(navRouteSchema.parse({key: 'inspect-ipfs', ipfsPath: 'new'})).toEqual({key: 'inspect-ipfs', ipfsPath: 'new'})
    expect(navRouteSchema.parse({key: 'inspect-ipfs', ipfsPath: 'new/bafySchema'})).toEqual({
      key: 'inspect-ipfs',
      ipfsPath: 'new/bafySchema',
    })
    expect(() => navRouteSchema.parse({key: 'raw-blob'})).toThrow()
  })
})

describe('space settings browser destinations', () => {
  test('opens the space settings master view on its own domain', () => {
    expect(routeToHref({key: 'site-settings', id: hmId('owner')}, {originHomeId: hmId('owner')})).toBe('/:settings')
  })
  test.each(['identity', 'navigation', 'web-domain'] as const)(
    'keeps the viewed space and section %s on a gateway',
    (tab) => {
      expect(routeToHref({key: 'site-settings', id: hmId('owner'), tab}, {originHomeId: hmId('gateway')})).toBe(
        `/hm/owner/:settings/${tab}`,
      )
    },
  )
})

describe('space Activity', () => {
  const space = hmId('space1')
  const doc = hmId('space1', {path: ['notes']})

  describe('side panel URL', () => {
    test('round-trips To you through the panel query param', () => {
      const route: NavRoute = {key: 'document', id: doc, panel: {key: 'feed', id: space, tab: 'to-you'}}
      expect(routeToHref(route, {originHomeId: space})).toBe('/notes?panel=feed/to-you')
      expect(createDocumentNavRoute(doc, null, 'feed/to-you')).toMatchObject({
        key: 'document',
        panel: {key: 'feed', id: expect.objectContaining({uid: 'space1', path: []}), tab: 'to-you'},
      })
    })

    test('leaves All updates as the bare panel key', () => {
      const route: NavRoute = {key: 'document', id: doc, panel: {key: 'feed', id: space, tab: 'all-updates'}}
      expect(routeToHref(route, {originHomeId: space})).toBe('/notes?panel=feed')
      const parsed = createDocumentNavRoute(doc, null, 'feed')
      expect(parsed.key === 'document' && parsed.panel).toMatchObject({key: 'feed', tab: undefined})
    })
  })

  describe('full page URL', () => {
    test('puts To you in the view-term path', () => {
      const route: NavRoute = {key: 'feed', id: space, tab: 'to-you'}
      expect(routeToHref(route, {originHomeId: space})).toBe('/:feed/to-you')
      expect(routeToUrl(route, {hostname: 'https://site.example', originHomeId: space})).toBe(
        'https://site.example/:feed/to-you',
      )
    })

    test('keeps old /:feed links on All updates', () => {
      expect(routeToHref({key: 'feed', id: space}, {originHomeId: space})).toBe('/:feed')
      expect(createDocumentNavRoute(space, 'feed', null)).toEqual({key: 'feed', id: space, panel: null})
    })

    test('parses the To you tab from a pasted URL', () => {
      const extracted = extractViewTermFromUrl('https://site.example/:feed/to-you')
      expect(extracted).toMatchObject({url: 'https://site.example', viewTerm: ':feed', feedTab: 'to-you'})
      expect(createDocumentNavRoute(space, 'feed', 'feed/to-you')).toEqual({
        key: 'feed',
        id: space,
        tab: 'to-you',
        panel: null,
      })
    })
  })

  describe('getActivityBellTarget', () => {
    test('opens the panel on To you, replacing any other panel', () => {
      expect(getActivityBellTarget({key: 'document', id: doc, panel: {key: 'comments', id: doc}})).toEqual({
        key: 'document',
        id: doc,
        panel: {key: 'feed', id: expect.objectContaining({uid: 'space1', path: []}), tab: 'to-you'},
      })
    })

    test('opens on All updates for a signed-out reader', () => {
      expect(getActivityBellTarget({key: 'document', id: doc}, 'all-updates')).toEqual({
        key: 'document',
        id: doc,
        panel: {key: 'feed', id: expect.objectContaining({uid: 'space1'}), tab: 'all-updates'},
      })
    })

    test('closes the panel when it is already open', () => {
      expect(getActivityBellTarget({key: 'document', id: doc, panel: {key: 'feed', id: space}})).toEqual({
        key: 'document',
        id: doc,
        panel: null,
      })
    })

    test('collapses the full page', () => {
      expect(getActivityBellTarget({key: 'feed', id: space})).toBe('collapse')
    })

    test('opens the full page on space pages without a right panel', () => {
      expect(getActivityBellTarget({key: 'site-profile', id: space, tab: 'profile'})).toEqual({
        key: 'feed',
        id: expect.objectContaining({uid: 'space1'}),
        tab: 'to-you',
      })
      expect(getActivityBellTarget({key: 'explore', context: {type: 'site', id: space}})).toMatchObject({
        key: 'feed',
        tab: 'to-you',
      })
    })

    test('has nothing to open outside any space', () => {
      expect(getActivityBellTarget({key: 'library'})).toBeNull()
      expect(getActivityBellTarget({key: 'explore', context: {type: 'node'}})).toBeNull()
    })
  })

  test('isActivityOpen covers the side panel and the full page', () => {
    expect(isActivityOpen({key: 'document', id: doc, panel: {key: 'feed', id: space}})).toBe(true)
    expect(isActivityOpen({key: 'feed', id: space})).toBe(true)
    expect(isActivityOpen({key: 'document', id: doc, panel: {key: 'comments', id: doc}})).toBe(false)
  })

  test('the panel follows the space when the route moves to another document', () => {
    const moved = replaceRouteDocumentId(
      {key: 'document', id: doc, panel: {key: 'feed', id: space, tab: 'to-you'}},
      hmId('space2', {path: ['other']}),
    )
    expect(moved.key === 'document' && moved.panel).toEqual({
      key: 'feed',
      id: expect.objectContaining({uid: 'space2', path: []}),
      tab: 'to-you',
    })
  })

  test('removed the standalone Notifications and node-wide feed routes', () => {
    expect(navRouteSchema.safeParse({key: 'notifications'}).success).toBe(false)
    expect(navRouteSchema.safeParse({key: 'node-feed'}).success).toBe(false)
  })
})
