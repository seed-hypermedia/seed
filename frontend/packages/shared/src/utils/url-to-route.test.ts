import {describe, expect, test} from 'vitest'
import {navStateReducer} from './navigation'
import {hmId, unpackHmId, routeToHmUrl, routeToUrl} from './entity-id-url'
import {hypermediaUrlToHref, hypermediaUrlToRoute, isCreateSpaceUrl} from './url-to-route'
import {routeToHref} from '../routing'

describe('hypermediaUrlToRoute', () => {
  test.each(['hm://uid1/:feed/to-you', 'https://example.com/hm/uid1/:feed/to-you'])(
    'preserves the To you feed tab from %s',
    (url) => {
      expect(hypermediaUrlToRoute(url)).toEqual({
        key: 'feed',
        id: unpackHmId(url.replace('/:feed/to-you', '')),
        tab: 'to-you',
        panel: null,
      })
    },
  )

  test('keeps the default feed route without an explicit tab', () => {
    expect(hypermediaUrlToRoute('hm://uid1/:feed')).toEqual({
      key: 'feed',
      id: unpackHmId('hm://uid1'),
      panel: null,
    })
  })

  test('round-trips the To you tab with a version and block fragment', () => {
    const route = {
      key: 'feed' as const,
      id: hmId('uid1', {version: 'v1', blockRef: 'block1'}),
      tab: 'to-you' as const,
      panel: null,
    }
    expect(hypermediaUrlToRoute(routeToHmUrl(route)!)).toEqual({...route, id: unpackHmId('hm://uid1?v=v1#block1')})
  })

  test.each(['sessions', 'settings', 'triggers', 'memory', 'access'] as const)(
    'round trips mounted agent %s through hm, gateway and custom-site URLs',
    (view) => {
      const id = hmId('alice', {path: ['team', 'helper']})
      const route = {key: 'document' as const, id, agentView: view}
      const hmUrl = `hm://alice/team/helper/:${view}`
      expect(routeToHmUrl(route)).toBe(hmUrl)
      expect(hypermediaUrlToRoute(hmUrl)).toMatchObject({key: 'document', id: {id: id.id}, agentView: view})
      expect(hypermediaUrlToRoute(`https://seed.example/hm/alice/team/helper/:${view}`)).toMatchObject({
        key: 'document',
        id: {id: id.id},
        agentView: view,
      })
      expect(routeToHref(route, {originHomeId: hmId('alice')})).toBe(`/team/helper/:${view}`)
    },
  )

  test.each(['permissions', 'config', 'mcp'] as const)(
    'the %s page lives under settings: /:settings/<page> round trips',
    (view) => {
      const id = hmId('alice', {path: ['team', 'helper']})
      const route = {key: 'document' as const, id, agentView: view}
      expect(routeToHmUrl(route)).toBe(`hm://alice/team/helper/:settings/${view}`)
      expect(routeToHref(route, {originHomeId: hmId('alice')})).toBe(`/team/helper/:settings/${view}`)
      for (const url of [
        `hm://alice/team/helper/:settings/${view}`,
        `https://seed.example/hm/alice/team/helper/:settings/${view}`,
      ]) {
        expect(hypermediaUrlToRoute(url)).toMatchObject({key: 'document', id: {id: id.id}, agentView: view})
      }
    },
  )

  test('a session view without a session id is the sessions list', () => {
    const id = hmId('alice', {path: ['team', 'helper']})
    expect(routeToHmUrl({key: 'document', id, agentView: 'session'})).toBe('hm://alice/team/helper/:sessions')
    expect(routeToHmUrl({key: 'document', id, agentView: 'session', agentSessionId: 's/1'})).toBe(
      'hm://alice/team/helper/:session/s%2F1',
    )
  })

  test('the old /:settings/identities links open the config page', () => {
    const id = hmId('alice', {path: ['team', 'helper']})
    expect(hypermediaUrlToRoute('hm://alice/team/helper/:settings/identities')).toMatchObject({
      key: 'document',
      id: {id: id.id},
      agentView: 'config',
    })
    expect(routeToHmUrl({key: 'document', id, agentView: 'identities'})).toBe('hm://alice/team/helper/:settings/config')
  })

  test('the old /:tools links open the permissions page', () => {
    const id = hmId('alice', {path: ['team', 'helper']})
    for (const url of ['hm://alice/team/helper/:tools', 'https://seed.example/hm/alice/team/helper/:tools']) {
      expect(hypermediaUrlToRoute(url)).toMatchObject({key: 'document', id: {id: id.id}, agentView: 'permissions'})
    }
    expect(routeToHmUrl({key: 'document', id, agentView: 'tools'})).toBe('hm://alice/team/helper/:settings/permissions')
  })

  test('the system prompt is a page inside settings: /:settings/prompt, with the old /:prompt still readable', () => {
    const id = hmId('alice', {path: ['team', 'helper']})
    const route = {key: 'document' as const, id, agentView: 'prompt' as const}
    expect(routeToHmUrl(route)).toBe('hm://alice/team/helper/:settings/prompt')
    expect(routeToHref(route, {originHomeId: hmId('alice')})).toBe('/team/helper/:settings/prompt')
    for (const url of [
      'hm://alice/team/helper/:settings/prompt',
      'https://seed.example/hm/alice/team/helper/:settings/prompt',
      'hm://alice/team/helper/:prompt',
    ]) {
      expect(hypermediaUrlToRoute(url)).toMatchObject({key: 'document', id: {id: id.id}, agentView: 'prompt'})
    }
    // Plain settings are untouched, and the site's own settings page keeps its tabs.
    expect(hypermediaUrlToRoute('hm://alice/team/helper/:settings')).toMatchObject({agentView: 'settings'})
    expect(hypermediaUrlToRoute('hm://alice/:settings/members')).toMatchObject({key: 'site-settings', tab: 'members'})
  })

  test('a run of a mounted agent has the same document URL on the web and in the desktop omnibar', () => {
    const agentId = 'hm://alice/helper'
    const route = {key: 'agent-run', agentId, runId: 'run/1', serverUrl: 'https://api.example'} as const
    expect(routeToHref(route)).toBe('/hm/alice/helper/:run/run%2F1')
    expect(routeToHmUrl(route)).toBe('hm://alice/helper/:run/run%2F1')
    const webUrl = routeToUrl(route, {hostname: 'https://seed.example'})
    expect(webUrl).toBe('https://seed.example/hm/alice/helper/:run/run%2F1')
    for (const url of ['hm://alice/helper/:run/run%2F1', webUrl!]) {
      expect(hypermediaUrlToRoute(url)).toMatchObject({
        key: 'document',
        id: {id: agentId},
        agentView: 'run',
        agentRunId: 'run/1',
      })
    }
    // A run of an agent that is not a document keeps its server-route address.
    expect(routeToHref({key: 'agent-run', runId: 'r1', serverUrl: 'https://api.example'})).toBe(
      '/hm/agents/run/r1?server=https%3A%2F%2Fapi.example',
    )
  })

  test('canonical agent navigation uses document URLs and preserves session and tool details', () => {
    const agentId = 'hm://alice/helper'
    expect(
      routeToHref({key: 'agent-session', agentId, sessionId: 'session-123', serverUrl: 'https://api.example'}),
    ).toBe('/hm/alice/helper/:session/session-123')
    const session = hypermediaUrlToRoute('hm://alice/helper/:session/session-123')
    expect(session).toMatchObject({
      key: 'document',
      id: {id: agentId},
      agentView: 'session',
      agentSessionId: 'session-123',
    })
    const triggerUrl = routeToHmUrl({key: 'agent', agentId, tab: 'triggers', triggerId: 'trigger-one'})
    expect(triggerUrl).toBe('hm://alice/helper/:triggers/trigger-one')
    expect(hypermediaUrlToRoute(triggerUrl!)).toMatchObject({agentView: 'triggers', agentTriggerId: 'trigger-one'})
    const memoryUrl = routeToHmUrl({key: 'agent', agentId, tab: 'memory', memoryPath: 'notes/a b.md'})
    expect(hypermediaUrlToRoute(memoryUrl!)).toMatchObject({agentView: 'memory', agentMemoryPath: 'notes/a b.md'})
    expect(hypermediaUrlToRoute('hm://alice/:settings')).toMatchObject({key: 'site-settings'})
  })
  test('trigger detail paths round trip and take precedence over legacy query state', () => {
    const id = hmId('alice', {path: ['team', 'helper']})
    const route = {key: 'document' as const, id, agentView: 'triggers' as const, agentTriggerId: 'trigger one'}
    expect(routeToHmUrl(route)).toBe('hm://alice/team/helper/:triggers/trigger%20one')
    expect(routeToUrl(route, {hostname: 'https://seed.example'})).toBe(
      'https://seed.example/hm/alice/team/helper/:triggers/trigger%20one',
    )
    expect(routeToHref(route, {originHomeId: hmId('alice')})).toBe('/team/helper/:triggers/trigger%20one')
    for (const url of [
      'hm://alice/team/helper/:triggers/trigger%20one',
      'https://seed.example/hm/alice/team/helper/:triggers/trigger%20one?trigger=old',
      'hm://alice/team/helper/:triggers?trigger=trigger+one',
    ]) {
      const parsed = hypermediaUrlToRoute(url)
      expect(parsed).toMatchObject({
        key: 'document',
        id: {id: id.id},
        agentView: 'triggers',
        agentTriggerId: 'trigger one',
      })
      expect(routeToHmUrl(parsed!)).toBe('hm://alice/team/helper/:triggers/trigger%20one')
    }
  })

  test('a tool run lives at <tool>/:call/<id> and round trips on every URL form', () => {
    const id = hmId('alice', {path: ['apps', 'weather', 'forecast']})
    const route = {key: 'document' as const, id, toolCallId: 'run-1'}
    expect(routeToHmUrl(route)).toBe('hm://alice/apps/weather/forecast/:call/run-1')
    expect(routeToHref(route, {originHomeId: hmId('alice')})).toBe('/apps/weather/forecast/:call/run-1')
    for (const url of [
      'hm://alice/apps/weather/forecast/:call/run-1',
      'https://seed.example/hm/alice/apps/weather/forecast/:call/run-1',
    ]) {
      expect(hypermediaUrlToRoute(url)).toMatchObject({key: 'document', id: {id: id.id}, toolCallId: 'run-1'})
    }
  })

  test('app tabs live at /:app/<view> and round trip on every URL form', () => {
    const id = hmId('alice', {path: ['apps', 'weather']})
    for (const appView of ['tools', 'pages', 'settings'] as const) {
      const route = {key: 'document' as const, id, appView}
      expect(routeToHmUrl(route)).toBe(`hm://alice/apps/weather/:app/${appView}`)
      expect(routeToUrl(route, {hostname: 'https://seed.example'})).toBe(
        `https://seed.example/hm/alice/apps/weather/:app/${appView}`,
      )
      expect(routeToHref(route, {originHomeId: hmId('alice')})).toBe(`/apps/weather/:app/${appView}`)
      for (const url of [
        `hm://alice/apps/weather/:app/${appView}`,
        `https://seed.example/hm/alice/apps/weather/:app/${appView}`,
      ]) {
        const parsed = hypermediaUrlToRoute(url)
        expect(parsed).toMatchObject({key: 'document', id: {id: id.id}, appView})
        expect(parsed).not.toHaveProperty('agentView')
      }
    }
    // The agent terms keep their meaning: plain :tools and :settings are an agent's pages.
    expect(hypermediaUrlToRoute('hm://alice/apps/weather/:tools')).toMatchObject({agentView: 'permissions'})
    expect(hypermediaUrlToRoute('hm://alice/apps/weather/:settings')).toMatchObject({agentView: 'settings'})
  })

  test('converts a base document URL into a document route', () => {
    expect(hypermediaUrlToRoute('hm://uid1')).toEqual({
      key: 'document',
      id: unpackHmId('hm://uid1'),
    })
  })

  test('converts a profile URL into a site-profile route', () => {
    expect(hypermediaUrlToRoute('hm://uid1/:profile')).toEqual({
      key: 'site-profile',
      id: unpackHmId('hm://uid1'),
      accountUid: undefined,
      tab: 'profile',
    })
  })

  test('converts a comments view URL into a comments route', () => {
    expect(hypermediaUrlToRoute('hm://uid1/:comments')).toEqual({
      key: 'comments',
      id: unpackHmId('hm://uid1'),
      panel: null,
    })
  })

  test('converts a single-segment comment URL into an open comment route', () => {
    expect(hypermediaUrlToRoute('hm://uid1/:comments/comment123')).toEqual({
      key: 'comments',
      id: unpackHmId('hm://uid1'),
      openComment: 'comment123',
      panel: null,
    })
  })

  test('converts a slash-delimited comment URL into an open comment route', () => {
    expect(hypermediaUrlToRoute('hm://uid1/:comments/z6Mk/z6FC')).toEqual({
      key: 'comments',
      id: unpackHmId('hm://uid1'),
      openComment: 'z6Mk/z6FC',
      panel: null,
    })
  })

  test('converts a collaborators URL into a collaborators route', () => {
    expect(hypermediaUrlToRoute('hm://uid1/:collaborators')).toEqual({
      key: 'collaborators',
      id: unpackHmId('hm://uid1'),
      panel: null,
    })
  })

  test('converts a settings URL into a site-settings route', () => {
    expect(hypermediaUrlToRoute('hm://uid1/:settings')).toEqual({
      key: 'site-settings',
      id: unpackHmId('hm://uid1'),
    })
  })

  test('converts a settings URL with a tab into a site-settings route with that tab', () => {
    expect(hypermediaUrlToRoute('hm://uid1/:settings/email-subscribers')).toEqual({
      key: 'site-settings',
      id: unpackHmId('hm://uid1'),
      tab: 'email-subscribers',
    })
  })

  test('does not treat an unknown settings subpath as a settings route', () => {
    const route = hypermediaUrlToRoute('hm://uid1/:settings/bogus')
    expect(route?.key).not.toBe('site-settings')
  })

  test('converts an activity URL into an activity route', () => {
    expect(hypermediaUrlToRoute('hm://uid1/:activity')).toEqual({
      key: 'activity',
      id: unpackHmId('hm://uid1'),
      filterEventType: undefined,
      panel: null,
    })
  })

  test('converts an activity URL with a slug into a filtered activity route', () => {
    expect(hypermediaUrlToRoute('hm://uid1/:activity/citations')).toEqual({
      key: 'activity',
      id: unpackHmId('hm://uid1'),
      filterEventType: ['comment/Embed', 'doc/Embed', 'doc/Link', 'doc/Button', 'metadata/Link'],
      panel: null,
    })
  })

  test('preserves block fragments on comments URLs', () => {
    expect(hypermediaUrlToRoute('hm://uid1/:comments/comment123#blk1+')).toEqual({
      key: 'comments',
      id: unpackHmId('hm://uid1#blk1+'),
      openComment: 'comment123',
      panel: null,
    })
  })

  test('preserves ranged block fragments on activity URLs', () => {
    expect(hypermediaUrlToRoute('hm://uid1/:activity#blk1[5:15]')).toEqual({
      key: 'activity',
      id: unpackHmId('hm://uid1#blk1[5:15]'),
      filterEventType: undefined,
      panel: null,
    })
  })

  test('keeps panel params when combined with view-term URLs', () => {
    expect(hypermediaUrlToRoute('hm://uid1/:activity/citations?panel=comments/abc123#blk1')).toEqual({
      key: 'activity',
      id: unpackHmId('hm://uid1#blk1'),
      filterEventType: ['comment/Embed', 'doc/Embed', 'doc/Link', 'doc/Button', 'metadata/Link'],
      panel: {key: 'comments', id: unpackHmId('hm://uid1#blk1'), openComment: 'abc123'},
    })
  })

  test('converts a raw ipfs:// URL into the local IPFS inspector route', () => {
    expect(hypermediaUrlToRoute('ipfs://bafyabc')).toEqual({
      key: 'inspect-ipfs',
      ipfsPath: 'bafyabc',
    })
    expect(hypermediaUrlToRoute('ipfs://bafyabc/cover.png')).toEqual({
      key: 'inspect-ipfs',
      ipfsPath: 'bafyabc/cover.png',
    })
  })

  test('converts an inspect URL into an inspect route', () => {
    expect(hypermediaUrlToRoute('hm://inspect/uid1')).toEqual({
      key: 'inspect',
      id: unpackHmId('hm://uid1'),
    })
  })

  test('converts an inspect comments URL into an inspect route with nested comments target', () => {
    expect(hypermediaUrlToRoute('hm://inspect/uid1/:comments/comment123')).toEqual({
      key: 'inspect',
      id: unpackHmId('hm://uid1'),
      targetView: 'comments',
      targetOpenComment: 'comment123',
    })
  })

  test('converts an inspect tab URL into an inspect route', () => {
    expect(hypermediaUrlToRoute('hm://inspect/uid1?tab=contacts')).toEqual({
      key: 'inspect',
      id: unpackHmId('hm://uid1'),
      inspectTab: 'contacts',
    })
  })

  test('converts extended inspector tabs from URL query params', () => {
    expect(hypermediaUrlToRoute('hm://inspect/uid1?tab=authored-comments')).toEqual({
      key: 'inspect',
      id: unpackHmId('hm://uid1'),
      inspectTab: 'authored-comments',
    })
  })

  test('converts graph inspector tabs from URL query params', () => {
    expect(hypermediaUrlToRoute('hm://inspect/uid1?tab=graph')).toEqual({
      key: 'inspect',
      id: unpackHmId('hm://uid1'),
      inspectTab: 'graph',
    })
  })

  test('converts an inspect ipfs URL into an inspect ipfs route', () => {
    expect(hypermediaUrlToRoute('hm://inspect/ipfs/bafy123/path/to/node')).toEqual({
      key: 'inspect-ipfs',
      ipfsPath: 'bafy123/path/to/node',
    })
  })
})

