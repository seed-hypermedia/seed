import {parseEmailPrevalidation, type EmailPrevalidation} from '@shm/shared/hmauth'
import type {HMBlockNode, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {HMBlockNodeSchema, unpackedHmIdSchema} from '@seed-hypermedia/client/hm-types'
import {z} from 'zod'
import {navRouteSchema, type NavRoute} from '@shm/shared/routes'

function upgradeStore(db: IDBDatabase, storeName: string, options?: IDBObjectStoreParameters): IDBObjectStore | null {
  if (db.objectStoreNames.contains(storeName)) {
    return null
  }
  return db.createObjectStore(storeName, options)
}

const DB_NAME = 'keyStore-04' // oops, can't change this, ever
const KEYS_STORE_NAME = 'keys-01'
const EMAIL_NOTIFICATIONS_STORE_NAME = 'email-notifications-01'
const AUTH_SESSIONS_STORE_NAME = 'auth-sessions-01'
const AUTH_STATE_STORE_NAME = 'auth-state-01'
const PENDING_INTENT_STORE_NAME = 'pending-intent-01'
const DB_VERSION = 9

export const AUTH_STATE_SESSION_ALIAS = 'session_alias'
export const AUTH_STATE_ACTIVE_VAULT_URL = 'active_vault_url'
export const AUTH_STATE_DELEGATION_RETURN_URL = 'delegation_return_url'
export const AUTH_STATE_DELEGATION_VAULT_URL = 'delegation_vault_url'

export interface DBSessionRecord {
  keyPair: CryptoKeyPair
  publicKeyRaw: Uint8Array
  principal: string
  vaultUrl: string
  createTime: number
  authState: string | null
  authStartTime: number | null
}

function initDB(idb?: IDBFactory): Promise<IDBDatabase> {
  if (!idb) {
    throw new Error('NoIndexedDB')
  }
  let needsReload = false
  const openDb = idb.open(DB_NAME, DB_VERSION)
  openDb.onupgradeneeded = (event) => {
    // @ts-expect-error
    const db: IDBDatabase = event.target.result
    const tx = openDb.transaction
    if (!tx) throw new Error('No IndexedDB upgrade transaction')

    upgradeStore(db, KEYS_STORE_NAME)
    upgradeStore(db, EMAIL_NOTIFICATIONS_STORE_NAME)
    upgradeStore(db, AUTH_SESSIONS_STORE_NAME)
    upgradeStore(db, AUTH_STATE_STORE_NAME)
    upgradeStore(db, PENDING_INTENT_STORE_NAME)

    const migrationsStoreName = 'migrations-01'
    if (db.objectStoreNames.contains(migrationsStoreName)) {
      // This store only existed in an unreleased app-level migration experiment.
      // Remove it during the next schema upgrade so local development databases
      // match the simpler IndexedDB-versioned migration model.
      db.deleteObjectStore(migrationsStoreName)
    }

    if (event.oldVersion < 9) {
      // DB v9 drops browser-local ECDSA identities because web auth now only
      // supports Ed25519 keys. Keep valid Ed25519 identities intact.
      clearEcdsaKeysDuringUpgrade(tx, () => {
        needsReload = true
      })
    }
  }
  return new Promise((resolve, reject) => {
    openDb.onsuccess = () => {
      const result = openDb.result
      configureVersionChangeReload(result)
      if (needsReload) {
        reloadWindow()
      }
      resolve(result)
    }
    openDb.onblocked = () => {
      console.warn('IndexedDB upgrade is blocked by another open tab')
    }
    openDb.onerror = (error) => {
      console.error('~ error opening db', error)
      reject(error)
    }
  })
}

function clearEcdsaKeysDuringUpgrade(tx: IDBTransaction, onClear: () => void) {
  const store = tx.objectStore(KEYS_STORE_NAME)
  const privateKeyRequest = store.get('privateKey')
  privateKeyRequest.onsuccess = () => {
    const privateKey = privateKeyRequest.result as CryptoKey | undefined
    const publicKeyRequest = store.get('publicKey')
    publicKeyRequest.onsuccess = () => {
      const publicKey = publicKeyRequest.result as CryptoKey | undefined
      if (privateKey?.algorithm.name !== 'ECDSA' && publicKey?.algorithm.name !== 'ECDSA') return

      // Legacy ECDSA identities can no longer sign with the current Ed25519-only
      // auth code, so clear the whole local-key store and let the app fall back
      // to the signed-out / delegated-sign-in path after the upgrade completes.
      const clearRequest = store.clear()
      clearRequest.onsuccess = onClear
    }
  }
}

function configureVersionChangeReload(db: IDBDatabase) {
  db.onversionchange = () => {
    // A newer tab is trying to upgrade this database. Close this stale
    // connection immediately so the upgrade is not blocked, then reload so the
    // tab picks up code that understands the new IndexedDB version.
    db.close()
    reloadWindow()
  }
}

function reloadWindow() {
  if (typeof window !== 'undefined' && typeof window.location.reload === 'function') {
    window.location.reload()
  }
}

let db: Promise<IDBDatabase> | null = null

export async function resetDB(idb: IDBFactory) {
  if (db) {
    ;(await getDB(window.indexedDB)).close()
  }
  db = initDB(idb)
  return await db
}

function getDB(idb?: IDBFactory): Promise<IDBDatabase> {
  if (!db) {
    db = initDB(idb || window.indexedDB)
  }
  return db
}

function storeGet<T>(store: IDBObjectStore, key: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const doGet = store.get(key)
    doGet.onsuccess = (event) => {
      // @ts-expect-error
      resolve(event.target?.result)
    }
    doGet.onerror = (error) => {
      reject(error)
    }
  })
}

