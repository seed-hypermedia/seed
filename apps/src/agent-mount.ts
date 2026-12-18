import type {Database} from 'bun:sqlite'
import {unpackHmId, type SeedClient} from '@seed-hypermedia/client'
import * as api from '@seed-hypermedia/apps-protocol'
import * as signedBlobs from '@seed-hypermedia/client/blobs'
import {stmt} from './statements'
import * as cbor from '@/cbor'
import {base58btc} from 'multiformats/bases/base58'
import {CID} from 'multiformats'
import {sha256} from 'multiformats/hashes/sha2'

/** Resolves a pre-mount server ID without changing the signed envelope. */
export function resolveAgentId(db: Database, id: string): string {
  return (
    stmt<{agent_id: string}, [string]>(db, 'SELECT agent_id FROM agent_id_aliases WHERE alias = ?').get(id)?.agent_id ??
    id
  )
}

type Adoption = {agent_id: string; document_id: string; genesis: string; blobs_cbor: Uint8Array}

function reservation(db: Database, agentId: string) {
  return stmt<Adoption, [string]>(db, 'SELECT * FROM agent_adoptions WHERE agent_id = ?').get(agentId)
}

function ownedAgentId(db: Database, accountId: string, agentId: string): string {
  const id = resolveAgentId(db, agentId)
  if (!stmt(db, 'SELECT id FROM agents WHERE id = ? AND account_id = ?').get([id, accountId])) {
    throw new Error('Only the agent owner can mount it')
  }
  return id
}

/** Checks that the proposed bundle contains one initial document and cannot repoint other paths. */
async function adoptionGenesis(
  target: NonNullable<ReturnType<typeof unpackHmId>>,
  blobs: api.AdoptAgent['blobs'],
): Promise<string> {
  if (
    !Array.isArray(blobs) ||
    blobs.length < 2 ||
    blobs.length > 3 ||
    blobs.some((blob) => !(blob?.data instanceof Uint8Array)) ||
    blobs.reduce((total, blob) => total + blob.data.byteLength, 0) > 262144
  ) {
    throw new Error('Expected a signed agent page creation bundle')
  }
  const decoded = await Promise.all(
    blobs.map(async (blob) => {
      const value = cbor.decode<signedBlobs.Blob & Record<string, unknown>>(blob.data)
      if (!(value?.signer instanceof Uint8Array) || !(value.sig instanceof Uint8Array) || !signedBlobs.verify(value)) {
        throw new Error('The agent page creation bundle has an invalid signature')
      }
      const digest = value.type === 'Capability' ? null : CID.createV1(0x71, await sha256.digest(blob.data)).toString()
      if (digest && blob.cid && digest !== blob.cid)
        throw new Error('The agent page creation bundle has an invalid CID')
      return {cid: blob.cid || digest, value}
    }),
  )
  const change = decoded.find(({value}) => value?.type === 'Change')
  const ref = decoded.find(({value}) => value?.type === 'Ref')?.value
  const capability = ref?.capability
  const space = ref?.space ?? ref?.signer
  if (
    !change ||
    !ref ||
    change.value.genesis ||
    change.value.deps ||
    typeof ref.path !== 'string' ||
    ref.path !== '/' + target.path!.join('/') ||
    !(space instanceof Uint8Array) ||
    base58btc.encode(space) !== target.uid ||
    CID.asCID(ref.genesisBlob)?.toString() !== change.cid ||
    !Array.isArray(ref.heads) ||
    ref.heads.length !== 1 ||
    CID.asCID(ref.heads[0])?.toString() !== change.cid ||
    ref.redirect ||
    (blobs.length === 3 &&
      !decoded.some(({cid, value}) => value?.type === 'Capability' && CID.asCID(capability)?.toString() === cid))
  ) {
    throw new Error('The signed blobs must create only the proposed agent page')
  }
  return change.cid!
}

/** Adopts a legacy agent using one durable reservation and one signed genesis across all clients. */
export async function adoptAgent(
  db: Database,
  client: SeedClient,
  accountId: string,
  action: api.AdoptAgent,
  beforeCommit?: () => void,
): Promise<string> {
  const {agentId} = action
  const current = ownedAgentId(db, accountId, agentId)
  if (current.startsWith('hm://')) return current
  let reserved = reservation(db, agentId)
  if (!reserved) {
    const target = mountTarget(action.documentId)
    if (target.uid !== accountId) throw new Error('Choose an agent page in your own space')
    const genesis = await adoptionGenesis(target, action.blobs)
    const resource = await client.request('Resource', target)
    const selection = db
      .transaction(() => {
        const current = ownedAgentId(db, accountId, agentId)
        if (current.startsWith('hm://')) return current
        const existing = reservation(db, agentId)
        if (existing) return existing
        if (resource.type !== 'not-found' || stmt(db, 'SELECT id FROM agents WHERE id = ?').get([target.id])) {
          throw new Error('A document already exists at the proposed agent page')
        }
        const row = {
          agent_id: agentId,
          document_id: target.id,
          genesis,
          blobs_cbor: cbor.encode(action.blobs.map(({cid, data}) => (cid ? {cid, data} : {data}))),
        }
        stmt(db, 'INSERT INTO agent_adoptions VALUES (?, ?, ?, ?)').run([
          row.agent_id,
          row.document_id,
          row.genesis,
          row.blobs_cbor,
        ])
        return row
      })
      .immediate()
    if (typeof selection === 'string') return selection
    reserved = selection
  }
  const documentId = reserved.document_id
  await mountAgent(db, client, accountId, {_: 'MountAgent', agentId, documentId}, beforeCommit, accountId, reserved)
  return documentId
}

