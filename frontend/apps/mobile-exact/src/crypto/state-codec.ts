// Go-parity codec adapted from frontend/packages/client/src/vault.ts; legacy name-deduping codec excluded.
import {encode, decode} from './vendor/codecs.js'
import {CID} from 'multiformats/cid'
import {ed25519} from '@noble/curves/ed25519.js'
import {gzipSync, gunzipSync} from './vendor/codecs.js'
import {principalFromEd25519, principalToString as blobsPrincipalToString, sha256, yieldCryptoTurn} from './primitives'
/** Current Go vault state schema version. */
export const VAULT_VERSION = 2

const stateExtraKey = Symbol('vault-state-extra')
const accountExtraKey = Symbol('vault-account-extra')
const delegationExtraKey = Symbol('vault-delegation-extra')
const capabilityExtraKey = Symbol('vault-capability-extra')
const accountNamePattern = /^[A-Za-z0-9_-]+$/

/** A principal: multicodec prefix + raw Ed25519 public key. */
export type Principal = Uint8Array

/**
 * Build a Principal from a raw 32-byte Ed25519 public key.
 *
 * @deprecated Use `principalFromEd25519` from `./blobs`, the single
 * implementation. Kept as an alias so existing vault callers keep working.
 */
export const principalFromPublicKey: (publicKey: Uint8Array) => Principal = principalFromEd25519

/**
 * Encode a Principal to its base58btc multibase string (starts with 'z').
 *
 * @deprecated Use `principalToString` from `./blobs`, the single
 * implementation. Re-exported here so existing vault callers keep working.
 */
export const principalToString: (principal: Principal) => string = blobsPrincipalToString

/** Derive the account ID (base58btc principal string) from a 32-byte Ed25519 seed. */
export function accountIdFromSeed(seed: Uint8Array): string {
  const key = seedCacheKey(seed)
  let id = accountIds.get(key)
  if (id === undefined) {
    id = principalToString(principalFromPublicKey(new Uint8Array(ed25519.getPublicKey(seed))))
    if (accountIds.size >= ACCOUNT_ID_CACHE_LIMIT) accountIds.clear()
    accountIds.set(key, id)
  }
  return id
}

// Deriving an account ID is an Ed25519 public-key derivation: milliseconds each in the app's JS engine. Merging
// derives every identity several times (normalizing, sorting, comparing) inside one synchronous turn, and Exact
// refuses a turn over 100 ms, so a vault of a few dozen identities could never finish connecting on a phone.
// IDs are remembered by a hash of the seed (never the seed itself), and `warmAccountIds` derives them ahead of a
// merge with a fresh turn for each one.
const ACCOUNT_ID_CACHE_LIMIT = 4096
const accountIds = new Map<string, string>()
function seedCacheKey(seed: Uint8Array): string {
  const digest = sha256(seed)
  let key = ''
  for (let i = 0; i < digest.length; i++) key += String.fromCharCode(digest[i]!)
  return key
}

/** Derive and remember the account ID of every identity in `states`, yielding a turn after each new derivation. */
export async function warmAccountIds(
  ...states: Array<{accounts: Array<{seed: Uint8Array}>} | null | undefined>
): Promise<void> {
  for (const state of states) {
    for (const account of state?.accounts ?? []) {
      if (account.seed.length !== 32 || accountIds.has(seedCacheKey(account.seed))) continue
      accountIdFromSeed(account.seed)
      await yieldCryptoTurn()
    }
  }
}

/**
 * Minimal capability metadata stored per delegation.
 * The raw CBOR blob bytes live in the external blockstore, keyed by cid.
 */
export interface CapabilityMeta {
  /** CID (content address) of the capability blob in the blockstore. */
  cid: CID
  /** Delegate principal (packed Ed25519 public key) that received the rights. */
  delegate: Principal
}

/** A single Hypermedia account stored in the vault. */
export interface Account {
  /** Optional private key label used for daemon key-name lookups. */
  name?: string
  /** The 32-byte Ed25519 seed to reconstruct the key pair. */
  seed: Uint8Array
  /** Account creation timestamp. */
  createTime: number
  /** Allowed cross-device web application sessions. */
  delegations: DelegatedSession[]
}

