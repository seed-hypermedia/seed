// pkg:me owns this directory. Keys live in ONE Keychain secret, `seed-keys` (grant `secret.keep seed-keys`),
// a JSON map accountId → { privateKeyB64, name, createdAt }. An account a person removed here leaves
// { removed: true } in its place until the vault has recorded the deletion: the vault deletes an identity
// everywhere only for such a marker, never because a key is merely absent from this map (a map that is
// behind the vault once made the vault delete every identity on every device).
// The current account and the server are root
// Contract state (`currentAccount`, `server`, both `persist`), passed to sources as arguments.
// Never log a mnemonic or a key from here.
import {base64, base64urlnopad} from '@scure/base'
import {keyPairFromPrivateKey, principalFromString, sign as edSign} from './crypto-impl'
import type {KeyPair} from './crypto-impl'

export type Signer = {accountId: string; publicKey: Uint8Array; sign(message: Uint8Array): Uint8Array}

/** The slice of the data module's secret store this module uses (`store` in a source). */
export type SecretStore = {
  get(name: string): string | null
  set(name: string, value: string): void
  forget(name: string): void
}

export const SECRET = 'seed-keys'

export type KeyRecord = {privateKeyB64: string; name: string; createdAt: number}
export type KeyMap = Record<string, KeyRecord>

/** A storage failure safe to show to a person, without key bytes or parser excerpts. */
export class IdentityStorageError extends Error {
  constructor() {
    super('Identity storage is unreadable. Restore it from a backup before making changes.')
  }
}

/** Read the secret atomically. Corruption must never be mistaken for an empty keychain. */
export function loadKeys(store: SecretStore): KeyMap {
  const raw = store.get(SECRET)
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new IdentityStorageError()
    const out: KeyMap = {}
    for (const [id, v] of Object.entries(parsed as Record<string, any>)) {
      principalFromString(id)
      if (isRemoval(v)) continue
      if (
        !v ||
        typeof v.privateKeyB64 !== 'string' ||
        base64.decode(v.privateKeyB64).length !== 32 ||
        typeof v.name !== 'string' ||
        typeof v.createdAt !== 'number' ||
        !Number.isFinite(v.createdAt) ||
        !Number.isFinite(new Date(v.createdAt).getTime())
      )
        throw new IdentityStorageError()
      out[id] = {privateKeyB64: v.privateKeyB64, name: v.name, createdAt: v.createdAt}
    }
    return out
  } catch {
    throw new IdentityStorageError()
  }
}

function isRemoval(v: unknown): boolean {
  return !!v && typeof v === 'object' && (v as {removed?: unknown}).removed === true
}

/** Accounts a person removed on this device whose deletion the vault has not recorded yet. */
export function loadRemovedKeys(store: SecretStore): string[] {
  const raw = store.get(SECRET)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    return Object.entries(parsed)
      .filter(([, v]) => isRemoval(v))
      .map(([id]) => id)
  } catch {
    return []
  }
}

function write(store: SecretStore, keys: KeyMap, removed: string[]): void {
  const out: Record<string, unknown> = {...keys}
  for (const id of removed) if (!keys[id]) out[id] = {removed: true}
  if (Object.keys(out).length === 0) store.forget(SECRET)
  else store.set(SECRET, JSON.stringify(out))
}

/** Write the key map in one Keychain write. Pending removal markers stay, except for an account that has a key again. */
export function saveKeys(store: SecretStore, keys: KeyMap): void {
  write(store, keys, loadRemovedKeys(store))
}

/** Drop removal markers once the vault has recorded them (or they no longer apply). */
export function clearRemovedKeys(store: SecretStore, ids: string[]): void {
  if (ids.length === 0) return
  const drop = new Set(ids)
  const removed = loadRemovedKeys(store)
  if (!removed.some((id) => drop.has(id))) return
  write(
    store,
    loadKeys(store),
    removed.filter((id) => !drop.has(id)),
  )
}

/** The signer for an account held on this device, or null. `store` is the data module's secret store. */
export function signerFor(store: any, accountId: string): Signer | null {
  const rec = loadKeys(store)[accountId]
  if (!rec) return null
  const kp = keyPairFromPrivateKey(base64.decode(rec.privateKeyB64))
  if (kp.accountId !== accountId) return null
  return {accountId, publicKey: kp.publicKey, sign: (m) => edSign(kp.privateKey, m)}
}

/** Keep a key (idempotent per account: an existing entry keeps its name and creation time). */
export function saveKey(store: any, kp: KeyPair, name: string, createdAtMs: number): void {
  const keys = loadKeys(store)
  if (keys[kp.accountId]) return
  keys[kp.accountId] = {privateKeyB64: base64.encode(kp.privateKey), name, createdAt: createdAtMs}
  saveKeys(store, keys)
}

