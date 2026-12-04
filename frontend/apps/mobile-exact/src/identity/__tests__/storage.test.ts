import {expect, test} from 'bun:test'
import {keyPairFromPrivateKey} from '../../crypto/index'
import {exportSeedKey, loadKeys, nameError, removeKey, saveKey, SECRET, signerFor} from '../index'

const memory = (raw: string | null = null) => ({
  get: (_: string) => raw,
  set: (_: string, value: string) => {
    raw = value
  },
  forget: (_: string) => {
    raw = null
  },
})
const kp = keyPairFromPrivateKey(new Uint8Array(32).fill(7))

test('saving never silently overwrites an unreadable secret bundle', () => {
  for (const raw of ['broken-secret-json', '[]', '{"account":{"unexpected":"secret"}}']) {
    const s = memory(raw)
    expect(() => saveKey(s, kp, 'alice', 1)).toThrow(/identity storage/i)
    expect(s.get(SECRET)).toBe(raw)
  }
})

test('malformed stored seeds are refused without echoing key material', () => {
  const raw = JSON.stringify({[kp.accountId]: {privateKeyB64: 'DO-NOT-LEAK-THIS', name: 'a', createdAt: 1}})
  const s = memory(raw)
  expect(() => loadKeys(s)).toThrow('Identity storage is unreadable. Restore it from a backup before making changes.')
  expect(() => removeKey(s, kp.accountId)).toThrow(/identity storage/i)
  expect(s.get(SECRET)).toBe(raw)
})

test('export never returns another account key from a mismatched record', () => {
  const other = keyPairFromPrivateKey(new Uint8Array(32).fill(8))
  const s = memory(
    JSON.stringify({
      [kp.accountId]: {privateKeyB64: Buffer.from(other.privateKey).toString('base64'), name: 'wrong', createdAt: 1},
    }),
  )
  expect(signerFor(s, kp.accountId)).toBeNull()
  expect(exportSeedKey(s, kp.accountId)).toBeNull()
})

test('a normal name starting with z6Mk is not mistaken for a principal', () => {
  expect(nameError('z6Mk_notes', {})).toBe('')
})
