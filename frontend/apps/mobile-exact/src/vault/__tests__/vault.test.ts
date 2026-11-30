import {afterEach, beforeEach, expect, test} from 'bun:test'
import {handle} from '../../../tools/mock-vault/routes'
import {VaultStore, VAULT_FILE, VAULT_SECRET, type VaultStorage} from '../store'
import {loadKeys, loadRemovedKeys, saveKey, removeKey, renameKey, type SecretStore} from '../../identity'
import {
  b64url,
  b64std,
  keyPairFromPrivateKey,
  parseEnvelope,
  openVaultState,
  getUnknownFields,
  setUnknownFields,
  createEmpty,
  accountIdFromSeed,
} from '../../crypto'
import {mergeStates, statesEqual} from '../merge'
import {normalizeVaultOriginURL} from '../connect'
import {VaultApiError, VaultWriteConflictError} from '../api'

const now = 1700000000000
const base = 'http://127.0.0.1:4790/vault'
let vault: VaultStore
let secrets: SecretStore
let storage: VaultStorage
let files: Map<string, Uint8Array>
let values: Map<string, string>
const originalFetch = globalThis.fetch

beforeEach(async () => {
  values = new Map()
  files = new Map()
  secrets = {
    get: (k) => values.get(k) ?? null,
    set: (k, v) => {
      values.set(k, v)
    },
    forget: (k) => {
      values.delete(k)
    },
  }
  storage = {
    fs: {
      mkdir: async () => {},
      readFile: async (p) => {
        const data = files.get(p)
        if (!data) throw Object.assign(new Error('missing'), {code: 'ENOENT'})
        return data
      },
      atomicWriteFile: async (p, b) => {
        files.set(p, b)
      },
    },
  }
  vault = new VaultStore(secrets, storage)
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init)
    const response = handle(req)
    if (!response) throw new Error(`Unexpected request ${req.url}`)
    return Promise.resolve(response)
  }) as typeof fetch
  await control('reset')
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

async function control(path: string, body: unknown = {}) {
  return (
    await fetch(`${base}/__test/${path}`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {'Content-Type': 'application/json'},
    })
  ).json()
}
async function connect(wrongKey = false) {
  await vault.read(now)
  const status = await vault.start(base, 'Fixture site', now)
  const token = new URLSearchParams(new URL(status.connectUrl).hash.slice(1)).get('token')!
  await control('approve', {token, wrongKey})
  return vault.poll(now + 2000)
}

test('vault errors work with the native runtime’s read-only Error name', () => {
  const descriptor = Object.getOwnPropertyDescriptor(Error.prototype, 'name')!
  Object.defineProperty(Error.prototype, 'name', {...descriptor, writable: false})
  try {
    const api = new VaultApiError('temporary outage', 503)
    expect(api.name).toBe('VaultApiError')
    expect(api.status).toBe(503)
    const conflict = new VaultWriteConflictError()
    expect(conflict.name).toBe('VaultWriteConflictError')
    expect(conflict.status).toBe(409)
  } finally {
    Object.defineProperty(Error.prototype, 'name', descriptor)
  }
})

test('local ciphertext uses a Keychain KEK, survives reopen, and never contains a private seed', async () => {
  saveKey(secrets, keyPairFromPrivateKey(new Uint8Array(32).fill(7)), 'phone', now)
  expect((await vault.read(now)).ids).toHaveLength(1)
  const text = new TextDecoder().decode(files.get(VAULT_FILE))
  expect(text).not.toContain('phone')
  expect(text).not.toContain('BwcHBwc')
  const envelope = parseEnvelope(text)
  const kek = b64std.decode(JSON.parse(values.get(VAULT_SECRET)!).local)
  expect((await openVaultState(envelope, kek)).accounts[0]!.name).toBe('phone')
  const reopened = new VaultStore(secrets, storage)
  expect((await reopened.read(now)).ids).toHaveLength(1)
})

test('wrong Keychain key fails closed without overwriting ciphertext', async () => {
  await vault.read(now)
  const original = files.get(VAULT_FILE)
  values.set(VAULT_SECRET, JSON.stringify({local: b64std.encode(new Uint8Array(32).fill(99))}))
  expect((await new VaultStore(secrets, storage).read(now)).error).toStartWith('Failed to open the vault:')
  expect(files.get(VAULT_FILE)).toEqual(original)
})

