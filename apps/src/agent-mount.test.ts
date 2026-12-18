import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {generateNobleKeyPair, principalToString} from '@seed-hypermedia/client/blobs'
import {Database} from 'bun:sqlite'
import {describe, expect, test} from 'bun:test'
import {createDocumentBlobs, createSeedClient, unpackHmId, type SeedClient} from '@seed-hypermedia/client'
import {serialize} from 'superjson'
import * as sqlite from './sqlite'
import * as mount from './agent-mount'
import * as api from '@seed-hypermedia/apps-protocol'
import * as cbor from '@/cbor'

describe('mount server addresses', () => {
  test.each(['file:///agents', 'https://user:password@agents.example', 'not a URL'])(
    'rejects invalid address %s',
    (url) => {
      expect(api.isMountableAgentServerUrl(url)).toBe(false)
    },
  )
  test.each([
    'http://localhost:3051',
    'https://LOCALHOST.:3051',
    'http://agent.localhost',
    'http://127.0.0.1:3051',
    'http://127.5.4.3',
    'http://2130706433',
    'http://0x7f000001',
    'http://0.0.0.0',
    'http://10.0.0.2',
    'http://172.16.0.2',
    'http://172.31.255.254',
    'http://192.168.1.2',
    'http://169.254.1.2',
    'http://100.64.0.1',
    'http://[::1]:3051',
    'http://[::]',
    'http://[::ffff:127.0.0.1]',
    'http://[::ffff:192.168.1.1]',
    'http://[fd12::1]',
    'http://[fe80::1]',
    'http://yacht.local',
    'http://agents.internal',
    'http://yacht.home.arpa',
    'http://agents',
    'https://agents.example',
    'https://site.example/hm/api/agents',
    'http://8.8.8.8:3050',
    'http://172.32.0.1',
    'http://100.128.0.1',
    'https://[2606:4700:4700::1111]',
    'https://[::ffff:8.8.8.8]',
  ])('allows a local or hosted server address %s', (url) => {
    expect(api.isMountableAgentServerUrl(url)).toBe(true)
  })
})

function storedName(db: Database, agentId: string): string | undefined {
  const row = db.query('SELECT definition_cbor FROM agents WHERE id = ?').get(agentId) as {definition_cbor: Uint8Array}
  return cbor.decode<api.AgentDefinition>(row.definition_cbor).name
}

describe('mounted agent names', () => {
  test('follow the document name attribute, skipping unreadable or unnamed documents', async () => {
    const db = new Database(':memory:', {strict: true})
    sqlite.openWithDatabase(db)
    db.run("INSERT INTO accounts (id, created_at, updated_at) VALUES ('owner', 1, 1)")
    const definition = (name: string) => cbor.encode({name, systemPrompt: '', modelProvider: 'p', model: 'm'})
    const insert = db.prepare(
      "INSERT INTO agents (id, account_id, definition_cbor, state_dir, status, created_at, updated_at) VALUES (?, 'owner', ?, ?, 'idle', 1, 1)",
    )
    insert.run('hm://owner/renamed', definition('Old name'), '/a')
    insert.run('hm://owner/same', definition('Same'), '/b')
    insert.run('hm://owner/unnamed', definition('Kept'), '/c')
    insert.run('hm://owner/missing', definition('Also kept'), '/d')
    insert.run('orphan', definition('Orphan'), '/e')
    const names: Record<string, string | undefined> = {renamed: 'New name', same: 'Same', unnamed: ''}
    let requests = 0
    const hm = Bun.serve({
      port: 0,
      fetch: (request) => {
        requests += 1
        const key = (new URL(request.url).searchParams.get('id') ?? '').split('/').pop() ?? ''
        if (key === 'missing') return new Response('gone', {status: 500})
        return Response.json(
          serialize({
            type: 'document',
            id: unpackHmId(`hm://owner/${key}`),
            document: {
              authors: ['owner'],
              genesis: 'genesis',
              visibility: 'DEFAULT',
              metadata: {type: 'hm://hyper.media/agent', agentServerUrl: 'http://localhost:3051', name: names[key]},
            },
          }),
        )
      },
    })
    try {
      const client = createSeedClient(hm.url.origin)
      const synced = await mount.syncMountedAgentNames(db, client)
      expect(synced).toEqual([{agentId: 'hm://owner/renamed', accountId: 'owner', name: 'New name'}])
      expect(storedName(db, 'hm://owner/renamed')).toBe('New name')
      expect(storedName(db, 'hm://owner/same')).toBe('Same')
      expect(storedName(db, 'hm://owner/unnamed')).toBe('Kept')
      expect(storedName(db, 'hm://owner/missing')).toBe('Also kept')
      expect(storedName(db, 'orphan')).toBe('Orphan')
      // Only mounted agents are looked up; the orphan never reaches the server.
      expect(requests).toBe(4)
      // A second pass finds nothing to change.
      expect(await mount.syncMountedAgentNames(db, client)).toEqual([])
      // A targeted pass only reads the agents it was given.
      requests = 0
      names.same = 'Changed'
      expect(await mount.syncMountedAgentNames(db, client, {agentIds: ['hm://owner/same', 'orphan']})).toEqual([
        {agentId: 'hm://owner/same', accountId: 'owner', name: 'Changed'},
      ])
      expect(requests).toBe(1)
    } finally {
      hm.stop(true)
      sqlite.closeDatabase(db)
    }
  })
})

