#!/usr/bin/env bun
/**
 * Dry run of the stored-trigger migration (hm://z6MkiAKDcRSzQ4zPZfnJcS5HYx5MwgN6MU9foHihJGrhqNBj/notes/legacy-triggers-and-tool-memory):
 * lists every trigger that is still only a row on this server (no trigger document) and says what
 * the server will do with it when it retires stored triggers: publish it as a trigger document, or
 * delete it. It changes nothing.
 *
 *   bun scripts/trigger-migration-report.ts <path/to/agents.sqlite> [--days 14] [--json]
 *
 * Read-only and standalone (only bun:sqlite, with its own small CBOR reader), so it can be copied
 * into a server's container and run there against the live database; the trigger tables are small:
 *
 *   docker cp trigger-migration-report.ts agents-stable:/tmp/ &&
 *   docker exec agents-stable timeout 60 nice -n 19 bun /tmp/trigger-migration-report.ts /data/agents.sqlite
 */

import {Database} from 'bun:sqlite'

/** What the server does with a stored trigger when it retires them (`Service.retireStoredTriggers`). */
export type MigrationPlan = {
  /** One-word bucket, stable for counting. */
  kind:
    | 'delete-disabled'
    | 'delete-no-document'
    | 'delete-no-document-form'
    | 'publish'
    | 'publish-with-session-options'
    | 'publish-with-failure-session'
  /** What happens, in words. */
  action: string
  /** What publishing needs; without it the trigger is deleted too. */
  needs?: string
}

export type StoredTrigger = {
  id: string
  accountId: string
  agentId: string | null
  name: string
  enabled: boolean
  continuation: Record<string, unknown> | null
  lastFiredAt: number | null
}

/** Classifies one stored trigger as the server will treat it. Pure, so tests can check every bucket. */
export function planStoredTrigger(trigger: StoredTrigger): MigrationPlan {
  if (!trigger.agentId?.startsWith('hm://'))
    return {kind: 'delete-no-document', action: 'Deleted: its agent has no document.'}
  if (!trigger.enabled)
    return {kind: 'delete-disabled', action: 'Deleted, with a copy in the agent’s memory: it is off.'}
  const needs =
    "the agent's write access under its own document (granted on its People tab); without it the trigger is deleted, with a copy in the agent's memory"
  const continuation = trigger.continuation
  const kind = typeof continuation?.kind === 'string' ? continuation.kind : 'newThread'
  const tool = typeof continuation?.tool === 'string' ? continuation.tool : ''
  if (kind === 'script' || kind === 'wake' || (kind === 'tool' && !tool.startsWith('hm://')))
    return {
      kind: 'delete-no-document-form',
      action: `Deleted, with a copy in the agent’s memory under retired-triggers/: a ${
        kind === 'tool' ? `call of the built-in or MCP tool ${tool || '(unnamed)'}` : kind
      } has no document form. The agent rebuilds it as a tool resource that a trigger document calls.`,
    }
  if (kind === 'tool')
    return continuation?.onFailure === 'thread'
      ? {
          kind: 'publish-with-failure-session',
          action: 'Published as a trigger document calling the tool, with onFailure: "session".',
          needs,
        }
      : {kind: 'publish', action: 'Published as a trigger document calling the tool.', needs}
  const options = ['systemPrompt', 'includeAgentSystemPrompt', 'tools'].filter(
    (field) => continuation?.[field] !== undefined,
  )
  if (options.length)
    return {
      kind: 'publish-with-session-options',
      action: `Published as a session trigger document with session options (${options.join(', ')}).`,
      needs,
    }
  return {kind: 'publish', action: 'Published as a session trigger document with the same message.', needs}
}

