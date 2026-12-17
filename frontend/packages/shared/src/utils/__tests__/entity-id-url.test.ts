import {describe, expect, test} from 'vitest'
import {DEFAULT_GATEWAY_URL} from '../../constants'
import {hypermediaUrlToRoute} from '../url-to-route'
import {
  pinUrlFromRoute,
  buildCopyLinkUrl,
  createCommentUrl,
  createOSProtocolUrl,
  createSiteUrl,
  createWebHMUrl,
  extractViewTermFromUrl,
  hmId,
  idToUrl,
  packHmId,
  packReferenceUrl,
  parseCustomURL,
  parseFragment,
  routeToHmUrl,
  routeToUrl,
  serializeBlockRange,
  unpackHmId,
} from '../entity-id-url'

describe('unpackHmId', () => {
  test('unpacks hm://abc', () => {
    expect(unpackHmId('hm://abc')).toEqual({
      id: 'hm://abc',
      scheme: 'hm',
      hostname: null,
      uid: 'abc',
      version: null,
      blockRange: null,
      blockRef: null,
      path: [],
      latest: true,
    })
  })
  test('unpacks hm://foo#bar - no version means latest=true even with blockRef', () => {
    expect(unpackHmId('hm://foo#bar')).toEqual({
      id: 'hm://foo',
      scheme: 'hm',
      hostname: null,
      uid: 'foo',
      version: null,
      blockRange: {
        expanded: false,
      },
      blockRef: 'bar',
      path: [],
      latest: true,
    })
  })
  test('unpacks hm://foo?v=bar', () => {
    expect(unpackHmId('hm://foo?v=bar')).toEqual({
      id: 'hm://foo',
      scheme: 'hm',
      hostname: null,
      uid: 'foo',
      version: 'bar',
      blockRange: null,
      blockRef: null,
      path: [],
      latest: false,
    })
  })

  describe('web urls', () => {
    test('unpacks https://foobar.com/hm/a/b/c?v=2', () => {
      expect(unpackHmId('https://foobar.com/hm/a/b/c?v=2')).toEqual({
        scheme: 'https',
        hostname: 'foobar.com',
        uid: 'a',
        version: '2',
        blockRef: null,
        blockRange: null,
        id: 'hm://a/b/c',
        path: ['b', 'c'],
        latest: false,
      })
    })
    test('unpacks http://foobar.com/hm/1#block - no version means latest=true even with blockRef', () => {
      expect(unpackHmId('http://foobar.com/hm/1#block')).toEqual({
        scheme: 'http',
        hostname: 'foobar.com',
        uid: '1',
        version: null,
        blockRange: {
          expanded: false,
        },
        latest: true,
        blockRef: 'block',
        id: 'hm://1',
        path: [],
      })
    })
    test('returns null for special static paths', () => {
      expect(unpackHmId('https://seed.hyper.media/hm/download')).toBeNull()
      expect(unpackHmId('https://seed.hyper.media/hm/download?l')).toBeNull()
      expect(unpackHmId('https://seed.hyper.media/hm/connect')).toBeNull()
      expect(unpackHmId('https://seed.hyper.media/hm/register')).toBeNull()
      expect(unpackHmId('https://seed.hyper.media/hm/profile')).toBeNull()
    })
  })
})

describe('parseCustomURL', () => {
  test('parseCustomURL hm://a/b?foo=1&bar=2#block', () => {
    expect(parseCustomURL('hm://a/b?foo=1&bar=2#block')).toEqual({
      scheme: 'hm',
      path: ['a', 'b'],
      query: {foo: '1', bar: '2'},
      fragment: 'block',
    })
  })
})

describe('packHmId', () => {
  test('creates hm://abc', () => {
    expect(packHmId(hmId('abc'))).toEqual('hm://abc')
  })
  test('creates hm://123?v=foo', () => {
    expect(packHmId(hmId('123', {version: 'foo'}))).toEqual('hm://123?v=foo')
  })
  test('creates hm://123#block', () => {
    expect(packHmId(hmId('123', {blockRef: 'block'}))).toEqual('hm://123#block')
  })
  test('creates hm://123?v=foo#bar', () => {
    expect(packHmId(hmId('123', {version: 'foo', blockRef: 'bar'}))).toEqual('hm://123?v=foo#bar')
  })
})

describe('packReferenceUrl', () => {
  test('creates hm://abc/:profile for root references', () => {
    expect(packReferenceUrl(hmId('abc'))).toEqual('hm://abc/:profile')
  })

  test('preserves document paths for non-root references', () => {
    expect(packReferenceUrl(hmId('abc', {path: ['notes']}))).toEqual('hm://abc/notes')
  })
})

describe('hmId', () => {
  test('creates hm://123/a/b?v=foo#bar', () => {
    expect(hmId('123', {version: 'foo', blockRef: 'bar', path: ['a', 'b']})).toEqual({
      id: 'hm://123/a/b',
      scheme: null,
      hostname: null,
      uid: '123',
      version: 'foo',
      blockRef: 'bar',
      blockRange: null,
      path: ['a', 'b'],
    })
  })
  test('creates hm://abc/def/a/b', () => {
    expect(hmId('abc/def/a/b')).toEqual({
      id: 'hm://abc/def/a/b',
      scheme: null,
      hostname: null,
      uid: 'abc',
      version: null,
      blockRef: null,
      blockRange: null,
      path: ['def', 'a', 'b'],
    })
  })
})

describe('createOSProtocolUrl', () => {
  test('creates hm:// URL for desktop protocol', () => {
    expect(
      createOSProtocolUrl(
        hmId('abc123', {
          path: ['foo'],
          version: 'v1',
          blockRef: 'blockA',
        }),
      ),
    ).toBe('hm://abc123/foo?v=v1#blockA')
  })
})

describe('unpackHmId - blockRef and version precedence', () => {
  test('blockRef with ?l param - ?l is honored, latest=true', () => {
    const result = unpackHmId('hm://uid?l#blockId')
    expect(result).toEqual({
      id: 'hm://uid',
      scheme: 'hm',
      hostname: null,
      uid: 'uid',
      version: null,
      blockRange: {
        expanded: false,
      },
      blockRef: 'blockId',
      path: [],
      latest: true,
    })
  })

  test('blockRef with ?v param - version is preserved, latest=false', () => {
    const result = unpackHmId('hm://uid?v=abc123#blockId')
    expect(result).toEqual({
      id: 'hm://uid',
      scheme: 'hm',
      hostname: null,
      uid: 'uid',
      version: 'abc123',
      blockRange: {
        expanded: false,
      },
      blockRef: 'blockId',
      path: [],
      latest: false,
    })
  })

  test('blockRef with both ?l and ?v params - ?l is honored, latest=true', () => {
    const result = unpackHmId('hm://uid?l&v=abc123#blockId')
    expect(result).toEqual({
      id: 'hm://uid',
      scheme: 'hm',
      hostname: null,
      uid: 'uid',
      version: 'abc123',
      blockRange: {
        expanded: false,
      },
      blockRef: 'blockId',
      path: [],
      latest: true,
    })
  })

  test('no blockRef with ?l param - latest=true', () => {
    const result = unpackHmId('hm://uid?l')
    expect(result).toEqual({
      id: 'hm://uid',
      scheme: 'hm',
      hostname: null,
      uid: 'uid',
      version: null,
      blockRange: null,
      blockRef: null,
      path: [],
      latest: true,
    })
  })

  test('expanded blockRef with ?l param - latest=true', () => {
    const result = unpackHmId('hm://uid?l#XK6l8B4d+')
    expect(result).toEqual({
      id: 'hm://uid',
      scheme: 'hm',
      hostname: null,
      uid: 'uid',
      version: null,
      blockRange: {
        expanded: true,
      },
      blockRef: 'XK6l8B4d',
      path: [],
      latest: true,
    })
  })

  test('blockRef with range and ?l param - latest=true', () => {
    const result = unpackHmId('hm://uid?l#XK6l8B4d[21:41]')
    expect(result).toEqual({
      id: 'hm://uid',
      scheme: 'hm',
      hostname: null,
      uid: 'uid',
      version: null,
      blockRange: {
        start: 21,
        end: 41,
      },
      blockRef: 'XK6l8B4d',
      path: [],
      latest: true,
    })
  })
})