describe('mount document authorization', () => {
  test('requires a mount document and a covering write grant in another space', async () => {
    const db = new Database(':memory:', {strict: true})
    sqlite.openWithDatabase(db)
    db.run("INSERT INTO accounts (id, created_at, updated_at) VALUES ('owner', 1, 1)")
    db.run(
      "INSERT INTO agents (id, account_id, definition_cbor, state_dir, status, created_at, updated_at) VALUES ('legacy', 'owner', X'A0', '/original', 'idle', 1, 1)",
    )
    let metadata: Record<string, unknown> = {}
    let capabilities: Record<string, unknown>[] = []
    let content: unknown[] = []
    const documentId = 'hm://shared/team/helper'
    const hm = Bun.serve({
      port: 0,
      fetch: (request) =>
        Response.json(
          serialize(
            new URL(request.url).pathname.endsWith('/ListCapabilities')
              ? {capabilities}
              : {
                  type: 'document',
                  id: unpackHmId(documentId),
                  document: {authors: ['owner'], genesis: 'genesis', visibility: 'DEFAULT', metadata, content},
                },
          ),
        ),
    })
    const client = createSeedClient(hm.url.origin)
    const action = {_: 'MountAgent' as const, agentId: 'legacy', documentId}
    try {
      for (const invalid of ['hm://shared', `${documentId}/:settings`, `${documentId}?v=old`, `${documentId}#block`]) {
        await expect(mount.mountAgent(db, client, 'owner', {...action, documentId: invalid})).rejects.toThrow(
          'document path',
        )
      }
      await expect(mount.mountAgent(db, client, 'owner', action)).rejects.toThrow('mount document')
      for (const type of [undefined, 'hm://hyper.media/page']) {
        metadata = {type, agentServerUrl: 'http://localhost:3051'}
        await expect(mount.mountAgent(db, client, 'owner', action)).rejects.toThrow('mount document')
      }
      metadata = {type: 'hm://hyper.media/agent', agentServerUrl: 'http://localhost:3051'}
      // The document is the agent's home and its instructions: any content mounts.
      content = [{block: {id: 'body', type: 'Paragraph', text: 'You are a careful helper.', attributes: {}}}]
      for (const grant of [
        {delegate: 'stranger', path: '/team', role: 'WRITER'},
        {delegate: 'owner', path: '/team', role: 'READER'},
        {delegate: 'owner', path: '/tea', role: 'WRITER'},
        {delegate: 'owner', path: '/team', role: 'WRITER', isExact: true},
      ]) {
        capabilities = [grant]
        await expect(mount.mountAgent(db, client, 'owner', action)).rejects.toThrow('write access')
        expect(db.query('SELECT id FROM agents').get()).toEqual({id: 'legacy'})
      }
      capabilities = [{delegate: 'owner', path: '/team', role: 'WRITER'}]
      await expect(
        mount.mountAgent(db, client, 'owner', action, () => {
          throw new Error('Upload started')
        }),
      ).rejects.toThrow('Upload started')
      // A trigger watching this agent's runs names it inside its source; that follows the id too.
      db.query(
        `INSERT INTO agent_triggers (id, account_id, agent_id, name, enabled, source_cbor, prompt, created_at, updated_at)
         VALUES ('watch', 'owner', 'legacy', 'Watch', 1, ?, '', 1, 1)`,
      ).run(cbor.encode({type: 'run-completed', agentId: 'legacy', status: 'succeeded'}))
      const watchedAgent = () =>
        cbor.decode<api.AgentTriggerSource & {agentId?: string}>(
          (db.query('SELECT source_cbor FROM agent_triggers WHERE id = ?').get('watch') as {source_cbor: Uint8Array})
            .source_cbor,
        ).agentId
      metadata = {...metadata, name: '  Team helper '}
      await mount.mountAgent(db, client, 'owner', action)
      expect(mount.resolveAgentId(db, 'legacy')).toBe(documentId)
      expect(watchedAgent()).toBe(documentId)
      // The document's name attribute names the agent from the mount on.
      expect(storedName(db, documentId)).toBe('Team helper')
      expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
      await expect(
        mount.mountAgent(db, client, 'owner', {...action, agentId: documentId, documentId: 'hm://shared/team/other'}),
      ).rejects.toThrow('already mounted')
    } finally {
      hm.stop(true)
      sqlite.closeDatabase(db)
    }
  })
})

