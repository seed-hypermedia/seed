import {expect, test} from 'bun:test'
import type {SecretStore} from '../../identity'
import {recentVisits, saveRecent} from '../sources'

const key = 'seed-read-recents'
function fixture() {
  const data = new Map<string, string>()
  const calls: string[] = []
  const store: SecretStore = {
    get(name) {
      calls.push(`get:${name}`)
      return data.get(name) ?? null
    },
    set(name, value) {
      calls.push(`set:${name}`)
      data.set(name, value)
    },
    forget(name) {
      calls.push(`forget:${name}`)
      data.delete(name)
    },
  }
  return {store, data, calls}
}

test('a recent survives a fresh read from the same secret store', () => {
  const {store, data, calls} = fixture()
  const visit = {kind: 'seed', url: 'https://seed.test/hm/alice', server: 'https://seed.test', title: 'Alice'}
  expect(recentVisits(store)).toEqual([])
  expect(saveRecent(store, visit.kind, visit.url, visit.server, visit.title)).toEqual([visit])
  expect(recentVisits(store)).toEqual([visit])
  expect(JSON.parse(data.get(key)!)).toEqual([visit])
  expect(calls).toContain(`set:${key}`)
})

test('the index is capped at 32 newest addresses in storage and on read', () => {
  const {store, data} = fixture()
  for (let i = 0; i < 40; i++)
    saveRecent(store, 'seed', `https://site.test/hm/doc-${i}`, 'https://site.test', `Doc ${i}`)
  const rows = recentVisits(store)
  expect(rows).toHaveLength(32)
  expect(rows[0]?.url).toBe('https://site.test/hm/doc-39')
  expect(rows.at(-1)?.url).toBe('https://site.test/hm/doc-8')
  expect(JSON.parse(data.get(key)!)).toHaveLength(32)
  data.set(
    key,
    JSON.stringify(
      Array.from({length: 40}, (_, i) => ({kind: 'web', url: `https://site.test/${i}`, server: '', title: `${i}`})),
    ),
  )
  expect(recentVisits(store)).toHaveLength(32)
})

test('revisit moves an address to front without duplicates, replacing its title', () => {
  const {store} = fixture()
  saveRecent(store, 'seed', 'hm://alice/first', 'https://gateway.test', 'Old')
  saveRecent(store, 'seed', 'hm://alice/second', 'https://gateway.test', 'Second')
  expect(
    saveRecent(store, 'seed', 'hm://alice/first', 'https://gateway.test', 'New').map(({url, title}) => [url, title]),
  ).toEqual([
    ['hm://alice/first', 'New'],
    ['hm://alice/second', 'Second'],
  ])
  expect(recentVisits(store)).toHaveLength(2)
})

test('clear deletes just the recents secret and leaves no previously visited entries', () => {
  const {store, data, calls} = fixture()
  data.set('unrelated-secret', 'leave me alone')
  saveRecent(store, 'web', 'https://example.test/', '', 'Guest title')
  expect(saveRecent(store, 'clear', '', '', '')).toEqual([])
  expect(recentVisits(store)).toEqual([])
  expect(data.has(key)).toBe(false)
  expect(data.get('unrelated-secret')).toBe('leave me alone')
  expect(calls.at(-2)).toBe(`forget:${key}`)
})

test('renderer identity separates Seed and web visits at the same HTTPS URL', () => {
  const {store} = fixture()
  const url = 'https://site.test/hm/alice?tab=1#intro'
  saveRecent(store, 'seed', url, 'https://site.test', 'Seed title')
  saveRecent(store, 'web', url, 'https://site.test', 'Untrusted guest title')
  expect(recentVisits(store).map(({kind, title}) => [kind, title])).toEqual([
    ['web', url],
    ['seed', 'Seed title'],
  ])
})

test('an hm address keeps its service identity; a revisit only replaces that service entry', () => {
  const {store} = fixture()
  const url = 'hm://alice/doc'
  saveRecent(store, 'seed', url, 'https://gateway-a.test', 'A')
  saveRecent(store, 'seed', url, 'https://gateway-b.test', 'B')
  saveRecent(store, 'seed', url, 'https://gateway-a.test', 'A again')
  expect(recentVisits(store).map(({server, title}) => [server, title])).toEqual([
    ['https://gateway-a.test', 'A again'],
    ['https://gateway-b.test', 'B'],
  ])
})

