import {afterEach, describe, expect, test} from 'bun:test'
import {readFileSync, readdirSync} from 'node:fs'
import {join} from 'node:path'
import {decode, encode} from '../../crypto/cbor'
import {chatRows, type SessionEvent} from '../model'
import {MOCK_AGENTS_URL, sources} from '../sources'

const NOW = 1_800_000_000_000
const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

type Captured = {posted: any[]; streams: Array<(event: any, socket: any) => unknown>}
/** Answers signed POSTs with `reply` and records the decoded envelopes and stream mappers. */
function mockServer(reply: (action: any) => Response = () => cborResponse({_: 'Ok'})): Captured {
  const captured: Captured = {posted: [], streams: []}
  globalThis.fetch = (async (_url: string, init: any) => {
    if (init?.exactStream) {
      captured.streams.push(init.exactStream)
      return {}
    }
    const envelope = decode<any>(init.body)
    captured.posted.push(envelope)
    return reply(envelope.action)
  }) as any
  return captured
}
const cborResponse = (value: unknown, status = 200) =>
  new Response(encode(value) as BodyInit, {status, headers: {'Content-Type': 'application/cbor'}})

function useTestKey(): string {
  return (sources.agentsUseTestKey as any)([], {}).id
}
function loadedThread(account: string, sessionId: string) {
  return {
    owner: `${MOCK_AGENTS_URL}|${account}`,
    sessionId,
    agentId: 'a',
    title: 'T',
    parentId: '',
    rows: [],
    text: '',
    phase: '',
    status: 'idle',
    connection: 'Loaded',
    error: '',
    revision: 0,
  }
}
const frame = (value: unknown) => ({type: 'message', data: JSON.stringify(value)})
const socket = {send() {}}

describe('agent request timestamps', () => {
  test('commands sign with the caller clock, never a server-reported time', async () => {
    const account = useTestKey()
    const server = mockServer()
    ;(sources.agentsSessionStream as any)([MOCK_AGENTS_URL, account, 's1', true, NOW, loadedThread(account, 's1')], {})
    // A hostile (or MITM'd plain-http) server announces a time a day in the future.
    server.streams[0]!(frame({_: 'connected', connectedAt: NOW + 86_400_000}), socket)
    const reply = await (sources.agentsCommand as any)(
      [MOCK_AGENTS_URL, account, 'stop', 's1', '', '', '', '', NOW],
      {},
    )
    expect(reply.error).toBe('')
    expect(server.posted.at(-1).action.ts).toBe(NOW)
  })

  test('resource reads adopt server time only forward, so a long-open screen keeps working', async () => {
    const account = useTestKey()
    const server = mockServer(() => cborResponse({_: 'ListRunsResponse', runs: []}))
    ;(sources.agentsSessionStream as any)([MOCK_AGENTS_URL, account, 's2', true, NOW, loadedThread(account, 's2')], {})
    const stream = server.streams[0]!
    stream(frame({_: 'connected', connectedAt: NOW + 60_000}), socket)
    // Replay of an old event must not move the adopted server time backwards.
    stream(
      frame({_: 'append', event: {id: 'e1', seq: 1, createdAt: NOW - 3_600_000, event: {type: 'message'}}}),
      socket,
    )
    await (sources.agentsLoadRuns as any)([MOCK_AGENTS_URL, account, 's2', 1, true, NOW], {})
    expect(server.posted.at(-1).action.ts).toBe(NOW + 60_000)

    // The resource clock is a snapshot taken on visit; 20 minutes later the server's live frames are
    // the only fresh time a read can use (a cap here made ListRuns fail on long-open sessions).
    stream(
      frame({_: 'append', event: {id: 'e2', seq: 2, createdAt: NOW + 20 * 60_000, event: {type: 'message'}}}),
      socket,
    )
    await (sources.agentsLoadRuns as any)([MOCK_AGENTS_URL, account, 's2', 2, true, NOW], {})
    expect(server.posted.at(-1).action.ts).toBe(NOW + 20 * 60_000)
  })
})

describe('agent transport', () => {
  test('a non-CBOR error response reports its HTTP status', async () => {
    const account = useTestKey()
    mockServer(() => new Response('Not Found', {status: 404}))
    const reply = await (sources.agentsCommand as any)([MOCK_AGENTS_URL, account, 'stop', 's', '', '', '', '', NOW], {})
    expect(reply.error).toContain('HTTP 404')
  })

  test('a non-JSON WebSocket frame does not throw out of the stream mapper', () => {
    const account = useTestKey()
    const server = mockServer()
    ;(sources.agentsSessionStream as any)([MOCK_AGENTS_URL, account, 's3', true, NOW, loadedThread(account, 's3')], {})
    const state = server.streams[0]!({type: 'message', data: '\u0000binary'}, socket) as any
    expect(state.sessionId).toBe('s3')
  })

  test('agents runtime code uses the vendored crypto codec, not a patched cborg', () => {
    const dir = join(import.meta.dir, '..')
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      expect(`${file}: ${readFileSync(join(dir, file), 'utf8')}`).not.toMatch(/from '(@ipld\/dag-cbor|cborg)'/)
    }
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, '../../../package.json'), 'utf8'))
    expect(pkg.patchedDependencies?.['cborg@4.5.8']).toBeUndefined()
  })
})

describe('transcript rows', () => {
  test('joining tool results stays linear for long sessions (Hermes 100 ms turn budget)', () => {
    const events: SessionEvent[] = []
    for (let i = 0; i < 20000; i++) {
      events.push({
        id: `c${i}`,
        seq: 2 * i,
        createdAt: i,
        event: {type: 'tool_call', id: `t${i}`, name: 'search', input: {}},
      })
      events.push({
        id: `r${i}`,
        seq: 2 * i + 1,
        createdAt: i,
        event: {type: 'tool_result', toolCallId: `t${i}`, output: 1},
      })
    }
    const started = performance.now()
    const rows = chatRows(events)
    expect(performance.now() - started).toBeLessThan(150)
    expect(rows.length).toBe(20000)
    expect(rows[19999]!.status).toBe('Done')
  })
})
