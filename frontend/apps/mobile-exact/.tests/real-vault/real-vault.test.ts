/**
 * Remote vault integration against the REAL vault server and the REAL web vault UI from this repo.
 * The phone side is the app's own src/vault (VaultStore → connect/sync/merge/api), with real fetch.
 * Opt-in: `REAL_VAULT=1 bun test ./.tests/real-vault/real-vault.test.ts` (or `bun run test:real-vault`).
 */
import {afterAll, beforeAll, describe, expect, setDefaultTimeout, test} from 'bun:test'
import {startRealVault, type RealVault} from './server'
import {WebVault, closeBrowser} from './web'
import {VaultStore, VAULT_SECRET, type VaultStorage} from '../../src/vault/store'
import {buildBearerAuth, getVault, getVaultConnect, VaultApiError} from '../../src/vault/api'
import {cleanupOldCredential, normalizeVaultOriginURL} from '../../src/vault/connect'
import {loadKeys, saveKey, removeKey, renameKey, type SecretStore} from '../../src/identity'
import {
  accountIdFromSeed,
  b64std,
  b64url,
  keyPairFromPrivateKey,
  principalFromString,
  randomBytes,
  sign,
  verify,
} from '../../src/crypto'

const enabled = process.env.REAL_VAULT === '1'
setDefaultTimeout(180_000)

let server: RealVault
let counter = 0
const PASSWORD = 'Correct-Horse-42'

/** One phone: its Keychain items, app files, and the app's VaultStore. */
function phone() {
  const values = new Map<string, string>()
  const files = new Map<string, Uint8Array>()
  const secrets: SecretStore = {
    get: (k) => values.get(k) ?? null,
    set: (k, v) => void values.set(k, v),
    forget: (k) => void values.delete(k),
  }
  const storage: VaultStorage = {
    fs: {
      mkdir: async () => {},
      readFile: async (p) => {
        const data = files.get(p)
        if (!data) throw Object.assign(new Error('missing'), {code: 'ENOENT'})
        return data
      },
      atomicWriteFile: async (p, b) => void files.set(p, b),
    },
  }
  return {vault: new VaultStore(secrets, storage), secrets, values, files}
}
type Phone = ReturnType<typeof phone>

async function person(name = 'Person'): Promise<{web: WebVault; first: string}> {
  const web = await WebVault.open(server.url, `user${++counter}-${Date.now()}@example.com`, PASSWORD, (e) =>
    server.code(e),
  )
  const first = await web.signUp(name)
  return {web, first}
}

/** The app's connect ceremony with the approval done in the real web vault. */
async function connect(p: Phone, web: WebVault, url = server.url, site = 'Seed iPhone') {
  let status = await p.vault.start(url, site, Date.now())
  expect(status.connectError).toBe('')
  expect(status.connection).toBe('pending')
  await web.approveConnect(status.connectUrl)
  for (let i = 0; i < 20 && status.connection === 'pending'; i++) {
    status = await p.vault.poll(Date.now())
    if (status.connection === 'pending') await Bun.sleep(300)
  }
  expect(status.connectError).toBe('')
  expect(status.connection).toBe('connected')
  return status
}

function remoteBundle(p: Phone): {key: string; secret: Uint8Array; credentialId: string} {
  const bundle = JSON.parse(p.values.get(VAULT_SECRET)!) as Record<string, string>
  const key = Object.keys(bundle).find((k) => k.includes('|'))!
  return {key, secret: b64std.decode(bundle[key]!), credentialId: key.split('|')[2]!}
}

/** Records the phone's vault HTTP traffic while `fn` runs; `before` may act before a request goes out. */
async function recording<T>(
  fn: () => Promise<T>,
  before?: (method: string, url: string) => Promise<void>,
): Promise<{result: T; calls: Array<{method: string; url: string; status: number; unchanged?: boolean}>}> {
  const original = globalThis.fetch
  const calls: Array<{method: string; url: string; status: number; unchanged?: boolean}> = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init)
    if (before) await before(request.method, request.url)
    const response = await original(request)
    const entry: (typeof calls)[number] = {method: request.method, url: request.url, status: response.status}
    if (request.url.includes('/api/vault') && request.method === 'GET' && response.ok) {
      entry.unchanged = Boolean(((await response.clone().json()) as {unchanged?: boolean}).unchanged)
    }
    calls.push(entry)
    return response
  }) as typeof fetch
  try {
    return {result: await fn(), calls}
  } finally {
    globalThis.fetch = original
  }
}

