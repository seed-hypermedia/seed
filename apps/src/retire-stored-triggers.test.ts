import {Database} from 'bun:sqlite'
import {afterEach, describe, expect, mock, test} from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {serialize} from 'superjson'
import type * as api from '@/api'
import * as apisvc from '@/api-service'
import * as agentMemory from '@/agent-memory'
import * as cbor from '@/cbor'
import * as sqlite from '@/sqlite'
import * as blobs from '@shm/shared/blobs'
import {unpackHmId} from '@seed-hypermedia/client'

const VERSION = 'bafyreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy'
const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

/** A service with one owner account, a mounted agent at `hm://<space>/maple` and a legacy agent. */
function setup(options: {agentSigningKey?: 'owner' | 'stranger'} = {}) {
  const db = new Database(':memory:', {create: true, strict: true})
  if (!sqlite.openWithDatabase(db).ok) throw new Error('unexpected schema mismatch')
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-retire-stored-test-'))
  const owner = blobs.generateNobleKeyPair()
  const space = blobs.principalToString(owner.principal)
  const svc = new apisvc.Service(db, dataDir, {hmServerUrl: 'https://hm.test', runQueue: {maxConcurrentModelRuns: 0}})
  const now = Date.now()
  db.query('INSERT OR IGNORE INTO accounts (id, created_at, updated_at) VALUES (?, ?, ?)').run(space, now, now)
  const agentUrl = `hm://${space}/maple`
  const stateDir = path.join(dataDir, 'maple')
  const legacyDir = path.join(dataDir, 'legacy')
  fs.mkdirSync(stateDir, {recursive: true})
  fs.mkdirSync(legacyDir, {recursive: true})
  const insertAgent = (id: string, dir: string, definition: Record<string, unknown>) =>
    db
      .query(
        `INSERT INTO agents (id, account_id, definition_cbor, state_dir, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, space, cbor.encode(definition), dir, 'idle', now, now)
  insertAgent(agentUrl, stateDir, {
    name: 'Maple',
    modelProvider: 'p',
    model: 'm',
    systemPrompt: 'Be **kind**.',
    // A key the server does not hold: publishing needs one it does, so these tests never sign.
    ...(options.agentSigningKey === 'stranger' ? {signingKeys: ['missing-key'], signingKey: 'missing-key'} : {}),
  })
  insertAgent('legacy-agent', legacyDir, {name: 'Legacy', modelProvider: 'p', model: 'm', systemPrompt: 'Old.'})
  /** Gives the agent a signing key of its own (not the space owner's), which holds no capability. */
  const giveAgentKey = async () => {
    const seed = crypto.getRandomValues(new Uint8Array(32))
    const imported = (await svc.message(
      await apisvc.createSignedEnvelope(owner, {
        action: {_: 'ImportSigningIdentity', seed, label: 'Maple key'} as never,
      }),
    )) as {identity: {name: string}}
    const row = db.query('SELECT definition_cbor AS d FROM agents WHERE id = ?').get(agentUrl) as {d: Uint8Array}
    db.query('UPDATE agents SET definition_cbor = ? WHERE id = ?').run(
      cbor.encode({
        ...cbor.decode<Record<string, unknown>>(row.d),
        signingKeys: [imported.identity.name],
        signingKey: imported.identity.name,
      }),
      agentUrl,
    )
  }
  return {db, svc, space, agentUrl, stateDir, legacyDir, dataDir, giveAgentKey}
}

/** Answers the agent document (with `content`) and nothing else. */
function serveAgentDocument(agentUrl: string, space: string, content: unknown[] = []) {
  const requests: string[] = []
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    const href = decodeURIComponent(url instanceof Request ? url.url : String(url))
    requests.push(href)
    if (href.includes('/api/ListCapabilities')) return Response.json(serialize({capabilities: []}))
    if (href.includes('/api/Resource') && href.includes('/maple') && !href.includes('/maple/'))
      return Response.json(
        serialize({
          type: 'document',
          id: unpackHmId(agentUrl),
          document: {
            content,
            metadata: {name: 'Maple', type: 'hm://hyper.media/agent'},
            version: VERSION,
            genesis: VERSION,
            account: space,
            authors: [space],
            path: '/maple',
            createTime: '',
            updateTime: '',
            visibility: 'PUBLIC',
          },
        }),
      )
    if (href.includes('/api/Resource')) return Response.json(serialize({type: 'not-found', id: null}))
    throw new Error(`Unexpected fetch: ${href}`)
  }) as unknown as typeof fetch
  return requests
}

const mention: api.AgentTriggerSource = {type: 'user-mention', mentionedAccounts: ['self']}
const triggerIds = (db: Database) =>
  (db.query('SELECT id FROM agent_triggers ORDER BY name').all() as {id: string}[]).map((row) => row.id)

describe('retiring triggers stored only on the server', () => {
  test('a trigger with no document form, a disabled one, and a legacy agent’s are deleted; a mounted agent keeps a copy', async () => {
    const {db, svc, space, agentUrl, stateDir, legacyDir} = setup({agentSigningKey: 'stranger'})
    serveAgentDocument(agentUrl, space)
    const script = 'export default async function (input, ctx) { return {ok: true} }'
    const scripted = apisvc.storeAgentTrigger(db, space, agentUrl, {
      name: 'Hourly check',
      source: {type: 'schedule', schedule: {kind: 'interval', every: 1, unit: 'hours'}},
      prompt: 'The check failed.',
      continuation: {kind: 'script', script, onFailure: 'thread'},
    }).trigger
    const builtin = apisvc.storeAgentTrigger(db, space, agentUrl, {
      name: 'Memory guard',
      source: {type: 'schedule', schedule: {kind: 'interval', every: 1, unit: 'hours'}},
      continuation: {kind: 'tool', tool: 'read', input: {address: '~/memory/'}},
    }).trigger
    const disabled = apisvc.storeAgentTrigger(db, space, agentUrl, {
      name: 'Old mentions',
      enabled: false,
      source: mention,
      prompt: 'Reply.',
    }).trigger
    const legacy = apisvc.storeAgentTrigger(db, space, 'legacy-agent', {
      name: 'Legacy mentions',
      source: mention,
      prompt: 'Reply.',
    }).trigger

    const retired = await svc.retireStoredTriggers()

    expect(retired).toEqual({published: 0, deleted: 4})
    expect(triggerIds(db)).toEqual([])
    const kept = (id: string) => {
      const file = agentMemory
        .listMemoryDir(stateDir, 'retired-triggers')
        .entries.find((entry) => entry.path.endsWith(`${id.slice(0, 8)}.json`))
      return file ? JSON.parse(agentMemory.readMemoryFile(stateDir, file.path).content ?? 'null') : null
    }
    expect(kept(scripted.id)).toMatchObject({
      name: 'Hourly check',
      continuation: {kind: 'script', script, onFailure: 'thread'},
      note: expect.stringContaining('no document form'),
    })
    expect(kept(builtin.id)?.note).toContain('built-in or MCP tool read')
    expect(kept(disabled.id)?.note).toContain('it was disabled')
    // A legacy agent has no document to rebuild them under: nothing is kept for it.
    expect(fs.existsSync(path.join(legacyDir, 'memory', 'retired-triggers'))).toBe(false)
    expect(legacy.id).toBeTruthy()
  })

  test('a new agent’s trigger waits for write access; an old one whose agent cannot publish is deleted', async () => {
    const {db, svc, space, agentUrl, giveAgentKey} = setup()
    serveAgentDocument(agentUrl, space)
    // The agent signs as an account other than the space owner, and holds no capability there.
    await giveAgentKey()
    const fresh = apisvc.storeAgentTrigger(db, space, agentUrl, {name: 'Fresh', source: mention, prompt: 'Reply.'})
    const old = apisvc.storeAgentTrigger(db, space, agentUrl, {name: 'Old', source: mention, prompt: 'Reply.'})
    db.query('UPDATE agent_triggers SET created_at = ? WHERE id = ?').run(Date.now() - 2 * 60 * 60_000, old.trigger.id)

    const retired = await svc.retireStoredTriggers()

    expect(retired).toEqual({published: 0, deleted: 1})
    expect(triggerIds(db)).toEqual([fresh.trigger.id])
  })

  test('a network failure leaves the trigger to be tried again', async () => {
    const {db, svc, space, agentUrl, giveAgentKey} = setup()
    await giveAgentKey()
    globalThis.fetch = mock(async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const stored = apisvc.storeAgentTrigger(db, space, agentUrl, {name: 'Mentions', source: mention, prompt: 'Reply.'})
    expect(await svc.retireStoredTriggers()).toEqual({published: 0, deleted: 0})
    expect(triggerIds(db)).toEqual([stored.trigger.id])
  })
})

describe('instructions of agents that are documents', () => {
  test('the document’s own instructions win: the stored copy is dropped, and a legacy agent keeps its own', async () => {
    const {db, svc, space, agentUrl} = setup()
    serveAgentDocument(agentUrl, space, [
      {block: {id: 'p1', type: 'Paragraph', text: 'Document instructions', annotations: []}, children: []},
    ])
    expect(await svc.moveStoredInstructionsToDocuments()).toBe(1)
    const definitionOf = (id: string) =>
      cbor.decode<Record<string, unknown>>(
        (db.query('SELECT definition_cbor AS d FROM agents WHERE id = ?').get(id) as {d: Uint8Array}).d,
      )
    expect(definitionOf(agentUrl).systemPrompt).toBeUndefined()
    expect(definitionOf('legacy-agent').systemPrompt).toBe('Old.')
    // Nothing is left to move.
    expect(await svc.moveStoredInstructionsToDocuments()).toBe(0)
  })

  test('instructions an agent cannot publish are kept in its memory and dropped', async () => {
    const {db, svc, space, agentUrl, stateDir} = setup({agentSigningKey: 'stranger'})
    serveAgentDocument(agentUrl, space)
    expect(await svc.moveStoredInstructionsToDocuments()).toBe(1)
    const kept = agentMemory.readMemoryFile(stateDir, 'retired-instructions.md').content ?? ''
    expect(kept).toContain('Be **kind**.')
    expect(kept).toContain(agentUrl)
    const definition = cbor.decode<Record<string, unknown>>(
      (db.query('SELECT definition_cbor AS d FROM agents WHERE id = ?').get(agentUrl) as {d: Uint8Array}).d,
    )
    expect(definition.systemPrompt).toBeUndefined()
  })

  test('the network failing leaves the stored instructions in place', async () => {
    const {db, svc, agentUrl, giveAgentKey} = setup()
    await giveAgentKey()
    globalThis.fetch = mock(async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    expect(await svc.moveStoredInstructionsToDocuments()).toBe(0)
    const definition = cbor.decode<Record<string, unknown>>(
      (db.query('SELECT definition_cbor AS d FROM agents WHERE id = ?').get(agentUrl) as {d: Uint8Array}).d,
    )
    expect(definition.systemPrompt).toBe('Be **kind**.')
  })
})