test('token → encrypted mailbox → adopted remote DEK → identities in Me', async () => {
  expect((await connect()).connection).toBe('connected')
  expect(Object.values(loadKeys(secrets)).map((k) => k.name)).toEqual(['remote-alice'])
  const env = parseEnvelope(new TextDecoder().decode(files.get(VAULT_FILE)))
  expect((await openVaultState(env, new Uint8Array(32).fill(11))).accounts[0]!.name).toBe('remote-alice')
  expect(env.remote!.remoteVersion).toBe(1)
})

test('wrong mailbox key is a one-time refusal and keeps local identities', async () => {
  saveKey(secrets, keyPairFromPrivateKey(new Uint8Array(32).fill(7)), 'phone', now)
  const status = await connect(true)
  expect(status.connection).toBe('disconnected')
  expect(status.connectError).toBe('Failed to decrypt vault connect payload.')
  expect(Object.values(loadKeys(secrets))[0]!.name).toBe('phone')
})

test('URL mismatch is rejected even when mailbox decryption succeeds', async () => {
  await vault.read(now)
  const s = await vault.start(base, '', now)
  await control('approve', {
    token: new URLSearchParams(new URL(s.connectUrl).hash.slice(1)).get('token'),
    vaultUrl: 'https://other.invalid/vault',
  })
  expect((await vault.poll(now + 2000)).connectError).toStartWith('Vault URL mismatch:')
})

test('an Exact-aborted snapshot retries the consumed approval without another browser ceremony', async () => {
  const fetchMock = globalThis.fetch
  let snapshots = 0
  let mailboxes = 0
  globalThis.fetch = (async (input, init) => {
    const url = String(input)
    if (url.includes('/api/vault-connect/')) mailboxes++
    if (url.endsWith('/api/vault') && ++snapshots === 1)
      throw Object.assign(
        new Error('the answer was let go before this reply; the request may already have been sent'),
        {kind: 'Aborted'},
      )
    return fetchMock(input, init)
  }) as typeof fetch
  const interrupted = await connect()
  expect(interrupted.connection).toBe('pending')
  expect(interrupted.connectError).toBe('')
  expect((await vault.poll(now + 4000)).connection).toBe('connected')
  expect(mailboxes).toBe(1)
  expect(Object.values(loadKeys(secrets)).map((k) => k.name)).toContain('remote-alice')
})

test('a cached approval expires instead of retrying indefinitely', async () => {
  const fetchMock = globalThis.fetch
  globalThis.fetch = (async (input, init) => {
    if (String(input).endsWith('/api/vault')) throw Object.assign(new Error('timed out'), {kind: 'Timeout'})
    return fetchMock(input, init)
  }) as typeof fetch
  expect((await connect()).connection).toBe('pending')
  const status = await vault.poll(now + 15 * 60 * 1000)
  expect(status.connection).toBe('disconnected')
  expect(status.connectError).toBe('connection token expired')
  expect(loadKeys(secrets)).toEqual({})
})

test('a lost upload reply refetches the remote version instead of uploading the merge twice', async () => {
  saveKey(secrets, keyPairFromPrivateKey(new Uint8Array(32).fill(7)), 'phone', now)
  const fetchMock = globalThis.fetch
  let interrupted = false
  globalThis.fetch = (async (input, init) => {
    const response = await fetchMock(input, init)
    if (!interrupted && String(input).endsWith('/api/vault') && init?.method === 'POST') {
      interrupted = true
      throw Object.assign(new Error('reply lost after upload'), {kind: 'Aborted'})
    }
    return response
  }) as typeof fetch
  expect((await connect()).connection).toBe('pending')
  expect((await vault.poll(now + 4000)).connection).toBe('connected')
  expect((await control('state')).writes).toBe(1)
  expect(
    Object.values(loadKeys(secrets))
      .map((k) => k.name)
      .sort(),
  ).toEqual(['phone', 'remote-alice'])
})