describe.skipIf(!enabled)('real vault server + real web vault', () => {
  beforeAll(async () => {
    server = await startRealVault()
  })
  afterAll(async () => {
    await closeBrowser()
    await server?.stop()
  })

  test('identities made in the web vault decrypt on the phone and sign with their principals', async () => {
    const {web, first} = await person('Alice')
    const second = await web.addAccount('Alice Work')
    const p = phone()
    const status = await connect(p, web)
    expect(status.mode).toBe('Remote')
    expect(status.url).toBe(server.url)
    expect(status.ids.sort()).toEqual([first, second].sort())
    const keys = loadKeys(p.secrets)
    expect(Object.keys(keys).sort()).toEqual([first, second].sort())
    for (const [id, key] of Object.entries(keys)) {
      const seed = b64std.decode(key.privateKeyB64)
      expect(accountIdFromSeed(seed)).toBe(id)
      const pair = keyPairFromPrivateKey(seed)
      expect(pair.accountId).toBe(id)
      const message = new TextEncoder().encode(`signed by ${id}`)
      const signature = sign(pair.privateKey, message)
      expect(verify(pair.publicKey, message, signature)).toBe(true)
      expect(principalFromString(id).length).toBeGreaterThan(32)
    }
    // Nothing secret is exposed through the view status.
    expect(JSON.stringify(status)).not.toContain(Object.values(keys)[0]!.privateKeyB64)
    await web.close()
  })

  test('phone add, rename and remove reach the server and the web vault', async () => {
    const {web, first} = await person('Bob')
    const p = phone()
    await connect(p, web)
    const created = keyPairFromPrivateKey(randomBytes(32))
    saveKey(p.secrets, created, 'phone-made', Date.now())
    let status = await p.vault.read(Date.now())
    expect(status.syncError).toBe('')
    expect(status.ids).toContain(created.accountId)
    await web.home(true)
    expect((await web.principals()).sort()).toEqual([first, created.accountId].sort())

    expect(renameKey(p.secrets, created.accountId, 'renamed-on-phone')).toBe('')
    status = await p.vault.read(Date.now())
    expect(status.syncError).toBe('')
    // The web vault shows published profile names only; a second phone sees the vault name.
    const other = phone()
    await connect(other, web)
    expect(loadKeys(other.secrets)[created.accountId]?.name).toBe('renamed-on-phone')

    removeKey(p.secrets, created.accountId)
    status = await p.vault.read(Date.now())
    expect(status.syncError).toBe('')
    await web.home(true)
    expect(await web.principals()).toEqual([first])
    await other.vault.sync(Date.now())
    expect(Object.keys(loadKeys(other.secrets))).toEqual([first])
    await web.close()
  })

  test('web vault additions and deletions sync to the phone', async () => {
    const {web, first} = await person('Carol')
    const p = phone()
    await connect(p, web)
    const added = await web.addAccount('Carol Studio')
    let status = await p.vault.sync(Date.now())
    expect(status.syncError).toBe('')
    expect(status.ids.sort()).toEqual([first, added].sort())
    expect(Object.keys(loadKeys(p.secrets)).sort()).toEqual([first, added].sort())

    await web.deleteAccount(added)
    status = await p.vault.sync(Date.now())
    expect(status.syncError).toBe('')
    expect(status.ids).toEqual([first])
    expect(Object.keys(loadKeys(p.secrets))).toEqual([first])
    await web.close()
  })

  test('a real 409 when the web vault writes mid-sync keeps both edits', async () => {
    const {web, first} = await person('Dan')
    const p = phone()
    await connect(p, web)
    const phoneMade = keyPairFromPrivateKey(randomBytes(32))
    saveKey(p.secrets, phoneMade, 'phone-side', Date.now())
    let webMade = ''
    let raced = false
    const {result: status, calls} = await recording(
      () => p.vault.read(Date.now()),
      async (method, url) => {
        // Just before the phone's first upload, the person adds an account in the browser.
        if (!raced && method === 'POST' && url.endsWith('/api/vault')) {
          raced = true
          webMade = await web.addAccount('Dan Browser')
        }
      },
    )
    const posts = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/api/vault'))
    expect(posts.map((c) => c.status)).toEqual([409, 200])
    expect(status.syncError).toBe('')
    expect(status.ids.sort()).toEqual([first, phoneMade.accountId, webMade].sort())
    await web.home(true)
    expect((await web.principals()).sort()).toEqual([first, phoneMade.accountId, webMade].sort())
    await web.close()
  })

  test('an idle sync asks with knownVersion, gets "unchanged" and uploads nothing', async () => {
    const {web} = await person('Erin')
    const p = phone()
    await connect(p, web)
    await p.vault.sync(Date.now())
    const {calls} = await recording(() => p.vault.sync(Date.now()))
    const gets = calls.filter((c) => c.method === 'GET' && c.url.includes('/api/vault'))
    expect(gets.length).toBe(1)
    expect(gets[0]!.url).toMatch(/knownVersion=\d+/)
    expect(gets[0]!.unchanged).toBe(true)
    expect(calls.filter((c) => c.method === 'POST')).toEqual([])
    await web.close()
  })

  test('a revoked or wrong credential fails closed and keeps every identity', async () => {
    const {web, first} = await person('Fay')
    const p = phone()
    await connect(p, web)
    const before = JSON.stringify(loadKeys(p.secrets))
    const {key, secret, credentialId} = remoteBundle(p)

    // Wrong secret in the Keychain: authentication fails, nothing is lost or overwritten.
    const bundle = JSON.parse(p.values.get(VAULT_SECRET)!)
    p.values.set(VAULT_SECRET, JSON.stringify({...bundle, [key]: b64std.encode(randomBytes(32))}))
    let status = await p.vault.sync(Date.now())
    expect(status.syncError).not.toBe('')
    expect(status.ids).toEqual([first])
    expect(JSON.stringify(loadKeys(p.secrets))).toBe(before)
    p.values.set(VAULT_SECRET, JSON.stringify(bundle))
    status = await p.vault.sync(Date.now())
    expect(status.syncError).toBe('')

    // Revoked on the server: the bearer stops working; the phone keeps its identities.
    await cleanupOldCredential({vaultUrl: server.url, credentialId, secret})
    await expect(getVault(server.url, buildBearerAuth(credentialId, secret))).rejects.toBeInstanceOf(VaultApiError)
    status = await p.vault.sync(Date.now())
    expect(status.syncError).not.toBe('')
    expect(status.ids).toEqual([first])
    expect(JSON.stringify(loadKeys(p.secrets))).toBe(before)
    await web.home(true)
    expect(await web.principals()).toEqual([first])
    await web.close()
  })

  test('connect tokens: unknown, expired, cancelled, and one-time', async () => {
    const {web, first} = await person('Gus')
    expect(await getVaultConnect(server.url, b64url.encode(randomBytes(32)))).toEqual({found: false})

    const p = phone()
    let status = await p.vault.start(server.url, 'Seed iPhone', Date.now())
    status = await p.vault.poll(status.expiresAt + 1)
    expect(status.connectError).toBe('connection token expired')
    expect(status.mode).toBe('Local')

    status = await p.vault.start(server.url, 'Seed iPhone', Date.now())
    const cancelledUrl = status.connectUrl
    p.vault.cancel()
    await web.approveConnect(cancelledUrl)
    status = await p.vault.poll(Date.now())
    expect(status.connection).toBe('disconnected')
    expect(status.mode).toBe('Local')

    // The mailbox is one-time: after a successful connect the same link yields nothing.
    status = await p.vault.start(server.url, 'Seed iPhone', Date.now())
    const url = status.connectUrl
    await web.approveConnect(url)
    const connectId = b64url.encode(
      new Uint8Array(
        await crypto.subtle.digest('SHA-256', b64url.decode(new URL(url).hash.match(/token=([^&]+)/)![1]!)),
      ),
    )
    for (let i = 0; i < 20 && status.connection !== 'connected'; i++) status = await p.vault.poll(Date.now())
    expect(status.ids).toEqual([first])
    expect(await getVaultConnect(server.url, connectId)).toEqual({found: false})
    await web.close()
  })

  test('logout clears only this phone; server data and the credential behave as documented', async () => {
    const {web, first} = await person('Hana')
    const second = await web.addAccount('Hana Two')
    const p = phone()
    await connect(p, web)
    const {secret, credentialId} = remoteBundle(p)
    const status = await p.vault.disconnect(true)
    expect(status.mode).toBe('Local')
    expect(status.ids).toEqual([])
    expect(loadKeys(p.secrets)).toEqual({})
    // Server data is untouched: the web vault and a fresh phone still see both identities.
    await web.home(true)
    expect((await web.principals()).sort()).toEqual([first, second].sort())
    const again = phone()
    expect((await connect(again, web)).ids.sort()).toEqual([first, second].sort())
    // Device logout makes no server call, so the old credential still authenticates until deleted.
    expect((await getVault(server.url, buildBearerAuth(credentialId, secret))).version).toBeGreaterThan(0)
    await cleanupOldCredential({vaultUrl: server.url, credentialId, secret})
    await expect(getVault(server.url, buildBearerAuth(credentialId, secret))).rejects.toMatchObject({status: 401})
    await web.close()
  })

  test('vault URL forms a person types normalize to what the web vault expects', async () => {
    const {web, first} = await person('Ivy')
    for (const typed of [server.url, `${server.url}/`, ` ${server.url}// `]) {
      expect(normalizeVaultOriginURL(typed)).toBe(server.url)
    }
    const p = phone()
    const status = await connect(p, web, `  ${server.url}/  `)
    expect(status.url).toBe(server.url)
    expect(status.ids).toEqual([first])
    await web.close()
  })
})
