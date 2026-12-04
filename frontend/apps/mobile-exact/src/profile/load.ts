import {createProfilePublishBlobs, principalFromEd25519, yieldCryptoTurn} from '../crypto/index'
import {encode as cborEncode} from '../crypto/cbor'
import {listKeys, signerFor, type SecretStore} from '../identity/index'
import {api} from '../read/client'

/** Profile metadata read from Account, scoped to the editing route and server. */
export type ProfilePage = {
  account: string
  server: string
  name: string
  summary: string
  version: string
  fresh: boolean
  error: string
}

/** Existing home history required by the shared profile blob builder. */
export type PreviousProfile = {genesis: string; version: string; depth: number; generation: number}

/** Resolve the displayed generation's heads and depth; incomplete history must never create a new home. */
export function previousProfile(document: any, history: any): PreviousProfile {
  const genesis = document?.genesis
  const generation = Number(document?.generationInfo?.generation)
  const version = history?.latestVersion
  if (!genesis || !Number.isSafeInteger(generation) || generation < 0 || !version || version !== document.version) {
    throw new Error('The profile changed while loading. Try saving again.')
  }
  const changes = new Map<string, string[]>()
  for (const c of history.changes ?? []) {
    if (typeof c.id !== 'string' || !Array.isArray(c.deps) || c.deps.some((d: unknown) => typeof d !== 'string')) {
      throw new Error('The server returned incomplete profile history.')
    }
    changes.set(c.id, c.deps)
  }
  if (changes.get(genesis)?.length !== 0) throw new Error('The profile genesis is missing from its history.')
  const depths = new Map<string, number>([[genesis, 0]])
  const children = new Map<string, string[]>()
  const remaining = new Map<string, number>()
  for (const [id, deps] of changes) {
    remaining.set(id, deps.length)
    for (const dep of deps) {
      const next = children.get(dep) ?? []
      next.push(id)
      children.set(dep, next)
    }
  }
  // Linear traversal accepts newest-first histories without recursion or quadratic work on Hermes.
  const queue = [genesis]
  for (let index = 0; index < queue.length; index++) {
    const parent = queue[index]!
    for (const child of children.get(parent) ?? []) {
      depths.set(child, Math.max(depths.get(child) ?? 0, depths.get(parent)! + 1))
      const left = remaining.get(child)! - 1
      remaining.set(child, left)
      if (left === 0) queue.push(child)
    }
  }
  if (queue.length !== changes.size) throw new Error('The server returned incomplete profile history.')
  const heads = version.split('.')
  if (heads.some((head: string) => !depths.has(head)))
    throw new Error('The profile heads are missing from its history.')
  return {genesis, version, depth: Math.max(...heads.map((head: string) => depths.get(head)!)), generation}
}

/** Read editable metadata without treating server failures as a fresh profile. */
export async function loadProfile(store: SecretStore, server: string, account: string): Promise<ProfilePage> {
  const page: ProfilePage = {account, server, name: '', summary: '', version: '', fresh: false, error: ''}
  if (!account) return page
  const key = listKeys(store).find((k) => k.accountId === account)
  if (!key) return {...page, error: 'This identity is no longer on this device.'}
  try {
    const result = await api(server, 'Account', {id: account})
    if (result?.type === 'account-not-found') return {...page, name: key.name, fresh: true}
    if (result?.type !== 'account') throw new Error('The server returned an unreadable profile.')
    return {
      ...page,
      name: typeof result.metadata?.name === 'string' ? result.metadata.name : key.name,
      summary: typeof result.metadata?.summary === 'string' ? result.metadata.summary : '',
      version: result.id?.version ?? '',
    }
  } catch (e) {
    return {...page, error: e instanceof Error ? e.message : String(e)}
  }
}

/** Publish only name/summary operations, preserving the home's content and other metadata. */
export async function publishProfile(
  store: SecretStore,
  server: string,
  account: string,
  nameInput: string,
  summaryInput: string,
  nowMs: number,
): Promise<{ok: boolean; error: string; account: string; server: string}> {
  const reply = {ok: false, error: '', account, server}
  const name = nameInput.trim()
  const summary = summaryInput.trim()
  if (!name) return {...reply, error: 'Enter a display name.'}
  const key = signerFor(store, account)
  if (!key) return {...reply, error: 'This identity is no longer on this device.'}
  try {
    const resource = await api(server, 'Resource', {id: `hm://${account}`})
    let previous: PreviousProfile | undefined
    if (resource?.type === 'document') {
      if (resource.document?.account !== account || resource.document?.path !== '') {
        throw new Error('This home points to another document. Edit it from Seed desktop.')
      }
      previous = previousProfile(resource.document, await api(server, 'ListChanges', {targetId: `hm://${account}`}))
    } else if (resource?.type !== 'not-found') {
      throw new Error('The home document could not be loaded. Try again.')
    }
    await yieldCryptoTurn()
    const input = await createProfilePublishBlobs(
      {
        account,
        metadata: {name, summary},
        timestampMs: Math.round(nowMs),
        previous,
      },
      {principal: principalFromEd25519(key.publicKey), sign: async (bytes) => key.sign(bytes)},
    )
    const response: Response = await fetch(`${server.replace(/\/+$/, '')}/api/PublishBlobs`, {
      method: 'POST',
      headers: {'Content-Type': 'application/cbor', Accept: 'application/json'},
      body: cborEncode({blobs: input.blobs.map((b) => (b.cid ? {cid: b.cid, data: b.data} : {data: b.data}))}) as any,
      exactTimeout: 15000,
    } as any)
    if (!response.ok) throw new Error(`The server refused the profile (${response.status}). Try again.`)
    // Confirm using the public Account API rather than optimistically claiming the write is visible.
    const confirmed = await api(server, 'Account', {id: account})
    if (confirmed?.metadata?.name !== name || (confirmed?.metadata?.summary ?? '') !== summary) {
      throw new Error('The profile was sent, but the server has not confirmed it. Reload before saving again.')
    }
    return {...reply, ok: true}
  } catch (e) {
    return {...reply, error: e instanceof Error ? e.message : String(e)}
  }
}