test('an authentication refusal after approval stops instead of retrying', async () => {
  const fetchMock = globalThis.fetch
  globalThis.fetch = (async (input, init) => {
    if (String(input).endsWith('/api/vault')) return Response.json({error: 'Unauthorized'}, {status: 401})
    return fetchMock(input, init)
  }) as typeof fetch
  const status = await connect()
  expect(status.connection).toBe('disconnected')
  expect(status.connectError).toBe('Unauthorized')
  expect(loadKeys(secrets)).toEqual({})
})

test('cancelling an approved connection suppresses a late aborted reply and never retries it', async () => {
  const fetchMock = globalThis.fetch
  let entered!: () => void, release!: () => void
  const started = new Promise<void>((done) => {
    entered = done
  })
  const gate = new Promise<void>((done) => {
    release = done
  })
  globalThis.fetch = (async (input, init) => {
    if (String(input).endsWith('/api/vault')) {
      entered()
      await gate
      throw Object.assign(new Error('the answer was let go before this reply'), {kind: 'Aborted'})
    }
    return fetchMock(input, init)
  }) as typeof fetch
  const connecting = connect()
  await started
  vault.cancel()
  release()
  const status = await connecting
  expect(status.connection).toBe('disconnected')
  expect(status.connectError).toBe('')
  expect(status.pollWarning).toBe('')
  expect((await vault.poll(now + 4000)).connection).toBe('disconnected')
  expect(loadKeys(secrets)).toEqual({})
})

test('sync downloads remote changes, uploads Me edits, retries 409 and persists counters', async () => {
  await connect()
  saveKey(secrets, keyPairFromPrivateKey(new Uint8Array(32).fill(7)), 'phone', now)
  await control('configure', {conflicts: 1})
  const s = await vault.read(now + 30000)
  expect(s.syncError).toBe('')
  expect(s.syncedVersion).toBe(s.localVersion)
  const remote = await control('state')
  expect(remote.names).toContain('phone')
  expect(remote.writes).toBe(2)
  await control('remote-add')
  await vault.sync(now + 60000)
  expect(Object.values(loadKeys(secrets)).map((k) => k.name)).toContain('remote-bob')
})

test('three conflicts stop with an error; retry recovers without losing local keys', async () => {
  await connect()
  saveKey(secrets, keyPairFromPrivateKey(new Uint8Array(32).fill(7)), 'phone', now)
  await control('configure', {conflicts: 3})
  expect((await vault.read(now + 30000)).syncError).toBe('remote vault write conflict')
  expect((await control('state')).writes).toBe(3)
  expect((await vault.sync(now + 60000)).syncError).toBe('')
  expect((await control('state')).names).toContain('phone')
})

test('wrong wrapped remote key shows error and preserves the local encrypted vault', async () => {
  await connect()
  await control('configure', {corruptDEK: true})
  expect((await vault.sync(now + 30000)).syncError).toBe('Failed to decrypt wrapped DEK for the remote credential.')
  expect(Object.values(loadKeys(secrets))[0]!.name).toBe('remote-alice')
  expect((await new VaultStore(secrets, storage).read(now + 40000)).error).toBe('')
})

test('rename and deletion in Me synchronize with a tombstone', async () => {
  await connect()
  const id = Object.keys(loadKeys(secrets))[0]!
  renameKey(secrets, id, 'renamed')
  await vault.read(now + 1)
  expect((await control('state')).names).toEqual(['renamed'])
  removeKey(secrets, id)
  await vault.read(now + 2)
  expect((await control('state')).names).toEqual([])
  expect((await vault.sync(now + 3)).ids).toEqual([])
})

test('lock hides signers, unlock restores, switch to local keeps keys, logout clears', async () => {
  await connect()
  expect((await vault.lock(now)).locked).toBe(true)
  expect(loadKeys(secrets)).toEqual({})
  expect((await vault.unlock(now + 1)).ids).toHaveLength(1)
  expect((await vault.disconnect(false)).mode).toBe('Local')
  expect(Object.keys(loadKeys(secrets))).toHaveLength(1)
  expect((await vault.disconnect(true)).ids).toEqual([])
  expect(loadKeys(secrets)).toEqual({})
})

test('pending token expires and cancellation does not create a remote credential', async () => {
  await vault.read(now)
  await vault.start(base, '', now)
  expect((await vault.poll(now + 900000)).connectError).toBe('connection token expired')
  expect(Object.keys(JSON.parse(values.get(VAULT_SECRET)!))).toEqual(['local'])
  vault.cancel()
  expect(vault.status().connection).toBe('disconnected')
})

