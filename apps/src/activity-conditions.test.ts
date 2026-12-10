import {afterEach, describe, expect, test} from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as blobs from '@shm/shared/blobs'
import type * as api from '@/api'
import * as apisvc from '@/api-service'
import * as sqlite from '@/sqlite'
import * as cbor from '@/cbor'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

const comments: api.AgentActivitySource = {type: 'document-comment', resource: 'hm://z6Mksite'}
const mentions: api.AgentActivitySource = {type: 'user-mention', mentionedAccounts: ['z6Mkmentioned']}
const compound: api.AgentTriggerSource = {
  type: 'activity',
  conditions: [
    {id: 'comments', source: comments},
    {id: 'mentions', source: mentions},
  ],
}

async function harness() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-conditions-'))
  const opened = sqlite.open(path.join(directory, 'test.db'))
  if (!opened.ok) throw new Error('schema mismatch')
  const db = opened.db
  const service = new apisvc.Service(db, directory, {})
  const account = blobs.generateNobleKeyPair()
  const accountId = blobs.principalToString(account.principal)
  const send = async (action: api.UnsignedAgentAction, protocol?: number) =>
    service.message(await apisvc.createSignedEnvelope(account, {action, protocol}))
  await send({_: 'SetModelProvider', name: 'openai', provider: {type: 'openai'}})
  const created = await send({
    _: 'CreateAgent',
    definition: {name: 'Conditions', systemPrompt: 'ok', modelProvider: 'openai', model: 'gpt'},
  })
  if (created._ !== 'CreateAgentResponse') throw new Error('unexpected response')
  cleanups.push(() => {
    service.stopRunQueue()
    sqlite.closeDatabase(db)
    fs.rmSync(directory, {recursive: true, force: true})
  })
  const create = async (source: api.AgentTriggerSource, name = 'Respond') =>
    apisvc.storeAgentTrigger(db, accountId, created.agentId, {
      name,
      source,
      prompt: `Instructions for ${name}`,
      continuation: {kind: 'wake', signal: name},
    }).trigger
  return {db, service, send, create, accountId, agentId: created.agentId}
}

function comment(cid: string, resource = 'hm://z6Mksite') {
  return {
    type: 'comment',
    feedEventId: `blob-${cid}`,
    target: {id: {id: resource}},
    comment: {content: [{block: {annotations: [{type: 'Embed', link: 'hm://z6Mkmentioned/:profile'}]}}]},
  }
}

function citation(cid: string) {
  return {
    type: 'citation',
    citationType: 'c',
    feedEventId: `mention-${cid}--hm://z6Mkmentioned/:profile`,
    target: {id: {uid: 'z6Mkmentioned', path: [':profile']}},
  }
}