/** Publishes/verifies the mount document, then changes all relational references atomically. */
export async function mountAgent(
  db: Database,
  client: SeedClient,
  accountId: string,
  action: api.MountAgent,
  beforeCommit?: () => void,
  signerId = accountId,
  adoption?: Adoption,
): Promise<void> {
  const assertDestination = () => {
    const current = ownedAgentId(db, accountId, action.agentId)
    if (current === action.documentId) return false
    if (current.startsWith('hm://')) throw new Error('This agent is already mounted')
    const target = stmt<{agent_id: string}, [string]>(
      db,
      'SELECT agent_id FROM agent_adoptions WHERE document_id = ?',
    ).get(action.documentId)
    if ((!adoption && reservation(db, action.agentId)) || (target && target.agent_id !== action.agentId)) {
      throw new Error('This agent page has a pending adoption. Reload or update the app and try again.')
    }
    if (stmt(db, 'SELECT id FROM agents WHERE id = ?').get([action.documentId])) {
      throw new Error('This document already represents another agent')
    }
    return true
  }
  if (!assertDestination()) return
  if (adoption) {
    const resource = await client.request('Resource', mountTarget(action.documentId))
    if (!assertDestination()) return
    if (resource.type === 'not-found') {
      await client.publish({blobs: cbor.decode<api.AdoptAgent['blobs']>(adoption.blobs_cbor)})
    } else if (resource.type !== 'document' || resource.document.genesis !== adoption.genesis) {
      throw new Error('The reserved agent page is occupied by a different document')
    }
  }
  const {name} = await verifyMountDocument(client, accountId, action, signerId, adoption?.genesis)
  // There is no await between the busy check and commit: a queue/trigger cannot start in between.
  db.transaction(() => {
    if (!assertDestination()) return
    beforeCommit?.()
    const busy = stmt<{id: string}, [string]>(
      db,
      "SELECT id FROM runs WHERE agent_id = ? AND status IN ('queued', 'claimed', 'running', 'waiting') LIMIT 1",
    ).get(action.agentId)
    if (busy) throw new Error('Wait for this agent’s running work to finish before mounting')
    if (adoption) stmt(db, 'DELETE FROM agent_adoptions WHERE agent_id = ?').run([action.agentId])
    db.run('PRAGMA defer_foreign_keys = ON')
    for (const table of MOUNT_REFERENCE_TABLES) {
      stmt(db, `UPDATE ${table} SET agent_id = ? WHERE agent_id = ?`).run([action.documentId, action.agentId])
    }
    retargetRunCompletedTriggers(db, accountId, action.agentId, action.documentId)
    stmt(db, 'UPDATE agents SET id = ?, updated_at = ? WHERE id = ? AND account_id = ?').run([
      action.documentId,
      Date.now(),
      action.agentId,
      accountId,
    ])
    stmt(db, 'INSERT INTO agent_id_aliases (alias, agent_id) VALUES (?, ?)').run([action.agentId, action.documentId])
    // The document's name attribute is the agent's name from here on.
    if (name) setStoredAgentName(db, action.documentId, name)
  }).immediate()
}

/** The document's `name` attribute, trimmed, when it has one. */
export function mountDocumentName(resource: {
  type: string
  document?: {metadata?: Record<string, unknown>}
}): string | undefined {
  if (resource.type !== 'document') return undefined
  const name = resource.document?.metadata?.name
  return typeof name === 'string' && name.trim() ? name.trim() : undefined
}

/** Rewrites only the stored definition's name; returns whether it changed. */
export function setStoredAgentName(db: Database, agentId: string, name: string): boolean {
  const row = stmt<{definition_cbor: Uint8Array}, [string]>(db, 'SELECT definition_cbor FROM agents WHERE id = ?').get(
    agentId,
  )
  if (!row) return false
  const definition = cbor.decode<api.AgentDefinition>(row.definition_cbor)
  if (definition.name === name) return false
  stmt(db, 'UPDATE agents SET definition_cbor = ?, updated_at = ? WHERE id = ?').run([
    cbor.encode({...definition, name}),
    Date.now(),
    agentId,
  ])
  return true
}

/** A mounted agent whose stored name was brought in step with its document. */
export type SyncedAgentName = {agentId: string; accountId: string; name: string}