export function removeKey(store: SecretStore, accountId: string): boolean {
  const keys = loadKeys(store)
  if (!keys[accountId]) return false
  delete keys[accountId]
  // The key and its removal marker change in the same write, so the vault can never see one without the other.
  write(store, keys, [...loadRemovedKeys(store), accountId])
  return true
}

export function renameKey(store: SecretStore, accountId: string, name: string): string {
  const keys = loadKeys(store)
  if (!keys[accountId]) return 'This identity is no longer on this device.'
  const err = nameError(name, keys, accountId)
  if (err) return err
  keys[accountId] = {...keys[accountId], name: name.trim()}
  saveKeys(store, keys)
  return ''
}

export type IdentityEntry = {accountId: string; name: string; createdAt: number}

/** Identities on this device, oldest first (ties by id, bytewise). */
export function listKeys(store: SecretStore): IdentityEntry[] {
  const keys = loadKeys(store)
  return Object.entries(keys)
    .map(([accountId, r]) => ({accountId, name: r.name, createdAt: r.createdAt}))
    .sort((a, b) => a.createdAt - b.createdAt || (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0))
}

// ---- names (INVENTORY §4.5) ----

const NAME_RE = /^[a-zA-Z0-9_-]+$/

/** '' when `name` may name this account's key; an empty name is allowed (no name). */
export function nameError(name: string, keys: KeyMap, selfId = ''): string {
  const n = name.trim()
  if (n === '') return ''
  if (!NAME_RE.test(n)) return 'Names may only contain letters, numbers, dashes and underscores.'
  let principal = false
  try {
    principalFromString(n)
    principal = true
  } catch {}
  if (principal && n !== selfId) return 'Key name parses as a different public key.'
  for (const [id, r] of Object.entries(keys)) {
    if (id !== selfId && (r.name === n || id === n)) return 'Name already exists, delete it first.'
  }
  return ''
}

// ---- short forms ----

export function shortId(accountId: string): string {
  return accountId.length > 12 ? `${accountId.slice(0, 4)}…${accountId.slice(-4)}` : accountId
}

// ---- .seedkey export/import (INVENTORY §4.2, desktop createExportedKeyFile) ----

export function buildSeedKeyExport(privateKey: Uint8Array, createdAtMs: number): string {
  if (privateKey.length !== 32) throw new Error('Invalid seed length')
  const kp = keyPairFromPrivateKey(privateKey)
  return (
    JSON.stringify(
      {
        createTime: new Date(createdAtMs).toISOString(),
        publicKey: kp.accountId,
        keyB64: base64urlnopad.encode(privateKey),
      },
      null,
      2,
    ) + '\n'
  )
}

export const ENCRYPTED_SEEDKEY_ERROR = 'Password-protected key exports are not supported yet.'

export type SeedKeyImport = {ok: true; keyPair: KeyPair; createdAt: number | null} | {ok: false; error: string}

export function parseSeedKey(text: string): SeedKeyImport {
  let v: any
  try {
    v = JSON.parse(text)
  } catch {
    return {ok: false, error: 'Invalid key file: not valid JSON.'}
  }
  if (!v || typeof v !== 'object' || Array.isArray(v))
    return {ok: false, error: 'Invalid key file: expected a JSON object.'}
  if (v.encryption !== undefined) return {ok: false, error: ENCRYPTED_SEEDKEY_ERROR}
  if (typeof v.keyB64 !== 'string' || v.keyB64 === '') return {ok: false, error: 'Invalid key file: missing keyB64.'}
  let seed: Uint8Array
  try {
    seed = base64urlnopad.decode(v.keyB64.trim().replace(/=+$/, ''))
  } catch {
    return {ok: false, error: 'Invalid key file: keyB64 is not valid base64url.'}
  }
  if (seed.length !== 32)
    return {ok: false, error: `Invalid key file: expected a 32-byte key, got ${seed.length} bytes.`}
  const keyPair = keyPairFromPrivateKey(seed)
  if (typeof v.publicKey === 'string' && v.publicKey !== '' && v.publicKey !== keyPair.accountId) {
    return {ok: false, error: 'Invalid key file: publicKey does not match the private key.'}
  }
  const t = typeof v.createTime === 'string' ? Date.parse(v.createTime) : NaN
  return {ok: true, keyPair, createdAt: Number.isFinite(t) ? t : null}
}

export function exportSeedKey(store: SecretStore, accountId: string): string | null {
  const rec = loadKeys(store)[accountId]
  if (!rec) return null
  const seed = base64.decode(rec.privateKeyB64)
  if (keyPairFromPrivateKey(seed).accountId !== accountId) return null
  return buildSeedKeyExport(seed, rec.createdAt)
}
