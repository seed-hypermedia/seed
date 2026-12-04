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

test('an explicit pin verifies the home on the selected origin and reuses it on open', async () => {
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
  expect(requests).toBe(before)
})
