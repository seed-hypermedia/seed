import {afterEach, expect, spyOn, test} from 'bun:test'
import {hostOf, linkOfRef, linkTarget, siteUrlParts} from '../ids'
import {loadDoc} from '../load'

const uid = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno'
const other = 'z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB'
let fetchSpy: ReturnType<typeof spyOn>
afterEach(() => fetchSpy?.mockRestore())
const json = (value: unknown) => Response.json({json: value})

test('a doc route parameter that is a whole URL is a link, decoded once when encoded', () => {
  expect(linkOfRef('hm://z6Mkabc/a/b')).toBe('hm://z6Mkabc/a/b')
  expect(linkOfRef('hm%3A%2F%2Fz6Mkabc%2Fa')).toBe('hm://z6Mkabc/a')
  expect(linkOfRef('https%3A%2F%2Fhyper.media%2Fdocs')).toBe('https://hyper.media/docs')
  expect(linkOfRef('z6Mkabc/a')).toBe('')
  expect(linkOfRef('z6Mkabc%2Fa')).toBe('')
  expect(linkOfRef('')).toBe('')
})

test('site URLs split into origin and path; gateway, API and file paths are not site pages', () => {
  expect(siteUrlParts('https://Hyper.Media/docs/intro?x=1#b')).toEqual({
    origin: 'https://hyper.media',
    path: ['docs', 'intro'],
  })
  expect(siteUrlParts('https://hyper.media/')).toEqual({origin: 'https://hyper.media', path: []})
  expect(siteUrlParts('https://hyper.media/hm/z6Mk/a')).toBeNull()
  expect(siteUrlParts('https://hyper.media/api/Resource')).toBeNull()
  expect(siteUrlParts('https://hyper.media/files/logo.png')).toBeNull()
  expect(siteUrlParts('hm://z6Mk/a')).toBeNull()
  expect(hostOf('https://dev.hyper.media/x')).toBe('dev.hyper.media')
})

test("links to the current server's site stay in the app; other hosts open outside", () => {
  expect(linkTarget('https://hyper.media/docs', 'https://hyper.media')).toBe('/d/https%3A%2F%2Fhyper.media%2Fdocs')
  expect(linkTarget('https://example.com/docs', 'https://hyper.media')).toBe('https://example.com/docs')
  expect(linkTarget('https://hyper.media/docs')).toBe('https://hyper.media/docs')
  expect(linkTarget(`hm://${uid}/a`, 'https://hyper.media')).toBe(
    `/d/${encodeURIComponent(`@read:https://hyper.media|hm://${uid}/a`)}`,
  )
  for (const scheme of ['http', 'https']) {
    const url = `${scheme}://other.example:8080/hm/${uid}/a`
    expect(linkTarget(url, 'https://hyper.media')).toBe(`/d/${encodeURIComponent(url)}`)
  }
})

test('direct addresses bypass registration; site and alias registration is scoped to the requested origin', async () => {
  const configs: string[] = []
  const ids: string[] = []
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/hm/api/config') {
      configs.push(url.origin)
      return Response.json({registeredAccountUid: url.host === 'alias.test' ? other : uid})
    }
    if (url.pathname === '/api/Resource') {
      ids.push(url.searchParams.get('id')!)
      return json({type: 'document', document: {metadata: {}, content: [], authors: []}})
    }
    return json({results: []})
  })
  for (const url of [
    `hm://${other}/a`,
    `https://gw.test/hm/${uid}/a`,
    'https://site.test/docs/intro',
    'hm://alias.test/',
  ]) {
    const page = await loadDoc('https://default.test', url)
    expect(page.error).toBe('')
    expect(page.shareUrl).toBe(url)
  }
  expect(configs).toEqual(['https://site.test', 'https://alias.test'])
  expect(ids).toEqual([`hm://${other}/a`, `hm://${uid}/a`, `hm://${uid}/docs/intro`, `hm://${other}`])
})

test('a deep-linked document page keeps the URL as its ref and shows the resolved document', async () => {
  const server = 'https://deeplink.test'
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/api/Resource') {
      expect(url.searchParams.get('id')).toBe(`hm://${uid}/notes`)
      return json({type: 'document', document: {metadata: {name: 'Notes'}, content: [], authors: []}})
    }
    return json({results: []})
  })
  const page = await loadDoc(server, `hm://${uid}/notes`)
  expect(page.ref).toBe(`hm://${uid}/notes`)
  expect([page.uid, page.path, page.title, page.error]).toEqual([uid, 'notes', 'Notes', ''])
  const bad = await loadDoc(server, 'ftp://files.example/x')
  expect(bad.error).toBe('This link is not a Hypermedia document.')
  expect(bad.uid).toBe('')
})

test('a typed site and gateway URL read from their own server, not the configured default', async () => {
  const requests: string[] = []
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    requests.push(url.origin)
    if (url.origin !== 'https://typed-site.test') throw new Error('wrong server')
    if (url.pathname === '/hm/api/config') return Response.json({registeredAccountUid: uid})
    if (url.pathname === '/api/Resource')
      return json({type: 'document', document: {metadata: {name: 'Typed site'}, content: [], authors: []}})
    return json({results: []})
  })
  for (const ref of ['https://typed-site.test/notes', `https://typed-site.test/hm/${uid}/other`]) {
    const page = await loadDoc('https://wrong-default.test', ref)
    expect(page.error).toBe('')
    expect(page.server).toBe('https://typed-site.test')
    expect(page.title).toBe('Typed site')
    expect(page.ref).toBe(ref)
  }
  expect(requests.length).toBeGreaterThan(0)
  expect(new Set(requests)).toEqual(new Set(['https://typed-site.test']))
})

test('an unreachable typed site reports failure on that server, never a default home', async () => {
  fetchSpy = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  const page = await loadDoc('https://hyper.media', 'https://unreachable-typed.test/')
  expect(page.uid).toBe('')
  expect(page.title).toBe('')
  expect(page.server).toBe('https://unreachable-typed.test')
  expect(page.error).not.toBe('')
})
