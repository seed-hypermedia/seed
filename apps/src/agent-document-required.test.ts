import {Database} from 'bun:sqlite'
import {describe, expect, test} from 'bun:test'
import type * as api from '@/api'
import * as apisvc from '@/api-service'
import * as sqlite from '@/sqlite'
import * as blobs from '@shm/shared/blobs'
import {unpackHmId} from '@seed-hypermedia/client'
import {serialize} from 'superjson'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

/**
 * Agents are documents (the `requireAgentDocument` option, on in every deployment). An agent is
 * created at a document or not at all, and an agent from before that rule is dormant until its
 * owner's app gives it a document: it can be read and mounted, and nothing else.
 */

const definition: api.AgentDefinition = {name: 'Helper', systemPrompt: 'ok', modelProvider: 'openai', model: 'gpt'}

function setup() {
  const db = new Database(':memory:', {create: true, strict: true})
  const opened = sqlite.openWithDatabase(db)
  if (!opened.ok) throw new Error('unexpected schema mismatch')
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-agents-document-required-'))
  const owner = blobs.generateNobleKeyPair()
  const ownerId = blobs.principalToString(owner.principal)
  const documentId = `hm://${ownerId}/helper`
  // The owner's Hypermedia node: it has the agent's document, in the owner's own space.
  const hm = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json(
        serialize({
          type: 'document',
          id: unpackHmId(documentId),
          document: {
            authors: [ownerId],
            genesis: 'test-genesis',
            visibility: 'DEFAULT',
            metadata: {type: 'hm://hyper.media/agent', agentServerUrl: 'http://localhost:3051', name: 'Helper'},
          },
        }),
      ),
  })
  const service = (requireAgentDocument: boolean) => {
    const svc = new apisvc.Service(db, dataDir, {
      hmServerUrl: hm.url.origin,
      runQueue: {maxConcurrentModelRuns: 0},
      requireAgentDocument,
    })
    const send = async (action: api.UnsignedAgentAction) =>
      svc.message(await apisvc.createSignedEnvelope(owner, {action}))
    return {svc, send}
  }
  const cleanup = () => {
    hm.stop(true)
    sqlite.closeDatabase(db)
    fs.rmSync(dataDir, {recursive: true, force: true})
  }
  return {db, documentId, service, cleanup}
}

describe('agents are documents', () => {
  test('an agent is created at a document or not at all', async () => {
    const {db, documentId, service, cleanup} = setup()
    const {svc, send} = service(true)
    try {
      await send({_: 'SetModelProvider', name: 'openai', provider: {type: 'openai'}})
      await expect(send({_: 'CreateAgent', definition})).rejects.toThrow('created as a document')
      expect(db.query('SELECT count(*) AS count FROM agents').get()).toEqual({count: 0})

      expect(await send({_: 'CreateAgent', definition, mount: {documentId}})).toEqual({
        _: 'CreateAgentResponse',
        agentId: documentId,
      })
      const session = await send({_: 'CreateSession', agentId: documentId})
      expect(session._).toBe('CreateSessionResponse')
    } finally {
      svc.stopRunQueue()
      cleanup()
    }
  })

  test('an agent without a document is dormant until it is given one', async () => {
    const {documentId, service, cleanup} = setup()
    // The agent and one of its chats date from a server that still made agents without documents.
    const before = service(false)
    await before.send({_: 'SetModelProvider', name: 'openai', provider: {type: 'openai'}})
    const created = await before.send({_: 'CreateAgent', definition})
    if (created._ !== 'CreateAgentResponse') throw new Error('unexpected response')
    const legacyId = created.agentId
    const oldChat = await before.send({_: 'CreateSession', agentId: legacyId})
    if (oldChat._ !== 'CreateSessionResponse') throw new Error('unexpected response')
    before.svc.stopRunQueue()

    const {svc, send} = service(true)
    try {
      // Its owner still finds it and reads it, so the app can move it.
      const listed = await send({_: 'ListAgents'})
      if (listed._ !== 'ListAgentsResponse') throw new Error('unexpected response')
      expect(listed.agents.map((agent) => agent.id)).toEqual([legacyId])
      expect(await send({_: 'GetAgent', agentId: legacyId})).toMatchObject({agent: {id: legacyId}})
      expect(await send({_: 'GetSession', sessionId: oldChat.sessionId})).toMatchObject({_: 'GetSessionResponse'})

      // Nobody starts work with it.
      await expect(send({_: 'CreateSession', agentId: legacyId})).rejects.toThrow('no page in a space')
      await expect(
        send({_: 'MessageSession', sessionId: oldChat.sessionId, content: [{type: 'text', text: 'Hello?'}]}),
      ).rejects.toThrow('no page in a space')

      // Given a document, it is an agent like any other, with its chats.
      expect(await send({_: 'MountAgent', agentId: legacyId, documentId})).toMatchObject({agent: {id: documentId}})
      expect((await send({_: 'CreateSession', agentId: documentId}))._).toBe('CreateSessionResponse')
      // The id it had before still names it.
      expect((await send({_: 'CreateSession', agentId: legacyId}))._).toBe('CreateSessionResponse')
      expect(await send({_: 'GetSession', sessionId: oldChat.sessionId})).toMatchObject({
        session: {agentId: documentId},
      })
    } finally {
      svc.stopRunQueue()
      cleanup()
    }
  })

  test('an agent cannot be taken out of its document', async () => {
    const {documentId, service, cleanup} = setup()
    const {svc, send} = service(true)
    try {
      await send({_: 'SetModelProvider', name: 'openai', provider: {type: 'openai'}})
      await send({_: 'CreateAgent', definition, mount: {documentId}})
      const unmount = {_: 'UnmountAgent', agentId: documentId} as unknown as api.UnsignedAgentAction
      await expect(send(unmount)).rejects.toThrow('Unsupported action')
      expect(await send({_: 'GetAgent', agentId: documentId})).toMatchObject({agent: {id: documentId}})
    } finally {
      svc.stopRunQueue()
      cleanup()
    }
  })
})