function storePut<T>(store: IDBObjectStore, value: T, key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const doGet = store.put(value, key)
    doGet.onsuccess = () => {
      if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
        navigator.storage
          .persist()
          .then(() => resolve())
          .catch(() => resolve())
      } else {
        resolve()
      }
    }
    doGet.onerror = (error) => {
      reject(error)
    }
  })
}

function storeClear(store: IDBObjectStore): Promise<void> {
  return new Promise((resolve, reject) => {
    const r = store.clear()
    r.onsuccess = () => {
      resolve()
    }
    r.onerror = (error) => {
      reject(error)
    }
  })
}

function storeDelete(store: IDBObjectStore, key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const r = store.delete(key)
    r.onsuccess = () => {
      resolve()
    }
    r.onerror = (error) => {
      reject(error)
    }
  })
}

// -- Local keys --

export interface StoredLocalKeys {
  keyPair: CryptoKeyPair
  delegatedAccountUid?: string
  capabilityCid?: string
  /** Raw signed Capability blob bytes, kept so delegated signers can prove themselves offline. */
  capabilityBlob?: Uint8Array
  vaultUrl?: string
  notifyServerUrl?: string
  emailPrevalidation?: EmailPrevalidation
}

export async function getStoredLocalKeys(): Promise<StoredLocalKeys | null> {
  const store = (await getDB()).transaction(KEYS_STORE_NAME).objectStore(KEYS_STORE_NAME)
  const [
    privateKey,
    publicKey,
    delegatedAccountUid,
    capabilityCid,
    capabilityBlob,
    vaultUrl,
    notifyServerUrl,
    emailPrevalidation,
  ] = await Promise.all([
    storeGet<CryptoKey>(store, 'privateKey'),
    storeGet<CryptoKey>(store, 'publicKey'),
    storeGet<string | undefined>(store, 'delegatedAccountUid'),
    storeGet<string | undefined>(store, 'capabilityCid'),
    storeGet<Uint8Array | undefined>(store, 'capabilityBlob'),
    storeGet<string | undefined>(store, 'vaultUrl'),
    storeGet<string | undefined>(store, 'notifyServerUrl'),
    storeGet<unknown>(store, 'emailPrevalidation'),
  ])
  if (!privateKey || !publicKey) return null
  return {
    keyPair: {privateKey, publicKey},
    delegatedAccountUid: delegatedAccountUid ?? undefined,
    capabilityCid: capabilityCid ?? undefined,
    capabilityBlob: capabilityBlob ?? undefined,
    vaultUrl: vaultUrl ?? undefined,
    notifyServerUrl: notifyServerUrl ?? undefined,
    emailPrevalidation:
      vaultUrl && delegatedAccountUid && capabilityCid
        ? parseEmailPrevalidation(emailPrevalidation, vaultUrl)
        : undefined,
  }
}

