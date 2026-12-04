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