/** Record of a delegation issued to a third-party site's session key. */
export interface DelegatedSession {
  /** The origin (client_id) the delegation was issued to, e.g. "https://example.com". */
  clientId: string
  /** Type of device that requested the session. */
  deviceType?: 'desktop' | 'mobile' | 'tablet'
  /** Minimal capability metadata (full blob bytes are stored externally). */
  capability: CapabilityMeta
  /** Unix timestamp ms when the delegation was created. */
  createTime: number
}

/** Top-level vault state. The actual encrypted data. */
export interface State {
  /**
   * Schema version for future migrations.
   * Do not confuse with version for concurrency control which is stored in the database separately.
   */
  version: 2
  /** Optional notification server override for delegated sessions and UI display. */
  notificationServerUrl?: string
  /** Tombstones for deleted accounts, keyed by canonical account name. */
  deletedAccounts?: Record<string, number>
  /** List of Hypermedia accounts. */
  accounts: Account[]
}

type UnknownFields = Record<string, unknown>
type InternalState = State & {[stateExtraKey]?: UnknownFields}
type InternalAccount = Account & {[accountExtraKey]?: UnknownFields}
type InternalDelegation = DelegatedSession & {[delegationExtraKey]?: UnknownFields}
type InternalCapability = CapabilityMeta & {[capabilityExtraKey]?: UnknownFields}

/** Create an empty vault. */
export function createEmpty(): State {
  return {version: VAULT_VERSION, accounts: []}
}

/**
 * Go-parity serialize: CBOR encode → gzip, matching backend/storage/vault
 * state.go `encodeState`. Never dedupes or renames accounts; only fills
 * whitespace-empty names with the account principal.
 */
export async function serializeState(data: State): Promise<Uint8Array> {
  const encodedCb = encode(encodeStateGoParity(data as InternalState))
  return compress(new Uint8Array(encodedCb))
}

/**
 * Go-parity deserialize: gzip decompress → CBOR decode, matching
 * backend/storage/vault state.go `decodeState`. Never dedupes or renames
 * accounts; only fills whitespace-empty names with the account principal.
 * Throws if the schema version mismatches.
 */
export async function deserializeState(compressed: Uint8Array): Promise<State> {
  const decodedCb = await decompress(compressed)
  const decoded = decode(decodedCb) as Record<string, unknown>

  if (decoded.version !== VAULT_VERSION) {
    throw new Error(
      `Vault schema version mismatch: stored version is ${decoded.version}, but this client expects version ${VAULT_VERSION}. ` +
        'The vault data is incompatible with this version of the application.',
    )
  }

  return decodeStateGoParity(decoded)
}

function decodeStateGoParity(decoded: Record<string, unknown>): State {
  const accounts = Array.isArray(decoded.accounts)
    ? decoded.accounts.map((account) => fillEmptyAccountName(decodeAccountRaw(account as Record<string, unknown>)))
    : []

  const restored: InternalState = {
    version: VAULT_VERSION,
    accounts,
  }
  if (typeof decoded.notificationServerUrl === 'string') {
    restored.notificationServerUrl = decoded.notificationServerUrl
  }
  if (isDeletedAccounts(decoded.deletedAccounts)) {
    restored.deletedAccounts = {...decoded.deletedAccounts}
  }
  restored[stateExtraKey] = omitKnown(decoded, ['version', 'notificationServerUrl', 'deletedAccounts', 'accounts'])
  return restored
}

function encodeStateGoParity(data: InternalState): Record<string, unknown> {
  const encoded: Record<string, unknown> = {
    ...data[stateExtraKey],
    version: VAULT_VERSION,
    accounts: (data.accounts as InternalAccount[]).map((account) => encodeAccountGoParity(account)),
  }
  if (data.notificationServerUrl) {
    encoded.notificationServerUrl = data.notificationServerUrl
  }
  if (data.deletedAccounts && Object.keys(data.deletedAccounts).length > 0) {
    encoded.deletedAccounts = data.deletedAccounts
  }
  return encoded
}

function encodeAccountGoParity(account: InternalAccount): Record<string, unknown> {
  const filled = fillEmptyAccountName(account)
  return {
    ...filled[accountExtraKey],
    seed: filled.seed,
    createTime: filled.createTime,
    delegations: (filled.delegations ?? []).map((delegation) => encodeDelegation(delegation as InternalDelegation)),
    name: filled.name,
  }
}

/** Go's fill-empty-name-only rule: whitespace-empty names get the principal, everything else is kept as-is. */
function fillEmptyAccountName(account: InternalAccount): InternalAccount {
  if (typeof account.name === 'string' && account.name.trim() !== '') return account
  return {...account, name: accountIdFromSeed(account.seed)}
}