describe('parseFragment', () => {
  test('parses simple block reference', () => {
    expect(parseFragment('XK6l8B4d')).toEqual({
      blockId: 'XK6l8B4d',
      expanded: false,
    })
  })

  test('parses expanded block reference', () => {
    expect(parseFragment('XK6l8B4d+')).toEqual({
      blockId: 'XK6l8B4d',
      expanded: true,
    })
  })

  test('parses block range reference', () => {
    expect(parseFragment('XK6l8B4d[21:41]')).toEqual({
      blockId: 'XK6l8B4d',
      start: 21,
      end: 41,
    })
  })

  test('handles null input', () => {
    expect(parseFragment(null)).toBeNull()
  })

  test('handles invalid input', () => {
    expect(parseFragment('invalid')).toEqual({
      blockId: 'invalid',
      expanded: false,
    })
  })

  test('parses variable-length blockId with expanded suffix', () => {
    // Block IDs can be longer than 8 chars
    expect(parseFragment('UyXozrafan+')).toEqual({
      blockId: 'UyXozrafan',
      expanded: true,
    })
  })

  test('parses variable-length blockId with range suffix', () => {
    expect(parseFragment('UyXozrafan[10:20]')).toEqual({
      blockId: 'UyXozrafan',
      start: 10,
      end: 20,
    })
  })

  test('parses variable-length blockId without suffix', () => {
    expect(parseFragment('UyXozrafan')).toEqual({
      blockId: 'UyXozrafan',
      expanded: false,
    })
  })
})

describe('serializeBlockRange', () => {
  test('null returns empty string', () => {
    expect(serializeBlockRange(null)).toBe('')
  })
  test('undefined returns empty string', () => {
    expect(serializeBlockRange(undefined)).toBe('')
  })
  test('expanded: true returns +', () => {
    expect(serializeBlockRange({expanded: true})).toBe('+')
  })
  test('expanded: false returns empty string', () => {
    expect(serializeBlockRange({expanded: false})).toBe('')
  })
  test('range returns [start:end]', () => {
    expect(serializeBlockRange({start: 10, end: 20})).toBe('[10:20]')
  })
})

