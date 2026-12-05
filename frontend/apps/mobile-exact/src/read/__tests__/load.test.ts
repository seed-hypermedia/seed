import {afterEach, expect, spyOn, test} from 'bun:test'
import {forgetAll, loadDoc, loadDirectory, loadAuthor, siteHomeUid} from '../load'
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
  const queried: any[] = []
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/api/Resource') {
      return json(
        url.searchParams.get('id') === 'hm://alice/old'
          ? {type: 'redirect', redirectTarget: {id: 'hm://bob/new', uid: 'bob', path: ['new']}}
          : document('Moved'),
      )
    }
    if (url.pathname === '/api/Query') queried.push(JSON.parse(url.searchParams.get('includes')!))
    return json({results: []})
  })
  const page = await loadDoc('https://redirect.test', 'alice/old')
  expect(page.ref).toBe('alice/old') // stack lookup remains keyed by the requested location
  expect([page.uid, page.path, page.shareUrl]).toEqual(['bob', 'new', 'https://redirect.test/hm/bob/new'])
  expect(queried).toEqual([[{space: 'bob', path: '/new', mode: 'Children'}]])
})

test('redirect cycles terminate with an actionable document error', async () => {
  let calls = 0
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (++calls > 5) throw new Error('test guard: unbounded redirect')
    const id = new URL(String(input)).searchParams.get('id')
    return json({type: 'redirect', redirectTarget: id === 'hm://alice/a' ? 'hm://alice/b' : 'hm://alice/a'})
  })
  const page = await loadDoc('https://redirect-cycle.test', 'alice/a')
  expect(page.error).toMatch(/redirect/i)
  expect(calls).toBeLessThanOrEqual(3)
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

// A directory title or path can suggest the wrong kind. Only the returned Resource identifies the publication.
for (const [type, kind] of [
  ['hm://hyper.media/app', 'App'],
  ['hm://hyper.media/agent', 'Agent'],
  ['hm://other.example/app', ''],
  [undefined, ''],
] as const) {
  test(`reader identifies ${type ?? 'untyped document'} from its metadata on the opened site`, async () => {
    const server = 'https://reader.example:8443'
    forgetAll('https://default.example')
    const origins = new Set<string>()
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input))
      origins.add(url.origin)
      if (url.pathname === '/api/Resource') {
        return json({type: 'document', document: {
          metadata: {name: 'Agent', type},
          content: [{block: {id: 'body', type: 'Paragraph', text: 'Publication body'}}],
          authors: ['alice'],
        }})
      }
      if (url.pathname === '/api/Account') return json({metadata: {name: 'Alice'}})
      return json({results: []})
    })
    const address = `${server}/hm/team/agent%20app`
    const page = await loadDoc('https://default.example', address)
    expect(page.error).toBe('')
    expect(page.publicationKind).toBe(kind)
    expect(page.shareUrl).toBe(address)
    expect([page.uid, page.path]).toEqual(['team', 'agent app'])
    expect(page.blocks[0]?.md).toBe('Publication body')
    expect(page.authors[0]?.href).toBe('/a/alice')
    expect([...origins]).toEqual([server])
  })
}