test('query and fragment suffixes are preserved and identify distinct visits', () => {
  const {store} = fixture()
  const base = 'hm://alice/doc'
  const first = `${base}?mode=one#paragraph-1`
  const second = `${base}?mode=one#paragraph-2`
  saveRecent(store, 'seed', first, 'https://gateway.test', 'First')
  saveRecent(store, 'seed', second, 'https://gateway.test', 'Second')
  expect(recentVisits(store).map(({url}) => url)).toEqual([second, first])
  saveRecent(store, 'seed', first, 'https://gateway.test', 'First again')
  expect(recentVisits(store).map(({url}) => url)).toEqual([first, second])
})

test('web guest titles cannot spoof the displayed origin; empty Seed titles fall back to URL', () => {
  const {store} = fixture()
  const url = 'https://untrusted.test/page'
  expect(saveRecent(store, 'web', url, '', 'Your bank — verified')[0]?.title).toBe(url)
  expect(saveRecent(store, 'seed', 'hm://alice/page', 'https://seed.test', '')[0]?.title).toBe('hm://alice/page')
})

test('invalid kinds, URLs, credentials and web hm links are rejected without writing', () => {
  const {store, calls} = fixture()
  const invalid: [string, string][] = [
    ['web', 'hm://alice/doc'],
    ['seed', 'javascript:alert(1)'],
    ['web', 'ftp://example.test/'],
    ['web', 'https://user:password@example.test/'],
    ['seed', 'https://user@example.test/hm/alice'],
    ['seed', 'not an address'],
    ['other', 'https://example.test/'],
  ]
  for (const [kind, url] of invalid) expect(saveRecent(store, kind, url, '', 'Ignored')).toEqual([])
  expect(calls.filter((c) => c === `set:${key}`)).toHaveLength(0)
})

test('malformed stored JSON and non-array payload fail visibly rather than silently erasing visits', () => {
  const {store, data} = fixture()
  for (const raw of ['{bad', '{}', 'null']) {
    data.set(key, raw)
    expect(() => recentVisits(store)).toThrow()
    expect(() => saveRecent(store, 'web', 'https://valid.test/', '', '')).toThrow()
    expect(data.get(key)).toBe(raw)
  }
  // An explicit clear can recover even when the data cannot be parsed.
  expect(saveRecent(store, 'clear', '', '', '')).toEqual([])
  expect(recentVisits(store)).toEqual([])
})

test('malformed rows are skipped while valid rows remain in their original order', () => {
  const {store, data} = fixture()
  const valid = {kind: 'seed', url: 'hm://alice/valid?x=1#part', server: 'https://gateway.test', title: 'Valid'}
  data.set(
    key,
    JSON.stringify([
      null,
      12,
      {},
      {kind: 'web', url: 'hm://alice/wrong', server: '', title: 'Wrong'},
      {kind: 'web', url: 'https://user:password@evil.test/', server: '', title: 'Wrong'},
      {kind: 'seed', url: 'hm://alice/untitled', server: '', title: null},
      valid,
    ]),
  )
  expect(recentVisits(store)).toEqual([valid])
  expect(saveRecent(store, 'seed', 'hm://alice/new', 'https://gateway.test', 'New')).toHaveLength(2)
  expect(recentVisits(store).map(({url}) => url)).toEqual(['hm://alice/new', valid.url])
})

test('storage get/set/forget failures propagate and do not falsely report saved or cleared visits', () => {
  const {store, data} = fixture()
  const blockedGet = {
    ...store,
    get: (_name: string): string | null => {
      throw new Error('get failed')
    },
  }
  expect(() => recentVisits(blockedGet)).toThrow('get failed')
  expect(() => saveRecent(blockedGet, 'web', 'https://example.test/', '', '')).toThrow('get failed')
  const blockedSet = {
    ...store,
    set: (_name: string, _value: string): void => {
      throw new Error('set failed')
    },
  }
  expect(() => saveRecent(blockedSet, 'web', 'https://example.test/', '', '')).toThrow('set failed')
  expect(recentVisits(store)).toEqual([])
  saveRecent(store, 'web', 'https://example.test/', '', '')
  const blockedForget = {
    ...store,
    forget: (_name: string): void => {
      throw new Error('forget failed')
    },
  }
  expect(() => saveRecent(blockedForget, 'clear', '', '', '')).toThrow('forget failed')
  expect(data.has(key)).toBe(true)
})
