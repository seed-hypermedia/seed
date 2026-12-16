import {describe, expect, test} from 'bun:test'
import type {RunJournalEntryInfo} from './index'
import {buildRunTrace, callTemplate, runExplanationDigest} from './run-trace'

/** A journal written the way the workflow host writes one: seq and time both increase. */
function journal(entries: Array<Record<string, unknown> & {at?: number}>, runId = 'run-1'): RunJournalEntryInfo[] {
  return entries.map(({at, ...entry}, index) => ({runId, seq: index + 1, entry, createdAt: at ?? 1_000 + index}))
}

describe('callTemplate', () => {
  test('masks the parts of a description that vary between iterations', () => {
    expect(callTemplate('Read links from /architecture/agentic-systems')).toBe('Read links from …')
    expect(callTemplate('Read links from /')).toBe('Read links from …')
    expect(callTemplate('Final scan 3 of 275')).toBe('Final scan # of #')
    expect(callTemplate('Load hm://z6Mkpb42xebXipqcSxAbfta5ADFyU99FF9NdCQcAcrfKtT1z/a/b')).toBe('Load …')
    expect(callTemplate('Read ~/memory/apps/ids-00.json')).toBe('Read …')
    expect(callTemplate('Save the document relationship graph')).toBe('Save the document relationship graph')
  })
})

describe('buildRunTrace', () => {
  test('a loop of calls folds into one group with its count, failures and concurrency', () => {
    const entries = journal([
      {kind: 'call', op: 'tool', tool: 'read', callSeq: 1, input: {address: '~/a.json'}, description: 'Load a batch'},
      {kind: 'result', callSeq: 1, status: 'succeeded', output: {content: '[]'}},
      // Three reads in flight at once, one of them failing.
      {kind: 'call', op: 'tool', tool: 'read', callSeq: 2, input: {}, description: 'Read links from /a', at: 2_000},
      {kind: 'call', op: 'tool', tool: 'read', callSeq: 3, input: {}, description: 'Read links from /b', at: 2_001},
      {kind: 'call', op: 'tool', tool: 'read', callSeq: 4, input: {}, description: 'Read links from /', at: 2_002},
      {kind: 'result', callSeq: 3, status: 'failed', error: {message: 'not found'}, at: 2_100},
      {kind: 'result', callSeq: 2, status: 'succeeded', output: {}, at: 2_200},
      {kind: 'result', callSeq: 4, status: 'succeeded', output: {}, at: 2_300},
      {kind: 'call', op: 'tool', tool: 'write', callSeq: 5, input: {}, description: 'Save the graph', at: 3_000},
    ])
    const trace = buildRunTrace(entries)
    expect(trace.calls).toHaveLength(5)
    expect(trace.groups.map((group) => [group.label, group.calls.length, group.failed, group.running])).toEqual([
      ['Read links from …', 3, 1, 0],
      ['Load a batch', 1, 0, 0],
      ['Save the graph', 1, 0, 1],
    ])
    const reads = trace.groups[0]!
    expect(reads.maxConcurrency).toBe(3)
    expect(reads.literal).toBe('Read links from')
    expect(reads.busyMs).toBe(200 + 99 + 298)
    expect(trace.calls[2]!.error).toEqual({message: 'not found'})
  })

  test('calls belong to the step they ran in, and repeated steps fold by label', () => {
    const entries = journal([
      {kind: 'call', op: 'tool', tool: 'read', callSeq: 1, input: {}, description: 'Load the list'},
      {kind: 'result', callSeq: 1, status: 'succeeded', output: {}},
      ...[1, 21, 41].flatMap((start, index) => [
        {
          kind: 'step',
          callSeq: 10 + index * 3,
          stepId: `scan-${start}`,
          label: `scan-${start}-${start + 19}`,
          phase: 'start',
        },
        {
          kind: 'call',
          op: 'tool',
          tool: 'read',
          callSeq: 11 + index * 3,
          input: {},
          description: `Final scan ${start}`,
        },
        {kind: 'result', callSeq: 11 + index * 3, status: 'succeeded', output: {}},
        {
          kind: 'step',
          callSeq: 10 + index * 3,
          stepId: `scan-${start}`,
          label: `scan-${start}-${start + 19}`,
          phase: 'end',
          ok: index !== 2,
        },
      ]),
      ...['chapter-1-introduction', 'appendix-a', 'biographical-note'].flatMap((slug, index) => [
        {kind: 'step', callSeq: 30 + index, stepId: `repair-${slug}`, label: `repair-${slug}`, phase: 'start'},
        {kind: 'step', callSeq: 30 + index, stepId: `repair-${slug}`, label: `repair-${slug}`, phase: 'end', ok: true},
      ]),
    ])
    const trace = buildRunTrace(entries)
    expect(trace.steps).toHaveLength(6)
    expect(trace.looseGroups.map((group) => group.label)).toEqual(['Load the list'])
    expect(trace.stepGroups.map((group) => [group.label, group.steps.length, group.failed])).toEqual([
      ['scan-#-#', 3, 1],
      ['repair-…', 3, 0],
    ])
    expect(trace.stepGroups[0]!.groups.map((group) => [group.label, group.calls.length])).toEqual([['Final scan #', 3]])
  })

  test('retry sleeps and logs are kept apart from the work, and the journal is narrowed to one run', () => {
    const entries = [
      ...journal([
        {kind: 'timer', callSeq: 1, wakeAt: 6_000, at: 1_000},
        {kind: 'fired', callSeq: 1, at: 6_000},
        {kind: 'timer', callSeq: 2, wakeAt: 20_000, at: 10_000},
        {kind: 'log', callSeq: 3, level: 'warn', message: 'Seed unavailable', at: 10_001},
      ]),
      ...journal([{kind: 'call', op: 'tool', tool: 'read', callSeq: 1, input: {}}], 'other-run'),
    ]
    const trace = buildRunTrace(entries, 'run-1')
    expect(trace.calls).toHaveLength(0)
    expect(trace.sleeps.map((sleep) => sleep.fired)).toEqual([true, false])
    expect(trace.sleptMs).toBe(15_000)
    expect(trace.logs).toEqual([{runId: 'run-1', seq: 4, at: 10_001, level: 'warn', message: 'Seed unavailable'}])
  })

  test('the explanation digest carries the code, the folded calls and the result, bounded', () => {
    const entries = journal(
      Array.from({length: 400}, (_, index) => [
        {
          kind: 'call',
          op: 'tool',
          tool: 'read',
          callSeq: index + 1,
          input: {i: index},
          description: `Read doc ${index}`,
        },
        {kind: 'result', callSeq: index + 1, status: 'succeeded', output: {ok: true}},
      ]).flat(),
    )
    const digest = runExplanationDigest({
      title: 'Read everything',
      status: 'succeeded',
      sourceText: 'export default async function (input, ctx) { /* … */ }',
      input: {docs: 400},
      output: {read: 400, blob: 'x'.repeat(20_000)},
      children: [],
      trace: buildRunTrace(entries),
    })
    expect(digest).toContain('400× read: Read doc #')
    expect(digest).toContain('export default async function')
    expect(digest).toContain('more characters]')
    expect(digest.length).toBeLessThan(12_000)
  })
})