/**
 * Brings every mounted agent's name in step with its document's `name` attribute: the document is
 * the agent's name, and renaming it (a title edit, published) is how an adopted agent is renamed.
 * Runs at server start (agents adopted before this rule catch up) and on a sweep afterwards. A
 * document that cannot be read, or that has no name, leaves the stored name alone; one agent's
 * failure never stops the others.
 */
export async function syncMountedAgentNames(
  db: Database,
  client: Pick<SeedClient, 'request'>,
  options: {agentIds?: string[]; signal?: AbortSignal} = {},
): Promise<SyncedAgentName[]> {
  const rows = options.agentIds
    ? options.agentIds.flatMap((id) =>
        stmt<{id: string; account_id: string}, [string]>(db, 'SELECT id, account_id FROM agents WHERE id = ?').all(id),
      )
    : stmt<{id: string; account_id: string}, []>(db, "SELECT id, account_id FROM agents WHERE id LIKE 'hm://%'").all()
  const synced: SyncedAgentName[] = []
  for (const row of rows) {
    if (options.signal?.aborted) break
    const target = unpackHmId(row.id)
    if (!target || !row.id.startsWith('hm://')) continue
    let name: string | undefined
    try {
      name = mountDocumentName(await client.request('Resource', target, {signal: options.signal}))
    } catch (error) {
      console.warn('[agents/mount] could not read the mount document for a name check', {
        agentId: row.id,
        error: error instanceof Error ? error.message : String(error),
      })
      continue
    }
    if (name && setStoredAgentName(db, row.id, name)) synced.push({agentId: row.id, accountId: row.account_id, name})
  }
  return synced
}

/**
 * A `run-completed` trigger names the agent it watches inside its source, not in a column, so
 * the rename has to rewrite those sources too (on any of the account's agents) or the trigger
 * silently stops matching once the watched agent's runs carry the new id.
 */
function retargetRunCompletedTriggers(db: Database, accountId: string, fromId: string, toId: string): void {
  const rows = stmt<{id: string; source_cbor: Uint8Array}, [string]>(
    db,
    'SELECT id, source_cbor FROM agent_triggers WHERE account_id = ?',
  ).all(accountId)
  for (const row of rows) {
    const source = cbor.decode<api.AgentTriggerSource>(row.source_cbor)
    if (source.type !== 'run-completed' || source.agentId !== fromId) continue
    stmt(db, 'UPDATE agent_triggers SET source_cbor = ? WHERE id = ?').run([
      cbor.encode({...source, agentId: toId}),
      row.id,
    ])
  }
}

/** Every table that names an agent by id and must follow a mount or unmount. */
const MOUNT_REFERENCE_TABLES = [
  'agent_collaborators',
  'agent_triggers',
  'sessions',
  'trigger_firings',
  'runs',
  'agent_drafts',
  'tool_documents',
  'session_continuations',
  'agent_id_aliases',
]

function mountTarget(documentId: string) {
  const target = unpackHmId(documentId)
  if (
    !target ||
    !target.path?.length ||
    target.version ||
    target.blockRef ||
    target.id !== documentId ||
    target.path.some((part) => part.startsWith(':'))
  ) {
    throw new Error('Choose a document path, without a version or view suffix')
  }
  return target
}

/** Verifies a mount's canonical path, published document and the caller's write authority. */
export async function verifyMountDocument(
  client: SeedClient,
  accountId: string,
  action: Pick<api.MountAgent, 'documentId' | 'blobs'>,
  signerId = accountId,
  genesis?: string,
): Promise<{name?: string}> {
  const target = mountTarget(action.documentId)
  if (action.blobs) {
    if (action.blobs.length > 16 || action.blobs.reduce((total, blob) => total + blob.data.byteLength, 0) > 262144) {
      throw new Error('Mount document is too large')
    }
    await client.publish({blobs: action.blobs})
  }
  const resource = await client.request('Resource', target)
  if (
    resource.type !== 'document' ||
    (genesis !== undefined && resource.document.genesis !== genesis) ||
    resource.document.metadata.type !== 'hm://hyper.media/agent' ||
    typeof resource.document.metadata.agentServerUrl !== 'string'
  ) {
    throw new Error('Publish an agent mount document at this location first')
  }
  if (!api.isMountableAgentServerUrl(resource.document.metadata.agentServerUrl)) {
    throw new Error('Use an HTTP or HTTPS app environment address without credentials.')
  }
  if (target.uid !== accountId) {
    const {capabilities} = await client.request('ListCapabilities', {targetId: target})
    const path = '/' + target.path!.join('/')
    if (
      !capabilities.some(
        (cap) =>
          (cap.delegate === accountId || cap.delegate === signerId) &&
          (cap.role === 'WRITER' || cap.role === 'AGENT') &&
          (cap.path === path ||
            (!cap.noRecursive && !cap.isExact && (!cap.path || cap.path === '/' || path.startsWith(cap.path + '/')))),
      )
    ) {
      throw new Error('You need write access to the mount document')
    }
  }
  return {name: mountDocumentName(resource)}
}
