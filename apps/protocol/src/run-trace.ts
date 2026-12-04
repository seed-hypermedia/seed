/**
 * A script run's journal, folded into an account a person (or a model) can read.
 *
 * The journal is a flat log of effects: every `ctx.call`, every result, every timer a retry loop
 * slept on. A real script loops, so a run of a few hundred lines of output is mostly the same few
 * calls repeated. This module groups those repetitions by what they ARE — the call site, as told by
 * the description the script narrated (with its varying parts masked) and the tool — and folds
 * repeated steps the same way, so a loop over 209 documents reads as one row with a count, not 209
 * rows. The run page and the server's explanation digest both read this one model, so what a person
 * sees and what the explaining model is told never drift apart.
 */
import type {RunJournalEntryInfo} from './index'

/** One `ctx.call` or `ctx.agent` in a run, joined with its result. */
export type RunTraceCall = {
  runId: string
  callSeq: number
  /** Journal seq of the call entry; orders calls the way the host processed them. */
  seq: number
  op: 'tool' | 'agent'
  tool?: string
  input: unknown
  description?: string
  /** The child run a `ctx.agent` call spawned. */
  childRunId?: string
  calledAt: number
  /** When its result was journaled; absent while it is still in flight. */
  finishedAt?: number
  status: 'running' | 'succeeded' | 'failed'
  output?: unknown
  error?: {code?: string; message?: string}
  /** The step this call ran inside, when it ran inside one. */
  stepId?: string
}

/** Calls that came from the same place in the script: same tool, same narrated description. */
export type RunTraceGroup = {
  key: string
  /** The description with its varying parts masked (`Read links from …`), or the tool name. */
  label: string
  op: 'tool' | 'agent'
  tool?: string
  /** The literal text the script wrote before its first varying part; how the code view finds the line. */
  literal?: string
  calls: RunTraceCall[]
  failed: number
  running: number
  firstAt: number
  lastAt: number
  /** Sum of the calls' own durations. */
  busyMs: number
  /** The most calls of this group that were in flight at once. */
  maxConcurrency: number
}

/** One `ctx.step` as it ran. */
export type RunTraceStep = {
  id: string
  label: string
  startedAt: number
  endedAt?: number
  ok?: boolean
  calls: RunTraceCall[]
}

/** Steps that are the same step run again: a loop's iterations, folded into one row. */
export type RunTraceStepGroup = {
  key: string
  label: string
  steps: RunTraceStep[]
  failed: number
  running: number
  groups: RunTraceGroup[]
}

/** A `ctx.log` line. */
export type RunTraceLog = {
  runId: string
  seq: number
  at: number
  level: 'debug' | 'info' | 'warn' | 'error'
  message: string
  data?: unknown
}

/** One `ctx.sleep` (most often a retry loop backing off). */
export type RunTraceSleep = {runId: string; at: number; wakeAt: number; fired: boolean}

/** One `ctx.waitForEvent`. */
export type RunTraceWait = {
  runId: string
  waitId: string
  at: number
  label?: string
  timeoutAt?: number
  resolvedAt?: number
  delivered?: boolean
}

export type RunTrace = {
  calls: RunTraceCall[]
  /** Every call grouped by call site, across the whole run, busiest first. */
  groups: RunTraceGroup[]
  /** Calls made outside any step, grouped. */
  looseGroups: RunTraceGroup[]
  steps: RunTraceStep[]
  /** Steps folded by what they are, in the order they first ran. */
  stepGroups: RunTraceStepGroup[]
  logs: RunTraceLog[]
  sleeps: RunTraceSleep[]
  waits: RunTraceWait[]
  /** Total time spent asleep in `ctx.sleep`. */
  sleptMs: number
  startedAt?: number
  endedAt?: number
}

const MASK = '…'

/**
 * A description with the parts that vary between iterations masked: addresses, paths, ids and
 * numbers. `Read links from /architecture/x` and `Read links from /` both become
 * `Read links from …`; `Final scan 3 of 275` becomes `Final scan # of #`.
 */