export async function writeLocalKeys(
  keyPair: CryptoKeyPair,
  options?: {
    delegatedAccountUid?: string
    capabilityCid?: string
    capabilityBlob?: Uint8Array
    vaultUrl?: string
    notifyServerUrl?: string
    emailPrevalidation?: EmailPrevalidation
  },
): Promise<void> {
  const store = (await getDB()).transaction(KEYS_STORE_NAME, 'readwrite').objectStore(KEYS_STORE_NAME)
  const writes: Promise<void>[] = [
    storePut(store, keyPair.privateKey, 'privateKey'),
    storePut(store, keyPair.publicKey, 'publicKey'),
  ]
  if (options?.delegatedAccountUid !== undefined) {
    writes.push(storePut(store, options.delegatedAccountUid, 'delegatedAccountUid'))
  }
  if (options?.capabilityCid !== undefined) {
    writes.push(storePut(store, options.capabilityCid, 'capabilityCid'))
  }
  if (options?.capabilityBlob !== undefined) {
    writes.push(storePut(store, options.capabilityBlob, 'capabilityBlob'))
  }
  if (options?.vaultUrl !== undefined) {
    writes.push(storePut(store, options.vaultUrl, 'vaultUrl'))
  }
  const emailPrevalidation = options?.vaultUrl
    ? parseEmailPrevalidation(options.emailPrevalidation, options.vaultUrl)
    : undefined
  if (emailPrevalidation && options?.delegatedAccountUid && options?.capabilityCid) {
    writes.push(storePut(store, emailPrevalidation, 'emailPrevalidation'))
  } else {
    writes.push(storeDelete(store, 'emailPrevalidation'))
  }
  if (options?.notifyServerUrl !== undefined) {
    writes.push(storePut(store, options.notifyServerUrl, 'notifyServerUrl'))
  } else {
    writes.push(storeDelete(store, 'notifyServerUrl'))
  }
  if (options?.delegatedAccountUid === undefined) {
    writes.push(storeDelete(store, 'delegatedAccountUid'))
  }
  if (options?.capabilityCid === undefined) {
    writes.push(storeDelete(store, 'capabilityCid'))
  }
  if (options?.capabilityBlob === undefined) {
    writes.push(storeDelete(store, 'capabilityBlob'))
  }
  if (options?.vaultUrl === undefined) {
    writes.push(storeDelete(store, 'vaultUrl'))
  }
  await Promise.all(writes)
}

export async function deleteLocalKeys() {
  const store = (await getDB()).transaction(KEYS_STORE_NAME, 'readwrite').objectStore(KEYS_STORE_NAME)
  await storeClear(store)
}

// -- Email notifications --

export async function hasPromptedEmailNotifications(): Promise<boolean> {
  const store = (await getDB())
    .transaction(EMAIL_NOTIFICATIONS_STORE_NAME, 'readonly')
    .objectStore(EMAIL_NOTIFICATIONS_STORE_NAME)
  return (await storeGet<boolean>(store, 'hasPrompted')) ?? false
}

export async function setHasPromptedEmailNotifications(hasPrompted: boolean): Promise<void> {
  const store = (await getDB())
    .transaction(EMAIL_NOTIFICATIONS_STORE_NAME, 'readwrite')
    .objectStore(EMAIL_NOTIFICATIONS_STORE_NAME)
  await storePut(store, hasPrompted, 'hasPrompted')
}

// -- Auth sessions (replaces hmauth IDB) --

export async function getAuthSession(vaultUrl: string): Promise<DBSessionRecord | undefined> {
  const store = (await getDB()).transaction(AUTH_SESSIONS_STORE_NAME, 'readonly').objectStore(AUTH_SESSIONS_STORE_NAME)
  return await storeGet<DBSessionRecord | undefined>(store, vaultUrl)
}

export async function putAuthSession(vaultUrl: string, record: DBSessionRecord): Promise<void> {
  const store = (await getDB()).transaction(AUTH_SESSIONS_STORE_NAME, 'readwrite').objectStore(AUTH_SESSIONS_STORE_NAME)
  await storePut(store, record, vaultUrl)
}

export async function deleteAuthSession(vaultUrl: string): Promise<void> {
  const store = (await getDB()).transaction(AUTH_SESSIONS_STORE_NAME, 'readwrite').objectStore(AUTH_SESSIONS_STORE_NAME)
  await storeDelete(store, vaultUrl)
}

// -- Auth state (replaces localStorage) --

export async function getAuthState(key: string): Promise<string | null> {
  const store = (await getDB()).transaction(AUTH_STATE_STORE_NAME, 'readonly').objectStore(AUTH_STATE_STORE_NAME)
  return (await storeGet<string | undefined>(store, key)) ?? null
}