describe('createWebHMUrl', () => {
  test('basic doc URL with hostname', () => {
    expect(createWebHMUrl('abc123', {hostname: 'https://gw.com'})).toBe('https://gw.com/hm/abc123')
  })

  test('doc URL with path', () => {
    expect(
      createWebHMUrl('abc', {
        hostname: 'https://gw.com',
        path: ['docs', 'intro'],
      }),
    ).toBe('https://gw.com/hm/abc/docs/intro')
  })

  test('doc URL with version', () => {
    expect(createWebHMUrl('abc', {hostname: 'https://gw.com', version: 'v1hash'})).toBe(
      'https://gw.com/hm/abc?v=v1hash',
    )
  })

  test('doc URL with latest (no version = no ?l)', () => {
    expect(createWebHMUrl('abc', {hostname: 'https://gw.com', latest: true})).toBe('https://gw.com/hm/abc')
  })

  test('latest=true ignores version', () => {
    expect(
      createWebHMUrl('abc', {
        hostname: 'https://gw.com',
        latest: true,
        version: 'v1hash',
      }),
    ).toBe('https://gw.com/hm/abc')
  })

  test('doc URL with blockRef', () => {
    expect(
      createWebHMUrl('abc', {
        hostname: 'https://gw.com',
        blockRef: 'XK6l8B4d',
      }),
    ).toBe('https://gw.com/hm/abc#XK6l8B4d')
  })

  test('doc URL with expanded blockRef', () => {
    expect(
      createWebHMUrl('abc', {
        hostname: 'https://gw.com',
        blockRef: 'XK6l8B4d',
        blockRange: {expanded: true},
      }),
    ).toBe('https://gw.com/hm/abc#XK6l8B4d+')
  })

  test('doc URL with block range', () => {
    expect(
      createWebHMUrl('abc', {
        hostname: 'https://gw.com',
        blockRef: 'XK6l8B4d',
        blockRange: {start: 21, end: 41},
      }),
    ).toBe('https://gw.com/hm/abc#XK6l8B4d[21:41]')
  })

  test('doc URL with version + blockRef', () => {
    expect(
      createWebHMUrl('abc', {
        hostname: 'https://gw.com',
        version: 'v1hash',
        blockRef: 'blk1',
      }),
    ).toBe('https://gw.com/hm/abc?v=v1hash#blk1')
  })

  test('doc URL with panel param', () => {
    expect(
      createWebHMUrl('abc', {
        hostname: 'https://gw.com',
        panel: 'comments',
      }),
    ).toBe('https://gw.com/hm/abc?panel=comments')
  })

  test('doc URL with viewTerm', () => {
    expect(
      createWebHMUrl('abc', {
        hostname: 'https://gw.com',
        viewTerm: ':activity',
      }),
    ).toBe('https://gw.com/hm/abc/:activity')
  })

  test('doc URL with originHomeId omits /hm/uid prefix', () => {
    const originHome = hmId('abc')
    expect(
      createWebHMUrl('abc', {
        hostname: 'https://mysite.com',
        path: ['docs'],
        originHomeId: originHome,
      }),
    ).toBe('https://mysite.com/docs')
  })

  test('null hostname produces no host prefix', () => {
    expect(createWebHMUrl('abc', {hostname: null})).toBe('/hm/abc')
  })

  test('null hostname + originHomeId + viewTerm avoids // prefix', () => {
    const originHome = hmId('abc')
    expect(
      createWebHMUrl('abc', {
        hostname: null,
        originHomeId: originHome,
        viewTerm: ':comments/author123/tsid456',
      }),
    ).toBe('/:comments/author123/tsid456')
  })

  test('undefined hostname uses default gateway', () => {
    const url = createWebHMUrl('abc', {})
    expect(url).toContain('/hm/abc')
    // Should start with some https:// URL (DEFAULT_GATEWAY_URL)
    expect(url).toMatch(/^https?:\/\//)
  })

  test('all params combined', () => {
    expect(
      createWebHMUrl('uid1', {
        hostname: 'https://gw.com',
        path: ['a', 'b'],
        version: 'v1',
        blockRef: 'blk',
        blockRange: {expanded: true},
        panel: 'activity',
        viewTerm: ':comments',
      }),
    ).toBe('https://gw.com/hm/uid1/a/b/:comments?v=v1&panel=activity#blk+')
  })
})

describe('createSiteUrl', () => {
  test('basic site URL', () => {
    expect(createSiteUrl({hostname: 'https://mysite.com', path: null})).toBe('https://mysite.com')
  })

  test('site URL with path', () => {
    expect(createSiteUrl({hostname: 'https://mysite.com', path: ['docs', 'intro']})).toBe(
      'https://mysite.com/docs/intro',
    )
  })

  test('site URL with version', () => {
    expect(
      createSiteUrl({
        hostname: 'https://mysite.com',
        path: ['page'],
        version: 'v1hash',
      }),
    ).toBe('https://mysite.com/page?v=v1hash')
  })

  test('site URL with latest', () => {
    expect(
      createSiteUrl({
        hostname: 'https://mysite.com',
        path: ['page'],
        latest: true,
      }),
    ).toBe('https://mysite.com/page')
  })

  test('site URL with blockRef + expanded', () => {
    expect(
      createSiteUrl({
        hostname: 'https://mysite.com',
        path: ['page'],
        blockRef: 'blk1',
        blockRange: {expanded: true},
      }),
    ).toBe('https://mysite.com/page#blk1+')
  })

  test('site URL with blockRef + range', () => {
    expect(
      createSiteUrl({
        hostname: 'https://mysite.com',
        path: ['page'],
        blockRef: 'blk1',
        blockRange: {start: 5, end: 15},
      }),
    ).toBe('https://mysite.com/page#blk1[5:15]')
  })
})

describe('routeToUrl', () => {
  test('document route produces correct URL', () => {
    const url = routeToUrl(
      {
        key: 'document',
        id: hmId('uid1', {path: ['docs']}),
      },
      {hostname: 'https://gw.com'},
    )
    expect(url).toBe('https://gw.com/hm/uid1/docs')
  })

  test('document route with blockRef includes fragment', () => {
    const url = routeToUrl(
      {
        key: 'document',
        id: hmId('uid1', {
          version: 'v1',
          blockRef: 'blk1',
          blockRange: {expanded: true},
        }),
      },
      {hostname: 'https://gw.com'},
    )
    expect(url).toBe('https://gw.com/hm/uid1?v=v1#blk1+')
  })

  test('activity route includes :activity viewTerm', () => {
    const url = routeToUrl(
      {
        key: 'activity',
        id: hmId('uid1'),
      },
      {hostname: 'https://gw.com'},
    )
    expect(url).toBe('https://gw.com/hm/uid1/:activity')
  })

  test('comments route includes :comments viewTerm', () => {
    const url = routeToUrl(
      {
        key: 'comments',
        id: hmId('uid1'),
      },
      {hostname: 'https://gw.com'},
    )
    expect(url).toBe('https://gw.com/hm/uid1/:comments')
  })

  test('metadata route is surfaced as the :attributes viewTerm', () => {
    const url = routeToUrl(
      {
        key: 'metadata',
        id: hmId('uid1'),
      },
      {hostname: 'https://gw.com'},
    )
    expect(url).toBe('https://gw.com/hm/uid1/:attributes')
  })

  test('comments route with openComment includes commentId in path', () => {
    const url = routeToUrl(
      {
        key: 'comments',
        id: hmId('uid1'),
        openComment: 'comment123',
      },
      {hostname: 'https://gw.com'},
    )
    expect(url).toBe('https://gw.com/hm/uid1/:comments/comment123')
  })

  test('comment panel route serializes to the same URL as the copied comment link', () => {
    // The comment timestamp navigates to this route; the omnibar URL it
    // produces must match what the "Copy Comment Link" button copies.
    const url = routeToUrl(
      {
        key: 'document',
        id: hmId('z6MkOwner', {path: ['doc-path']}),
        panel: {key: 'comments', id: hmId('z6MkOwner', {path: ['doc-path']}), openComment: 'z6MkAuthor/tsid123'},
      },
      {hostname: 'https://example.com', originHomeId: hmId('z6MkOwner')},
    )
    expect(url).toBe(
      buildCopyLinkUrl({
        id: hmId('z6MkOwner', {path: ['doc-path'], hostname: 'https://example.com'}),
        commentId: hmId('z6MkAuthor', {path: ['tsid123']}),
      }),
    )
  })

  test('comments route with openComment and blockRef includes fragment', () => {
    const url = routeToUrl(
      {
        key: 'comments',
        id: hmId('uid1', {blockRef: 'blk1', blockRange: {expanded: true}}),
        openComment: 'comment123',
      },
      {hostname: 'https://gw.com'},
    )
    expect(url).toBe('https://gw.com/hm/uid1/:comments/comment123#blk1+')
  })

  test('view-term route with blockRef includes fragment', () => {
    const url = routeToUrl(
      {
        key: 'activity',
        id: hmId('uid1', {blockRef: 'blk2'}),
      },
      {hostname: 'https://gw.com'},
    )
    expect(url).toBe('https://gw.com/hm/uid1/:activity#blk2')
  })

  test('feed route includes :feed viewTerm', () => {
    const url = routeToUrl(
      {
        key: 'feed',
        id: hmId('uid1'),
      },
      {hostname: 'https://gw.com'},
    )
    expect(url).toBe('https://gw.com/hm/uid1/:feed')
  })

  test('document route with originHomeId for site URL', () => {
    const originHome = hmId('uid1')
    const url = routeToUrl(
      {
        key: 'document',
        id: hmId('uid1', {path: ['page']}),
      },
      {hostname: 'https://mysite.com', originHomeId: originHome},
    )
    expect(url).toBe('https://mysite.com/page')
  })

  test('document route without version produces URL without version param', () => {
    const url = routeToUrl(
      {
        key: 'document',
        id: hmId('uid1'),
      },
      {hostname: 'https://gw.com'},
    )
    expect(url).toBe('https://gw.com/hm/uid1')
    expect(url).not.toContain('?v=')
  })

  test('document route with originHomeId and no version produces site URL without version param', () => {
    const originHome = hmId('uid1')
    const url = routeToUrl(
      {
        key: 'document',
        id: hmId('uid1', {path: ['docs']}),
      },
      {hostname: 'https://mysite.com', originHomeId: originHome},
    )
    expect(url).toBe('https://mysite.com/docs')
    expect(url).not.toContain('?v=')
    expect(url).not.toContain('?l')
  })

  test('inspect route produces gateway inspect URL', () => {
    const url = routeToUrl(
      {
        key: 'inspect',
        id: hmId('uid1', {path: ['docs']}),
      },
      {hostname: 'https://gw.com'},
    )
    expect(url).toBe('https://gw.com/hm/inspect/uid1/docs')
  })

  test('inspect route on origin site produces site inspect URL', () => {
    const url = routeToUrl(
      {
        key: 'inspect',
        id: hmId('uid1', {path: ['docs']}),
        targetView: 'comments',
        targetOpenComment: 'comment123',
      },
      {hostname: 'https://mysite.com', originHomeId: hmId('uid1')},
    )
    expect(url).toBe('https://mysite.com/inspect/docs/:comments/comment123')
  })

  test('inspect route preserves inspector tab query params', () => {
    const url = routeToUrl(
      {
        key: 'inspect',
        id: hmId('uid1', {path: ['docs']}),
        inspectTab: 'capabilities',
      },
      {hostname: 'https://gw.com'},
    )
    expect(url).toBe('https://gw.com/hm/inspect/uid1/docs?tab=capabilities')
  })

  test('inspect route preserves graph inspector tab query params', () => {
    const url = routeToUrl(
      {
        key: 'inspect',
        id: hmId('uid1', {path: ['docs']}),
        inspectTab: 'graph',
      },
      {hostname: 'https://gw.com'},
    )
    expect(url).toBe('https://gw.com/hm/inspect/uid1/docs?tab=graph')
  })

  test('inspect ipfs route produces inspect ipfs url', () => {
    const url = routeToUrl(
      {
        key: 'inspect-ipfs',
        ipfsPath: 'bafy123/path/to/node',
      },
      {hostname: 'https://gw.com'},
    )
    expect(url).toBe('https://gw.com/hm/inspect/ipfs/bafy123/path/to/node')
  })
})

describe('routeToHmUrl', () => {
  test('document route with panel produces hm url with panel query', () => {
    const url = routeToHmUrl({
      key: 'document',
      id: hmId('uid1', {path: ['docs']}),
      panel: {key: 'comments', id: hmId('uid1', {path: ['docs']})},
    })
    expect(url).toBe('hm://uid1/docs?panel=comments')
  })

  test('comments route with openComment preserves view term and fragment', () => {
    const url = routeToHmUrl({
      key: 'comments',
      id: hmId('uid1', {blockRef: 'blk1', blockRange: {expanded: true}}),
      openComment: 'comment123',
    })
    expect(url).toBe('hm://uid1/:comments/comment123#blk1+')
  })

  test('activity route with filter produces hm view url', () => {
    const url = routeToHmUrl({
      key: 'activity',
      id: hmId('uid1'),
      filterEventType: ['comment/Embed', 'doc/Embed', 'doc/Link', 'doc/Button', 'metadata/Link'],
    })
    expect(url).toBe('hm://uid1/:activity/citations')
  })

  test('site-settings route produces a :settings view url', () => {
    expect(routeToHmUrl({key: 'site-settings', id: hmId('uid1')})).toBe('hm://uid1/:settings')
  })

  test('site-settings route with a tab produces a :settings subpath url', () => {
    expect(routeToHmUrl({key: 'site-settings', id: hmId('uid1'), tab: 'email-subscribers'})).toBe(
      'hm://uid1/:settings/email-subscribers',
    )
  })

  test('inspect route preserves the inspect wrapper in hm urls', () => {
    const url = routeToHmUrl({
      key: 'inspect',
      id: hmId('uid1'),
      targetView: 'comments',
      targetOpenComment: 'comment123',
    })
    expect(url).toBe('hm://inspect/uid1/:comments/comment123')
  })

  test('inspect route preserves inspector tabs in hm urls', () => {
    const url = routeToHmUrl({
      key: 'inspect',
      id: hmId('uid1'),
      inspectTab: 'contacts',
    })
    expect(url).toBe('hm://inspect/uid1?tab=contacts')
  })

  test('inspect route preserves graph inspector tab in hm urls', () => {
    const url = routeToHmUrl({
      key: 'inspect',
      id: hmId('uid1'),
      inspectTab: 'graph',
    })
    expect(url).toBe('hm://inspect/uid1?tab=graph')
  })

  test('inspect ipfs route produces hm inspect ipfs urls', () => {
    const url = routeToHmUrl({
      key: 'inspect-ipfs',
      ipfsPath: 'bafy123/path/to/node',
    })
    expect(url).toBe('hm://inspect/ipfs/bafy123/path/to/node')
  })
})

describe('idToUrl', () => {
  test('converts UnpackedHypermediaId to web URL', () => {
    const id = hmId('abc', {
      path: ['docs'],
      version: 'v1',
      blockRef: 'blk',
    })
    id.hostname = 'https://gw.com'
    const url = idToUrl(id)
    expect(url).toBe('https://gw.com/hm/abc/docs?v=v1#blk')
  })
})

describe('extractViewTermFromUrl', () => {
  test('extracts :comments view term', () => {
    const result = extractViewTermFromUrl('https://site.com/path/:comments')
    expect(result).toEqual({url: 'https://site.com/path', isInspect: false, viewTerm: ':comments'})
  })

  test('extracts :metadata view term', () => {
    const result = extractViewTermFromUrl('https://site.com/path/:metadata')
    expect(result).toEqual({url: 'https://site.com/path', isInspect: false, viewTerm: ':metadata'})
  })

  test('extracts an exact attribute key from the attributes suffix', () => {
    const result = extractViewTermFromUrl('https://site.com/path/:attributes/delivery%20date?panel=comments')
    expect(result).toEqual({
      url: 'https://site.com/path?panel=comments',
      isInspect: false,
      viewTerm: ':attributes',
      attributeKey: 'delivery date',
    })
  })

  test('extracts percent-encoded and unencoded slash-containing attribute keys', () => {
    for (const suffix of ['ipfs%3A%2F%2Fbafyschema', 'ipfs://bafyschema']) {
      const result = extractViewTermFromUrl(`https://site.com/path/:attributes/${suffix}`)
      expect(result).toMatchObject({
        url: 'https://site.com/path',
        viewTerm: ':attributes',
        attributeKey: 'ipfs://bafyschema',
      })
    }
  })

  test('extracts :comments/UID/TSID pattern', () => {
    const result = extractViewTermFromUrl('https://site.com/path/:comments/z6Mk123/z6FC456')
    expect(result).toEqual({
      url: 'https://site.com/path',
      isInspect: false,
      viewTerm: ':comments',
      commentId: 'z6Mk123/z6FC456',
    })
  })

  test('extracts :comments with a single-segment comment id', () => {
    const result = extractViewTermFromUrl('https://site.com/path/:comments/comment123')
    expect(result).toEqual({
      url: 'https://site.com/path',
      isInspect: false,
      viewTerm: ':comments',
      commentId: 'comment123',
    })
  })

  test('extracts :comments/UID/TSID with query params', () => {
    const result = extractViewTermFromUrl('https://site.com/path/:comments/z6Mk123/z6FC456?panel=comments/other')
    expect(result).toEqual({
      url: 'https://site.com/path?panel=comments/other',
      isInspect: false,
      viewTerm: ':comments',
      commentId: 'z6Mk123/z6FC456',
    })
  })

  test('extracts :activity with slug', () => {
    const result = extractViewTermFromUrl('https://site.com/path/:activity/versions')
    expect(result).toEqual({
      url: 'https://site.com/path',
      isInspect: false,
      viewTerm: ':activity',
      activityFilter: 'versions',
    })
  })

  test('hypermediaUrlToRoute preserves the attribute key on the metadata route', () => {
    expect(hypermediaUrlToRoute('hm://account/docs/:attributes/delivery%20date')).toMatchObject({
      key: 'metadata',
      attribute: 'delivery date',
      id: {uid: 'account', path: ['docs']},
    })
  })

  test('returns null for no view term', () => {
    const result = extractViewTermFromUrl('https://site.com/path')
    expect(result).toEqual({url: 'https://site.com/path', isInspect: false, viewTerm: null})
  })

  test('backward compat: :discussions maps to :discussions', () => {
    const result = extractViewTermFromUrl('https://site.com/path/:discussions')
    expect(result).toEqual({url: 'https://site.com/path', isInspect: false, viewTerm: ':discussions'})
  })

  test('backward compat: :comment/UID/TSID maps to :comments with commentId', () => {
    const result = extractViewTermFromUrl('https://site.com/path/:comment/z6Mk123/z6FC456')
    expect(result).toEqual({
      url: 'https://site.com/path',
      isInspect: false,
      viewTerm: ':comments',
      commentId: 'z6Mk123/z6FC456',
    })
  })

  test('backward compat: bare :comment maps to :comment', () => {
    const result = extractViewTermFromUrl('https://site.com/path/:comment')
    expect(result).toEqual({url: 'https://site.com/path', isInspect: false, viewTerm: ':comment'})
  })

  test('extracts profile-family view term without account uid', () => {
    const result = extractViewTermFromUrl('https://site.com/:profile')
    expect(result).toEqual({
      url: 'https://site.com',
      isInspect: false,
      viewTerm: ':profile',
      accountUid: undefined,
    })
  })

  test('extracts profile-family view term with account uid', () => {
    const result = extractViewTermFromUrl('https://site.com/:followers/personUid')
    expect(result).toEqual({
      url: 'https://site.com',
      isInspect: false,
      viewTerm: ':followers',
      accountUid: 'personUid',
    })
  })

  test('extracts inspect gateway prefix before the view term', () => {
    const result = extractViewTermFromUrl('https://site.com/hm/inspect/siteUid/path/:comments/comment123')
    expect(result).toEqual({
      url: 'https://site.com/hm/siteUid/path',
      isInspect: true,
      viewTerm: ':comments',
      commentId: 'comment123',
    })
  })

  test('extracts inspect site prefix without a nested view', () => {
    const result = extractViewTermFromUrl('https://site.com/inspect/path')
    expect(result).toEqual({
      url: 'https://site.com/path',
      isInspect: true,
      viewTerm: null,
    })
  })

  test('extracts inspect hm prefix before the view term', () => {
    const result = extractViewTermFromUrl('hm://inspect/siteUid/:activity/versions')
    expect(result).toEqual({
      url: 'hm://siteUid',
      isInspect: true,
      viewTerm: ':activity',
      activityFilter: 'versions',
    })
  })
})

describe('pinUrlFromRoute', () => {
  test('stores a known document version with latest-following navigation', () => {
    expect(pinUrlFromRoute({key: 'document', id: hmId('space', {path: ['doc'], version: 'bafy1'})})).toBe(
      'hm://space/doc?v=bafy1&l',
    )
  })

  test('keeps document views before version query parameters', () => {
    expect(pinUrlFromRoute({key: 'comments', id: hmId('space', {path: ['doc'], version: 'bafy1'})})).toBe(
      'hm://space/doc/:comments?v=bafy1&l',
    )
  })

  test('omits version parameters when no exact version is known', () => {
    expect(pinUrlFromRoute({key: 'document', id: hmId('space', {path: ['doc']})})).toBe('hm://space/doc')
  })

  test('preserves agent memory state after version parameters', () => {
    expect(
      pinUrlFromRoute({
        key: 'document',
        id: hmId('space', {path: ['agent'], version: 'bafy1'}),
        agentView: 'memory',
        agentMemoryPath: 'notes/todo.md',
      }),
    ).toBe('hm://space/agent/:memory?v=bafy1&l&file=notes%2Ftodo.md')
  })

  test('preserves activity filter context', () => {
    expect(
      pinUrlFromRoute({key: 'activity', id: hmId('space', {version: 'bafy1'}), filterEventType: ['Comment']}),
    ).toBe('hm://space/:activity/comments?v=bafy1&l')
  })

  test('preserves the feed To you tab', () => {
    expect(pinUrlFromRoute({key: 'feed', id: hmId('space'), tab: 'to-you'})).toBe('hm://space/:feed/to-you')
  })

  test('preserves all-documents view state', () => {
    expect(
      pinUrlFromRoute({
        key: 'all-documents',
        id: hmId('space'),
        view: 'tree',
        type: 'collections',
        sort: 'title',
        order: 'desc',
        q: 'spec',
      }),
    ).toBe('hm://space/:all-documents?view=tree&type=collections&sort=title&order=desc&q=spec')
  })

  test('preserves site settings tab context', () => {
    expect(pinUrlFromRoute({key: 'site-settings', id: hmId('space'), tab: 'members'})).toBe(
      'hm://space/:settings/members',
    )
  })

  test('preserves page input parameters', () => {
    expect(
      pinUrlFromRoute({
        key: 'document',
        id: hmId('space', {path: ['doc'], version: 'bafy1', pageParams: {filter: '"active"'}}),
      }),
    ).toBe('hm://space/doc?v=bafy1&l&p.filter=%22active%22')
  })

  test('does not create pins for inspector routes', () => {
    expect(pinUrlFromRoute({key: 'inspect', id: hmId('space')})).toBeNull()
    expect(pinUrlFromRoute({key: 'inspect-ipfs', ipfsPath: 'bafy1'})).toBeNull()
  })
})

describe('pinUrlFromRoute profile and metadata compatibility', () => {
  test('preserves profile view terms for profile pins', () => {
    expect(pinUrlFromRoute({key: 'profile', id: hmId('personUid'), tab: 'profile'})).toBe('hm://personUid/:profile')
  })

  test('preserves account uid for site profile pins', () => {
    expect(pinUrlFromRoute({key: 'site-profile', id: hmId('siteUid'), accountUid: 'personUid', tab: 'followers'})).toBe(
      'hm://siteUid/:followers/personUid',
    )
  })

  test('preserves the targeted attribute for metadata pins', () => {
    expect(pinUrlFromRoute({key: 'metadata', id: hmId('docUid'), attribute: 'delivery date'})).toBe(
      'hm://docUid/:attributes/delivery%20date',
    )
  })
})

describe('routeToUrl - site-profile', () => {
  test('self profile generates :profile URL', () => {
    const url = routeToUrl({key: 'site-profile', id: hmId('siteUid'), tab: 'profile'}, {hostname: 'https://gw.com'})
    expect(url).toBe('https://gw.com/hm/siteUid/:profile')
  })

  test('self profile on origin site omits /hm/ prefix', () => {
    const url = routeToUrl(
      {key: 'site-profile', id: hmId('siteUid'), tab: 'profile'},
      {hostname: 'https://mysite.com', originHomeId: hmId('siteUid')},
    )
    expect(url).toBe('https://mysite.com/:profile')
  })

  test('other person profile on gateway includes /hm/siteUid/:profile/personUid', () => {
    const url = routeToUrl(
      {key: 'site-profile', id: hmId('siteUid'), accountUid: 'personUid', tab: 'profile'},
      {hostname: 'https://gw.com'},
    )
    expect(url).toBe('https://gw.com/hm/siteUid/:profile/personUid')
  })

  test('other person profile on origin site uses /:profile/personUid', () => {
    const url = routeToUrl(
      {key: 'site-profile', id: hmId('siteUid'), accountUid: 'personUid', tab: 'profile'},
      {hostname: 'https://mysite.com', originHomeId: hmId('siteUid')},
    )
    expect(url).toBe('https://mysite.com/:profile/personUid')
  })

  test('other tabs follow the same route pattern', () => {
    const url = routeToUrl(
      {key: 'site-profile', id: hmId('siteUid'), accountUid: 'personUid', tab: 'followers'},
      {hostname: 'https://mysite.com', originHomeId: hmId('siteUid')},
    )
    expect(url).toBe('https://mysite.com/:followers/personUid')
  })

  test('double /hm/ profile URLs are not emitted', () => {
    const url = routeToUrl(
      {key: 'site-profile', id: hmId('siteUid'), accountUid: 'personUid', tab: 'membership'},
      {hostname: 'https://gw.com'},
    )
    expect(url).toBe('https://gw.com/hm/siteUid/:membership/personUid')
    expect(url?.includes('/hm/siteUid/hm/personUid')).toBe(false)
  })
})

describe('createSiteUrl with viewTerm and panel', () => {
  test('site URL with viewTerm', () => {
    expect(
      createSiteUrl({
        hostname: 'https://mysite.com',
        path: ['doc'],
        viewTerm: ':comments',
      }),
    ).toBe('https://mysite.com/doc/:comments')
  })

  test('site URL with panel param', () => {
    expect(
      createSiteUrl({
        hostname: 'https://mysite.com',
        path: ['doc'],
        panel: 'comments/z6Mk/abc',
      }),
    ).toBe('https://mysite.com/doc?panel=comments/z6Mk/abc')
  })

  test('site URL with viewTerm + panel + latest', () => {
    expect(
      createSiteUrl({
        hostname: 'https://mysite.com',
        path: ['doc'],
        viewTerm: ':comments',
        panel: 'comments/z6Mk/abc',
        latest: true,
      }),
    ).toBe('https://mysite.com/doc/:comments?panel=comments/z6Mk/abc')
  })

  test('site URL with viewTerm + panel + blockRef', () => {
    expect(
      createSiteUrl({
        hostname: 'https://mysite.com',
        path: ['doc'],
        viewTerm: ':comments',
        panel: 'comments/z6Mk/abc',
        blockRef: 'blk1',
        blockRange: {expanded: true},
      }),
    ).toBe('https://mysite.com/doc/:comments?panel=comments/z6Mk/abc#blk1+')
  })
})

describe('createCommentUrl', () => {
  const docId = hmId('z6MkOwner', {path: ['human-interface-library']})

  test('with siteUrl', () => {
    expect(
      createCommentUrl({
        docId,
        commentId: 'z6MkAuthor/tsid123',
        siteUrl: 'https://seedteamtalks.hyper.media',
      }),
    ).toBe('https://seedteamtalks.hyper.media/human-interface-library/:comments/z6MkAuthor/tsid123')
  })

  test('with siteUrl + latest', () => {
    expect(
      createCommentUrl({
        docId,
        commentId: 'z6MkAuthor/tsid123',
        siteUrl: 'https://seedteamtalks.hyper.media',
        latest: true,
      }),
    ).toBe('https://seedteamtalks.hyper.media/human-interface-library/:comments/z6MkAuthor/tsid123')
  })

  test('with siteUrl + blockRef', () => {
    expect(
      createCommentUrl({
        docId,
        commentId: 'z6MkAuthor/tsid123',
        siteUrl: 'https://seedteamtalks.hyper.media',
        blockRef: 'XK6l8B4d',
        blockRange: {expanded: true},
      }),
    ).toBe('https://seedteamtalks.hyper.media/human-interface-library/:comments/z6MkAuthor/tsid123#XK6l8B4d+')
  })

  test('with siteUrl + latest + blockRef', () => {
    expect(
      createCommentUrl({
        docId,
        commentId: 'z6MkAuthor/tsid123',
        siteUrl: 'https://seedteamtalks.hyper.media',
        latest: true,
        blockRef: 'blk1',
        blockRange: {start: 10, end: 20},
      }),
    ).toBe('https://seedteamtalks.hyper.media/human-interface-library/:comments/z6MkAuthor/tsid123#blk1[10:20]')
  })

  test('without siteUrl (gateway)', () => {
    expect(
      createCommentUrl({
        docId,
        commentId: 'z6MkAuthor/tsid123',
        latest: true,
      }),
    ).toContain('/hm/z6MkOwner/human-interface-library/:comments/z6MkAuthor/tsid123')
  })

  test('gateway with blockRef', () => {
    expect(
      createCommentUrl({
        docId,
        commentId: 'z6MkAuthor/tsid123',
        blockRef: 'blk1',
        blockRange: {expanded: true},
      }),
    ).toContain('/hm/z6MkOwner/human-interface-library/:comments/z6MkAuthor/tsid123#blk1+')
  })

  // Root path (no doc path) — matches user's gabo.es example
  test('root doc with siteUrl + latest', () => {
    const rootDocId = hmId('z6MkOwner', {path: []})
    expect(
      createCommentUrl({
        docId: rootDocId,
        commentId: 'zDnae.../z6FK...',
        siteUrl: 'https://gabo.es',
        latest: true,
      }),
    ).toBe('https://gabo.es/:comments/zDnae.../z6FK...')
  })
})

describe('roundtrip: createWebHMUrl -> unpackHmId', () => {
  test('basic doc URL roundtrips', () => {
    const url = createWebHMUrl('abc123', {hostname: 'https://gw.com'})
    const unpacked = unpackHmId(url)
    expect(unpacked?.uid).toBe('abc123')
    expect(unpacked?.path).toEqual([])
    expect(unpacked?.hostname).toBe('gw.com')
  })

  test('doc URL with version roundtrips', () => {
    const url = createWebHMUrl('abc', {
      hostname: 'https://gw.com',
      version: 'v1hash',
    })
    const unpacked = unpackHmId(url)
    expect(unpacked?.uid).toBe('abc')
    expect(unpacked?.version).toBe('v1hash')
    expect(unpacked?.latest).toBe(false)
  })

  test('doc URL with blockRef roundtrips', () => {
    const url = createWebHMUrl('abc', {
      hostname: 'https://gw.com',
      version: 'v1',
      blockRef: 'XK6l8B4d',
      blockRange: {expanded: true},
    })
    const unpacked = unpackHmId(url)
    expect(unpacked?.uid).toBe('abc')
    expect(unpacked?.version).toBe('v1')
    expect(unpacked?.blockRef).toBe('XK6l8B4d')
    expect(unpacked?.blockRange).toEqual({expanded: true})
    expect(unpacked?.latest).toBe(false)
  })

  test('doc URL with path roundtrips', () => {
    const url = createWebHMUrl('abc', {
      hostname: 'https://gw.com',
      path: ['docs', 'intro'],
      version: 'v1',
    })
    const unpacked = unpackHmId(url)
    expect(unpacked?.uid).toBe('abc')
    expect(unpacked?.path).toEqual(['docs', 'intro'])
    expect(unpacked?.version).toBe('v1')
  })

  test('doc URL with block range roundtrips', () => {
    const url = createWebHMUrl('abc', {
      hostname: 'https://gw.com',
      version: 'v1',
      blockRef: 'XK6l8B4d',
      blockRange: {start: 21, end: 41},
    })
    const unpacked = unpackHmId(url)
    expect(unpacked?.blockRef).toBe('XK6l8B4d')
    expect(unpacked?.blockRange).toEqual({start: 21, end: 41})
  })

  test('doc URL with latest (no version) roundtrips as latest', () => {
    const url = createWebHMUrl('abc', {hostname: 'https://gw.com', latest: true})
    expect(url).toBe('https://gw.com/hm/abc')
    const unpacked = unpackHmId(url)
    expect(unpacked?.latest).toBe(true)
    expect(unpacked?.version).toBeNull()
  })

  test('doc URL with version, latest, and blockRef roundtrips as latest', () => {
    const url = packHmId(hmId('abc', {version: 'v1', latest: true, blockRef: 'XK6l8B4d'}))
    expect(url).toBe('hm://abc?v=v1&l#XK6l8B4d')
    const unpacked = unpackHmId(url)
    expect(unpacked?.uid).toBe('abc')
    expect(unpacked?.version).toBe('v1')
    expect(unpacked?.blockRef).toBe('XK6l8B4d')
    expect(unpacked?.latest).toBe(true)
  })

  test('comment view URL resolves to the comment resource id', () => {
    const url =
      'hm://z6Mko5npVz4Bx9Rf4vkRUf2swvb568SDbhLwStaha3HzgrLS/what-i-would-love-to-see-in-seed-hypermedia/:comments/z6Mkm8Uq6nbJDcA5ZyQCAhocWcL6KFfJkC7fFe465ZsMa6tw/z6GZFur8duMqBV'
    const unpacked = unpackHmId(url)
    expect(unpacked).toEqual(
      hmId('z6Mkm8Uq6nbJDcA5ZyQCAhocWcL6KFfJkC7fFe465ZsMa6tw', {
        path: ['z6GZFur8duMqBV'],
        latest: true,
      }),
    )
  })

  test('comment view URL preserves version and block ref on the comment resource id', () => {
    const url =
      'hm://z6Mko5npVz4Bx9Rf4vkRUf2swvb568SDbhLwStaha3HzgrLS/what-i-would-love-to-see-in-seed-hypermedia/:comments/z6Mkm8Uq6nbJDcA5ZyQCAhocWcL6KFfJkC7fFe465ZsMa6tw/z6GZFur8duMqBV?v=comment-version#blk1+'
    const unpacked = unpackHmId(url)
    expect(unpacked).toEqual(
      hmId('z6Mkm8Uq6nbJDcA5ZyQCAhocWcL6KFfJkC7fFe465ZsMa6tw', {
        path: ['z6GZFur8duMqBV'],
        version: 'comment-version',
        latest: false,
        blockRef: 'blk1',
        blockRange: {expanded: true},
      }),
    )
  })
})

describe('packHmId with latest and version', () => {
  test('emits ?l only when version is also present', () => {
    expect(packHmId(hmId('abc', {version: 'v1', latest: true}))).toBe('hm://abc?v=v1&l')
  })

  test('omits ?l when no version', () => {
    expect(packHmId(hmId('abc', {latest: true}))).toBe('hm://abc')
  })
})

describe('buildCopyLinkUrl', () => {
  const gatewayId = hmId('z6MkOwner', {path: ['doc-path']})
  // Derived from the env so tests work under both hyper.media and dev.hyper.media
  const GW = DEFAULT_GATEWAY_URL

  test('plain document (gateway) — no version, no fragment', () => {
    expect(buildCopyLinkUrl({id: gatewayId})).toBe(`${GW}/hm/z6MkOwner/doc-path`)
  })

  test('document with version → ?v=…', () => {
    expect(
      buildCopyLinkUrl({
        id: hmId('z6MkOwner', {path: ['doc-path'], version: 'v1hash'}),
      }),
    ).toBe(`${GW}/hm/z6MkOwner/doc-path?v=v1hash`)
  })

  test('block link (blockRef + version, no blockRange) auto-expands with +', () => {
    expect(
      buildCopyLinkUrl({
        id: hmId('z6MkOwner', {
          path: ['doc-path'],
          version: 'v1hash',
          blockRef: 'XK6l8B4d',
        }),
      }),
    ).toBe(`${GW}/hm/z6MkOwner/doc-path?v=v1hash#XK6l8B4d+`)
  })

  test('explicit {expanded:false} is respected (no +)', () => {
    expect(
      buildCopyLinkUrl({
        id: hmId('z6MkOwner', {
          path: ['doc-path'],
          version: 'v1hash',
          blockRef: 'XK6l8B4d',
          blockRange: {expanded: false},
        }),
      }),
    ).toBe(`${GW}/hm/z6MkOwner/doc-path?v=v1hash#XK6l8B4d`)
  })

  test('fragment link (blockRef + {start,end}) produces [start:end]', () => {
    expect(
      buildCopyLinkUrl({
        id: hmId('z6MkOwner', {
          path: ['doc-path'],
          version: 'v1hash',
          blockRef: 'blk1',
          blockRange: {start: 10, end: 20},
        }),
      }),
    ).toBe(`${GW}/hm/z6MkOwner/doc-path?v=v1hash#blk1[10:20]`)
  })

  test('site-style URL when hostname is set', () => {
    expect(
      buildCopyLinkUrl({
        id: hmId('z6MkOwner', {
          path: ['doc-path'],
          version: 'v1hash',
          blockRef: 'blk1',
          hostname: 'https://example.com',
        }),
      }),
    ).toBe('https://example.com/doc-path?v=v1hash#blk1+')
  })

  test('localhost site-style copy links use the provided development origin', () => {
    expect(
      buildCopyLinkUrl({
        id: hmId('z6MkOwner', {
          path: ['doc-path'],
          hostname: 'localhost',
        }),
        gatewayUrl: 'http://localhost:3000',
      }),
    ).toBe('http://localhost:3000/doc-path')
  })

  test('comment link opens the panel on the gateway', () => {
    const commentId = hmId('z6MkAuthor', {path: ['tsid123']})
    expect(
      buildCopyLinkUrl({
        id: hmId('z6MkOwner', {path: ['doc-path']}),
        commentId,
      }),
    ).toContain('/hm/z6MkOwner/doc-path?panel=comments/z6MkAuthor/tsid123')
  })

  test.each(['panel', 'expanded'] as const)(
    'reply copy links preserve %s layout and roundtrip the root and reply',
    (commentView) => {
      const url = buildCopyLinkUrl({
        id: hmId('owner', {path: ['doc'], version: 'old-document'}),
        commentId: hmId('author', {path: ['root']}),
        replyCommentId: 'other/reply',
        commentView,
        gatewayUrl: 'https://gateway.example',
      })
      expect(url).toBe(
        commentView === 'panel'
          ? 'https://gateway.example/hm/owner/doc?panel=comments/author/root&reply=other/reply'
          : 'https://gateway.example/hm/owner/doc/:comments/author/root?reply=other/reply',
      )
      const route = hypermediaUrlToRoute(url)!
      const comments = route.key === 'comments' ? route : 'panel' in route ? route.panel : null
      expect(comments).toMatchObject({openComment: 'author/root', replyCommentId: 'other/reply'})
    },
  )

  test.each(['panel', 'expanded'] as const)(
    'retains page input in %s root and reply copy links on sites and gateways',
    (commentView) => {
      const pageParams = {filter: '"active & recent"', panel: '"page-owned"'}
      for (const hostname of [undefined, 'https://site.example']) {
        for (const replyCommentId of [undefined, 'other/reply']) {
          const url = new URL(
            buildCopyLinkUrl({
              id: hmId('owner', {path: ['doc'], hostname, pageParams}),
              commentId: hmId('author', {path: ['root']}),
              replyCommentId,
              commentView,
              gatewayUrl: 'https://gateway.example',
            }),
          )
          expect(url.origin).toBe(hostname || 'https://gateway.example')
          expect(url.pathname).toBe(
            `${hostname ? '' : '/hm/owner'}/doc${commentView === 'expanded' ? '/:comments/author/root' : ''}`,
          )
          expect(url.searchParams.get('panel')).toBe(commentView === 'panel' ? 'comments/author/root' : null)
          expect(url.searchParams.get('reply')).toBe(replyCommentId || null)
          expect(url.searchParams.get('p.filter')).toBe(pageParams.filter)
          expect(url.searchParams.get('p.panel')).toBe(pageParams.panel)
        }
      }
    },
  )

  test('retains page input before the fragment in copied comment block links', () => {
    for (const hostname of [undefined, 'https://site.example']) {
      const url = new URL(
        buildCopyLinkUrl({
          id: hmId('owner', {path: ['doc'], hostname, pageParams: {filter: '"active"'}, blockRef: 'block'}),
          commentId: hmId('author', {path: ['root']}),
        }),
      )
      expect(url.searchParams.get('p.filter')).toBe('"active"')
      expect(url.hash).toBe('#block+')
    }
  })

  test('expanded root links retain site context and omit a reply selection', () => {
    expect(
      buildCopyLinkUrl({
        id: hmId('owner', {hostname: 'https://site.example', path: ['doc']}),
        commentId: hmId('author', {path: ['root']}),
        commentView: 'expanded',
      }),
    ).toBe('https://site.example/doc/:comments/author/root')
  })

  test('comment link ignores commentVersion (on commentId) even when present', () => {
    const commentId = hmId('z6MkAuthor', {path: ['tsid123'], version: 'cVer'})
    expect(
      buildCopyLinkUrl({
        id: hmId('z6MkOwner', {path: ['doc-path'], latest: true, hostname: 'https://example.com'}),
        commentId,
      }),
    ).toBe('https://example.com/doc-path?panel=comments/z6MkAuthor/tsid123')
  })

  test('comment + blockRef auto-expands with +', () => {
    const commentId = hmId('z6MkAuthor', {path: ['tsid123']})
    expect(
      buildCopyLinkUrl({
        id: hmId('z6MkOwner', {
          path: ['doc-path'],
          blockRef: 'blk1',
          hostname: 'https://example.com',
        }),
        commentId,
      }),
    ).toBe('https://example.com/doc-path/:comments/z6MkAuthor/tsid123#blk1+')
  })

  test('comment + blockRef + {start,end}', () => {
    const commentId = hmId('z6MkAuthor', {path: ['tsid123']})
    expect(
      buildCopyLinkUrl({
        id: hmId('z6MkOwner', {
          path: ['doc-path'],
          blockRef: 'blk1',
          blockRange: {start: 10, end: 20},
          hostname: 'https://example.com',
        }),
        commentId,
      }),
    ).toBe('https://example.com/doc-path/:comments/z6MkAuthor/tsid123#blk1[10:20]')
  })

  test('root site comment links open the panel without pinning the target version', () => {
    expect(
      buildCopyLinkUrl({
        id: hmId('owner', {hostname: 'https://site.example', version: 'old-document-version'}),
        commentId: hmId('author', {path: ['tsid']}),
      }),
    ).toBe('https://site.example?panel=comments/author/tsid')
  })

  test('copied comment links roundtrip through the panel route on a custom gateway', () => {
    const url = buildCopyLinkUrl({
      id: hmId('owner', {path: ['doc']}),
      commentId: hmId('author', {path: ['tsid']}),
      gatewayUrl: 'https://gateway.example',
    })
    expect(url).toBe('https://gateway.example/hm/owner/doc?panel=comments/author/tsid')
    expect(hypermediaUrlToRoute(url)).toMatchObject({
      key: 'document',
      id: {uid: 'owner', path: ['doc']},
      panel: {key: 'comments', openComment: 'author/tsid'},
    })
  })

  test('gatewayUrl overrides the default gateway host', () => {
    expect(
      buildCopyLinkUrl({
        id: hmId('z6MkOwner', {path: ['doc-path'], version: 'v1'}),
        gatewayUrl: 'https://custom-gateway.example',
      }),
    ).toBe('https://custom-gateway.example/hm/z6MkOwner/doc-path?v=v1')
  })

  test('block link roundtrips through unpackHmId (blockRef + expanded)', () => {
    const url = buildCopyLinkUrl({
      id: hmId('abc123', {
        path: ['some-doc'],
        version: 'v1hash',
        blockRef: 'XK6l8B4d',
      }),
    })
    const unpacked = unpackHmId(url)
    expect(unpacked?.uid).toBe('abc123')
    expect(unpacked?.version).toBe('v1hash')
    expect(unpacked?.blockRef).toBe('XK6l8B4d')
    expect(unpacked?.blockRange).toEqual({expanded: true})
  })

  test('fragment link roundtrips through unpackHmId ({start,end})', () => {
    const url = buildCopyLinkUrl({
      id: hmId('abc123', {
        path: ['some-doc'],
        version: 'v1hash',
        blockRef: 'blk1',
        blockRange: {start: 3, end: 7},
      }),
    })
    const unpacked = unpackHmId(url)
    expect(unpacked?.blockRef).toBe('blk1')
    expect(unpacked?.blockRange).toEqual({start: 3, end: 7})
  })
})

describe('all documents view urls', () => {
  test('extracts all-documents view term', () => {
    expect(extractViewTermFromUrl('https://example.com/:all-documents')).toMatchObject({
      url: 'https://example.com',
      viewTerm: ':all-documents',
    })
  })

  test('serializes all-documents route to site and gateway urls', () => {
    expect(
      routeToUrl(
        {key: 'all-documents', id: hmId('site')},
        {hostname: 'https://example.com', originHomeId: hmId('site')},
      ),
    ).toBe('https://example.com/:all-documents')
    expect(routeToUrl({key: 'all-documents', id: hmId('abc')})).toBe(`${DEFAULT_GATEWAY_URL}/hm/abc/:all-documents`)
  })
})

describe('durable domain setup URLs', () => {
  const route = {
    key: 'site-settings' as const,
    id: hmId('owner'),
    tab: 'web-domain' as const,
    domain: 'www.example.com',
  }
  test('creates custom-host and gateway paths and an equivalent Hypermedia URL', () => {
    expect(routeToUrl(route, {hostname: 'https://space.example', originHomeId: hmId('owner')})).toBe(
      'https://space.example/:settings/web-domain/www.example.com',
    )
    expect(routeToUrl(route, {hostname: 'https://gateway.example', originHomeId: hmId('gateway')})).toBe(
      'https://gateway.example/hm/owner/:settings/web-domain/www.example.com',
    )
    expect(routeToHmUrl(route)).toBe('hm://owner/:settings/web-domain/www.example.com')
  })
  test.each([
    'https://space.example/:settings/web-domain/www.example.com',
    'https://gateway.example/hm/owner/:settings/web-domain/www.example.com',
    'hm://owner/:settings/web-domain/www.example.com',
  ])('extracts the exact domain from %s', (url) => {
    expect(extractViewTermFromUrl(url)).toMatchObject({
      viewTerm: ':settings',
      settingsTab: 'web-domain',
      settingsDomain: 'www.example.com',
    })
  })
  test('does not throw on malformed percent encoding', () => {
    expect(() => extractViewTermFromUrl('hm://owner/:settings/web-domain/bad%ZZ.example')).not.toThrow()
    expect(extractViewTermFromUrl('hm://owner/:settings/web-domain/bad%ZZ.example').viewTerm).toBeNull()
  })
})
