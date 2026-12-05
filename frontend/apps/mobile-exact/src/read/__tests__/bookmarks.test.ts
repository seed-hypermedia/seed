import {expect, test} from 'bun:test'
import {
  bookmarkAcknowledgement,
  bookmarkCount,
  bookmarkExamples,
  bookmarkKind,
  bookmarkRecord,
  bookmarkRef,
  canonicalBookmarkUrl,
} from '../bookmarks'

const uid = 'z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB'
const home = `hm://${uid}`
const doc = `${home}/guide`
const site = {origin: 'https://seed.example', uid}

const docViews = [
  'activity',
  'activity/changes',
  'comments',
  'comment',
  'discussions',
  'collaborators',
  'directory',
  'feed',
  'feed/to-you',
  'all-documents',
  'explore',
  'settings',
  'settings/identity',
  'attributes',
  'metadata',
  'schema',
]
const people = ['profile', `profile/${uid}`, 'membership', 'followers', 'following']
const agents = [
  'sessions',
  'session/s1',
  'run/r1',
  'triggers',
  'triggers/t1',
  'memory?file=a%2Fb',
  'tools',
  'access',
  'prompt',
  'settings/permissions',
]

test('equivalent Seed spellings share a key without collapsing distinct exact targets', () => {
  const tails = [
    '',
    '#b',
    '#b+',
    '#b[1:4]',
    '?v=one',
    '?v=one&l',
    '?q=1&q=2#b',
    '/a%2Fb',
    ...[...docViews, ...people, ...agents].map((v) => `/:${v}`),
  ]
  const keys = tails.map((tail) => {
    const expected = doc + tail
    expect(canonicalBookmarkUrl(expected)).toBe(expected)
    expect(canonicalBookmarkUrl(`https://gateway.example/hm/${uid}/guide${tail}`)).toBe(expected)
    expect(canonicalBookmarkUrl(`${site.origin}/guide${tail}`, site)).toBe(expected)
    return canonicalBookmarkUrl(expected)
  })
  expect(new Set(keys).size).toBe(tails.length)
  expect(canonicalBookmarkUrl(site.origin, site)).toBe(home)
})

test('only resolved site URLs become Seed keys; web paths, query and hash survive', () => {
  const url = 'https://other.example/guide/:profile?redirect=a%2Fb#here'
  expect(canonicalBookmarkUrl(url, site)).toBe(url)
  expect(canonicalBookmarkUrl('HTTPS://OTHER.example:443')).toBe('https://other.example/')
  expect(bookmarkKind({url})).toBe('Web')
  expect(bookmarkRef({url})).toBeNull()
})

test('reject invalid schemes, credentials, malformed Seed accounts and malformed paths', () => {
  for (const url of [
    '',
    'example.com',
    'http://example.com',
    'file:///x',
    'javascript:void(0)',
    'ftp://example.com',
    'https://@host',
    'https://a:b@host',
    'https://good.example\\@bad.example',
    `hm://a:b@${uid}`,
    `https://site/hm/a@${uid}`,
    'hm://bad/doc',
    `hm://${uid}/%ff`,
    'hm:///a',
  ])
    expect(canonicalBookmarkUrl(url)).toBeNull()
})

const comment = {
  url: `${home}/tsid`,
  title: 'Saved comment',
  commentId: `${uid}/tsid`,
  targetUrl: doc,
  authorAccountId: uid,
}

test('desktop Bookmarks-v001 records round-trip and only desktop fields are stored', () => {
  const stored = {bookmarks: [{url: doc}, {url: `${doc}/:profile`, title: 'Person'}, comment]}
  expect({bookmarks: stored.bookmarks.map((item) => bookmarkRecord(item))}).toEqual(stored)
  const extra = {url: doc, title: 'x'.repeat(51), owner: 'not in the record', kind: 'Doc'}
  expect(bookmarkRecord(extra)).toEqual({url: doc, title: 'x'.repeat(50)})
  expect(bookmarkRecord({...comment, targetUrl: 'https://secret@host'})).toBeNull()
  expect(bookmarkRecord({...comment, authorAccountId: ''})).toBeNull()
  expect(bookmarkKind(comment)).toBe('Comment')
  expect(bookmarkRef(comment)).toBeNull()
  for (const example of bookmarkExamples) expect(bookmarkRecord(example)).toEqual(example)
})

test('only Doc rows yield latest lookup refs, independent of exact saved target', () => {
  for (const [kind, views] of [
    ['Person', people],
    ['Agent', agents],
    ['Comment', [`comments/${uid}/tsid`]],
    ['Doc', docViews],
  ] as const) {
    for (const view of views) {
      const item = {url: `${doc}/:${view}`}
      expect(bookmarkKind(item)).toBe(kind)
      expect(bookmarkRef(item)).toBe(kind === 'Doc' ? `${uid}/guide` : null)
    }
  }
  expect(bookmarkKind({url: doc})).toBe('Doc')
  expect(bookmarkRef({url: `${doc}?v=one#b[1:4]`})).toBe(`${uid}/guide`)
  expect(bookmarkRef({url: `${doc}/a%2Fb`})).toBeNull()
})

const seen = {version: 'v1', comments: 3, changeTime: 10}
const current = {version: 'v2', comments: 5, changeTime: 11}
const check = {url: doc, ok: true, ...current}

test('counts require a successful matching answer and a baseline; deletions never subtract', () => {
  const item = {url: doc}
  expect(bookmarkCount(item, seen, check)).toBe(3)
  expect(bookmarkCount(item, seen, {...check, comments: 1})).toBe(1)
  expect(bookmarkCount(item, seen, {...check, changeTime: 10})).toBe(2)
  expect(bookmarkCount(item, seen, {...check, ...seen})).toBe(0)
  expect(bookmarkCount(item, seen, {...check, ok: false})).toBeNull()
  expect(bookmarkCount(item, seen)).toBeNull()
  expect(bookmarkCount(item, null, check)).toBeNull()
  expect(bookmarkCount(item, seen, {...check, url: `${doc}#other`})).toBeNull()
  expect(bookmarkCount(comment, seen, {...check, url: comment.url})).toBeNull()
})

test('acknowledge loaded latest or last checked latest for fixed versions; failure writes nothing', () => {
  for (const url of [doc, `${doc}?v=v1&l`]) expect(bookmarkAcknowledgement({url}, seen, check)).toEqual(seen)
  const fixed = {url: `${doc}?v=v1#b`}
  const latest = {...check, url: fixed.url}
  const ack = bookmarkAcknowledgement(fixed, seen, latest)
  expect(ack).toEqual(current)
  expect(bookmarkCount(fixed, ack, latest)).toBe(0)
  expect(fixed.url).toBe(`${doc}?v=v1#b`)
  expect(bookmarkAcknowledgement(fixed, seen, check)).toBeNull()
  expect(bookmarkAcknowledgement(fixed, seen, {...latest, ok: false})).toBeNull()
  expect(bookmarkAcknowledgement(fixed, null, latest)).toBeNull()
  expect(bookmarkAcknowledgement({url: doc}, null, check)).toBeNull()
})