describe('hypermediaUrlToHref', () => {
  const originHome = hmId('uid1')

  test('renders same-site hm links as absolute web URLs', () => {
    const href = hypermediaUrlToHref('hm://uid1/docs/page', {
      origin: 'https://example.com',
      originHomeId: originHome,
    })
    expect(href).toBe('https://example.com/docs/page')
  })

  test('renders external hm links through the current web origin gateway path', () => {
    const href = hypermediaUrlToHref('hm://uid2/docs/page#b1', {
      origin: 'https://example.com',
      originHomeId: originHome,
    })
    expect(href).toBe('https://example.com/hm/uid2/docs/page#b1')
  })

  test('keeps hm links when hmUrlHref is requested', () => {
    expect(
      hypermediaUrlToHref('hm://uid1/docs/page', {
        hmUrlHref: true,
        origin: 'https://example.com',
        originHomeId: originHome,
      }),
    ).toBe('hm://uid1/docs/page')
  })
})

test.each(['identity', 'navigation', 'web-domain', 'agents'] as const)(
  'restores the settings section %s from a URL',
  (tab) => {
    expect(hypermediaUrlToRoute(`hm://uid1/:settings/${tab}`)).toEqual({
      key: 'site-settings',
      id: unpackHmId('hm://uid1'),
      tab,
    })
  },
)

