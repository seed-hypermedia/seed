import {afterEach, expect, spyOn, test} from 'bun:test'
import {loadSearchGo, searchHits, searchText} from '../search-go'

const server = 'https://search.test'
const site = 'z6MkpVa5nMUR5ZaUEyV1SE48KTNbwTuHRd83RwLgMKc4nGU3'
let fetchSpy: ReturnType<typeof spyOn> | undefined
afterEach(() => {
  fetchSpy?.mockRestore()
  fetchSpy = undefined
})

const entities = [
  // A title match: the Search API cuts the title short; the last parent name is the whole title.
  {
    type: 'title',
    id: {id: `hm://${site}/mobile/design/seed-browser`},
    title: 'Seed Browser — the redesign directio',
    parentNames: ['Ion', 'Mobile', 'Design', 'Seed Browser — the redesign direction'],
  },
  {type: 'document', id: {id: `hm://${site}/ion/work`}, title: 'Work', parentNames: ['Ion', 'Ion — Seed Agent']},
  {type: 'profile', id: {id: `hm://${site}`}, title: 'Ion', parentNames: []},
  {
    type: 'comment',
    id: {id: `hm://${site}/ion/work`},
    commentId: `${site}/z6Ko`,
    title: 'Looks good',
    parentNames: ['Ion'],
  },
  // Duplicates and unusable rows are dropped.
  {type: 'document', id: {id: `hm://${site}/ion/work`}, title: 'Work', parentNames: ['Ion']},
  {type: 'document', id: {id: 'not-a-seed-id'}, title: 'Broken', parentNames: []},
  {type: 'document', id: {id: `hm://${site}/empty`}, title: '  ', parentNames: []},
]

test('only typed words are searched: links with a scheme and single letters are not', () => {
  expect(searchText('  seed browser ')).toBe('seed browser')
  expect(searchText('hyper.media')).toBe('hyper.media')
  expect(searchText('x')).toBe('')
  expect(searchText('hm://z6Mk/doc')).toBe('')
  expect(searchText('https://hyper.media/x')).toBe('')
})

test('results read as Document, Profile or Comment with their place, whole titles, no duplicates', () => {
  expect(searchHits(entities)).toEqual([
    {
      kind: 'Doc',
      url: `hm://${site}/mobile/design/seed-browser`,
      title: 'Seed Browser — the redesign direction',
      detail: 'Document · Ion › Design',
    },
    {kind: 'Doc', url: `hm://${site}/ion/work`, title: 'Work', detail: 'Document · Ion › Ion — Seed Agent'},
    {kind: 'Person', url: `hm://${site}`, title: 'Ion', detail: 'Profile'},
    {kind: 'Comment', url: `hm://${site}/ion/work`, title: 'Looks good', detail: 'Comment · Ion'},
  ])
})

test('typed words ask the Search API once and keep the query and server in the answer', async () => {
  const asked: string[] = []
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    asked.push(`${url.pathname}?${url.searchParams.get('query')}`)
    return Response.json({json: {entities, searchQuery: 'seed browser', nextPageToken: ''}})
  })
  const answer = await loadSearchGo(server, 'seed browser')
  expect(asked).toEqual(['/api/Search?seed browser'])
  expect(answer.server).toBe(server)
  expect(answer.query).toBe('seed browser')
  expect(answer.hits).toHaveLength(4)
  expect(answer.error).toBe('')
})

test('a link never reaches the network, and a failed search says so without results', async () => {
  let calls = 0
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async () => {
    calls++
    return new Response('down', {status: 503})
  })
  expect(await loadSearchGo(server, 'https://hyper.media/protocol')).toEqual({
    server,
    query: 'https://hyper.media/protocol',
    hits: [],
    error: '',
  })
  expect(calls).toBe(0)
  const failed = await loadSearchGo(server, 'seed')
  expect(calls).toBe(1)
  expect(failed.hits).toEqual([])
  expect(failed.error).toBe('The server answered 503.')
})
