/**
 * Puts an agent that has no document into an app environment's database, the way one was left
 * there before agents were documents. A running server refuses to create such an agent, so a test
 * that needs one (to watch the apps give it a document) runs this before starting the server.
 *
 * Run from `apps/`, with nothing else holding the database:
 *   SEED_PATH_DB=… SEED_DATA_DIR=… SEED_HM_URL=… SEED_OWNER_KEY=<hex seed> SEED_MODEL_URL=… \
 *     bun scripts/seed-agent-without-document.ts
 * Prints `{agentId, sessionId}` as one JSON line.
 */
import process from 'node:process'
import * as blobs from '@shm/shared/blobs'
import type * as api from '../src/api'
import * as apisvc from '../src/api-service'
import * as sqlite from '../src/sqlite'

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}

const owner = blobs.nobleKeyPairFromSeed(Uint8Array.from(Buffer.from(required('SEED_OWNER_KEY'), 'hex')))
const opened = sqlite.open(required('SEED_PATH_DB'))
if (!opened.ok) throw new Error('The database has a schema this build cannot open')
// No `requireAgentDocument`: this is the one place an agent without a document is still made.
const svc = new apisvc.Service(opened.db, required('SEED_DATA_DIR'), {
  hmServerUrl: required('SEED_HM_URL'),
  runQueue: {maxConcurrentModelRuns: 0},
})
const send = async (action: api.UnsignedAgentAction) => svc.message(await apisvc.createSignedEnvelope(owner, {action}))

try {
  await send({_: 'SetSecret', name: 'test-key', value: new TextEncoder().encode('test-key-not-used')})
  await send({
    _: 'SetModelProvider',
    name: 'test',
    provider: {type: 'custom', baseUrl: required('SEED_MODEL_URL'), secretRefs: {apiKey: 'test-key'}},
  })
  const identity = await send({_: 'CreateSigningIdentity', label: 'Mount test agent'})
  if (identity._ !== 'CreateSigningIdentityResponse') throw new Error('Identity creation failed')
  const agent = await send({
    _: 'CreateAgent',
    definition: {
      name: 'Mount test agent',
      systemPrompt: 'Test agent',
      modelProvider: 'test',
      model: 'test',
      tools: [],
      signingKey: identity.identity.name,
    },
  })
  if (agent._ !== 'CreateAgentResponse') throw new Error('Agent creation failed')
  const session = await send({_: 'CreateSession', agentId: agent.agentId})
  if (session._ !== 'CreateSessionResponse') throw new Error('Session creation failed')
  await send({_: 'UpdateSession', sessionId: session.sessionId, title: 'Existing conversation'})
  await send({_: 'WriteAgentMemoryFile', agentId: agent.agentId, path: 'notes.md', content: 'Preserve this memory'})
  console.log(JSON.stringify({agentId: agent.agentId, sessionId: session.sessionId}))
} finally {
  svc.stopRunQueue()
  sqlite.closeDatabase(opened.db)
}
process.exit(0)