// ─── Unknown-field (forward-compat) accessors ────────────────────────────────

/**
 * Read the unknown CBOR fields preserved on a decoded vault object (Go's
 * `Extra` / mapstructure ",remain" fields). Returns the live extras object
 * (empty when none) — treat it as read-only.
 */
export function getUnknownFields(target: State | Account | DelegatedSession | CapabilityMeta): UnknownFields {
  return (
    ((target as unknown as Record<symbol, unknown>)[unknownFieldsKeyFor(target)] as UnknownFields | undefined) ?? {}
  )
}

/** Replace the unknown CBOR fields carried by a vault object (stores a shallow copy). */
export function setUnknownFields(
  target: State | Account | DelegatedSession | CapabilityMeta,
  extras: UnknownFields,
): void {
  ;(target as unknown as Record<symbol, unknown>)[unknownFieldsKeyFor(target)] = {...extras}
}

function unknownFieldsKeyFor(target: State | Account | DelegatedSession | CapabilityMeta): symbol {
  if ('accounts' in target) return stateExtraKey
  if ('seed' in target) return accountExtraKey
  if ('capability' in target) return delegationExtraKey
  return capabilityExtraKey
}

/** Ensure account name compatibility for older vault records that have no label. */
export function getAccountName(account: Pick<Account, 'name' | 'seed'>): string {
  const normalized = typeof account.name === 'string' ? account.name.trim() : ''
  if (normalized && accountNamePattern.test(normalized)) {
    return normalized
  }

  return accountIdFromSeed(account.seed)
}

function decodeAccountRaw(decoded: Record<string, unknown>): InternalAccount {
  const account: InternalAccount = {
    name: typeof decoded.name === 'string' ? decoded.name : undefined,
    seed: new Uint8Array(decoded.seed as Uint8Array),
    createTime: Number(decoded.createTime ?? 0),
    delegations: Array.isArray(decoded.delegations)
      ? decoded.delegations.map((delegation) => decodeDelegation(delegation as Record<string, unknown>))
      : [],
  }
  account[accountExtraKey] = omitKnown(decoded, ['name', 'seed', 'createTime', 'delegations'])
  return account
}

function decodeDelegation(decoded: Record<string, unknown>): DelegatedSession {
  const delegation: InternalDelegation = {
    clientId: String(decoded.clientId ?? ''),
    deviceType:
      typeof decoded.deviceType === 'string' ? (decoded.deviceType as DelegatedSession['deviceType']) : undefined,
    capability: decodeCapability(decoded.capability as Record<string, unknown>),
    createTime: Number(decoded.createTime ?? 0),
  }
  delegation[delegationExtraKey] = omitKnown(decoded, ['clientId', 'deviceType', 'capability', 'createTime'])
  return delegation
}

function decodeCapability(decoded: Record<string, unknown>): CapabilityMeta {
  const capability: InternalCapability = {
    cid: decoded.cid as CID,
    delegate: decoded.delegate as Principal,
  }
  capability[capabilityExtraKey] = omitKnown(decoded, ['cid', 'delegate'])
  return capability
}

function encodeDelegation(delegation: InternalDelegation): Record<string, unknown> {
  const encoded: Record<string, unknown> = {
    ...delegation[delegationExtraKey],
    clientId: delegation.clientId,
    capability: encodeCapability(delegation.capability as InternalCapability),
    createTime: delegation.createTime,
  }
  if (delegation.deviceType) {
    encoded.deviceType = delegation.deviceType
  }
  return encoded
}

function encodeCapability(capability: InternalCapability): Record<string, unknown> {
  return {
    ...capability[capabilityExtraKey],
    cid: capability.cid,
    delegate: capability.delegate,
  }
}

function omitKnown(decoded: Record<string, unknown>, keys: string[]): UnknownFields {
  const extras: UnknownFields = {}
  for (const [key, value] of Object.entries(decoded)) {
    if (keys.includes(key)) continue
    extras[key] = value
  }
  return extras
}

function isDeletedAccounts(value: unknown): value is Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  return Object.values(value).every((entry) => typeof entry === 'number')
}

const compress = (data: Uint8Array) => gzipSync(data, {mtime: 0})
const decompress = (data: Uint8Array) => gunzipSync(data)
