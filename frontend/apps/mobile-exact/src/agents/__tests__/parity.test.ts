import {afterEach, expect, test} from 'bun:test'
import {chatRows, runRow, type SessionEvent} from '../model'
import {toolRowSourceChip} from '../tool-summary'
import {PROVIDER_METADATA, PROVIDER_TYPE_ORDER} from '../provider-registry'
import {sources, MOCK_AGENTS_URL} from '../sources'
import {decode, encode} from '../../crypto/cbor'

const event = (seq: number, payload: Record<string, unknown>): SessionEvent => ({
  id: `e${seq}`,
  seq,
  createdAt: seq,
  event: payload,
})

test('child runs attach by stable step id, then legacy label, and unassigned descendants remain visible', () => {
  const root = {
    id: 'root',
    rootRunId: 'root',
    status: 'waiting',
    createdAt: 0,
    updatedAt: 10,
    plan: {
      steps: [
        {id: 's1', label: 'Renamed step', status: 'running'},
        {id: 's2', label: 'Write', status: 'pending'},
      ],
    },
  }
  const tree = [
    root,
    {id: 'c1', rootRunId: 'root', parentRunId: 'root', planStepId: 's1', stepLabel: 'Original step', status: 'running'},
    {id: 'c2', rootRunId: 'root', parentRunId: 'root', stepLabel: 'Write', status: 'queued'},
    {
      id: 'c3',
      rootRunId: 'root',
      parentRunId: 'c1',
      planStepId: 'missing',
      stepLabel: 'Write',
      depth: 2,
      status: 'succeeded',
    },
  ]
  const row = runRow(root, undefined, tree)
  expect(row.steps.map((s) => s.children.map((c) => c.id))).toEqual([['c1'], ['c2']])
  expect(row.children.map((c) => [c.id, c.depth])).toEqual([['c3', 2]])
})

test('tool spawns attach to their call, survive orphaned replay, and join a result only once', () => {
  const call = event(1, {type: 'tool_call', id: 'call', name: 'delegate', input: {description: 'Check sources'}})
  const spawn = event(2, {
    type: 'tool_spawn',
    toolCallId: 'call',
    runId: 'child-run',
    sessionId: 'child',
    title: 'Sources',
  })
  const result = event(3, {type: 'tool_result', toolCallId: 'call', output: {summary: 'Verified'}})
  for (const events of [
    [call, spawn, result],
    [spawn, result],
  ]) {
    const rows = chatRows(events)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({childSessionId: 'child', childTitle: 'Sources', status: 'Done'})
  }
  expect(chatRows([result])[0]).toMatchObject({kind: 'tool', status: 'Done'})
})

test('source chips cover the complete RN address registry and legacy writes', () => {
  const cases = [
    ['~/memory/notes.md', 'memory'],
    ['~/tools/read', 'tools'],
    ['hm://space/doc', 'hm doc'],
    ['https://example.com', 'web'],
    ['ipfs://abc', 'ipfs'],
    ['activity:all', 'activity'],
    ['attachment:file', 'attachment'],
    ['thread:session', 'thread'],
    ['run:run-id', 'run'],
    ['unknown', undefined],
  ]
  for (const [address, expected] of cases) expect(toolRowSourceChip({name: 'read', args: {address}})).toBe(expected)
  expect(toolRowSourceChip({name: 'write', args: {command: 'document.publish'}})).toBe('hm doc')
  expect(
    toolRowSourceChip({name: 'read', args: {url: 'https://hyper.media'}, rawOutput: {type: 'hypermedia_document'}}),
  ).toBe('hm doc')
})

