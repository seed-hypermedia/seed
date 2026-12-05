import {afterEach, expect, spyOn, test} from 'bun:test'
import {loadPageDetails, orderChanges} from '../page-details'

const uid = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno'
const other = 'z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB'
const server = 'https://details.test'
let fetchSpy: ReturnType<typeof spyOn>
afterEach(() => fetchSpy?.mockRestore())

// Newest first, as ListChanges answers; `c` and `d` are concurrent heads on top of `b`.
const changes = [
  {id: 'd', author: other, deps: ['b'], createTime: '2026-12-04T10:00:00Z'},
  {id: 'c', author: uid, deps: ['b'], createTime: '2026-12-03T10:00:00Z'},
  {id: 'b', author: uid, deps: ['a'], createTime: '2026-12-02T10:00:00Z'},
  {id: 'a', author: uid, deps: [], createTime: '2026-12-01T10:00:00Z'},
]

function transport(opts: {summaryFails?: boolean} = {}) {
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/api/ListChanges') return Response.json({json: {changes, latestVersion: 'c.d'}})
    if (url.pathname === '/api/InteractionSummary') {
      if (opts.summaryFails) return new Response('down', {status: 500})
      expect(JSON.parse(url.searchParams.get('id')!)).toMatchObject({uid, path: ['notes']})
      return Response.json({json: {citations: 7, comments: 2, changes: 4, children: 0, authorUids: [], blocks: {}}})
    }
    if (url.pathname === '/api/Account') {
      const id = url.searchParams.get('id')
      return Response.json({json: {metadata: {name: id === uid ? 'Ada' : 'Grace'}}})
    }
    return new Response('not found', {status: 404})
  })
}

test('versions are numbered from the first change by their dependencies, then time', () => {
  expect(orderChanges(changes).map((c) => c.id)).toEqual(['a', 'b', 'c', 'd'])
})

test('a pinned version gets its own number and signer; the history strip is newest first', async () => {
  transport()
  const d = await loadPageDetails(server, `${uid}/notes`, 'b')
  expect(d).toMatchObject({number: 2, versions: 4, signer: 'Ada', signerUid: uid, citations: 7, comments: 2, error: ''})
  expect(d.history.map((h) => [h.n, h.id, h.signer])).toEqual([
    [4, 'd', 'Grace'],
    [3, 'c', 'Ada'],
    [2, 'b', 'Ada'],
    [1, 'a', 'Ada'],
  ])
  expect(d.pinUrl).toBe(`${server}/hm/${uid}/notes?v=b`)
  expect(d.pageUrl).toBe(`${server}/hm/${uid}/notes`)
})

test('a compound version counts its newest head', async () => {
  transport()
  const d = await loadPageDetails(server, `${uid}/notes`, 'c.d')
  expect(d.number).toBe(4)
  expect(d.signer).toBe('Grace')
})

test('a failed summary shows no invented counts and says so', async () => {
  transport({summaryFails: true})
  const d = await loadPageDetails(server, `${uid}/notes`, 'b')
  expect(d.citations).toBe(-1)
  expect(d.comments).toBe(-1)
  expect(d.number).toBe(2)
  expect(d.error).toBe('Some details of this page could not be loaded.')
})
