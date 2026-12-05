import {afterEach, expect, spyOn, test} from 'bun:test'
import {readBookmarkChanges} from '../sources'

const server = 'https://site.example'
const uid = 'z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB'
const home = `hm://${uid}`
function info(path: string[]) {
  return {type: 'document', id: {uid, path}, version: 'latest', activitySummary: {
    commentCount: 0, latestChangeTime: {seconds: '123', nanos: 456000000},
  }}
}
const respond = (json: unknown) => Response.json({json})
const network = () => spyOn(globalThis, 'fetch')
afterEach(() => { network().mockRestore() })

test('only checks document metadata; selectors share a latest lookup but keep their exact URL', async () => {
  const fetch = network().mockResolvedValue(respond(info(['a b'])))
  const urls = [`${home}/a%20b?v=old#block`, `${home}/a%20b/:activity`]
  const items = [...urls, 'https://other.example', `${home}/:profile`, `${home}/:tools`].map(url => ({url}))
  const rows = await readBookmarkChanges([server, [...items, {url: home, commentId: 'c'}], 0])
  expect(fetch).toHaveBeenCalledTimes(1)
  const request = new URL(String(fetch.mock.calls[0]![0]))
  expect(request.pathname).toBe('/api/DocumentInfo')
  expect(request.searchParams.get('id')).toBe(`${home}/a%20b`)
  expect(rows).toEqual(urls.map(url => ({url, version: 'latest', comments: 0, changeTime: 123456, ok: true})))
})

test('missing, malformed, wrong-key, moved and offline answers fail independently', async () => {
  const fetch = network().mockImplementation(async input => {
    const key = new URL(String(input)).searchParams.get('id')!.slice(home.length + 1)
    const value = info([key])
    switch (key) {
      case 'missing': return respond(null)
      case 'time': return respond({...value, activitySummary: {commentCount: 0, latestChangeTime: {nanos: 456000000}}})
      case 'comments': return respond({...value, activitySummary: {...value.activitySummary, commentCount: -1}})
      case 'wrong': return respond(info(['other']))
      case 'moved': return respond({...value, redirectInfo: {target: home}})
      case 'offline': throw new Error('offline')
      default: return respond(value)
    }
  })
  const refs = ['missing', 'time', 'comments', 'wrong', 'moved', 'offline', 'ok'].map(key => ({url: `${home}/${key}`}))
  const rows = await readBookmarkChanges([server, refs, 1])
  expect(fetch).toHaveBeenCalledTimes(refs.length)
  expect(rows.map(row => row.url)).toEqual(refs.map(ref => ref.url))
  expect(rows.map(row => row.ok)).toEqual([false, false, false, false, false, false, true])
})

test('superseding a batch drains at most four GETs, drops stale rows and skips superseded queued jobs', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const requested: string[] = []
  network().mockImplementation(async input => {
    const key = new URL(String(input)).searchParams.get('id')!.slice(home.length + 1)
    requested.push(key)
    await gate
    return respond(info([key]))
  })
  const refs = Array.from({length: 9}, (_, i) => ({url: `${home}/${i}`}))
  const old = readBookmarkChanges([server, refs, 1])
  await Promise.resolve()
  expect(requested).toEqual(['0', '1', '2', '3'])
  const skipped = readBookmarkChanges([server, refs, 2])
  const fresh = readBookmarkChanges([server, [{url: `${home}/new`}], 3])
  release()
  expect(await old).toEqual([])
  expect(await skipped).toEqual([])
  expect((await fresh).map(row => [row.url, row.ok])).toEqual([[`${home}/new`, true]])
  expect(requested).toEqual(['0', '1', '2', '3', 'new'])
})