describe('activity conditions', () => {
  test('one firing across matching conditions, sibling order, raw mentions, and replay', async () => {
    const h = await harness()
    const trigger = await h.create(compound)
    for (const event of [
      comment('first'),
      citation('first'),
      citation('second'),
      comment('second'),
      comment('first'),
      {newMention: {sourceBlob: {cid: 'first'}, mentionType: 'c', target: 'hm://z6Mkmentioned'}},
    ]) {
      await h.service.processActivityEvent(h.accountId, event)
    }
    const loaded = await h.send({_: 'GetAgentTrigger', triggerId: trigger.id})
    if (loaded._ !== 'GetAgentTriggerResponse') throw new Error('unexpected response')
    expect(loaded.firings).toHaveLength(2)
    expect(
      loaded.firings?.find(({activityKey}) => activityKey === 'blob-first')?.matchedConditions?.map(({id}) => id),
    ).toEqual(['comments', 'mentions'])
    expect(
      loaded.firings?.find(({activityKey}) => activityKey === 'blob-second')?.matchedConditions?.map(({id}) => id),
    ).toEqual(['mentions'])
    await h.create(comments, 'Another job')
    await h.service.processActivityEvent(h.accountId, comment('third'))
    expect(h.db.query('SELECT id FROM trigger_firings').all()).toHaveLength(4)
  })

  test("a survivor holding a combined trigger's claims does not refire, even after a restart", async () => {
    const h = await harness()
    const target = await h.create(comments, 'Comments')
    const other = await h.create(mentions, 'Mentions')
    await h.service.processActivityEvent(h.accountId, comment('both'))
    await h.service.processActivityEvent(h.accountId, comment('only-other', 'hm://elsewhere'))
    const before = h.db.query('SELECT id, trigger_id FROM trigger_firings ORDER BY id').all()
    expect(before).toHaveLength(3)
    // A combined pair, as stored: the survivor matches both sources and holds every claim, and the
    // other is disabled and points at it.
    h.db.run('UPDATE agent_triggers SET source_cbor = ? WHERE id = ?', [cbor.encode(compound), target.id])
    h.db.run(
      `INSERT OR IGNORE INTO trigger_event_claims (account_id, trigger_id, activity_key)
       SELECT account_id, ?, activity_key FROM trigger_event_claims WHERE trigger_id = ?`,
      [target.id, other.id],
    )
    h.db.run('UPDATE agent_triggers SET enabled = 0, merged_into = ? WHERE id = ?', [target.id, other.id])
    const old = await h.send({_: 'GetAgentTrigger', triggerId: other.id})
    if (old._ !== 'GetAgentTriggerResponse') throw new Error('unexpected response')
    expect(old.trigger).toMatchObject({enabled: false, mergedInto: target.id})
    await h.service.processActivityEvent(h.accountId, comment('both'))
    await h.service.processActivityEvent(h.accountId, comment('only-other', 'hm://elsewhere'))
    expect(h.db.query('SELECT id, trigger_id FROM trigger_firings ORDER BY id').all()).toEqual(before)
    // Inherited claims live in the database, not in the running service.
    h.service.stopRunQueue()
    const restarted = new apisvc.Service(h.db, os.tmpdir(), {})
    try {
      await restarted.processActivityEvent(h.accountId, comment('only-other', 'hm://elsewhere'))
      await restarted.processActivityEvent(h.accountId, comment('new'))
      expect(h.db.query('SELECT trigger_id FROM trigger_firings WHERE activity_key = ?').all('blob-new')).toEqual([
        {trigger_id: target.id},
      ])
      expect(h.db.query('SELECT id FROM trigger_firings').all()).toHaveLength(4)
    } finally {
      restarted.stopRunQueue()
    }
  })

  test('firing attribution survives later changes to the trigger', async () => {
    const h = await harness()
    await h.create(compound, 'Original')
    await h.service.processActivityEvent(h.accountId, comment('snapshot'))
    const before = h.db.query<{context_cbor: Uint8Array}, []>('SELECT context_cbor FROM trigger_firings').get()!
    // What projecting an edited trigger document does to the engine row.
    h.db.run('UPDATE agent_triggers SET name = ?, source_cbor = ?, updated_at = updated_at + 1', [
      'Changed',
      cbor.encode({type: 'activity', conditions: [{id: 'different', source: comments}]}),
    ])
    const after = h.db.query<{context_cbor: Uint8Array}, []>('SELECT context_cbor FROM trigger_firings').get()!
    expect(after.context_cbor).toEqual(before.context_cbor)
    expect(cbor.decode(after.context_cbor)).toMatchObject({
      triggerName: 'Original',
      prompt: 'Instructions for Original',
      matchedConditions: compound.type === 'activity' ? compound.conditions : [],
    })
  })

  test('legacy clients keep single sources and cannot read a compound trigger', async () => {
    const h = await harness()
    const single = await h.create(comments)
    expect((await h.send({_: 'GetAgentTrigger', triggerId: single.id}, 2))._).toBe('GetAgentTriggerResponse')
    const multi = await h.create(compound)
    // Their lists leave out what they cannot render rather than failing outright.
    const listed = await h.send({_: 'ListAgentTriggers', agentId: h.agentId}, 2)
    expect(listed._ === 'ListAgentTriggersResponse' && listed.triggers.map(({id}) => id)).toEqual([single.id])
    await expect(h.send({_: 'GetAgentTrigger', triggerId: multi.id}, 2)).rejects.toMatchObject({
      status: 426,
      code: 'protocol_too_old',
    })
    expect(h.db.query('SELECT id FROM agent_triggers').all()).toHaveLength(2)
  })

  test('rejects invalid condition groups and sources that match the whole network', async () => {
    const h = await harness()
    for (const conditions of [
      [],
      [{id: 'x', source: {type: 'webhook'}}],
      [{id: 'x', source: compound}],
      [
        {id: 'x', source: comments},
        {id: 'x', source: mentions},
      ],
    ]) {
      await expect(h.create({type: 'activity', conditions} as api.AgentTriggerSource)).rejects.toThrow()
    }
    // A bare hm:// matches the whole network; it is not a document filter.
    for (const source of [
      {type: 'site-update', resourcePrefix: 'hm://', eventTypes: ['comment']},
      {type: 'document-comment', resource: 'hm://'},
      {type: 'user-mention', mentionedAccounts: ['z6Mkagent'], resourcePrefix: 'docs/notes'},
      {type: 'comment-reply', repliedToAccounts: ['z6Mkagent'], resourcePrefix: 'hm:///docs'},
    ] as api.AgentActivitySource[]) {
      await expect(h.create(source)).rejects.toThrow('must name an account or document')
      await expect(h.create({type: 'activity', conditions: [{id: 'x', source}]})).rejects.toThrow(
        'must name an account or document',
      )
    }
  })

  test('migrates existing firing identities without changing configuration or replaying events', async () => {
    const h = await harness()
    const trigger = await h.create(comments)
    await h.service.processActivityEvent(h.accountId, comment('old'))
    h.db.run('UPDATE trigger_firings SET activity_key = ?', ['mention-old-c-hm://z6Mkmentioned'])
    h.db.run('DROP TABLE trigger_event_claims')
    h.db.run('ALTER TABLE trigger_firings DROP COLUMN context_cbor')
    h.db.run('ALTER TABLE agent_triggers DROP COLUMN merged_into')
    // Start immediately before the claims migration, independent of newer migrations.
    h.db.run('UPDATE server_config SET value = ? WHERE key = ?', [
      String(
        sqlite.desiredVersion -
          sqlite.migrations.findIndex((migration) =>
            migration.includes('ALTER TABLE agent_triggers ADD COLUMN merged_into'),
          ) -
          1,
      ),
      sqlite.SCHEMA_MIGRATION_VERSION_KEY,
    ])
    expect(sqlite.openWithDatabase(h.db).ok).toBe(true)
    expect(h.db.query('SELECT activity_key FROM trigger_event_claims ORDER BY activity_key').all()).toEqual([
      {activity_key: 'blob-old'},
      {activity_key: 'mention-old-c-hm://z6Mkmentioned'},
    ])
    const loaded = await h.send({_: 'GetAgentTrigger', triggerId: trigger.id})
    if (loaded._ !== 'GetAgentTriggerResponse') throw new Error('unexpected response')
    expect(loaded.trigger.source).toEqual(comments)
    expect(loaded.trigger.createdAt).toBe(trigger.createdAt)
    await h.service.processActivityEvent(h.accountId, comment('old'))
    expect(h.db.query('SELECT id FROM trigger_firings').all()).toHaveLength(1)
  })
})