// ---------------------------------------------------------------------------------------------
// A small canonical-CBOR reader: maps, lists, text, bytes, integers, floats, true/false/null and
// tags (the tag is dropped). Enough for trigger rows, without the app's dependencies.
function decodeCbor(bytes: Uint8Array): unknown {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 0
  const length = (info: number): number => {
    if (info < 24) return info
    if (info === 24) return view.getUint8(offset++)
    if (info === 25) return (offset += 2), view.getUint16(offset - 2)
    if (info === 26) return (offset += 4), view.getUint32(offset - 4)
    if (info === 27) return (offset += 8), Number(view.getBigUint64(offset - 8))
    throw new Error(`unsupported CBOR length ${info}`)
  }
  const item = (): unknown => {
    const initial = view.getUint8(offset++)
    const major = initial >> 5
    const info = initial & 31
    if (major === 7) {
      if (info === 20) return false
      if (info === 21) return true
      if (info === 22 || info === 23) return null
      if (info === 25) return (offset += 2), view.getFloat32(offset - 2) // half floats are rare in rows
      if (info === 26) return (offset += 4), view.getFloat32(offset - 4)
      if (info === 27) return (offset += 8), view.getFloat64(offset - 8)
      throw new Error(`unsupported CBOR simple ${info}`)
    }
    const n = length(info)
    if (major === 0) return n
    if (major === 1) return -1 - n
    if (major === 2) return (offset += n), bytes.slice(offset - n, offset)
    if (major === 3) return (offset += n), new TextDecoder().decode(bytes.subarray(offset - n, offset))
    if (major === 4) return Array.from({length: n}, item)
    if (major === 5) {
      const map: Record<string, unknown> = {}
      for (let index = 0; index < n; index++) map[String(item())] = item()
      return map
    }
    if (major === 6) return item()
    throw new Error(`unsupported CBOR major ${major}`)
  }
  return item()
}

function readStoredTriggers(db: Database): StoredTrigger[] {
  const rows = db
    .query(
      `SELECT id, account_id, agent_id, name, enabled, continuation_cbor, last_fired_at
       FROM agent_triggers WHERE document_id IS NULL ORDER BY account_id, agent_id, name`,
    )
    .all() as {
    id: string
    account_id: string
    agent_id: string | null
    name: string
    enabled: number
    continuation_cbor: Uint8Array | null
    last_fired_at: number | null
  }[]
  return rows.map((row) => ({
    id: row.id,
    accountId: row.account_id,
    agentId: row.agent_id,
    name: row.name,
    enabled: !!row.enabled,
    continuation: row.continuation_cbor
      ? (decodeCbor(new Uint8Array(row.continuation_cbor)) as Record<string, unknown>)
      : null,
    lastFiredAt: row.last_fired_at,
  }))
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const dbPath = args.find((arg) => !arg.startsWith('--'))
  if (!dbPath) {
    console.error('usage: bun trigger-migration-report.ts <agents.sqlite> [--days 14] [--json]')
    process.exit(2)
  }
  const daysIndex = args.indexOf('--days')
  const days = daysIndex >= 0 ? Number(args[daysIndex + 1]) : 14
  const db = new Database(dbPath, {readonly: true})
  const all = db.query(`SELECT COUNT(*) AS n, SUM(document_id IS NOT NULL) AS docs FROM agent_triggers`).get() as {
    n: number
    docs: number | null
  }
  const since = Date.now() - days * 24 * 3600 * 1000
  const planned = readStoredTriggers(db).map((trigger) => ({trigger, plan: planStoredTrigger(trigger)}))
  if (args.includes('--json')) {
    console.log(JSON.stringify(planned, null, 2))
    process.exit(0)
  }
  const buckets = new Map<string, {count: number; recent: number; action: string}>()
  for (const {trigger, plan} of planned) {
    const bucket = buckets.get(plan.kind) ?? {count: 0, recent: 0, action: plan.action}
    bucket.count++
    if (trigger.lastFiredAt && trigger.lastFiredAt >= since) bucket.recent++
    buckets.set(plan.kind, bucket)
  }
  const lines = [
    `# Stored-trigger migration dry run`,
    ``,
    `${dbPath}, ${new Date().toISOString()}. ${all.n} triggers: ${all.docs ?? 0} documents, ${
      planned.length
    } stored only.`,
    ``,
    `| What it becomes | Triggers | Fired in the last ${days} days |`,
    `| --- | --- | --- |`,
    ...[...buckets].map(([kind, bucket]) => `| ${kind} | ${bucket.count} | ${bucket.recent} |`),
    ``,
    `## Each stored trigger`,
    ``,
    ...planned.map(
      ({trigger, plan}) =>
        `- **${trigger.name}** (${trigger.agentId ?? 'no agent'}, ${trigger.enabled ? 'on' : 'off'}${
          trigger.lastFiredAt ? `, last fired ${new Date(trigger.lastFiredAt).toISOString().slice(0, 10)}` : ''
        }): ${plan.action}${plan.needs ? ` Needs ${plan.needs}.` : ''}`,
    ),
  ]
  console.log(lines.join('\n'))
}
