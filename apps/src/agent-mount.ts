import type {Database} from 'bun:sqlite'
import {SeedClientError, unpackHmId, type SeedClient} from '@seed-hypermedia/client'
import * as api from '@seed-hypermedia/apps-protocol'
import type {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {APIError} from '@/api'
import {stmt} from './statements'
import * as cbor from '@/cbor'

/** Resolves a pre-mount server ID without changing the signed envelope. */
export function resolveAgentId(db: Database, id: string): string {
  return (
    stmt<{agent_id: string}, [string]>(db, 'SELECT agent_id FROM agent_id_aliases WHERE alias = ?').get(id)?.agent_id ??
    id
  )
}

/** Publishes/verifies the mount document, then changes all relational references atomically. */
export async function mountAgent(
  db: Database,
  client: SeedClient,
  accountId: string,
  action: api.MountAgent,
  beforeCommit?: () => void,
  signerId = accountId,
): Promise<void> {
  const existing = stmt<{id: string}, [string, string]>(
    db,
    'SELECT id FROM agents WHERE id = ? AND account_id = ?',
  ).get(action.agentId, accountId)
  if (!existing) throw new Error('Only the agent owner can mount it')
  if (action.agentId === action.documentId) return
  if (action.agentId.startsWith('hm://')) throw new Error('This agent is already mounted')
  const occupied = stmt<{id: string}, [string]>(db, 'SELECT id FROM agents WHERE id = ?').get(action.documentId)
  if (occupied) throw new Error('This document already represents another agent')
  const {name} = await verifyMountDocument(client, accountId, action, signerId)
  // There is no await between the busy check and commit: a queue/trigger cannot start in between.
  db.transaction(() => {
    beforeCommit?.()
    if (!stmt(db, 'SELECT id FROM agents WHERE id = ? AND account_id = ?').get([action.agentId, accountId])) {
      throw new Error('The agent changed while mounting. Reload and try again.')
    }
    const busy = stmt<{id: string}, [string]>(
      db,
      "SELECT id FROM runs WHERE agent_id = ? AND status IN ('queued', 'claimed', 'running', 'waiting') LIMIT 1",
    ).get(action.agentId)
    if (busy) throw new Error('Wait for this agent’s running work to finish before mounting')
    if (stmt<{id: string}, [string]>(db, 'SELECT id FROM agents WHERE id = ?').get(action.documentId)) {
      throw new Error('This document already represents another agent')
    }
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
  })()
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
  client: Pick<SeedClient, 'request'> | ((owner: string, id: string) => Pick<SeedClient, 'request'>),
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
      const reader = typeof client === 'function' ? client(row.account_id, row.id) : client
      name = mountDocumentName(await reader.request('Resource', target, {signal: options.signal}))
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

// The HM API reports a denial either as an HTTP error or as an error resource.
// Registration and subsequent turns must both stop before using the document.
export async function readMountDocument(client: SeedClient, target: UnpackedHypermediaId) {
  const denied = () =>
    new APIError(403, 'The agent account cannot read its document. Grant it access to the private space.')
  const resource = await client.request('Resource', target).catch((error) => {
    if (error instanceof SeedClientError && (error.status === 401 || error.status === 403)) throw denied()
    throw error
  })
  if (
    resource.type === 'error' &&
    /permission.denied|unauthenticated|access to private documents/i.test(resource.message)
  )
    throw denied()
  return resource
}

/** Verifies a mount's canonical path, published document and the caller's write authority. */
export async function verifyMountDocument(
  client: SeedClient,
  accountId: string,
  action: Pick<api.MountAgent, 'documentId' | 'blobs'>,
  signerId = accountId,
): Promise<{name?: string}> {
  const target = unpackHmId(action.documentId)
  if (
    !target ||
    !target.path?.length ||
    target.version ||
    target.blockRef ||
    target.id !== action.documentId ||
    target.path.some((part) => part.startsWith(':'))
  ) {
    throw new Error('Choose a document path, without a version or view suffix')
  }
  if (action.blobs) {
    if (action.blobs.length > 16 || action.blobs.reduce((total, blob) => total + blob.data.byteLength, 0) > 262144) {
      throw new Error('Mount document is too large')
    }
    await client.publish({blobs: action.blobs})
  }
  const resource = await readMountDocument(client, target)
  if (
    resource.type !== 'document' ||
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
    const path = '/' + target.path.join('/')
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
