import {describe, expect, it, vi} from 'vitest'
import {migrateBookmarksToPins, migrateLegacyPinStores} from '../migrate-pins'
import {readFileSync} from 'node:fs'

function createMockStore(initial: Record<string, any> = {}) {
  const data = {...initial}
  return {
    get: vi.fn((key: string) => data[key]),
    set: vi.fn((key: string, value: any) => {
      data[key] = value
    }),
    delete: vi.fn((key: string) => {
      delete data[key]
    }),
    _data: data,
  }
}

const now = '2026-01-02T03:04:05.000Z'

describe('desktop pins API wiring', () => {
  it('registers a pins router instead of the legacy bookmarks router', () => {
    const source = readFileSync('src/app-api.ts', 'utf8')
    expect(source).toContain('pins: pinsApi')
    expect(source).not.toContain('bookmarks: bookmarksApi')
  })
})

describe('migrateBookmarksToPins', () => {
  it('migrates legacy favorites through bookmarks into pins while preserving the bookmark backup', () => {
    const store = createMockStore({
      'Favorites-v001': {favorites: [{url: 'hm://space-a/from-favorite'}]},
    })

    migrateLegacyPinStores(store, () => now)

    expect(store._data['Pins-v002'].pins).toEqual([
      {
        key: 'hm://space-a/from-favorite',
        url: 'hm://space-a/from-favorite',
        spaceUid: 'space-a',
        createdAt: now,
        order: 0,
      },
    ])
    expect(store._data['Bookmarks-v001']).toEqual({bookmarks: [{url: 'hm://space-a/from-favorite'}]})
    expect(store._data['Favorites-v001']).toBeUndefined()
  })

  it('migrates bookmarks into per-space pins in relative order', () => {
    const store = createMockStore({
      'Bookmarks-v001': {
        bookmarks: [
          {url: 'hm://space-a/alpha'},
          {url: 'hm://space-b/beta/:comments'},
          {url: 'hm://space-a/gamma/:activity'},
        ],
      },
    })

    migrateBookmarksToPins(store, () => now)

    expect(store._data['Pins-v002'].pins).toEqual([
      {
        key: 'hm://space-a/alpha',
        url: 'hm://space-a/alpha',
        spaceUid: 'space-a',
        createdAt: now,
        order: 0,
      },
      {
        key: 'hm://space-a/gamma/:activity',
        url: 'hm://space-a/gamma/:activity',
        spaceUid: 'space-a',
        createdAt: now,
        order: 1,
      },
      {
        key: 'hm://space-b/beta/:comments',
        url: 'hm://space-b/beta/:comments',
        spaceUid: 'space-b',
        createdAt: now,
        order: 0,
      },
    ])
    expect(store._data['Bookmarks-v001']).toEqual({
      bookmarks: [
        {url: 'hm://space-a/alpha'},
        {url: 'hm://space-b/beta/:comments'},
        {url: 'hm://space-a/gamma/:activity'},
      ],
    })
  })

  it('migrates comment metadata and uses the target document space', () => {
    const store = createMockStore({
      'Bookmarks-v001': {
        bookmarks: [
          {
            url: 'hm://author/comment1',
            title: 'Comment title',
            commentId: 'author/comment1',
            targetUrl: 'hm://space-b/docs/spec',
            authorAccountId: 'author',
          },
        ],
      },
    })

    migrateBookmarksToPins(store, () => now)

    expect(store._data['Pins-v002'].pins).toEqual([
      {
        key: 'hm://author/comment1',
        url: 'hm://author/comment1',
        spaceUid: 'space-b',
        createdAt: now,
        order: 0,
        comment: {
          id: 'author/comment1',
          title: 'Comment title',
          targetUrl: 'hm://space-b/docs/spec',
          authorAccountId: 'author',
        },
      },
    ])
  })

  it('uses embedded site-profile context and owner fallback for global profiles', () => {
    const store = createMockStore({
      'Bookmarks-v001': {
        bookmarks: [{url: 'hm://space-a/:profile/account-b'}, {url: 'hm://account-c/:followers'}],
      },
    })

    migrateBookmarksToPins(store, () => now)

    expect(store._data['Pins-v002'].pins.map((pin: any) => pin.spaceUid)).toEqual(['space-a', 'account-c'])
  })

  it('removes version state from migrated comment pins', () => {
    const store = createMockStore({
      'Bookmarks-v001': {
        bookmarks: [
          {
            url: 'hm://author/comment-1?v=bafy-comment&l',
            title: 'Saved comment',
            commentId: 'author/comment-1',
            targetUrl: 'hm://space-a/doc',
            authorAccountId: 'author',
          },
        ],
      },
    })

    migrateBookmarksToPins(store, () => now)

    expect(store._data['Pins-v002'].pins[0]).toMatchObject({
      key: 'hm://author/comment-1',
      url: 'hm://author/comment-1',
      spaceUid: 'space-a',
    })
  })

  it('preserves exact view, attribute, and agent-memory URLs during migration', () => {
    const store = createMockStore({
      'Bookmarks-v001': {
        bookmarks: [
          {url: 'hm://space-a/doc/:attributes/delivery%20date'},
          {url: 'hm://space-a/agent/:memory?file=notes%2Ftodo.md'},
        ],
      },
    })

    migrateBookmarksToPins(store, () => now)

    expect(store._data['Pins-v002'].pins.map((pin: any) => pin.url)).toEqual([
      'hm://space-a/doc/:attributes/delivery%20date',
      'hm://space-a/agent/:memory?file=notes%2Ftodo.md',
    ])
  })

  it('lets the later duplicate versionless bookmark win within a space', () => {
    const store = createMockStore({
      'Bookmarks-v001': {
        bookmarks: [{url: 'hm://space-a/doc?v=old&l'}, {url: 'hm://space-a/doc?v=new&l'}],
      },
    })

    migrateBookmarksToPins(store, () => now)

    expect(store._data['Pins-v002'].pins).toHaveLength(1)
    expect(store._data['Pins-v002'].pins[0]).toMatchObject({url: 'hm://space-a/doc?v=new&l', order: 0})
  })

  it('keeps the later duplicate in the later bookmark’s relative order', () => {
    const store = createMockStore({
      'Bookmarks-v001': {
        bookmarks: [{url: 'hm://space-a/doc?v=old&l'}, {url: 'hm://space-a/other'}, {url: 'hm://space-a/doc?v=new&l'}],
      },
    })

    migrateBookmarksToPins(store, () => now)

    expect(store._data['Pins-v002'].pins.map((pin: any) => pin.url)).toEqual([
      'hm://space-a/other',
      'hm://space-a/doc?v=new&l',
    ])
  })

  it('skips malformed, unmappable, and inspector bookmarks while preserving the backup', () => {
    const backup = {
      bookmarks: [
        {url: 'not a url'},
        {url: 'hm://inspect/space-a/doc'},
        {title: 'broken comment', commentId: 'author/c'},
        {url: 'hm://space-a/valid'},
      ],
    }
    const store = createMockStore({'Bookmarks-v001': backup})

    migrateBookmarksToPins(store, () => now)

    expect(store._data['Pins-v002'].pins).toEqual([
      {
        key: 'hm://space-a/valid',
        url: 'hm://space-a/valid',
        spaceUid: 'space-a',
        createdAt: now,
        order: 0,
      },
    ])
    expect(store._data['Bookmarks-v001']).toEqual(backup)
  })

  it('does not migrate legacy Pins-v001', () => {
    const store = createMockStore({
      'Pins-v001': {pins: [{siteUid: 'space-a', path: ['old'], seenVersion: null, title: 'Old', createdAt: 'old'}]},
    })

    migrateBookmarksToPins(store, () => now)

    expect(store._data['Pins-v002']).toEqual({pins: []})
    expect(store._data['Pins-v001']).toEqual({
      pins: [{siteUid: 'space-a', path: ['old'], seenVersion: null, title: 'Old', createdAt: 'old'}],
    })
  })

  it('does not overwrite a valid existing Pins-v002 store', () => {
    const existing = {
      pins: [
        {
          key: 'hm://space-a/doc',
          url: 'hm://space-a/doc',
          spaceUid: 'space-a',
          createdAt: 'existing',
          order: 0,
        },
      ],
    }
    const store = createMockStore({
      'Pins-v002': existing,
      'Bookmarks-v001': {bookmarks: [{url: 'hm://space-b/other'}]},
    })

    migrateBookmarksToPins(store, () => now)

    expect(store.set).not.toHaveBeenCalled()
    expect(store._data['Pins-v002']).toEqual(existing)
  })

  it('writes an empty pin store when there are no legacy bookmarks', () => {
    const store = createMockStore({})

    migrateBookmarksToPins(store, () => now)

    expect(store._data['Pins-v002']).toEqual({pins: []})
  })
})
