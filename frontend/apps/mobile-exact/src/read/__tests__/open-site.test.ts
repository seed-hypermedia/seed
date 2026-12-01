import {expect, test} from 'bun:test'
import {openSite} from '../open-site'

const uid = 'z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB'

test('site submission trims input, defaults bare hosts to HTTPS and preserves the target', () => {
  for (const [input, url] of [
    ['  https://hyper.media  ', 'https://hyper.media/'],
    ['hyper.media', 'https://hyper.media/'],
    ['https://dev.hyper.media/guide', 'https://dev.hyper.media/guide'],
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
    `hm://${uid}/:profile`,
    'https://hyper.media\\@evil.example',
  ]) {
    const result = openSite(input)
    expect(result.url).toBe('')
    expect(result.error).not.toBe('')
  }
})
