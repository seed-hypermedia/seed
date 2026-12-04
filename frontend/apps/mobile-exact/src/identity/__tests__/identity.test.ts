import {describe, expect, test} from 'bun:test'
import {keyPairFromMnemonic, keyPairFromPrivateKey, validateMnemonic, generateMnemonic} from '../crypto-impl'
import {
  buildSeedKeyExport,
  exportSeedKey,
  listKeys,
  loadKeys,
  nameError,
  parseSeedKey,
  removeKey,
  renameKey,
  saveKey,
  signerFor,
  shortId,
  SECRET,
  ENCRYPTED_SEEDKEY_ERROR,
} from '../index'
import {ed25519} from '@noble/curves/ed25519.js'

const memStore = () => {
  const m = new Map<string, string>()
  return {
    get: (k: string) => m.get(k) ?? null,
    set: (k: string, v: string) => void m.set(k, v),
    forget: (k: string) => void m.delete(k),
    m,
  }
}
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const PARROT = 'parrot midnight lion defense ski senior trouble slice chase spot history awkward'
const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

describe('derivation (INVENTORY §4.1 vectors)', () => {
  test('Go parity vector', () => {
    const kp = keyPairFromMnemonic(PARROT)
    expect(kp.accountId).toBe('z6Mkm3c7LJn7vJ7XZQZHKNufnG6v9mCsVwLoG6v8ngY7aXq8')
    expect(hex(kp.privateKey)).toBe('bda70c530c7ff81e714e5ba5ea927f59107aa60f43bf3ecbc3f782a9aa749b30')
  })
  test('abandon…about', () => {
    const kp = keyPairFromMnemonic(ABANDON)
    expect(hex(kp.privateKey)).toBe('6c76e170ee1665be4688f3f67889e1a22560e0ef706e91748018767d1adde6ff')
    expect(kp.accountId).toBe('z6MkqqiSjqcT9NasDUXiymyB8kpgz6h3CNQaghGAoXsaYJ2f')
    expect(keyPairFromMnemonic(ABANDON, 'password123').accountId).not.toBe(kp.accountId)
  })
  test('seed vectors', () => {
    expect(keyPairFromPrivateKey(new Uint8Array(32).fill(7)).accountId).toBe(
      'z6MkvDqGT54cXesYGvABpF1UapVNwjCqRcafi4Px6Thv5T3Z',
    )
    expect(keyPairFromPrivateKey(new Uint8Array(32).fill(0x0b)).accountId).toBe(
      'z6MkmNL6xksdEJENGk9Z1qqGsY5njKQdjU1UhnUEUvWyQUVX',
    )
  })
  test('mnemonic generation and validation', () => {
    expect(generateMnemonic(new Uint8Array(16))).toBe(ABANDON)
    expect(validateMnemonic(PARROT)).toBe(true)
    expect(validateMnemonic(PARROT.replace('awkward', 'abandon'))).toBe(false)
  })
})

describe('seed-keys store', () => {
  test('save, list, sign, remove', () => {
    const s = memStore()
    const kp = keyPairFromMnemonic(ABANDON)
    saveKey(s, kp, 'alice', 1700000000000)
    saveKey(s, kp, 'ignored', 1)
    expect(JSON.parse(s.m.get(SECRET)!)).toEqual({
      [kp.accountId]: {
        privateKeyB64: Buffer.from(kp.privateKey).toString('base64'),
        name: 'alice',
        createdAt: 1700000000000,
      },
    })
    expect(listKeys(s)).toEqual([{accountId: kp.accountId, name: 'alice', createdAt: 1700000000000}])
    const signer = signerFor(s, kp.accountId)!
    const msg = new TextEncoder().encode('hello')
    expect(ed25519.verify(signer.sign(msg), msg, kp.publicKey)).toBe(true)
    expect(signerFor(s, 'z6Mknope')).toBeNull()
    expect(removeKey(s, kp.accountId)).toBe(true)
    // The removal stays as a marker until the vault records it; it is not a key.
    expect(JSON.parse(s.m.get(SECRET)!)).toEqual({[kp.accountId]: {removed: true}})
    expect(listKeys(s)).toEqual([])
    expect(signerFor(s, kp.accountId)).toBeNull()
    expect(removeKey(s, kp.accountId)).toBe(false)
  })
  test('corrupt secret fails safely instead of appearing empty', () => {
    const s = memStore()
    s.set(SECRET, 'not json')
    expect(() => loadKeys(s)).toThrow(/Identity storage is unreadable/)
  })
  test('name rules', () => {
    const s = memStore()
    const a = keyPairFromMnemonic(ABANDON),
      b = keyPairFromMnemonic(PARROT)
    saveKey(s, a, 'alice', 1)
    saveKey(s, b, 'bob', 2)
    const keys = loadKeys(s)
    expect(nameError('', keys)).toBe('')
    expect(nameError('has spaces', keys)).toMatch(/only contain/)
    expect(nameError('alice', keys)).toMatch(/already exists/)
    expect(nameError(b.accountId, keys, a.accountId)).toMatch(/different public key/)
    expect(nameError(a.accountId, keys, a.accountId)).toBe('')
    expect(renameKey(s, a.accountId, 'bob')).toMatch(/already exists/)
    expect(renameKey(s, a.accountId, 'carol')).toBe('')
    expect(listKeys(s).map((k) => k.name)).toEqual(['carol', 'bob'])
  })
  test('shortId', () => {
    expect(shortId('z6MkqqiSjqcT9NasDUXiymyB8kpgz6h3CNQaghGAoXsaYJ2f')).toBe('z6Mk…YJ2f')
  })
})