test('trigger context is extracted once, model framing hidden, and trigger actors are not user bubbles', () => {
  const content =
    'Review it.\n<trigger_data_warning>Warning</trigger_data_warning>\n<trigger_context>Secret model context</trigger_context><trigger_instructions>Check citations.</trigger_instructions>'
  const rows = chatRows(
    [
      event(1, {type: 'message', role: 'user', actor: 'trigger', content}),
      event(2, {
        type: 'message',
        role: 'user',
        actor: 'trigger',
        content: content.replace('Check citations.', 'Later instructions.'),
      }),
    ],
    {firingId: 'f1', triggerName: 'Watcher', activitySummary: 'A document changed', prompt: 'Summarize.'},
  )
  expect(rows[0]).toMatchObject({
    kind: 'trigger',
    title: 'Watcher',
    text: 'A document changed',
    detail: 'Summarize.\n\nCheck citations.',
  })
  expect(rows[1]).toMatchObject({text: 'Review it.', mine: false})
  expect(rows.filter((r) => r.kind === 'trigger')).toHaveLength(1)
  expect(JSON.stringify(rows)).not.toContain('Secret model context')
})

test('structured parts retain interleaved text and tools, unknown parts, message context and attachments', () => {
  const rows = chatRows([
    event(1, {
      type: 'message',
      role: 'assistant',
      content: [
        {type: 'text', text: 'Before'},
        {type: 'tool', id: 'read', name: 'read', args: {address: 'hm://space/doc'}, rawOutput: {title: 'Notes'}},
        {type: 'text', text: 'After'},
        {type: 'image', url: 'https://example.com/a.png'},
      ],
      contextLines: ['Selected document', 42],
      attachments: [{id: 'a', name: 'Notes.txt'}],
    }),
  ])
  expect(rows.map((r) => r.kind)).toEqual(['message', 'tool', 'message', 'raw', 'raw', 'raw'])
  expect(rows.map((r) => r.id)).toEqual(['e1', 'e1-part-1', 'e1-part-2', 'e1-part-3', 'e1-context', 'e1-attachment-a'])
  expect(rows[1]).toMatchObject({chip: 'hm doc', status: 'Done'})
  expect(rows[4].detail).toBe('Selected document')
  expect(rows[5].title).toBe('Notes.txt')
})

test('legacy embedded tools and system actors preserve their order and attribution', () => {
  const rows = chatRows([
    event(1, {
      type: 'message',
      role: 'assistant',
      toolCalls: [{id: 'c', name: 'read', args: {address: '~/memory/note'}}],
      toolResults: [{toolCallId: 'c', result: 'Found'}],
      content: 'Summary',
    }),
    event(2, {type: 'message', role: 'user', actor: 'system', content: 'Runtime notice'}),
  ])
  expect(rows.map((r) => r.kind)).toEqual(['tool', 'message', 'system'])
  expect(rows[0].status).toBe('Done')
  expect(rows[2].mine).toBe(false)
})

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})
test('provider submissions use metadata defaults and validate custom endpoints', async () => {
  const account = (sources.agentsUseTestKey as any)([], {}).id
  const actions: any[] = []
  globalThis.fetch = (async (_url: string, init: any) => {
    actions.push(decode<any>(init.body).action)
    return new Response(encode({_: 'Ok'}) as BodyInit)
  }) as any
  for (const type of PROVIDER_TYPE_ORDER.filter((t) => t !== 'custom')) {
    const result = await (sources.agentsSaveProvider as any)(
      [
        MOCK_AGENTS_URL,
        account,
        type,
        PROVIDER_METADATA[type].label,
        PROVIDER_METADATA[type].requiresApiKey ? 'fixture-key' : '',
        '',
        1000,
      ],
      {},
    )
    expect(result.error).toBe('')
    expect(actions.at(-1).provider.baseUrl).toBe(PROVIDER_METADATA[type].defaultBaseUrl)
  }
  const invalid = await (sources.agentsSaveProvider as any)(
    [MOCK_AGENTS_URL, account, 'custom', 'Custom', '', '', 1000],
    {},
  )
  expect(invalid.error).toBe('Enter a base URL.')
})