export function callTemplate(text: string): string {
  return text
    .replace(/\b(?:hm|https?|ipfs):\/\/[^\s'"`)\]]+/g, MASK)
    .replace(/~\/[^\s'"`)\]]*/g, MASK)
    .replace(/(^|[\s('"`])\/[^\s'"`)\]]*/g, `$1${MASK}`)
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, MASK)
    .replace(/\bz6Mk[1-9A-HJ-NP-Za-km-z]{20,}\b/g, MASK)
    .replace(/\bbafy[a-z2-7]{20,}\b/g, MASK)
    .replace(/\d+/g, '#')
    .replace(new RegExp(`${MASK}(?:[\\s/.,:;-]*${MASK})+`, 'g'), MASK)
    .trim()
}

/** The text a template starts with before its first masked part, when it is long enough to search for. */
function templateLiteral(template: string): string | undefined {
  const cut = template.search(/[…#]/)
  const head = (cut === -1 ? template : template.slice(0, cut)).trim()
  return head.length >= 4 ? head : undefined
}

type CallPayload = {
  kind?: string
  op?: string
  callSeq?: number
  tool?: string
  input?: unknown
  description?: string
  childRunId?: string
  status?: string
  output?: unknown
  error?: {code?: string; message?: string}
  wakeAt?: number
  waitId?: string
  label?: string
  timeoutAt?: number
  delivery?: unknown
  level?: string
  message?: string
  data?: unknown
  stepId?: string
  phase?: string
  ok?: boolean
}

/** The group key of one call: its call site, as near as the journal can tell. */
function callGroupKey(call: Pick<RunTraceCall, 'op' | 'tool' | 'description'>): {key: string; label: string} {
  if (call.op === 'agent') return {key: 'agent', label: 'Sub-agent'}
  const tool = call.tool || 'call'
  if (!call.description) return {key: `tool:${tool}`, label: tool}
  const label = callTemplate(call.description)
  return {key: `tool:${tool}:${label}`, label}
}

/** Groups calls by call site, busiest first. */
export function groupCalls(calls: RunTraceCall[]): RunTraceGroup[] {
  const byKey = new Map<string, RunTraceGroup>()
  for (const call of calls) {
    const {key, label} = callGroupKey(call)
    let group = byKey.get(key)
    if (!group) {
      group = {
        key,
        label,
        op: call.op,
        ...(call.tool ? {tool: call.tool} : {}),
        ...(call.description ? {literal: templateLiteral(label)} : {}),
        calls: [],
        failed: 0,
        running: 0,
        firstAt: call.calledAt,
        lastAt: call.finishedAt ?? call.calledAt,
        busyMs: 0,
        maxConcurrency: 0,
      }
      byKey.set(key, group)
    }
    group.calls.push(call)
    if (call.status === 'failed') group.failed += 1
    if (call.status === 'running') group.running += 1
    group.firstAt = Math.min(group.firstAt, call.calledAt)
    group.lastAt = Math.max(group.lastAt, call.finishedAt ?? call.calledAt)
    if (call.finishedAt !== undefined) group.busyMs += Math.max(0, call.finishedAt - call.calledAt)
  }
  const groups = Array.from(byKey.values())
  for (const group of groups) group.maxConcurrency = maxConcurrency(group.calls)
  return groups.sort((a, b) => b.calls.length - a.calls.length || a.firstAt - b.firstAt)
}

/** The most intervals open at one instant. A call still running counts as open until the end. */
function maxConcurrency(calls: RunTraceCall[]): number {
  const edges: Array<[number, number]> = []
  for (const call of calls) {
    edges.push([call.calledAt, 1])
    edges.push([call.finishedAt ?? Number.POSITIVE_INFINITY, -1])
  }
  // Ends sort before starts at the same instant: back-to-back calls are not concurrent.
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let open = 0
  let max = 0
  for (const [, delta] of edges) {
    open += delta
    max = Math.max(max, open)
  }
  return max
}

/**
 * The fold key for a step label. Labels a script builds in a loop (`scan-1-20`, `scan-21-40`)
 * share a template; labels built from a slug (`repair-chapter-1`, `repair-appendix-a`) share only
 * their first word, which is used when at least three steps do.
 */
function stepFoldKeys(steps: RunTraceStep[]): Map<string, string> {
  const templateOf = (label: string) => callTemplate(label)
  const prefixOf = (label: string) => {
    const match = /^([A-Za-z]+)[-_:\s]/.exec(label)
    return match ? `${match[1]}${label[match[1]!.length]}${MASK}` : undefined
  }
  const templateCounts = new Map<string, number>()
  const prefixCounts = new Map<string, number>()
  for (const step of steps) {
    const template = templateOf(step.label)
    templateCounts.set(template, (templateCounts.get(template) ?? 0) + 1)
    const prefix = prefixOf(step.label)
    if (prefix) prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1)
  }
  const keys = new Map<string, string>()
  for (const step of steps) {
    const template = templateOf(step.label)
    const prefix = prefixOf(step.label)
    keys.set(
      step.id,
      (templateCounts.get(template) ?? 0) > 1
        ? template
        : prefix && (prefixCounts.get(prefix) ?? 0) >= 3
          ? prefix
          : step.label,
    )
  }
  return keys
}

/**
 * Folds a run's journal into its trace. `runId` narrows the journal to one run (a subscription
 * delivers the whole tree); without it every entry is read.
 */
export function buildRunTrace(journal: RunJournalEntryInfo[], runId?: string): RunTrace {
  const entries = (runId ? journal.filter((entry) => entry.runId === runId) : [...journal]).sort((a, b) =>
    a.runId === b.runId ? a.seq - b.seq : a.createdAt - b.createdAt || a.seq - b.seq,
  )
  const calls: RunTraceCall[] = []
  const callsByKey = new Map<string, RunTraceCall>()
  const steps: RunTraceStep[] = []
  const stepsByKey = new Map<string, RunTraceStep>()
  /** Steps started and not yet ended, per run, newest last: a call belongs to the newest. */
  const openSteps = new Map<string, RunTraceStep[]>()
  const logs: RunTraceLog[] = []
  const sleeps: RunTraceSleep[] = []
  const sleepsByKey = new Map<string, RunTraceSleep>()
  const waits: RunTraceWait[] = []
  const waitsById = new Map<string, RunTraceWait>()
  let startedAt: number | undefined
  let endedAt: number | undefined

  for (const entry of entries) {
    const payload = entry.entry as CallPayload
    startedAt = startedAt === undefined ? entry.createdAt : Math.min(startedAt, entry.createdAt)
    endedAt = endedAt === undefined ? entry.createdAt : Math.max(endedAt, entry.createdAt)
    const seqKey = `${entry.runId}:${payload.callSeq ?? entry.seq}`
    switch (payload.kind) {
      case 'call': {
        const open = openSteps.get(entry.runId)
        const step = open?.[open.length - 1]
        const call: RunTraceCall = {
          runId: entry.runId,
          callSeq: payload.callSeq ?? entry.seq,
          seq: entry.seq,
          op: payload.op === 'agent' ? 'agent' : 'tool',
          ...(payload.tool ? {tool: payload.tool} : {}),
          input: payload.input,
          ...(payload.description ? {description: payload.description} : {}),
          ...(payload.childRunId ? {childRunId: payload.childRunId} : {}),
          calledAt: entry.createdAt,
          status: 'running',
          ...(step ? {stepId: step.id} : {}),
        }
        calls.push(call)
        callsByKey.set(seqKey, call)
        step?.calls.push(call)
        break
      }
      case 'result': {
        const call = callsByKey.get(seqKey)
        if (!call) break
        call.finishedAt = entry.createdAt
        call.status = payload.status === 'failed' ? 'failed' : 'succeeded'
        if (payload.status === 'failed') call.error = payload.error ?? {message: 'failed'}
        else call.output = payload.output
        break
      }
      case 'step': {
        const id = String(payload.stepId ?? `step-${seqKey}`)
        const key = `${entry.runId}:${id}`
        const open = openSteps.get(entry.runId) ?? []
        if (payload.phase === 'end') {
          const step = stepsByKey.get(key)
          if (step) {
            step.endedAt = entry.createdAt
            step.ok = payload.ok !== false
          }
          openSteps.set(
            entry.runId,
            open.filter((candidate) => candidate !== step),
          )
        } else {
          const step: RunTraceStep = {id, label: String(payload.label || id), startedAt: entry.createdAt, calls: []}
          steps.push(step)
          stepsByKey.set(key, step)
          openSteps.set(entry.runId, [...open, step])
        }
        break
      }
      case 'log':
        logs.push({
          runId: entry.runId,
          seq: entry.seq,
          at: entry.createdAt,
          level: (['debug', 'info', 'warn', 'error'] as const).find((level) => level === payload.level) ?? 'info',
          message: String(payload.message ?? ''),
          ...(payload.data === undefined ? {} : {data: payload.data}),
        })
        break
      case 'timer': {
        const sleep: RunTraceSleep = {
          runId: entry.runId,
          at: entry.createdAt,
          wakeAt: payload.wakeAt ?? entry.createdAt,
          fired: false,
        }
        sleeps.push(sleep)
        sleepsByKey.set(seqKey, sleep)
        break
      }
      case 'fired': {
        const sleep = sleepsByKey.get(seqKey)
        if (sleep) sleep.fired = true
        break
      }
      case 'wait': {
        const wait: RunTraceWait = {
          runId: entry.runId,
          waitId: String(payload.waitId ?? seqKey),
          at: entry.createdAt,
          ...(payload.label ? {label: payload.label} : {}),
          ...(payload.timeoutAt ? {timeoutAt: payload.timeoutAt} : {}),
        }
        waits.push(wait)
        waitsById.set(wait.waitId, wait)
        break
      }
      case 'event': {
        const wait = waitsById.get(String(payload.waitId))
        if (wait) {
          wait.resolvedAt = entry.createdAt
          wait.delivered = payload.delivery !== undefined
        }
        break
      }
    }
  }

  const looseCalls = calls.filter((call) => call.stepId === undefined)
  const foldKeys = stepFoldKeys(steps)
  const stepGroupsByKey = new Map<string, RunTraceStepGroup>()
  for (const step of steps) {
    const key = foldKeys.get(step.id) ?? step.label
    let group = stepGroupsByKey.get(key)
    if (!group) {
      group = {key, label: key, steps: [], failed: 0, running: 0, groups: []}
      stepGroupsByKey.set(key, group)
    }
    group.steps.push(step)
    if (step.ok === false) group.failed += 1
    if (step.endedAt === undefined) group.running += 1
  }
  const stepGroups = Array.from(stepGroupsByKey.values())
  for (const group of stepGroups) group.groups = groupCalls(group.steps.flatMap((step) => step.calls))

  return {
    calls,
    groups: groupCalls(calls),
    looseGroups: groupCalls(looseCalls),
    steps,
    stepGroups,
    logs,
    sleeps,
    waits,
    sleptMs: sleeps.reduce((total, sleep) => total + Math.max(0, sleep.wakeAt - sleep.at), 0),
    ...(startedAt === undefined ? {} : {startedAt}),
    ...(endedAt === undefined ? {} : {endedAt}),
  }
}

/** Plain-text JSON for a digest: compact, cut at `max` characters with a marker. */
function clip(value: unknown, max: number): string {
  let text: string
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value) ?? 'undefined'
  } catch {
    text = String(value)
  }
  return text.length > max ? `${text.slice(0, max)}… [${text.length - max} more characters]` : text
}

function formatMs(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`
  return `${(ms / 3_600_000).toFixed(1)}h`
}

/** What the explanation digest needs to know about a run. */
export type RunDigestInput = {
  title: string
  status: string
  sourceText?: string
  input?: unknown
  output?: unknown
  error?: {code?: string; message?: string; stack?: string; tool?: string}
  startedAt?: number
  finishedAt?: number
  children: Array<{id: string; title: string; status: string; kind: string; error?: {message?: string}}>
  trace: RunTrace
}

/**
 * The run as plain text for a model that is asked to explain it: the code, what it was given, the
 * folded trace and what it returned. Bounded, so a run with a huge journal or output still fits.
 */
export function runExplanationDigest(run: RunDigestInput): string {
  const lines: string[] = []
  lines.push(`# Run: ${run.title}`)
  lines.push(`Status: ${run.status}`)
  if (run.startedAt && run.finishedAt) lines.push(`Ran for ${formatMs(run.finishedAt - run.startedAt)}`)
  if (run.sourceText) lines.push('', '## Script source', '```js', clip(run.sourceText, 16_000), '```')
  if (run.input !== undefined) lines.push('', '## Input it was given', clip(run.input, 3_000))
  const {trace} = run
  lines.push('', '## What it did (calls grouped by call site)')
  if (!trace.groups.length) lines.push('No tool calls.')
  for (const group of trace.groups.slice(0, 40)) {
    const parts = [`${group.calls.length}× ${group.tool ?? group.op}: ${group.label}`]
    if (group.failed) parts.push(`${group.failed} failed`)
    if (group.running) parts.push(`${group.running} still running`)
    if (group.maxConcurrency > 1) parts.push(`up to ${group.maxConcurrency} at once`)
    if (group.busyMs) parts.push(`${formatMs(group.busyMs)} total`)
    lines.push(`- ${parts.join(', ')}`)
    const failure = group.calls.find((call) => call.status === 'failed')
    if (failure) lines.push(`  first failure: ${clip(failure.error?.message ?? 'failed', 300)}`)
    const sample = group.calls.find((call) => call.status === 'succeeded')
    if (sample) lines.push(`  e.g. input ${clip(sample.input, 200)} → ${clip(sample.output, 300)}`)
  }
  if (trace.groups.length > 40) lines.push(`- …and ${trace.groups.length - 40} more call sites`)
  if (trace.stepGroups.length) {
    lines.push('', '## Steps')
    for (const group of trace.stepGroups.slice(0, 30)) {
      const failed = group.failed ? `, ${group.failed} failed` : ''
      lines.push(`- ${group.steps.length > 1 ? `${group.steps.length}× ` : ''}${group.label}${failed}`)
    }
  }
  if (trace.sleeps.length) {
    lines.push('', `Slept ${trace.sleeps.length} times (${formatMs(trace.sleptMs)} in total), usually retry backoff.`)
  }
  if (trace.logs.length) {
    lines.push('', '## Log lines')
    for (const log of trace.logs.slice(-20)) lines.push(`- ${log.level}: ${clip(log.message, 300)}`)
  }
  if (run.children.length) {
    lines.push('', '## Sub-runs it started')
    for (const child of run.children.slice(0, 20)) {
      lines.push(
        `- ${child.kind} "${child.title}": ${child.status}${
          child.error?.message ? ` (${clip(child.error.message, 200)})` : ''
        }`,
      )
    }
  }
  if (run.error) {
    lines.push('', '## Error it ended with', `${run.error.code ?? 'error'}: ${clip(run.error.message ?? '', 1_000)}`)
    if (run.error.tool) lines.push(`from tool: ${run.error.tool}`)
    if (run.error.stack) lines.push(clip(run.error.stack, 800))
  }
  if (run.output !== undefined) lines.push('', '## What it returned', clip(run.output, 6_000))
  return lines.join('\n')
}

/** The instruction the explaining model gets with the digest. */
export const RUN_EXPLAIN_SYSTEM_PROMPT = [
  'You are a run-explaining assistant. You are shown a script an AI agent wrote and ran, the input it was given,',
  'a folded trace of what it did and what it returned. Explain it to the person who owns the agent, who did not',
  'write the code. Reply in Markdown with exactly these three sections and nothing else:',
  '## What the code does — 2 to 5 bullets in plain language: the plan of the script, its loops and their sizes,',
  'what it reads and what it writes. Name files and documents when the input names them.',
  '## What happened — 2 to 5 bullets: what actually ran, how long, what failed or was retried and why, judged',
  'from the trace. Say plainly when something went wrong and what it means.',
  '## The result — what the output means in one short paragraph or a few bullets, with the key numbers. If the',
  'run failed or returned nothing, say what is left undone.',
  'Be concrete and brief. Never invent facts that are not in what you are shown. Do not repeat the code.',
].join(' ')
