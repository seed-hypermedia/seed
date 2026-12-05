import {afterEach, expect, spyOn, test} from 'bun:test'
import {loadDoc} from '../load'
import {checkPin} from '../pin'

let mock: ReturnType<typeof spyOn>
afterEach(() => mock?.mockRestore())

test('reading a direct document does not imply that the gateway has a site home', async () => {
  const site = 'https://gateway-only.test'
  const paths: string[] = []
  mock = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const {origin, pathname} = new URL(String(input))
    expect(origin).toBe(site)
    paths.push(pathname)
    if (pathname === '/hm/api/config') return Response.json({})
    const json =
      pathname === '/api/Resource'
        ? {type: 'document', document: {metadata: {name: 'Gateway doc'}, content: []}}
        : {results: []}
    return Response.json({json})
  })
  expect((await loadDoc('https://default.test', `${site}/hm/guest`)).title).toBe('Gateway doc')
  expect(paths).not.toContain('/hm/api/config')
  expect(await checkPin('https://default.test', site)).toMatchObject({url: '', error: expect.any(String)})
  expect(paths.at(-1)).toBe('/hm/api/config')
})

test('an explicit pin verifies the selected origin without caching a partial reader page', async () => {
  const site = 'https://registered-pin.test'
  let requests = 0
  mock = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    expect(url.origin).toBe(site)
    requests++
    if (url.pathname === '/hm/api/config') return Response.json({registeredAccountUid: 'pin-home'})
    if (url.pathname === '/api/Resource') {
      expect(url.searchParams.get('id')).toBe('hm://pin-home')
      return Response.json({json: {type: 'document', document: {metadata: {name: 'My pinned home'}, content: []}}})
    }
    return Response.json({json: {results: []}})
  })
  expect(await checkPin('https://default.test', `${site}/path?draft=private#part`)).toEqual({url: site, error: ''})
  const before = requests
  expect((await loadDoc('https://default.test', `${site}/`)).title).toBe('My pinned home')
  expect(before).toBe(2)
  expect(requests).toBe(before + 3)
})

for (const size of [1, 40]) {
  test(`Pin makes two requests regardless of rich home size (${size})`, async () => {
    const site = `https://rich-pin-${size}.test`
    const calls: string[] = []
    const node = (id: string, type: string, extra: any = {}) => ({
      block: {id, type, text: '', annotations: [], attributes: {}, ...extra},
      children: [],
    })
    const content = Array.from({length: size}, (_, i) => [
      node(`mention-${i}`, 'Paragraph', {
        text: '@',
        annotations: [{type: 'Embed', link: `hm://person-${i}`, starts: [0], ends: [1]}],
      }),
      node(`doc-mention-${i}`, 'Paragraph', {
        text: '@',
        annotations: [{type: 'Embed', link: `hm://home/mentioned-${i}`, starts: [0], ends: [1]}],
      }),
      node(`embed-${i}`, 'Embed', {link: `hm://home/embedded-${i}`, attributes: {view: 'Card'}}),
      node(`query-${i}`, 'Query', {attributes: {query: {includes: [{space: 'other', path: '', mode: 'Children'}]}}}),
    ]).flat()
    mock = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input))
      expect(url.origin).toBe(site)
      calls.push(url.pathname)
      if (url.pathname === '/hm/api/config') return Response.json({registeredAccountUid: 'home'})
      if (url.pathname === '/api/Resource')
        return Response.json({
          json: {
            type: 'document',
            document: {
              metadata: {name: 'Rich home'},
              content: url.searchParams.get('id') === 'hm://home' ? content : [],
              authors: ['author'],
            },
          },
        })
      if (url.pathname === '/api/Account') return Response.json({json: {metadata: {name: 'Person'}}})
      return Response.json({json: {results: [], metadata: {name: 'Mention'}}})
    })
    expect(await checkPin('https://default.test', site)).toEqual({url: site, error: ''})
    expect(calls).toEqual(['/hm/api/config', '/api/Resource'])
    calls.length = 0
    const page = await loadDoc('https://default.test', `${site}/`)
    expect(page.error).toBe('')
    expect(page.blocks.length).toBe(4 * size)
    expect(page.authors[0]?.name).toBe('Person')
    for (const endpoint of ['config', 'Resource', 'Account', 'ResourceMetadata', 'QueryBlock', 'Query'])
      expect(calls.some((path) => path.endsWith('/' + endpoint))).toBe(true)
  })
}

for (const failure of [
  'missing',
  'http',
  'network',
  'unreadable',
  'empty-document',
  'malformed-content',
  'redirect-missing',
]) {
  test(`registered but ${failure} home cannot be pinned and can be retried`, async () => {
    const site = `https://pin-${failure}.test`
    let broken = true
    const ids: string[] = []
    mock = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input))
      expect(url.origin).toBe(site)
      if (url.pathname === '/hm/api/config')
        return Response.json({registeredAccountUid: broken ? 'old-home' : 'new-home'})
      if (url.pathname !== '/api/Resource') throw new Error('Unexpected hydration')
      const id = url.searchParams.get('id')!
      ids.push(id)
      if (!broken) return Response.json({json: {type: 'document', document: {content: []}}})
      if (failure === 'http') return new Response('Unavailable', {status: 503})
      if (failure === 'network') throw new Error('Offline')
      if (failure === 'unreadable') return new Response('not JSON')
      if (failure === 'malformed-content') return Response.json({json: {type: 'document', document: {content: {}}}})
      if (failure === 'empty-document') return Response.json({json: {type: 'document'}})
      if (failure === 'redirect-missing' && id === 'hm://old-home')
        return Response.json({json: {type: 'redirect', redirectTarget: 'hm://missing-home'}})
      return Response.json({json: {type: 'not-found'}})
    })
    expect((await checkPin('', site)).url).toBe('')
    broken = false
    expect(await checkPin('', site)).toEqual({url: site, error: ''})
    expect(ids.at(-1)).toBe('hm://new-home')
  })
}

test('Pin never trusts cached registration or a previously rendered home', async () => {
  const site = 'https://pin-fresh.test'
  let registered = true
  let readable = true
  mock = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/hm/api/config') return Response.json(registered ? {registeredAccountUid: 'home'} : {})
    if (url.pathname === '/api/Resource')
      return Response.json({json: readable ? {type: 'document', document: {content: []}} : {type: 'not-found'}})
    return Response.json({json: {results: []}})
  })
  expect((await loadDoc('', `${site}/`)).error).toBe('')
  expect((await checkPin('', site)).url).toBe(site)
  readable = false
  expect((await checkPin('', site)).url).toBe('')
  readable = true
  registered = false
  expect((await checkPin('', site)).url).toBe('')
})

for (const mode of ['valid', 'loop', 'long']) {
  test(`Pin shares the reader's bounded ${mode} redirect resolution`, async () => {
    const site = `https://pin-redirect-${mode}.test`
    const ids: string[] = []
    mock = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/hm/api/config') return Response.json({registeredAccountUid: 'home'})
      if (url.pathname !== '/api/Resource') throw new Error('Unexpected hydration')
      const id = url.searchParams.get('id')!
      ids.push(id)
      return Response.json({
        json:
          mode === 'valid' && ids.length === 2
            ? {type: 'document', document: {content: [], authors: ['not-hydrated']}}
            : {type: 'redirect', redirectTarget: mode === 'loop' ? 'hm://home' : `hm://target-${ids.length}`},
      })
    })
    expect((await checkPin('', site)).url).toBe(mode === 'valid' ? site : '')
    expect(ids.length).toBe(mode === 'valid' ? 2 : mode === 'loop' ? 1 : 10)
  })
}
