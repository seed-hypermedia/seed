import {curateProviderModels, pickDefaultProviderModel} from '../model-utils'
import {describe, expect, test} from 'bun:test'
import * as dagCbor from '@ipld/dag-cbor'
import {ed25519} from '@noble/curves/ed25519.js'
import {
  agentEndpoint,
  agentSignerFromSeed,
  encodeAgentEnvelope,
  normalizeAgentServerUrl,
  safeAgentSecretTarget,
} from '../envelope'
import {chatRows, formatTokens, runRow, upsertEvent, type SessionEvent} from '../model'
import vector from './envelope-vector.json'

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const signer = agentSignerFromSeed(new Uint8Array(Buffer.from(vector.seed, 'hex')))

describe('agents protocol', () => {
  test('matches the RN signed envelope byte for byte', () => {
    expect(signer.accountId).toBe(vector.accountId)
    const bytes = encodeAgentEnvelope(signer, vector.action, vector.now)
    expect(hex(bytes)).toBe(vector.bytes)
    const decoded = dagCbor.decode(bytes) as any
    expect(hex(decoded.sig)).toBe(vector.signature)
    expect(
      ed25519.verify(decoded.sig, dagCbor.encode({...decoded, sig: new Uint8Array(64)}), signer.publicKey.subarray(2)),
    ).toBe(true)
    const {sig, ...withoutSignature} = decoded
    expect(ed25519.verify(sig, dagCbor.encode(withoutSignature), signer.publicKey.subarray(2))).toBe(false)
  })
  test('accepts identity public keys in raw or principal form and refuses delegation without a capability', () => {
    expect(
      hex(encodeAgentEnvelope({...signer, publicKey: signer.publicKey.subarray(2)}, vector.action, vector.now)),
    ).toBe(vector.bytes)
    const other = agentSignerFromSeed(new Uint8Array(32).fill(99))
    expect(() => encodeAgentEnvelope({...signer, accountId: other.accountId}, vector.action, vector.now)).toThrow(
      'delegation',
    )
  })
  test('strips optional undefined fields and preserves binary fields', () => {
    const result = dagCbor.decode(
      encodeAgentEnvelope(
        signer,
        {
          _: 'SetSecret',
          value: new Uint8Array([0, 255]),
          metadata: {provider: 'custom', missing: undefined},
          optional: undefined,
        },
        123,
      ),
    ) as any
    expect(result.action.value).toEqual(new Uint8Array([0, 255]))
    expect(result.action.metadata).toEqual({provider: 'custom'})
    expect(result.action).not.toHaveProperty('optional')
  })
  test('normalizes user URLs and resolves both endpoint layouts', () => {
    expect(normalizeAgentServerUrl(' https://example.com/agents/?ignored#fragment ')).toBe('https://example.com')
    expect(normalizeAgentServerUrl('https://example.com/hm/api/agents/')).toBe('https://example.com/hm/api/agents')
    expect(agentEndpoint('https://example.com/hm/api/agents', 'message')).toBe(
      'https://example.com/hm/api/agents/message',
    )
    expect(agentEndpoint('https://example.com', 'health')).toBe('https://example.com/agents/api/health')
    expect(agentEndpoint('https://example.com/hm/api/agents', 'ws')).toBe('wss://example.com/hm/api/agents/ws')
    expect(agentEndpoint('http://127.0.0.1:3058', 'ws')).toBe('ws://127.0.0.1:3058/agents/ws')
    for (const bad of ['', 'no-url', 'file:///etc/passwd', 'https://user:password@example.com'])
      expect(() => normalizeAgentServerUrl(bad)).toThrow()
  })
  test('keeps provider secrets off remote plain HTTP', () => {
    expect(safeAgentSecretTarget('http://example.com')).toBe(false)
    expect(safeAgentSecretTarget('http://127.0.0.1:3058')).toBe(true)
    expect(safeAgentSecretTarget('https://example.com')).toBe(true)
  })
})

