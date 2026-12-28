import {describe, expect, it} from 'vitest'
import {
  inferPinSpaceUidFromUrl,
  pinInputFromUrl,
  pinItemsFromStored,
  pinKeyFromUrl,
  pinRoute,
  type PinRecord,
} from '../pins'
import {pinUrlFromRoute} from '../../utils/entity-id-url'

function pin(overrides: Partial<PinRecord>): PinRecord {
  return {
    key: overrides.key ?? pinKeyFromUrl(overrides.url ?? '') ?? '',
    url: overrides.url ?? 'hm://space-a/doc',
    spaceUid: overrides.spaceUid ?? 'space-a',
    createdAt: overrides.createdAt ?? '2026-01-01T00:00:00.000Z',
    order: overrides.order ?? 0,
    ...(overrides.title ? {title: overrides.title} : {}),
    ...(overrides.comment ? {comment: overrides.comment} : {}),
  }
}

describe('pinKeyFromUrl', () => {
  it('removes version and latest params while preserving view and memory-file identity', () => {
    expect(pinKeyFromUrl('hm://space-a/doc/:memory?v=bafy1&l&file=notes.md')).toBe(
      'hm://space-a/doc/:memory?file=notes.md',
    )
  })

  it('keeps separate view terms distinct', () => {
    expect(pinKeyFromUrl('hm://space-a/doc?v=bafy1&l')).not.toBe(pinKeyFromUrl('hm://space-a/doc/:comments?v=bafy1&l'))
  })

  it('keeps page input in the pin identity while removing version state', () => {
    expect(pinKeyFromUrl('hm://space-a/doc?v=bafy1&l&p.filter=%22active%22')).toBe(
      'hm://space-a/doc?p.filter=%22active%22',
    )
  })

  it('rejects inspector URLs', () => {
    expect(pinKeyFromUrl('hm://inspect/space-a/doc?v=bafy1')).toBeNull()
  })
})

describe('inferPinSpaceUidFromUrl', () => {
  it('uses the document owner for document views', () => {
    expect(inferPinSpaceUidFromUrl('hm://space-b/docs/spec/:comments?v=bafy1&l')).toBe('space-b')
  })

  it('uses the target document owner for comments', () => {
    expect(inferPinSpaceUidFromUrl('hm://author/comment1', 'hm://space-b/docs/spec')).toBe('space-b')
  })

  it('uses the embedded context space for site profiles', () => {
    expect(inferPinSpaceUidFromUrl('hm://space-a/:profile/account-b')).toBe('space-a')
  })

  it('falls back to the account owner for global profiles', () => {
    expect(inferPinSpaceUidFromUrl('hm://account-b/:profile')).toBe('account-b')
  })
})

describe('pinInputFromUrl', () => {
  it('uses target ownership for document-like pins', () => {
    expect(pinInputFromUrl('hm://space-b/doc/:comments?v=bafy1&l', 'space-a')).toMatchObject({
      key: 'hm://space-b/doc/:comments',
      spaceUid: 'space-b',
    })
  })

  it('uses the current sidebar space for profile pins when provided', () => {
    expect(pinInputFromUrl('hm://account-b/:profile', 'space-a')).toMatchObject({spaceUid: 'space-a'})
  })

  it('uses the current sidebar space even for a site-profile URL from another space', () => {
    expect(pinInputFromUrl('hm://space-b/:profile/account-b', 'space-a')).toMatchObject({spaceUid: 'space-a'})
  })

  it('falls back to the profile owner without a current sidebar space', () => {
    expect(pinInputFromUrl('hm://account-b/:profile')).toMatchObject({spaceUid: 'account-b'})
  })

  it('does not store version state on comment pins', () => {
    expect(
      pinInputFromUrl('hm://author/comment1?v=bafy-comment&l', 'space-a', {
        comment: {
          id: 'author/comment1',
          title: 'Comment',
          targetUrl: 'hm://space-b/doc',
          authorAccountId: 'author',
        },
      }),
    ).toMatchObject({url: 'hm://author/comment1', key: 'hm://author/comment1'})
  })

  it('uses the target document owner for comment pins', () => {
    expect(
      pinInputFromUrl('hm://author/comment1', 'space-a', {
        comment: {
          id: 'author/comment1',
          title: 'Comment',
          targetUrl: 'hm://space-b/doc',
          authorAccountId: 'author',
        },
      }),
    ).toMatchObject({spaceUid: 'space-b'})
  })
})

