import {describe, expect, test} from 'bun:test'
import {checkImport, normalizeWords, parseServerUrl, readAccount} from '../logic'

const PARROT = 'parrot midnight lion defense ski senior trouble slice chase spot history awkward'

describe('checkImport', () => {
  test('empty', () => expect(checkImport('  ')).toEqual({kind: '', valid: false, message: '', count: 0}))
  test('valid phrase, messy input', () => {
    expect(normalizeWords('Parrot, MIDNIGHT\nlion1')).toEqual(['parrot', 'midnight', 'lion'])
    expect(checkImport(PARROT.toUpperCase().replaceAll(' ', ', ')).valid).toBe(true)
  })
  test('bad words', () => {
    const r = checkImport('parrot xyzzy lion foo')
    expect(r.valid).toBe(false)
    expect(r.message).toBe('Words at positions 2, 4 are not valid recovery words.')
  })
  test('partial', () => expect(checkImport('parrot midnight').message).toBe('2 of 12 words.'))
  test('checksum', () => expect(checkImport(PARROT.replace('awkward', 'abandon')).message).toMatch(/checksum/))
  test('key file', () => expect(checkImport('{"keyB64":"x"}').kind).toBe('seedkey'))
})

describe('parseServerUrl', () => {
  test('adds https and keeps the origin', () => {
    expect(parseServerUrl(' dev.hyper.media/some/path ')).toEqual({
      ok: true,
      url: 'https://dev.hyper.media',
      name: 'dev.hyper.media',
    })
    expect(parseServerUrl('http://localhost:3000/')).toEqual({
      ok: true,
      url: 'http://localhost:3000',
      name: 'localhost',
    })
  })
  test('invalid', () => {
    expect(parseServerUrl('')).toEqual({ok: false, error: 'Enter a server address.'})
    expect(parseServerUrl('ftp://x')).toEqual({ok: false, error: 'Invalid URL. Enter a valid server address.'})
    expect(parseServerUrl('https://')).toEqual({ok: false, error: 'Invalid URL. Enter a valid server address.'})
  })
  test('credentials and nonhierarchical schemes cannot silently select another host', () => {
    expect(parseServerUrl('https://hyper.media@other.example')).toMatchObject({ok: false})
    expect(parseServerUrl('mailto:person@example.com')).toMatchObject({ok: false})
    expect(parseServerUrl('https://name:secret@example.com')).toMatchObject({ok: false})
  })
})

describe('readAccount', () => {
  test('superjson envelope with ipfs icon', () => {
    expect(
      readAccount('https://hyper.media', {
        json: {type: 'account', id: 'z', metadata: {name: ' Ana ', icon: 'ipfs://bafy'}},
      }),
    ).toEqual({name: 'Ana', icon: 'https://hyper.media/hm/api/image/bafy?size=S'})
  })
  test('not found', () =>
    expect(readAccount('https://x', {json: {type: 'account-not-found', uid: 'z'}})).toEqual({name: '', icon: ''}))
})
