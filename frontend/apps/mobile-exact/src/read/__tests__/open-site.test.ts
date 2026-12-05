import {expect, test} from 'bun:test'
import {docHref, linkOfRef} from '../ids'
import {parseSeedAddress, planSeedRead} from '../address'
import {openSite} from '../open-site'

const uid = 'z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB'

test('site submission trims input, marks bare hosts and preserves the exact target', () => {
  for (const [input, url] of [
    ['  https://hyper.media  ', 'https://hyper.media'],
    ['hyper.media', '@site:hyper.media'],
    ['https://dev.hyper.media/guide', 'https://dev.hyper.media/guide'],
    ['hm://dev.hyper.media/guide', 'hm://dev.hyper.media/guide'],
    [`hm://${uid}/:profile`, `hm://${uid}/:profile`],
    [`hm://${uid}/:attributes`, `hm://${uid}/:attributes`],
    [`hm://${uid}/protocol/documents`, `hm://${uid}/protocol/documents`],
    [`https://hyper.media/hm/${uid}/protocol`, `https://hyper.media/hm/${uid}/protocol`],
  ])
    expect(openSite(input!)).toEqual({url, error: ''})
})

test('invalid addresses, credentials, files and non-document routes stay in the form', () => {
  for (const input of [
    '',
    'not a url',
    'hello',
    'ftp://example.com',
    'javascript:alert(1)',
    'https://name:password@hyper.media',
    'https://hyper.media/hello%zz',
    'https://hyper.media/api/Resource',
    'https://hyper.media/logo.png',
    'https://hyper.media/hm/',
    'hm://not-an-account',
    'https://hyper.media\\@evil.example',
  ]) {
    const result = openSite(input)
    expect(result.url).toBe('')
    expect(result.error).not.toBe('')
  }
})

test('Browse accepts ordinary web targets without resolving them as Seed documents', () => {
  for (const [input, url] of [
    ['https://example.org/index.html', 'https://example.org/index.html'],
    ['  Example.org:8443/a+b/@me?q=user@example.org#top  ', 'https://example.org:8443/a+b/@me?q=user@example.org#top'],
    ['HTTP://[::1]:4790/api/config', 'http://[::1]:4790/api/config'],
    ['localhost:4790/a%20b', 'https://localhost:4790/a%20b'],
    ['HTTPS://EXAMPLE.ORG:443/assets/logo.png', 'https://example.org/assets/logo.png'],
  ]) {
    expect(openSite(input!, true)).toEqual({url, error: ''})
  }
  expect(openSite('https://example.org/index.html').url).toBe('')
})

test('Browse rejects credentials and empty userinfo, malformed authorities and non-web schemes', () => {
  for (const input of [
    '', '/index.html', '//example.org', 'https://', 'https://example.org:65536/',
    'https://name@example.org', 'https://:pass@example.org', 'https://@example.org', 'https://:@example.org',
    'user%40name:pass@example.org', 'https://name%40mail@example.org/', 'https://example.org\\@other.org',
    'https://exa\nmple.org', 'https:///example.org', 'javascript:80', 'javascript:alert(1)',
    'data:text/html,hello', 'file:///index.html', 'ftp://example.org',
  ]) {
    expect(openSite(input, true)).toEqual({url: '', error: 'Enter an HTTP or HTTPS web address without credentials.'})
  }
})

test('Browse directs hm links to native Open without changing the native target', () => {
  const url = `hm://${uid}/glossary`
  expect(openSite(url, true)).toEqual({url: '', error: 'Use Open for an hm:// document link.'})
  expect(openSite(url)).toEqual({url, error: ''})
})

test('bare-host transport is disjoint from refs and resolves without changing requested spelling', () => {
  for (const raw of ['hyper.media', 'DEV.hyper.media:443/caf%C3%A9?tag=a%2fb#block+']) {
    const submission = openSite(raw)
    expect(submission).toEqual({url: `@site:${raw}`, error: ''})
    const route = decodeURIComponent(docHref(submission.url).slice(3))
    expect(linkOfRef(route)).toBe(raw)
    expect(linkOfRef(encodeURIComponent(route))).toBe(raw)
    const parsed = parseSeedAddress(linkOfRef(route))
    expect(parsed.kind).toBe('web')
    if (parsed.kind !== 'web') throw new Error('expected web')
    const plan = planSeedRead(parsed, {origin: parsed.origin, uid})
    expect(plan.kind).toBe('read')
    expect(plan.requested).toBe(raw)
  }
  expect(linkOfRef(`${uid}/hyper.media`)).toBe('')
  expect(linkOfRef(`${uid}%2Fhyper.media`)).toBe('')
})

test('submission preserves spelling instead of serializing a URL object', () => {
  for (const raw of [
    'HTTPS://DEV.hyper.media:443',
    'https://dev.hyper.media/a/../b',
    'https://dev.hyper.media/caf%C3%A9?tag=%2f&tag=%2F#block',
  ])
    expect(openSite(raw)).toEqual({url: raw, error: ''})
})