test('round-trips a domain setup Hypermedia deep link', () => {
  expect(hypermediaUrlToRoute('hm://owner/:settings/web-domain/www.example.com')).toEqual({
    key: 'site-settings',
    id: unpackHmId('hm://owner'),
    tab: 'web-domain',
    domain: 'www.example.com',
  })
})

describe('comment continuation URLs', () => {
  test.each([
    'hm://uid1/doc/:comments/author/root?reply=author%2Freply',
    'hm://uid1/doc?panel=comments%2Fauthor%2Froot&reply=author%2Freply',
  ])('preserves context and reply target through round trips: %s', (url) => {
    const route = hypermediaUrlToRoute(url)!
    const comments = route.key === 'comments' ? route : 'panel' in route ? route.panel : null
    expect(comments).toMatchObject({key: 'comments', openComment: 'author/root', replyCommentId: 'author/reply'})
    expect(hypermediaUrlToRoute(routeToHmUrl(route)!)).toEqual(route)
    expect(routeToHmUrl(hypermediaUrlToRoute(routeToUrl(route, {hostname: 'https://example.com'})!)!)).toEqual(
      routeToHmUrl(route),
    )
  })

  test('prefers main comments when an old URL requests two comment views', () => {
    expect(hypermediaUrlToRoute('hm://uid1/:comments/root?panel=comments/other&reply=child')).toMatchObject({
      key: 'comments',
      openComment: 'root',
      replyCommentId: 'child',
      panel: null,
    })
  })

  test('ignores a reply target on a root list', () => {
    const route = hypermediaUrlToRoute('hm://uid1/:comments?reply=child')!
    expect(route).not.toHaveProperty('replyCommentId')
    expect(routeToHmUrl(route)).not.toContain('reply=')
  })
})

test('navigation never opens two Comments views', () => {
  const id = hmId('uid1')
  const state = navStateReducer(
    {routes: [{key: 'document', id}], routeIndex: 0, lastAction: 'replace'},
    {
      type: 'push',
      route: {
        key: 'comments',
        id,
        openComment: 'root',
        replyCommentId: 'child',
        panel: {key: 'comments', id, openComment: 'other'},
      },
    },
  )
  expect(state.routes[1]).toMatchObject({key: 'comments', openComment: 'root', replyCommentId: 'child', panel: null})
})

describe('create-space links', () => {
  test.each([
    'https://hyper.media/hm/create-site',
    'https://seed.hyper.media/hm/create-site/',
    'https://example.com/hm/create-site?ref=home#cta',
    '/hm/create-site',
  ])('recognizes %s as the create-space action, not a document', (url) => {
    expect(isCreateSpaceUrl(url)).toBe(true)
    expect(hypermediaUrlToRoute(url)).toBeNull()
  })

  test.each(['https://hyper.media/hm/create-site-guide', 'https://hyper.media/create-site', 'hm://uid1/create-site'])(
    'leaves %s alone',
    (url) => {
      expect(isCreateSpaceUrl(url)).toBe(false)
    },
  )
})