function event(seq: number, payload: Record<string, unknown>): SessionEvent {
  return {id: `e${seq}`, seq, createdAt: seq, event: payload}
}
describe('transcript and run presentation', () => {
  test('replays without duplicate messages and joins tools to results', () => {
    const first = event(1, {type: 'message', role: 'user', content: 'Hello', clientMessageId: 'c1'})
    let events = upsertEvent([], first)
    events = upsertEvent(events, first)
    events = upsertEvent(events, event(4, {type: 'tool_result', toolCallId: 't1', output: {text: 'Found'}}))
    events = upsertEvent(
      events,
      event(3, {type: 'tool_call', id: 't1', name: 'execute_code', input: {description: 'Read notes'}}),
    )
    events = upsertEvent(
      events,
      event(2, {type: 'message', role: 'assistant', content: [{type: 'text', text: '**Markdown**'}]}),
    )
    const rows = chatRows(events)
    expect(rows.map((r) => r.id)).toEqual(['e1', 'e2', 'e3'])
    expect(rows[0]?.mine).toBe(true)
    expect(rows[1]?.text).toBe('**Markdown**')
    expect(rows[2]?.title).toBe('Execute code')
    expect(rows[2]?.status).toBe('Done')
    expect(rows[2]?.toolInput).toBe('{\n  "description": "Read notes"\n}')
    expect(rows[2]?.toolOutput).toBe('{\n  "text": "Found"\n}')
  })
  test('tools show pending and error, and hidden planning tools stay out of chat', () => {
    const events = [
      event(1, {type: 'tool_call', id: 't1', name: 'read', input: {address: 'hm://space'}}),
      event(2, {type: 'tool_call', id: 't2', name: 'plan', input: {}}),
    ]
    expect(chatRows(events)).toHaveLength(1)
    expect(chatRows(events)[0]?.status).toBe('Running')
    expect(
      chatRows([...events, event(3, {type: 'tool_result', toolCallId: 't1', error: 'Not found'})])[0]?.status,
    ).toBe('Failed')
  })
  test('frozen plans settle unfinished steps and respect the owning run', () => {
    const run = {id: 'r1', status: 'succeeded', title: 'Summary', createdAt: 0, updatedAt: 3000, usage: {total: 2100}}
    const plan = {
      ownerRunId: 'r1',
      steps: [
        {id: 's1', label: 'Read', status: 'running'},
        {id: 's2', label: 'Check', status: 'pending', resolvedBy: 'runtime'},
      ],
    }
    const row = runRow(run, plan)
    expect(row.label).toBe('Done')
    expect(row.usage).toBe('3s · 2.1k tokens')
    expect(row.steps.map((s) => s.status)).toEqual(['done', 'skipped'])
    expect(row.steps[1]?.automatic).toBe(true)
    expect(runRow({...run, id: 'other'}, plan).steps).toEqual([])
    expect(runRow({...run, status: 'waiting', wait: {reason: 'event', answerWith: 'approved'}}).signal).toBe('approved')
  })
  test('continuations show the handoff and earlier conversation instead of protocol framing', () => {
    const rows = chatRows([
      event(1, {
        type: 'message',
        role: 'user',
        actor: 'system',
        content:
          '<session_continuation>\n<predecessor session="old-session" title="Research"/>\n<handoff>\n# Next step\nCheck the sources.\n</handoff>\n</session_continuation>',
      }),
    ])
    expect(rows[0]?.kind).toBe('continuation')
    expect(rows[0]?.text).toBe('Check the sources.')
    expect(rows[0]?.url).toBe('/s/old-session')
  })
  test('settled plans freeze at the server stamp, while waiting runs remain pinned', () => {
    const run = {
      id: 'r',
      status: 'running',
      createdAt: 10,
      updatedAt: 50,
      plan: {ownerRunId: 'r', settledAt: 40, steps: [{id: 's', label: 'Read', status: 'done'}]},
    }
    expect(runRow(run).at).toBe(40)
    expect(runRow(run).pinned).toBe(false)
    expect(runRow({...run, status: 'waiting'}).pinned).toBe(true)
  })
  test('token thresholds match the mobile formatter', () => {
    expect([999, 1200, 12000, 1200000].map(formatTokens)).toEqual(['999', '1.2k', '12k', '1.2M'])
  })
})

test('model choices retain chat aliases and the RN preferred defaults', () => {
  const models = [
    {id: 'gpt-5-mini'},
    {id: 'gpt-5-mini-2026-01-01'},
    {id: 'text-embedding-3-small'},
    {id: 'whisper-1'},
    {id: 'gpt-4o'},
  ]
  expect(curateProviderModels(models, 'openai').recommended.map((m) => m.id)).toEqual(['gpt-5-mini', 'gpt-4o'])
  expect(pickDefaultProviderModel(models, 'openai')?.id).toBe('gpt-5-mini')
})