async function adoptionFixture() {
  const key = generateNobleKeyPair()
  const owner = principalToString(key.principal)
  const signer = {getPublicKey: async () => key.principal, sign: key.sign.bind(key)}
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-adopt-'))
  const open = () => {
    const result = sqlite.open(path.join(dir, 'server.sqlite'))
    if (!result.ok) throw new Error('Could not open test database')
    return result.db
  }
  const db = open()
  db.run('INSERT INTO accounts (id, created_at, updated_at) VALUES (?, 1, 1)', [owner])
  db.run(
    "INSERT INTO agents (id, account_id, definition_cbor, state_dir, status, created_at, updated_at) VALUES ('legacy', ?, X'A0', '/original', 'idle', 1, 1)",
    [owner],
  )
  const refKey = (blobs: api.AdoptAgent['blobs']) => Buffer.from(blobs.at(-1)!.data).toString('base64')
  const byRef = new Map<string, {documentId: string; genesis: string}>()
  async function propose(slug: string): Promise<api.AdoptAgent> {
    const documentId = `hm://${owner}/${slug}`
    const created = await createDocumentBlobs(signer, {
      space: owner,
      path: '/' + slug,
      ops: [{type: 'SetAttributes', attrs: [{key: ['name'], value: 'Helper'}]}],
    })
    const blobs = created.blobs
    byRef.set(refKey(blobs), {documentId, genesis: created.genesis})
    return {_: 'AdoptAgent', agentId: 'legacy', documentId, blobs}
  }
  const documents = new Map<string, string>()
  const published = new Set<string>()
  const client = (): SeedClient =>
    ({
      request: async (_key: string, target: {id: string}) => {
        const genesis = documents.get(target.id)
        if (!genesis) return {type: 'not-found'}
        return {
          type: 'document',
          document: {
            genesis,
            metadata: {name: 'Helper', type: 'hm://hyper.media/agent', agentServerUrl: 'https://agents.example'},
          },
        }
      },
      publish: async ({blobs}: {blobs: api.AdoptAgent['blobs']}) => {
        const ref = refKey(blobs)
        const {documentId, genesis} = byRef.get(ref)!
        published.add(ref)
        documents.set(documentId, genesis)
      },
    }) as unknown as SeedClient
  const assertLinked = (connection: Database, documentId: string) => {
    expect(connection.query('SELECT id FROM agents').all()).toEqual([{id: documentId}])
    expect(connection.query('SELECT * FROM agent_id_aliases').all()).toEqual([{alias: 'legacy', agent_id: documentId}])
    expect(connection.query('SELECT * FROM agent_adoptions').all()).toEqual([])
    expect(documents.size).toBe(2)
    expect(published.size).toBe(1)
    expect(documents.get(`hm://${owner}/notes`)).toBe('unrelated')
  }
  documents.set(`hm://${owner}/notes`, 'unrelated')
  return {
    db,
    open,
    owner,
    propose,
    documents,
    client,
    assertLinked,
    cleanup: () => fs.rmSync(dir, {recursive: true, force: true}),
  }
}

describe('durable legacy adoption', () => {
  test('independent clients with different proposals publish one genesis and create one binding', async () => {
    const f = await adoptionFixture()
    const second = f.open()
    try {
      const a = await f.propose('helper')
      const b = await f.propose('helper-2')
      const ids = await Promise.all([
        mount.adoptAgent(f.db, f.client(), f.owner, a),
        mount.adoptAgent(second, f.client(), f.owner, b),
      ])
      expect(ids[0]).toBe(ids[1])
      f.assertLinked(second, ids[0]!)
    } finally {
      sqlite.closeDatabase(second)
      sqlite.closeDatabase(f.db)
      f.cleanup()
    }
  })

  test('a fresh client and reopened runtime recover a published page without relinking an old proposal', async () => {
    const f = await adoptionFixture()
    let db = f.db
    try {
      await expect(mount.adoptAgent(db, f.client(), f.owner, await f.propose('notes'))).rejects.toThrow(
        'already exists',
      )
      const first = await f.propose('helper')
      await expect(
        mount.adoptAgent(db, f.client(), f.owner, first, () => {
          throw new Error('Interrupted before linking')
        }),
      ).rejects.toThrow('Interrupted before linking')
      expect(f.documents.has(first.documentId)).toBe(true)
      sqlite.closeDatabase(db)
      db = f.open()
      const retry = await f.propose('another-page')
      await expect(
        mount.mountAgent(db, f.client(), f.owner, {
          _: 'MountAgent',
          agentId: retry.agentId,
          documentId: retry.documentId,
        }),
      ).rejects.toThrow('pending adoption')
      expect(await mount.adoptAgent(db, f.client(), f.owner, retry)).toBe(first.documentId)
      f.assertLinked(db, first.documentId)
    } finally {
      sqlite.closeDatabase(db)
      f.cleanup()
    }
  })
})
