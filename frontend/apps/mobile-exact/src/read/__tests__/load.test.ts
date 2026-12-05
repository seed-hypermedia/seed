import {afterEach, expect, spyOn, test} from 'bun:test'
import {forgetAll, loadDoc, loadDirectory, loadAuthor, readHistory, siteHomeUid} from '../load'
import {sources} from '../sources'

let fetchSpy: ReturnType<typeof spyOn>
afterEach(() => fetchSpy?.mockRestore())
const json = (value: unknown) => Response.json({json: value})
const document = (name: string) => ({type: 'document', document: {metadata: {name}, content: [], authors: []}})
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return {promise, resolve}
}

test('refresh starts a new document request and late old responses cannot replace it', async () => {
  const server = 'https://read-refresh.test'
  const old = deferred<Response>()
  let reads = 0
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/api/Resource') return ++reads === 1 ? old.promise : json(document('New'))
    return json({results: []})
  })
  const before = loadDoc(server, 'alice/page')
  forgetAll(server)
  const after = loadDoc(server, 'alice/page')
  // Release the old request even on failure; no wall-clock sleeps or stranded fetches.
  const independent = reads === 2
  old.resolve(json(document('Old')))
  expect(independent).toBe(true)
  expect((await after).title).toBe('New')
  await before
  expect((await loadDoc(server, 'alice/page')).title).toBe('New')
})

test('refresh prevents late site config and directory responses from repopulating caches', async () => {
  const server = 'https://read-meta-refresh.test'
  const oldConfig = deferred<Response>()
  const oldDirectory = deferred<Response>()
  let configs = 0,
    queries = 0
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/hm/api/config')
      return ++configs === 1 ? oldConfig.promise : Response.json({registeredAccountUid: 'new'})
    if (url.pathname === '/api/Query') return ++queries === 1 ? oldDirectory.promise : json({results: []})
    return json({type: 'account', metadata: {name: 'Current'}})
  })
  const configBefore = siteHomeUid(server)
  const directoryBefore = loadDirectory(server, 'alice')
  forgetAll(server)
  await siteHomeUid(server)
  await loadDirectory(server, 'alice')
  oldConfig.resolve(Response.json({registeredAccountUid: 'old'}))
  oldDirectory.resolve(json({results: [{path: ['obsolete'], metadata: {name: 'Obsolete'}}]}))
  await Promise.all([configBefore, directoryBefore])
  expect(await siteHomeUid(server)).toBe('new')
  expect((await loadDirectory(server, 'alice')).items.map((i) => i.title)).not.toContain('Obsolete')
})

test('refresh epochs are tracked independently for each server', async () => {
  let name = 'Old'
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
    new URL(String(input)).pathname === '/api/Resource' ? json(document(name)) : json({results: []}),
  )
  const read = sources.readDocs as any
  await read(['https://epoch-a.test', ['alice'], 0])
  await read(['https://epoch-b.test', ['alice'], 0])
  name = 'New'
  await read(['https://epoch-a.test', ['alice'], 1])
  expect((await read(['https://epoch-b.test', ['alice'], 1]))[0].title).toBe('New')
})

test('redirected documents use the destination for children, discussion and sharing', async () => {
  const alice = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno'
  const bob = 'z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB'
  const queried: any[] = []
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/api/Resource') {
      return json(
        url.searchParams.get('id') === `hm://${alice}/old`
          ? {type: 'redirect', redirectTarget: {id: `hm://${bob}/new`, uid: bob, path: ['new']}}
          : document('Moved'),
      )
    }
    if (url.pathname === '/api/Query') queried.push(JSON.parse(url.searchParams.get('includes')!))
    return json({results: []})
  })
  const page = await loadDoc('https://redirect.test', `${alice}/old`)
  expect(page.ref).toBe(`${alice}/old`) // stack lookup remains keyed by the requested location
  expect([page.uid, page.path, page.shareUrl]).toEqual([bob, 'new', `https://redirect.test/hm/${bob}/new`])
  expect(queried).toEqual([[{space: bob, path: '/new', mode: 'Children'}]])
})

test('redirect cycles terminate with an actionable document error', async () => {
  const alice = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno'
  let calls = 0
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (++calls > 5) throw new Error('test guard: unbounded redirect')
    const id = new URL(String(input)).searchParams.get('id')
    return json({type: 'redirect', redirectTarget: id === `hm://${alice}/a` ? `hm://${alice}/b` : `hm://${alice}/a`})
  })
  const page = await loadDoc('https://redirect-cycle.test', `${alice}/a`)
  expect(page.error).toMatch(/redirect/i)
  expect(calls).toBe(2)
})