describe('pinItemsFromStored and pinRoute', () => {
  it('preserves document version and latest-following state in navigation', () => {
    const [item] = pinItemsFromStored([pin({url: 'hm://space-a/docs/spec?v=bafy1&l'})])
    expect(item).toMatchObject({type: 'document', spaceUid: 'space-a'})
    expect(pinRoute(item!)).toMatchObject({
      key: 'document',
      id: {uid: 'space-a', path: ['docs', 'spec'], version: 'bafy1', latest: true},
    })
  })

  it('routes comment pins to the target document focused on the comment', () => {
    const [item] = pinItemsFromStored([
      pin({
        url: 'hm://author/comment1',
        comment: {
          id: 'author/comment1',
          title: 'A useful comment',
          targetUrl: 'hm://space-b/docs/spec',
          authorAccountId: 'author',
        },
      }),
    ])
    expect(item).toMatchObject({type: 'comment', commentId: 'author/comment1', url: 'hm://author/comment1'})
    expect(pinRoute(item!)).toMatchObject({
      key: 'comments',
      id: {uid: 'space-b', path: ['docs', 'spec'], version: null},
      openComment: 'author/comment1',
    })
  })

  it('routes member profile pins in their containing space context', () => {
    const [item] = pinItemsFromStored([pin({url: 'hm://space-a/:membership/account-b', spaceUid: 'space-a'})])
    expect(item).toMatchObject({type: 'profile', id: expect.objectContaining({uid: 'account-b'})})
    expect(pinRoute(item!)).toMatchObject({
      key: 'site-profile',
      id: {uid: 'space-a'},
      accountUid: 'account-b',
      tab: 'membership',
    })
  })

  it('routes global profile pins as global profiles', () => {
    const [item] = pinItemsFromStored([pin({url: 'hm://account-b/:followers', spaceUid: 'space-a'})])
    expect(pinRoute(item!)).toMatchObject({
      key: 'profile',
      id: {uid: 'account-b'},
      tab: 'followers',
    })
  })

  it('reopens agent memory files and versions', () => {
    const url = 'hm://space-a/agents/research/:memory?v=bafy1&l&file=notes%2Ftodo.md'
    const [item] = pinItemsFromStored([pin({url})])
    const route = pinRoute(item!)
    expect(route).toMatchObject({
      key: 'document',
      agentView: 'memory',
      agentMemoryPath: 'notes/todo.md',
      id: {version: 'bafy1', latest: true},
    })
    expect(pinUrlFromRoute(route!)).toBe(url)
  })

  it('reopens mounted agent sessions and settings views', () => {
    const [session] = pinItemsFromStored([pin({url: 'hm://space/helper/:session/s-1'})])
    expect(session).toMatchObject({agentView: 'session', agentSessionId: 's-1'})
    expect(pinRoute(session!)).toMatchObject({key: 'document', agentView: 'session', agentSessionId: 's-1'})

    const [prompt] = pinItemsFromStored([pin({url: 'hm://space/helper/:settings/prompt'})])
    expect(prompt).toMatchObject({agentView: 'prompt'})
    expect(pinRoute(prompt!)).toMatchObject({key: 'document', agentView: 'prompt'})
  })

  it('reopens exact metadata attribute rows', () => {
    const [item] = pinItemsFromStored([pin({url: 'hm://space-a/doc/:attributes/status%20category'})])
    expect(pinRoute(item!)).toMatchObject({
      key: 'metadata',
      id: {uid: 'space-a', path: ['doc']},
      attribute: 'status category',
      panel: null,
    })
  })

  it('does not decode percent signs in metadata keys twice', () => {
    const [item] = pinItemsFromStored([pin({url: 'hm://space-a/doc/:attributes/100%2520sure'})])
    expect(pinRoute(item!)).toMatchObject({attribute: '100%20sure'})
  })

  it('reopens all-documents view state from the stored URL', () => {
    const [item] = pinItemsFromStored([
      pin({url: 'hm://space-a/:all-documents?view=tree&type=collections&sort=title&order=desc&q=spec'}),
    ])
    expect(pinRoute(item!)).toMatchObject({
      key: 'all-documents',
      view: 'tree',
      type: 'collections',
      sort: 'title',
      order: 'desc',
      q: 'spec',
    })
  })

  it('drops malformed and inspector records', () => {
    expect(pinItemsFromStored([pin({url: 'not a url', key: 'bad'}), pin({url: 'hm://inspect/space-a/doc'})])).toEqual(
      [],
    )
  })
})