export async function setAuthState(key: string, value: string): Promise<void> {
  const store = (await getDB()).transaction(AUTH_STATE_STORE_NAME, 'readwrite').objectStore(AUTH_STATE_STORE_NAME)
  await storePut(store, value, key)
}

export async function deleteAuthState(key: string): Promise<void> {
  const store = (await getDB()).transaction(AUTH_STATE_STORE_NAME, 'readwrite').objectStore(AUTH_STATE_STORE_NAME)
  await storeDelete(store, key)
}

export async function clearAllAuthState(): Promise<void> {
  const store = (await getDB()).transaction(AUTH_STATE_STORE_NAME, 'readwrite').objectStore(AUTH_STATE_STORE_NAME)
  await storeClear(store)
}

// -- Pending intent --

export interface PendingCommentIntent {
  type: 'comment'
  /** Discussion location to restore after authentication and publication. */
  commentRoute?: NavRoute
  docId: UnpackedHypermediaId
  docVersion: string
  content: HMBlockNode[]
  replyCommentId?: string
  replyCommentVersion?: string
  rootReplyCommentVersion?: string
  quotingBlockId?: string
  /** Codepoint offsets within the quoted block. Absent ⇒ whole-block quote. */
  quotingRange?: {start: number; end: number}
}

export interface PendingJoinIntent {
  type: 'join'
  subjectUid: string
}

export interface PendingFollowIntent {
  type: 'follow'
  profileUid: string
}

export interface PendingPublishDraftIntent {
  type: 'publish-draft'
  draftId: string
}

export type PendingIntent = PendingCommentIntent | PendingJoinIntent | PendingFollowIntent | PendingPublishDraftIntent

// Zod schemas for validating stored intent data
const PendingCommentIntentSchema = z.object({
  type: z.literal('comment'),
  commentRoute: navRouteSchema.optional(),
  docId: unpackedHmIdSchema,
  docVersion: z.string(),
  content: z.array(HMBlockNodeSchema),
  replyCommentId: z.string().optional(),
  replyCommentVersion: z.string().optional(),
  rootReplyCommentVersion: z.string().optional(),
  quotingBlockId: z.string().optional(),
  quotingRange: z
    .object({
      start: z.number(),
      end: z.number(),
    })
    .optional(),
})

const PendingJoinIntentSchema = z.object({
  type: z.literal('join'),
  subjectUid: z.string(),
})

const PendingFollowIntentSchema = z.object({
  type: z.literal('follow'),
  profileUid: z.string(),
})

const PendingPublishDraftIntentSchema = z.object({
  type: z.literal('publish-draft'),
  draftId: z.string(),
})

const PendingIntentSchema = z.discriminatedUnion('type', [
  PendingCommentIntentSchema,
  PendingJoinIntentSchema,
  PendingFollowIntentSchema,
  PendingPublishDraftIntentSchema,
])

const PENDING_INTENT_KEY = 'pending'

export async function setPendingIntent(intent: PendingIntent): Promise<void> {
  const store = (await getDB())
    .transaction(PENDING_INTENT_STORE_NAME, 'readwrite')
    .objectStore(PENDING_INTENT_STORE_NAME)
  await storePut(store, intent, PENDING_INTENT_KEY)
}

export async function getPendingIntent(): Promise<PendingIntent | null> {
  const store = (await getDB())
    .transaction(PENDING_INTENT_STORE_NAME, 'readonly')
    .objectStore(PENDING_INTENT_STORE_NAME)
  const raw = await storeGet<unknown>(store, PENDING_INTENT_KEY)
  if (!raw) return null

  const result = PendingIntentSchema.safeParse(raw)
  if (!result.success) {
    console.warn('Invalid pending intent data in IndexedDB, clearing:', result.error.issues)
    // Clear invalid data to avoid repeated failures
    await clearPendingIntent()
    return null
  }
  return result.data
}

export async function clearPendingIntent(): Promise<void> {
  const store = (await getDB())
    .transaction(PENDING_INTENT_STORE_NAME, 'readwrite')
    .objectStore(PENDING_INTENT_STORE_NAME)
  await storeDelete(store, PENDING_INTENT_KEY)
}

// Clean up legacy database from hmauth
if (typeof indexedDB !== 'undefined') {
  indexedDB.deleteDatabase('hypermedia-auth')
}