test('idle reads use the fresh caller clock even when no live frame has arrived', async () => {
  const account = (sources.agentsUseTestKey as any)([], {}).id
  const actions: any[] = []
  globalThis.fetch = (async (_url: string, init: any) => {
    actions.push(decode<any>(init.body).action)
    return new Response(encode({runs: []}) as BodyInit)
  }) as any
  const read = sources.agentsLoadRuns as any
  await read([MOCK_AGENTS_URL, account, 'idle', 0, true, 1000000], {})
  await read([MOCK_AGENTS_URL, account, 'idle', 0, true, 2200000], {})
  expect(actions.map((a) => a.ts)).toEqual([1000000, 2200000])
})

test('the merged identity store signs agent commands through the production signer path', async () => {
  const {saveKey} = await import('../../identity/index')
  const {keyPairFromPrivateKey, verify} = await import('../../crypto/primitives')
  const key = keyPairFromPrivateKey(new Uint8Array(32).fill(17))
  const secrets = new Map<string, string>()
  const store = {
    get: (name: string) => secrets.get(name) ?? null,
    set: (name: string, value: string) => {
      secrets.set(name, value)
    },
    forget: (name: string) => {
      secrets.delete(name)
    },
  }
  saveKey(store, key, 'Throwaway fixture', 1000)
  let valid = false
  globalThis.fetch = (async (_url: string, init: any) => {
    const envelope = decode<any>(init.body)
    valid = verify(key.publicKey, encode({...envelope, sig: new Uint8Array(64)}), envelope.sig)
    return new Response(encode({_: 'StopSessionResponse', sessionId: 'fixture'}) as BodyInit)
  }) as any
  const reply = await (sources.agentsCommand as any)(
    [MOCK_AGENTS_URL, key.accountId, 'stop', 'fixture', '', '', '', '', 1000],
    store,
  )
  expect(reply.error).toBe('')
  expect(valid).toBe(true)
})

test('structured content and inline errors are inspectable rather than silently discarded', () => {
  const rows = chatRows([
    event(1, {
      type: 'message',
      role: 'assistant',
      content: {custom: 'payload'},
      errorMessage: 'A partial reply failed',
    }),
    event(2, {
      type: 'message',
      role: 'assistant',
      blocks: [{block: {id: 'p', type: 'Paragraph', text: 'Block content'}}],
    }),
  ])
  expect(rows.map((r) => r.kind)).toEqual(['message-error', 'raw', 'raw'])
  expect(rows[0].text).toBe('A partial reply failed')
  expect(rows[1].detail).toContain('payload')
  expect(rows[2].detail).toContain('Block content')
})

test('a delayed HTTP tree cannot overwrite a newer completed run from the stream', async () => {
  const account = (sources.agentsUseTestKey as any)([], {}).id
  const root = {
    id: 'race-root',
    rootRunId: 'race-root',
    sessionId: 'race-session',
    status: 'running',
    createdAt: 1000,
    updatedAt: 1000,
  }
  let mapper: any
  let delayed = false
  let release: (() => void) | undefined
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  globalThis.fetch = (async (_url: string, init: any) => {
    if (init.exactStream) {
      mapper = init.exactStream
      return {}
    }
    const action = decode<any>(init.body).action
    if (delayed && action.rootRunId) await held
    return new Response(encode({runs: [root]}) as BodyInit)
  }) as any
  const args = [MOCK_AGENTS_URL, account, 'race-session', 0, true, 1000]
  await (sources.agentsLoadRuns as any)(args, {})
  ;(sources.agentsRunStream as any)([MOCK_AGENTS_URL, account, 'race-root', true, 1000], {})
  delayed = true
  const reading = (sources.agentsLoadRuns as any)(args, {})
  const live = mapper(
    {
      type: 'message',
      data: JSON.stringify({_: 'change', value: {...root, status: 'succeeded', updatedAt: 2000, finishedAt: 2000}}),
    },
    {send() {}},
  )
  expect(live.rows[0].label).toBe('Done')
  release!()
  const result = await reading
  expect(result.rows[0].label).toBe('Done')
})
