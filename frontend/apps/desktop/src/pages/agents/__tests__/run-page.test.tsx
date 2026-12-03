import type {RunInfo} from '@shm/ui/agents/client'
import React from 'react'
import {createRoot, Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
// vi.mock calls below are hoisted above this import, so the page gets the mocked hooks.
import AgentRunRoutePage from '@shm/ui/agents/run'

/**
 * The run page only ever shows a run that has no transcript.
 *
 * A run with a session is read in that session, so its address hands over to the session page;
 * a script, which has none, keeps its page. These mount the route page against fixed `RunInfo`s
 * and assert where the address ends up.
 */

const mockState = vi.hoisted(() => ({
  run: null as RunInfo | null,
  journal: [] as Array<{runId: string; seq: number; entry: Record<string, unknown>; createdAt: number}>,
  output: undefined as unknown,
  explain: {
    mutate: (() => {}) as (args: {runId: string; refresh?: boolean}) => void,
    isLoading: false,
    isError: false,
    error: undefined as unknown,
    data: undefined as {explanation: string; model?: string} | undefined,
  },
  push: vi.fn(),
  replace: vi.fn(),
}))

vi.mock('@shm/ui/agents/navigation', () => ({
  useNavigate: (mode?: string) => (mode === 'replace' ? mockState.replace : mockState.push),
  useClickNavigate: () => vi.fn(),
  useOpenUrl: () => vi.fn(),
  resolveHypermediaRoute: () => null,
}))

vi.mock('@shm/shared/utils/navigation', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useNavRoute: () => ({key: 'agent-run', runId: 'run-1', serverUrl: 'http://localhost:3050'}),
}))

vi.mock('@shm/ui/agents/account', () => ({
  useSelectedAccountId: () => 'account-1',
}))

vi.mock('@shm/ui/agents/header', () => ({
  AgentBreadcrumb: () => null,
}))

vi.mock('@shm/ui/agents/markdown', () => ({
  Markdown: ({children}: {children: React.ReactNode}) => React.createElement('div', null, children),
}))

vi.mock('@shm/ui/agents/models', () => ({
  getDefaultAgentServerUrl: () => 'http://localhost:3050',
  useAgentServerUrl: () => ({data: 'http://localhost:3050'}),
  useAgentDetail: () => ({data: undefined}),
  useRun: () => ({data: mockState.run, isLoading: false, isError: false}),
  useRunTree: () => ({data: mockState.run ? [mockState.run] : []}),
  useAgentRunTreeSubscription: () => ({runs: {}, progress: {}, activity: {}, journal: mockState.journal}),
  useRunIO: () => ({data: {output: mockState.output}}),
  useExplainRun: () => mockState.explain,
  useCancelRun: () => ({mutate: vi.fn(), isPending: false}),
  useSignalRun: () => ({mutate: vi.fn(), isPending: false}),
}))

function makeRun(overrides: Partial<RunInfo>): RunInfo {
  return {
    id: 'run-1',
    account: 'account-1',
    rootRunId: 'run-1',
    depth: 0,
    kind: 'agent',
    origin: 'agent',
    status: 'succeeded',
    title: 'Find the reproduction setup',
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  } as RunInfo
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  mockState.run = null
  mockState.journal = []
  mockState.output = undefined
  mockState.explain = {mutate: vi.fn(), isLoading: false, isError: false, error: undefined, data: undefined}
  mockState.push = vi.fn()
  mockState.replace = vi.fn()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('AgentRunRoutePage', () => {
  it('hands a run that has a transcript over to its session, replacing the run address', () => {
    mockState.run = makeRun({sessionId: 'session-1', agentId: 'hm://agent/ion'})
    act(() => root.render(<AgentRunRoutePage />))

    expect(mockState.replace).toHaveBeenCalledWith({
      key: 'agent-session',
      sessionId: 'session-1',
      agentId: 'hm://agent/ion',
      serverUrl: 'http://localhost:3050',
    })
    // Back must leave the run's address, not bounce off it.
    expect(mockState.push).not.toHaveBeenCalled()
    // The record never flashes on the way: no title, and no claim that the run is missing.
    expect(container.textContent).not.toContain('Find the reproduction setup')
    expect(container.textContent).not.toContain('Run not found')
  })

  it('keeps the page for a script, which has no transcript to go to', () => {
    mockState.run = makeRun({kind: 'workflow', origin: 'workflow', title: 'Import script'})
    act(() => root.render(<AgentRunRoutePage />))

    expect(mockState.replace).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Import script')
    expect(container.textContent).toContain('started by a script')
  })

  it('shows a script by what it returned, its calls folded by call site, and the agent explanation on request', () => {
    mockState.run = makeRun({
      kind: 'workflow',
      origin: 'agent',
      agentId: 'hm://agent/ion',
      title: 'Scan the site',
      sourceText:
        "export default async function (input, ctx) {\n  for (const p of input.paths) await ctx.call('read', {address: p}, {description: 'Read links from ' + p})\n  return {found: 2}\n}",
    })
    const call = (seq: number, path: string) => ({
      runId: 'run-1',
      seq: seq * 2 - 1,
      entry: {
        kind: 'call',
        op: 'tool',
        tool: 'read',
        callSeq: seq,
        input: {address: path},
        description: `Read links from ${path}`,
      },
      createdAt: 1000 + seq * 10,
    })
    const result = (seq: number, failed?: boolean) => ({
      runId: 'run-1',
      seq: seq * 2,
      entry: failed
        ? {kind: 'result', callSeq: seq, status: 'failed', error: {message: 'not found'}}
        : {kind: 'result', callSeq: seq, status: 'succeeded', output: {}},
      createdAt: 1005 + seq * 10,
    })
    mockState.journal = [call(1, '/a'), result(1), call(2, '/b'), result(2), call(3, '/gone'), result(3, true)]
    mockState.output = {found: 2}
    act(() => root.render(<AgentRunRoutePage />))

    const text = container.textContent ?? ''
    expect(text).toContain('Result')
    expect(text).toContain('found: 2')
    // Three calls from one line of the script are one row, with their count and the failure.
    expect(text).toContain('Read links from …')
    expect(text).toContain('3×')
    expect(text).toContain('1 failed')
    expect(text).toContain('3 calls')

    const explain = Array.from(container.querySelectorAll('button')).find((button) => button.textContent === 'Explain')
    act(() => explain!.click())
    expect(mockState.explain.mutate).toHaveBeenCalledWith({runId: 'run-1', refresh: false})

    mockState.explain = {...mockState.explain, data: {explanation: 'It reads the links of three pages.'}}
    act(() => root.render(<AgentRunRoutePage />))
    expect(container.textContent).toContain('It reads the links of three pages.')
    expect(container.textContent).toContain('Explained by')
  })
})