test('merge preserves unknown CBOR fields, notifications and deletion/resurrection ordering', () => {
  const local = createEmpty(),
    remote = createEmpty()
  const seed = new Uint8Array(32).fill(3),
    id = accountIdFromSeed(seed)
  local.accounts.push({seed, name: 'phone', createTime: 20, delegations: []})
  setUnknownFields(local, {future: 'local'})
  setUnknownFields(remote, {another: 42})
  remote.notificationServerUrl = 'https://notify.example'
  remote.deletedAccounts = {[id]: 20}
  const {merged} = mergeStates(local, remote, 1, 2)
  expect(merged.accounts).toEqual([])
  expect(getUnknownFields(merged)).toEqual({future: 'local', another: 42})
  expect(merged.notificationServerUrl).toBe('https://notify.example')
  local.accounts[0]!.createTime = 21
  expect(mergeStates(local, remote, 1, 2).merged.accounts).toHaveLength(1)
  expect(statesEqual(local, local)).toBe(true)
})

test('vault URL boundary rejects credentials, fragments, queries and non-http protocols', () => {
  for (const raw of [
    'ftp://example.org',
    'https://user@example.org',
    'https://example.org?a=1',
    'https://example.org#token',
  ])
    expect(() => normalizeVaultOriginURL(raw)).toThrow('Invalid vault URL')
  expect(normalizeVaultOriginURL(' https://example.org/vault/// ')).toBe('https://example.org/vault')
})

test('Me edits made during remote fetch survive publication of the remote snapshot', async () => {
  await connect()
  await control('remote-add')
  const fetchMock = globalThis.fetch
  let entered!: () => void, release!: () => void
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  globalThis.fetch = (async (input, init) => {
    if (String(input).includes('/api/vault?')) {
      entered()
      await gate
    }
    return fetchMock(input, init)
  }) as typeof fetch
  const syncing = vault.sync(now + 30000)
  await started
  saveKey(secrets, keyPairFromPrivateKey(new Uint8Array(32).fill(7)), 'concurrent', now)
  release()
  await syncing
  expect(Object.values(loadKeys(secrets)).map((k) => k.name)).toEqual(
    expect.arrayContaining(['remote-alice', 'remote-bob', 'concurrent']),
  )
  await vault.sync(now + 60000)
  expect((await control('state')).names).toContain('concurrent')
})

test('a failed remote upload does not turn newly downloaded identities into local deletions', async () => {
  await connect()
  saveKey(secrets, keyPairFromPrivateKey(new Uint8Array(32).fill(7)), 'phone', now)
  await control('remote-add')
  await control('configure', {conflicts: 3})
  expect((await vault.read(now + 30000)).syncError).toBe('remote vault write conflict')
  await vault.read(now + 31000)
  await vault.sync(now + 60000)
  expect(Object.values(loadKeys(secrets)).map((k) => k.name)).toContain('remote-bob')
})

test('cancelling while the mailbox request is in flight prevents late connection', async () => {
  await vault.read(now)
  const pending = await vault.start(base, '', now)
  await control('approve', {token: new URLSearchParams(new URL(pending.connectUrl).hash.slice(1)).get('token')})
  const fetchMock = globalThis.fetch
  let entered!: () => void, release!: () => void
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  globalThis.fetch = (async (input, init) => {
    if (String(input).includes('/api/vault-connect/')) {
      entered()
      await gate
    }
    return fetchMock(input, init)
  }) as typeof fetch
  const polling = vault.poll(now + 2000)
  await started
  vault.cancel()
  release()
  expect((await polling).connection).toBe('disconnected')
  expect(loadKeys(secrets)).toEqual({})
})

