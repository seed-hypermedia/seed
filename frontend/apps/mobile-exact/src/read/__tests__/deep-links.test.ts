import {afterEach, expect, spyOn, test} from 'bun:test'
import {hostOf, linkOfRef, linkTarget, siteUrlParts} from '../ids'
import {loadDoc, resolveLink} from '../load'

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

test('Seed links use native trail ingress; ordinary HTTP(S) links use integrated web ingress', () => {
  expect(linkTarget('https://hyper.media/docs', 'https://hyper.media')).toBe('/d/https%3A%2F%2Fhyper.media%2Fdocs')
  expect(linkTarget('https://example.com/docs', 'https://hyper.media')).toBe('/web/https%3A%2F%2Fexample.com%2Fdocs')
  expect(linkTarget('https://hyper.media/docs')).toBe('/web/https%3A%2F%2Fhyper.media%2Fdocs')
  expect(linkTarget('hm://z6Mkabc/a', 'https://hyper.media')).toBe('/d/z6Mkabc%2Fa')
  for (const scheme of ['http', 'https']) {
    const url = `${scheme}://other.example:8080/hm/z6Mkabc/a`
    expect(linkTarget(url, 'https://hyper.media')).toBe(`/d/${encodeURIComponent(url)}`)
  }
})

test('deep links resolve: hm and gateway URLs directly, site pages through the site home', async () => {
  const configs: string[] = []
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/hm/api/config') {
      configs.push(url.host)
      return Response.json({registeredAccountUid: url.host === 'hyper.media' ? 'z6MkHome' : 'z6MkOther'})
    }
    throw new Error('unexpected ' + url)
  })
  expect(await resolveLink('https://hyper.media', 'hm://z6Mkabc/a?v=bafy#blk')).toBe('z6Mkabc/a')
  expect(await resolveLink('https://hyper.media', 'https://gw.example/hm/z6Mkabc/a')).toBe('z6Mkabc/a')
  expect(await resolveLink('https://hyper.media', 'https://hyper.media/docs/intro')).toBe('z6MkHome/docs/intro')
  expect(await resolveLink('https://hyper.media', 'https://dl-other.example/')).toBe('z6MkOther')
  expect(await resolveLink('https://hyper.media', 'mailto:a@b.c')).toBeNull()
  expect(configs).toEqual(['hyper.media', 'dl-other.example'])
})

test('a deep-linked document page keeps the URL as its ref and shows the resolved document', async () => {
  const server = 'https://deeplink.test'
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/api/Resource') {
      expect(url.searchParams.get('id')).toBe('hm://z6Mkabc/notes')
      return json({type: 'document', document: {metadata: {name: 'Notes'}, content: [], authors: []}})
    }
    return json({results: []})
  })
  const page = await loadDoc(server, 'hm://z6Mkabc/notes')
  expect(page.ref).toBe('hm://z6Mkabc/notes')
  expect([page.uid, page.path, page.title, page.error]).toEqual(['z6Mkabc', 'notes', 'Notes', ''])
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
    if (url.pathname === '/hm/api/config') return Response.json({registeredAccountUid: 'z6MkTyped'})
    if (url.pathname === '/api/Resource')
      return json({type: 'document', document: {metadata: {name: 'Typed site'}, content: [], authors: []}})
    return json({results: []})
  })
  for (const ref of ['https://typed-site.test/notes', 'https://typed-site.test/hm/z6MkTyped/other']) {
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

test('integrated web ingress preserves the exact address without broadening allowed schemes', () => {
  for (const url of [
    'http://other.example:8080/a%2Fb?x=1&next=%2F#part',
    'https://EXAMPLE.org/index.html?q=a+b#section',
    'https://hyper.media/api/Resource?id=hm%3A%2F%2Fexample',
    'https://hyper.media/files/report.pdf',
  ]) {
    const href = linkTarget(url, 'https://hyper.media')
    expect(href).toBe(`/web/${encodeURIComponent(url)}`)
    expect(decodeURIComponent(href.slice('/web/'.length))).toBe(url)
  }
  for (const url of [
    'javascript:alert(1)',
    'data:text/html,hello',
    'file:///etc/passwd',
    'ftp://example.org/a',
    '//example.org/a',
  ]) {
    expect(linkTarget(url, 'https://hyper.media')).toBe('')
  }
  for (const url of ['mailto:a@example.org', 'tel:+123456789', '#block', '/comments/example']) {
    expect(linkTarget(url, 'https://hyper.media')).toBe(url)
  }
})