test('a failed child listing is a retryable error rather than a cached empty document', async () => {
  let fail = true
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (new URL(String(input)).pathname === '/api/Resource') return json(document('Page'))
    return fail ? new Response('', {status: 503}) : json({results: []})
  })
  expect((await loadDoc('https://children-failure.test', 'alice')).error).toMatch(/503/)
  fail = false
  expect((await loadDoc('https://children-failure.test', 'alice')).error).toBe('')
})

test('a failed author listing can recover on retry without a forced epoch change', async () => {
  let fail = true
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (new URL(String(input)).pathname === '/api/Account') return json({type: 'account', metadata: {name: 'Alice'}})
    return fail ? new Response('', {status: 503}) : json({results: []})
  })
  expect((await loadAuthor('https://author-failure.test', 'alice')).error).toMatch(/503/)
  fail = false
  expect((await loadAuthor('https://author-failure.test', 'alice')).error).toBe('')
})

const visit = (id: string, name: string, ref = '', uid = '', tab = 'read') => ({tab, id, name, ref, uid})

test('mounted history never fetches, and retains each site’s own last answer until Retry settles', async () => {
  const a = 'https://recovery-a.test',
    b = 'https://recovery-b.test'
  const ref = 'alice/missing',
    covered = visit('1', 'doc', ref),
    top = visit('2', 'doc', 'alice/new')
  const held = deferred<Response>()
  let retry = false,
    requests = 0
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    requests++
    const url = new URL(String(input))
    if (url.pathname !== '/api/Resource') return json({results: []})
    if (retry) return held.promise
    return new Response(null, {status: url.origin === a ? 410 : 409})
  })
  const first = await loadDoc(a, ref)
  expect(first.error).toContain('410')
  expect(readHistory(a, [covered, top]).docs).toEqual([first])
  expect(readHistory(b, [covered, top]).docs).toEqual([])
  const second = await loadDoc(b, ref)
  expect(second.error).toContain('409')
  retry = true
  const pending = loadDoc(b, ref)
  expect(readHistory(a, [covered]).docs).toEqual([first])
  expect(readHistory(b, [covered]).docs).toEqual([second])
  expect(requests).toBe(3)
  held.resolve(json(document('Recovered')))
  expect((await pending).title).toBe('Recovered')
  expect(readHistory(b, [covered, top]).docs.map((p) => p.title)).toEqual(['Recovered'])
  // Refresh invalidates the load cache, but the settled page survives while mounted, not beyond pop.
  forgetAll(b)
  expect(readHistory(b, [covered]).docs[0]?.title).toBe('Recovered')
  readHistory(b, [])
  expect(readHistory(b, [covered]).docs).toEqual([])
})

test('Directory inherits its explicit document origin before any load; tabs and activity links reset context', async () => {
  const gateway = 'https://directory-origin.test',
    b = 'https://configured-b.test'
  const uid = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno'
  const visits = [
    visit('1', 'doc', `${gateway}/hm/${uid}/page`),
    visit('2', 'directory', '', uid),
    visit('3', 'activity-thread'),
    visit('4', 'author', '', uid),
    visit('5', 'doc', `hm://${uid}/page`, '', 'agents'),
  ]
  const calls: string[] = []
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    calls.push(url.origin + url.pathname)
    return json(url.pathname === '/api/Account' ? {metadata: {name: 'Gateway'}} : {results: []})
  })
  const history = readHistory(b, visits)
  expect(history.sites.map((s) => s.origin)).toEqual([gateway, gateway, b, b, b])
  expect(calls).toEqual([])
  const dir = await loadDirectory(history.sites[1]!.origin, uid)
  expect(dir.title).toBe('Gateway')
  expect(calls.sort()).toEqual([gateway + '/api/Account', gateway + '/api/Query'])
  expect(readHistory('https://third.test', visits).directories).toEqual([dir])
  expect(calls).toHaveLength(2)
})

test('a covered error remains mounted beyond the recent-error limit, without satisfying a new load', async () => {
  const server = 'https://deep-stack.test'
  let reads = 0
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async () => {
    reads++
    return json({type: 'not-found'})
  })
  const keep = visit('1', 'doc', 'alice/held')
  readHistory(server, [keep])
  const page = await loadDoc(server, keep.ref)
  for (let i = 0; i < 35; i++) await loadDoc(server, `alice/${i}`)
  expect(readHistory(server, [keep]).docs).toEqual([page])
  expect(reads).toBe(36)
  readHistory(server, [])
  expect(readHistory(server, [keep]).docs).toEqual([])
  await loadDoc(server, keep.ref)
  expect(reads).toBe(37)
})
