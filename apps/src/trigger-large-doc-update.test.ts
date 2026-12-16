import {afterEach, describe, expect, test} from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as blobs from '@shm/shared/blobs'
import type * as api from '@/api'
import * as apisvc from '@/api-service'
import * as sqlite from '@/sqlite'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

const SITE = 'hm://z6Mksite'
/** Well over the 64 KB a client may put in one message. */
const LONG_TEXT_BYTES = 120 * 1024

async function harness() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'trigger-large-doc-update-'))
  const opened = sqlite.open(path.join(directory, 'test.db'))
  if (!opened.ok) throw new Error('schema mismatch')
  const db = opened.db
  // No network in this test: the document lookup and the model call both fail fast.
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response('not found', {status: 404})) as unknown as typeof fetch
  const service = new apisvc.Service(db, directory, {})
  const account = blobs.generateNobleKeyPair()
  const accountId = blobs.principalToString(account.principal)
  const send = async (action: api.UnsignedAgentAction) =>
    service.message(await apisvc.createSignedEnvelope(account, {action}))
  await send({_: 'SetModelProvider', name: 'openai', provider: {type: 'openai'}})
  const created = await send({
    _: 'CreateAgent',
    definition: {name: 'Watcher', systemPrompt: 'ok', modelProvider: 'openai', model: 'gpt'},
  })
  if (created._ !== 'CreateAgentResponse') throw new Error('unexpected response')
  cleanups.push(() => {
    service.stopRunQueue()
    sqlite.closeDatabase(db)
    fs.rmSync(directory, {recursive: true, force: true})
    globalThis.fetch = originalFetch
  })
  return {db, service, send, accountId, agentId: created.agentId}
}

describe('messages larger than the client limit', () => {
  test('a trigger fires on a document update too long for a client message', async () => {
    const h = await harness()
    const result = await h.send({
      _: 'CreateAgentTrigger',
      agentId: h.agentId,
      trigger: {
        name: 'Story events',
        source: {type: 'site-update', resourcePrefix: SITE, eventTypes: ['doc-update']},
        prompt: 'Queue work for the changed story.',
      },
    })
    if (result._ !== 'CreateAgentTriggerResponse') throw new Error('unexpected response')

    // A doc-update feed event carries the whole updated document.
    const marker = 'the-last-paragraph-of-the-story'
    const paragraph = (text: string) => ({block: {id: 'b', type: 'Paragraph', text}, children: []})
    const processed = await h.service.processActivityEvent(h.accountId, {
      id: 'long-story-update',
      type: 'doc-update',
      feedEventId: 'blob-long-story-update',
      author: {id: {uid: 'z6MkHuman', id: 'hm://z6MkHuman', path: []}},
      docId: {id: `${SITE}/stories/long`},
      document: {
        account: 'z6Mksite',
        path: 'stories/long',
        metadata: {name: 'Long story'},
        content: [paragraph('x'.repeat(LONG_TEXT_BYTES)), paragraph(marker)],
      },
    })
    expect(processed.matched).toBe(1)
    await h.service.drainTriggerSessions()

    // The firing used to end here with "Message content is too large", and the agent never saw the event.
    // (The run itself fails later in this test, for lack of a model key; that is not what is checked.)
    const firing = h.db
      .query<{error: string | null}, [string]>(`SELECT error FROM trigger_firings WHERE trigger_id = ?`)
      .get(result.trigger.id)
    expect(firing?.error ?? '').not.toContain('too large')

    // The agent gets the event whole, document body included.
    const listed = await h.send({_: 'ListSessions', agentId: h.agentId})
    if (listed._ !== 'ListSessionsResponse') throw new Error('unexpected response')
    expect(listed.sessions).toHaveLength(1)
    const session = await h.send({_: 'GetSession', sessionId: listed.sessions[0]!.id})
    expect(JSON.stringify(session)).toContain(marker)
  })

  test('a message a client sends is still limited to 64 KB', async () => {
    const h = await harness()
    const created = await h.send({_: 'CreateSession', agentId: h.agentId})
    if (created._ !== 'CreateSessionResponse') throw new Error('unexpected response')
    const tooLong = h.send({
      _: 'MessageSession',
      sessionId: created.sessionId,
      content: [{type: 'text', text: 'x'.repeat(LONG_TEXT_BYTES)}],
    })
    await expect(tooLong).rejects.toThrow('Message content is too large')
  })
})