// 2026-11-26: a phone whose Keychain map was behind its vault state tombstoned 34 identities and, on the next
// completed connection, deleted them from the remote vault and every other device.
test('a connection cut short before identities reach the Keychain never deletes them from the remote vault', async () => {
  await vault.read(now)
  const status = await vault.start(base, 'Fixture site', now)
  const token = new URLSearchParams(new URL(status.connectUrl).hash.slice(1)).get('token')!
  await control('approve', {token})
  const set = secrets.set
  let cut = false
  secrets.set = (k, v) => {
    if (k === 'seed-keys' && !cut) {
      cut = true
      throw new Error('the answer was let go before this reply')
    }
    set(k, v)
  }
  await vault.poll(now + 2000).catch(() => {})
  secrets.set = set
  expect(cut).toBe(true)
  expect(loadKeys(secrets)).toEqual({})

  await vault.read(now + 3000)
  await vault.sync(now + 4000)
  expect((await control('state')).names).toEqual(['remote-alice'])

  const reopened = new VaultStore(secrets, storage)
  await reopened.read(now + 5000)
  await reopened.sync(now + 6000)
  expect((await control('state')).names).toEqual(['remote-alice'])
  expect(Object.values(loadKeys(secrets)).map((k) => k.name)).toEqual(['remote-alice'])
})

test('a Keychain map that lost its entries is refilled from the vault, not treated as deletions', async () => {
  await connect()
  saveKey(secrets, keyPairFromPrivateKey(new Uint8Array(32).fill(7)), 'phone', now)
  await vault.read(now + 1)
  expect((await control('state')).names.sort()).toEqual(['phone', 'remote-alice'])
  values.delete('seed-keys')
  await vault.read(now + 2)
  await vault.sync(now + 3)
  expect((await control('state')).names.sort()).toEqual(['phone', 'remote-alice'])
  expect(
    Object.values(loadKeys(secrets))
      .map((k) => k.name)
      .sort(),
  ).toEqual(['phone', 'remote-alice'])
})

test('only a removal made in Me leaves a marker, and the marker is spent once the vault records it', async () => {
  await connect()
  const id = Object.keys(loadKeys(secrets))[0]!
  removeKey(secrets, id)
  expect(loadRemovedKeys(secrets)).toEqual([id])
  expect(loadKeys(secrets)).toEqual({})
  await vault.read(now + 1)
  expect((await control('state')).names).toEqual([])
  expect(loadRemovedKeys(secrets)).toEqual([])
  expect(values.has('seed-keys')).toBe(false)
})

test('a key name is a per-device label: two labels never rewrite the vault, a label fills in where there is none', () => {
  const seed = new Uint8Array(32).fill(5)
  const principal = accountIdFromSeed(seed)
  const state = (name: string) => ({version: 2 as const, accounts: [{name, seed, createTime: 1, delegations: []}]})

  expect(statesEqual(state('hm-sync-hypermedia'), state('hm-sync-hypermedia-tzWdT55r'))).toBe(true)
  expect(statesEqual(state('a-label'), state(principal))).toBe(false)
  expect(statesEqual(state(principal), state('a-label'))).toBe(false)

  const merge = (local: string, remote: string) => {
    const {merged, changedFromLocal} = mergeStates(state(local), state(remote), 1, 2)
    return [merged.accounts[0]!.name, changedFromLocal]
  }
  expect(merge('hm-sync-hypermedia', 'hm-sync-hypermedia-tzWdT55r')).toEqual(['hm-sync-hypermedia', false])
  expect(merge(principal, 'a-label')).toEqual(['a-label', true])
  expect(merge('a-label', principal)).toEqual(['a-label', false])
})

test('a label taken from the remote never duplicates a name another local key holds', () => {
  const seedX = new Uint8Array(32).fill(6)
  const seedY = new Uint8Array(32).fill(7)
  const x = accountIdFromSeed(seedX)
  const acct = (name: string, seed: Uint8Array) => ({name, seed, createTime: 1, delegations: []})
  const local = {version: 2 as const, accounts: [acct(x, seedX), acct('shared', seedY)]}
  const remote = {version: 2 as const, accounts: [acct('shared', seedX), acct('other', seedY)]}

  const {merged} = mergeStates(local, remote, 1, 2)
  const names = Object.fromEntries(merged.accounts.map((a) => [accountIdFromSeed(a.seed), a.name]))
  expect(names[accountIdFromSeed(seedY)]).toBe('shared')
  expect(names[x]).toBe(`shared-${x.slice(-8)}`)
  expect(statesEqual(remote, merged)).toBe(true)
})
