import {afterEach, describe, expect, spyOn, test} from 'bun:test'
import {citationCounts, itemOf, loadDoc} from '../load'
import {blocksToRows} from '../markdown'

let fetchSpy: ReturnType<typeof spyOn>
afterEach(() => fetchSpy?.mockRestore())
const json = (value: unknown) => Response.json({json: value})

const info = (path: string, authors: string[], extra: Record<string, unknown> = {}) => ({
  id: {id: `hm://site/${path}`, uid: 'site', path: [path]},
  path: [path],
  authors,
  metadata: {name: path},
  ...extra,
})

test('a row keeps three distinct authors, counts the rest and names them from the listing', () => {
  const item = itemOf('https://s.test', info('a', ['u1', 'u2', 'u1', 'u3', 'u4', 'u5']), {
    u1: {name: 'Ana', icon: ''},
    u2: {name: 'Ben', icon: 'https://s.test/i'},
  })
  expect(item.authors.slice(0, 2).map((a) => a.name)).toEqual(['Ana', 'Ben'])
  expect(item.authors.map((a) => a.uid)).toEqual(['u1', 'u2', 'u3'])
  expect(item.authors[1]!.avatar).toBe('https://s.test/i')
  expect(item.moreAuthors).toBe(2)
})

test('comment count: the explicit (QueryBlock) count wins, else activitySummary, else 0', () => {
  expect(itemOf('s', info('a', [], {activitySummary: {commentCount: 4}})).comments).toBe(4)
  expect(itemOf('s', info('a', [], {activitySummary: {commentCount: 4}}), {}, 7).comments).toBe(7)
  expect(itemOf('s', info('a', [])).comments).toBe(0)
})

test('a Query block records its style, column count and banner', () => {
  const node = (id: string, attributes: Record<string, unknown>) => ({
    block: {id, type: 'Query', text: '', attributes: {query: {includes: []}, ...attributes}},
    children: [],
  })
  const rows = blocksToRows(
    [node('q1', {style: 'Card', columnCount: 2, banner: true}), node('q2', {style: 'List'}), node('q3', {})] as any,
    {server: 's'},
  )
  expect(rows.map((r) => [r.title, r.columns, r.banner])).toEqual([
    ['Card', 2, true],
    ['List', 3, false],
    ['Card', 3, false],
  ])
})

test('a query block result carries accountsMetadata names and interactionSummaries counts, with no extra requests', async () => {
  const server = 'https://cards.test'
  const calls: string[] = []
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    calls.push(url.pathname)
    if (url.pathname === '/api/Resource')
      return json({
        type: 'document',
        document: {
          metadata: {name: 'Home'},
          authors: [],
          content: [{block: {id: 'q', type: 'Query', text: '', attributes: {style: 'Card', query: {includes: []}}}}],
        },
      })
    if (url.pathname === '/api/QueryBlock')
      return json({
        results: [info('p1', ['u1', 'u2'])],
        accountsMetadata: {u1: {metadata: {name: 'Ana'}}, u2: {metadata: {name: 'Ben'}}},
        interactionSummaries: {'hm://site/p1': {comments: 3}},
      })
    return json({results: []})
  })
  const page = await loadDoc(server, 'site')
  const q = page.blocks.find((b) => b.kind === 'query')!
  expect(q.items[0]!.authors.map((a) => a.name)).toEqual(['Ana', 'Ben'])
  expect(q.items[0]!.comments).toBe(3)
  expect(calls.filter((c) => c === '/api/Account')).toEqual([])
})

describe('citationCounts (inline citation counts)', () => {
  test('keeps positive whole counts per block and drops the rest', () => {
    const m = citationCounts({
      a: {citations: 12, comments: 0},
      b: {citations: 0, comments: 3},
      c: {citations: -1},
      d: {citations: 1.5},
      e: null,
    })
    expect([...m.entries()]).toEqual([['a', 12]])
  })
  test('a missing or malformed record means no counts', () => {
    expect(citationCounts(undefined).size).toBe(0)
    expect(citationCounts('x').size).toBe(0)
  })
})