describe('.seedkey (INVENTORY §4.2)', () => {
  const seed = new Uint8Array(32).fill(7)
  test('export format', () => {
    const t = buildSeedKeyExport(seed, 1700000000000)
    expect(t.endsWith('\n')).toBe(true)
    const v = JSON.parse(t)
    expect(Object.keys(v)).toEqual(['createTime', 'publicKey', 'keyB64'])
    expect(v.createTime).toBe('2023-11-14T22:13:20.000Z')
    expect(v.publicKey).toBe('z6MkvDqGT54cXesYGvABpF1UapVNwjCqRcafi4Px6Thv5T3Z')
    expect(v.keyB64).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(() => buildSeedKeyExport(seed.slice(1), 0)).toThrow(/Invalid seed length/)
  })
  test('import round trip and errors', () => {
    const r = parseSeedKey(buildSeedKeyExport(seed, 1700000000000))
    expect(r.ok && r.keyPair.accountId).toBe('z6MkvDqGT54cXesYGvABpF1UapVNwjCqRcafi4Px6Thv5T3Z')
    expect(r.ok && r.createdAt).toBe(1700000000000)
    const v = JSON.parse(buildSeedKeyExport(seed, 0))
    expect(parseSeedKey(JSON.stringify({keyB64: v.keyB64})).ok).toBe(true)
    const err = (t: string) => {
      const x = parseSeedKey(t)
      return x.ok ? '' : x.error
    }
    expect(
      err(JSON.stringify({keyB64: v.keyB64, publicKey: 'z6MkqqiSjqcT9NasDUXiymyB8kpgz6h3CNQaghGAoXsaYJ2f'})),
    ).toMatch(/publicKey does not match/)
    expect(err(JSON.stringify({keyB64: v.keyB64, encryption: {kdf: 'argon2id'}}))).toBe(ENCRYPTED_SEEDKEY_ERROR)
    expect(err('not json at all')).toMatch(/not valid JSON/)
    expect(err('[1,2,3]')).toMatch(/expected a JSON object/)
    expect(err('{}')).toMatch(/missing keyB64/)
    expect(err(JSON.stringify({keyB64: '!!not-base64url!!'}))).toMatch(/not valid base64url/)
    expect(err(JSON.stringify({keyB64: Buffer.from(new Uint8Array(16)).toString('base64url')}))).toMatch(
      /expected a 32-byte key, got 16 bytes/,
    )
  })
  test('exportSeedKey from the store', () => {
    const s = memStore()
    const kp = keyPairFromPrivateKey(seed)
    saveKey(s, kp, '', 1700000000000)
    expect(exportSeedKey(s, kp.accountId)).toBe(buildSeedKeyExport(seed, 1700000000000))
    expect(exportSeedKey(s, 'z6Mknope')).toBeNull()
  })
})

describe('async derivation', () => {
  test('matches the sync one and yields', async () => {
    const {keyPairFromMnemonicAsync} = await import('../crypto-impl')
    const kp = await keyPairFromMnemonicAsync(
      'parrot midnight lion defense ski senior trouble slice chase spot history awkward',
    )
    expect(kp.accountId).toBe('z6Mkm3c7LJn7vJ7XZQZHKNufnG6v9mCsVwLoG6v8ngY7aXq8')
    expect((await keyPairFromMnemonicAsync(ABANDON, 'password123')).accountId).toBe(
      keyPairFromMnemonic(ABANDON, 'password123').accountId,
    )
  })
})
