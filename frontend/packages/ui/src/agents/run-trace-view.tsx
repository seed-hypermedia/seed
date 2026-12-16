/**
 * How a script run went, folded so it can be read at a glance.
 *
 * Three views of one model ({@link buildRunTrace}): a timeline strip that shows when each kind of
 * call happened, how many overlapped and where the run sat waiting; the call list, where a loop is
 * one row with its count instead of hundreds of identical rows; and a viewer for what the run was
 * given and returned. Each kind of call keeps one color everywhere it appears — here and in the
 * code's margin — so the three can be read against each other.
 */
import type {
  RunTrace,
  RunTraceCall,
  RunTraceGroup,
  RunTraceStep,
  RunTraceStepGroup,
} from '@seed-hypermedia/apps-protocol'
import {formatStepDuration} from './agent-run-status'
import type {ChatToolPart} from './chat-parts'
import type {RunInfo} from './client'
import {Check, ChevronDown, ChevronRight, Clock3, Loader2, X} from 'lucide-react'
import React, {useEffect, useMemo, useRef, useState} from 'react'

/**
 * The hues a run's busiest call groups are drawn in; the rest share the muted color. Categorical,
 * not the theme's chart ramp, which is one hue in five shades and cannot tell kinds apart.
 */
const GROUP_COLORS = [
  'bg-sky-500 dark:bg-sky-400',
  'bg-violet-500 dark:bg-violet-400',
  'bg-emerald-500 dark:bg-emerald-400',
  'bg-amber-500 dark:bg-amber-400',
  'bg-pink-500 dark:bg-pink-400',
]

/** Gives the busiest groups a color each, so the timeline, list and code can be matched up. */
export function useGroupColors(groups: RunTraceGroup[]): (key: string) => string | undefined {
  return useMemo(() => {
    const colors = new Map(
      groups.slice(0, GROUP_COLORS.length).map((group, index) => [group.key, GROUP_COLORS[index]!]),
    )
    return (key: string) => colors.get(key)
  }, [groups])
}

/** A journaled call in the chat's tool-row shape, so it renders through the same row. */
export function traceCallToolPart(call: RunTraceCall): ChatToolPart {
  const failed = call.status === 'failed'
  return {
    type: 'tool',
    id: `wf-${call.runId}:${call.callSeq}`,
    name: call.tool || (call.op === 'agent' ? 'agent' : 'call'),
    args: (typeof call.input === 'object' && call.input !== null ? call.input : {}) as Record<string, unknown>,
    ...(call.description ? {summaryOverride: call.description} : {}),
    calledAt: call.calledAt,
    ...(call.finishedAt !== undefined
      ? {
          completedAt: call.finishedAt,
          meta: {durationMs: Math.max(0, call.finishedAt - call.calledAt)},
          ...(failed
            ? {isError: true, result: call.error?.message ?? 'failed'}
            : {rawOutput: call.output, result: safeStringify(call.output)}),
        }
      : {}),
  }
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return String(value)
  }
}

/** How many lanes the timeline draws before folding the rest into one. */
const TIMELINE_LANES = 5

/**
 * When everything happened, one lane per kind of call. A call is a mark as long as it took; calls
 * that overlap stack up as a darker band, failures are red, and time the run spent asleep (retry
 * backoff, scheduled waits) gets a lane of its own, since that is often most of a long run.
 */
export function RunTimeline({
  trace,
  run,
  colorOf,
  selectedKey,
  onSelect,
}: {
  trace: RunTrace
  run: RunInfo
  colorOf: (key: string) => string | undefined
  selectedKey?: string
  onSelect?: (key: string) => void
}) {
  const start = run.startedAt ?? trace.startedAt
  const end = run.finishedAt ?? Math.max(trace.endedAt ?? 0, ...trace.calls.map((call) => call.finishedAt ?? 0))
  if (start === undefined || !end || end <= start || trace.calls.length < 2) return null
  const span = end - start
  const at = (time: number) => `${Math.min(100, Math.max(0, ((time - start) / span) * 100))}%`
  const width = (from: number, to: number) => `max(2px, ${Math.max(0, ((to - from) / span) * 100)}%)`
  const lanes = trace.groups.slice(0, TIMELINE_LANES)
  const rest = trace.groups.slice(TIMELINE_LANES)
  const laneRows: Array<{key: string; label: string; calls: RunTraceCall[]; color?: string}> = [
    ...lanes.map((group) => ({key: group.key, label: group.label, calls: group.calls, color: colorOf(group.key)})),
    ...(rest.length
      ? [{key: 'rest', label: `${rest.length} other kinds of call`, calls: rest.flatMap((group) => group.calls)}]
      : []),
  ]
  return (
    <div className="flex min-w-0 flex-col gap-1" aria-label="Timeline">
      {laneRows.map((lane) => (
        <button
          key={lane.key}
          type="button"
          title={lane.label}
          className={`group flex min-w-0 items-center gap-2 rounded text-left ${
            selectedKey === lane.key ? 'bg-primary/5' : 'hover:bg-muted/50'
          }`}
          onClick={() => lane.key !== 'rest' && onSelect?.(lane.key)}
        >
          <span className="text-muted-foreground w-40 flex-none truncate text-[10px]">{lane.label}</span>
          <span className="bg-muted/40 relative h-3 min-w-0 flex-1 overflow-hidden rounded-sm">
            {lane.calls.map((call) => (
              <span
                key={`${call.runId}:${call.callSeq}`}
                className={`absolute top-0 h-full opacity-60 ${
                  call.status === 'failed' ? 'bg-destructive opacity-100' : lane.color ?? 'bg-muted-foreground'
                }`}
                style={{left: at(call.calledAt), width: width(call.calledAt, call.finishedAt ?? end)}}
              />
            ))}
          </span>
        </button>
      ))}
      {trace.sleeps.length ? (
        <div className="flex min-w-0 items-center gap-2" title="Time the script spent in ctx.sleep">
          <span className="text-muted-foreground w-40 flex-none truncate text-[10px]">
            Asleep · {trace.sleeps.length}×
          </span>
          <span className="bg-muted/40 relative h-3 min-w-0 flex-1 overflow-hidden rounded-sm">
            {trace.sleeps.map((sleep, index) => (
              <span
                key={index}
                className="bg-muted-foreground/40 absolute top-0 h-full bg-[repeating-linear-gradient(45deg,transparent_0_2px,rgb(0_0_0/0.15)_2px_4px)]"
                style={{left: at(sleep.at), width: width(sleep.at, Math.min(sleep.wakeAt, end))}}
              />
            ))}
          </span>
        </div>
      ) : null}
      <div className="text-muted-foreground flex justify-between pl-42 text-[10px] tabular-nums">
        <span>0s</span>
        <span>{formatStepDuration(span)}</span>
      </div>
    </div>
  )
}

/** How many calls of one group list open before the rest hide behind "show more". */
const CALLS_PAGE = 20

/**
 * The run's calls, folded: one row per kind of call (call site), with how many times it ran, how
 * many failed, how many ran at once and how long they took together. Repeated steps fold the same
 * way. Opening a row lists the individual calls in the chat's own tool-row UI.
 */
export function RunTraceList({
  trace,
  run,
  childRuns,
  plan,
  colorOf,
  selectedKey,
  onSelect,
  renderToolPart,
  renderChildRun,
}: {
  trace: RunTrace
  run: RunInfo
  childRuns: RunInfo[]
  plan?: RunInfo['plan']
  colorOf: (key: string) => string | undefined
  selectedKey?: string
  onSelect?: (key: string) => void
  renderToolPart: (part: ChatToolPart) => React.ReactNode
  /** One child run as a row that opens it. */
  renderChildRun: (child: RunInfo) => React.ReactNode
}) {
  const childById = useMemo(() => new Map(childRuns.map((child) => [child.id, child])), [childRuns])
  // Steps the plan declared that never started: the trace cannot show them, the plan can.
  const startedLabels = new Set(trace.steps.map((step) => step.label))
  const unstarted = (plan?.steps ?? []).filter((step) => !startedLabels.has(step.label))
  const hasSteps = trace.stepGroups.length > 0
  const groupRow = (group: RunTraceGroup) => (
    <TraceGroupRow
      key={group.key}
      group={group}
      color={colorOf(group.key)}
      selected={selectedKey === group.key}
      onSelect={onSelect}
      renderCall={(call) =>
        call.childRunId && childById.get(call.childRunId)
          ? renderChildRun(childById.get(call.childRunId)!)
          : renderToolPart(traceCallToolPart(call))
      }
    />
  )
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      {trace.looseGroups.length ? (
        <>
          {hasSteps ? <TraceHeading>Outside any step</TraceHeading> : null}
          {trace.looseGroups.map(groupRow)}
        </>
      ) : null}
      {hasSteps ? <TraceHeading>Steps</TraceHeading> : null}
      {trace.stepGroups.map((group) => (
        <StepGroupRow key={group.key} group={group} runTerminal={!!run.finishedAt} groupRow={groupRow} />
      ))}
      {unstarted.map((step) => (
        <div key={step.id} className="text-muted-foreground flex items-center gap-1.5 px-1 py-0.5 text-xs">
          <span className="size-3 flex-none" />
          <span className="truncate">{step.label}</span>
          <span className="text-[10px]">· never started</span>
        </div>
      ))}
      {childRuns.filter((child) => !trace.calls.some((call) => call.childRunId === child.id)).length ? (
        <>
          <TraceHeading>Runs it started</TraceHeading>
          {childRuns
            .filter((child) => !trace.calls.some((call) => call.childRunId === child.id))
            .map((child) => (
              <React.Fragment key={child.id}>{renderChildRun(child)}</React.Fragment>
            ))}
        </>
      ) : null}
      {trace.logs.length ? (
        <>
          <TraceHeading>Log</TraceHeading>
          <div className="bg-muted/40 max-h-40 overflow-y-auto rounded p-1.5 font-mono text-[10px] leading-4">
            {trace.logs.map((log) => (
              <div
                key={`${log.runId}:${log.seq}`}
                className={
                  log.level === 'error'
                    ? 'text-destructive'
                    : log.level === 'warn'
                      ? 'text-amber-700 dark:text-amber-300'
                      : undefined
                }
              >
                {log.level === 'info' ? '' : `${log.level} · `}
                {log.message}
              </div>
            ))}
          </div>
        </>
      ) : null}
    </div>
  )
}

function TraceHeading({children}: {children: React.ReactNode}) {
  return (
    <div className="text-muted-foreground mt-2 px-1 text-[10px] tracking-wide uppercase first:mt-0">{children}</div>
  )
}

/** The facts of a group of calls, in one line: count, failures, overlap and time. */
function groupFacts(group: RunTraceGroup): string[] {
  return [
    group.running ? `${group.running} running` : null,
    group.maxConcurrency > 1 ? `up to ${group.maxConcurrency} at once` : null,
    group.busyMs >= 100 ? formatStepDuration(group.busyMs) : null,
  ].filter((fact): fact is string => !!fact)
}

function TraceGroupRow({
  group,
  color,
  selected,
  onSelect,
  renderCall,
}: {
  group: RunTraceGroup
  color?: string
  selected: boolean
  onSelect?: (key: string) => void
  renderCall: (call: RunTraceCall) => React.ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [shown, setShown] = useState(CALLS_PAGE)
  const ref = useRef<HTMLDivElement | null>(null)
  // Selected from the code margin or the timeline: open, and come into view.
  useEffect(() => {
    if (!selected) return
    setOpen(true)
    ref.current?.scrollIntoView({block: 'nearest', behavior: 'smooth'})
  }, [selected])
  // Failures first: in a group of 200 reads with 3 failures, the 3 are what someone opens it for.
  const ordered = useMemo(
    () =>
      [...group.calls].sort((a, b) => Number(b.status === 'failed') - Number(a.status === 'failed') || a.seq - b.seq),
    [group.calls],
  )
  const single = group.calls.length === 1
  return (
    <div ref={ref} className={`flex min-w-0 flex-col rounded ${selected ? 'bg-primary/5 ring-primary/30 ring-1' : ''}`}>
      <button
        type="button"
        aria-expanded={open}
        className="hover:bg-muted flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left text-xs"
        onClick={() => {
          setOpen((current) => !current)
          onSelect?.(group.key)
        }}
      >
        {open ? (
          <ChevronDown className="text-muted-foreground size-3 flex-none" />
        ) : (
          <ChevronRight className="text-muted-foreground size-3 flex-none" />
        )}
        <span aria-hidden className={`size-2 flex-none rounded-full ${color ?? 'bg-muted-foreground/50'}`} />
        <span className="min-w-0 flex-[2] truncate">{group.label}</span>
        {group.tool && group.tool !== group.label ? (
          <span className="text-muted-foreground bg-muted flex-none rounded px-1 font-mono text-[10px]">
            {group.tool}
          </span>
        ) : null}
        <span className="text-muted-foreground min-w-0 flex-1 truncate text-right text-[10px] tabular-nums">
          {groupFacts(group).join(' · ')}
        </span>
        {group.failed ? (
          <span className="text-destructive bg-destructive/10 flex-none rounded px-1 text-[10px] font-medium tabular-nums">
            {group.failed} failed
          </span>
        ) : null}
        {single ? null : (
          <span className="bg-muted text-foreground flex-none rounded px-1 text-[10px] font-medium tabular-nums">
            {group.calls.length}×
          </span>
        )}
      </button>
      {open ? (
        <div className="ml-4 min-w-0 border-l pl-2 [&_.mr-6]:mr-0">
          {ordered.slice(0, shown).map((call) => (
            <React.Fragment key={`${call.runId}:${call.callSeq}`}>{renderCall(call)}</React.Fragment>
          ))}
          {ordered.length > shown ? (
            <button
              type="button"
              className="text-muted-foreground hover:text-foreground px-1 py-0.5 text-[11px]"
              onClick={() => setShown((current) => current + CALLS_PAGE * 5)}
            >
              Show {Math.min(CALLS_PAGE * 5, ordered.length - shown)} more of {ordered.length - shown}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function StepIcon({step, runTerminal}: {step: Pick<RunTraceStep, 'endedAt' | 'ok'>; runTerminal: boolean}) {
  if (step.ok === false) return <X className="text-destructive size-3 flex-none" />
  if (step.endedAt !== undefined) return <Check className="size-3 flex-none text-emerald-600 dark:text-emerald-400" />
  if (runTerminal) return <Clock3 className="text-muted-foreground size-3 flex-none" />
  return <Loader2 className="text-primary size-3 flex-none animate-spin" />
}

/**
 * One step, or a step that ran many times folded into one row: its iterations, how many failed,
 * and the calls they made between them. Opening it lists the call groups; a folded row also lists
 * its iterations.
 */
function StepGroupRow({
  group,
  runTerminal,
  groupRow,
}: {
  group: RunTraceStepGroup
  runTerminal: boolean
  groupRow: (group: RunTraceGroup) => React.ReactNode
}) {
  const [open, setOpen] = useState(group.failed > 0)
  const [showSteps, setShowSteps] = useState(false)
  const folded = group.steps.length > 1
  const summary: Pick<RunTraceStep, 'endedAt' | 'ok'> = group.failed
    ? {ok: false}
    : group.running
      ? {}
      : {endedAt: 1, ok: true}
  const calls = group.groups.reduce((total, callGroup) => total + callGroup.calls.length, 0)
  const durations = group.steps
    .filter((step) => step.endedAt !== undefined)
    .map((step) => step.endedAt! - step.startedAt)
  return (
    <div className="flex min-w-0 flex-col">
      <button
        type="button"
        aria-expanded={open}
        className="hover:bg-muted flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left text-xs"
        onClick={() => setOpen((current) => !current)}
      >
        <StepIcon step={summary} runTerminal={runTerminal} />
        <span className="min-w-0 flex-[2] truncate font-medium">
          {folded ? `${group.steps[0]!.label} … ${group.steps[group.steps.length - 1]!.label}` : group.label}
        </span>
        <span className="text-muted-foreground min-w-0 flex-1 truncate text-right text-[10px] tabular-nums">
          {[
            calls ? `${calls} call${calls === 1 ? '' : 's'}` : null,
            durations.length
              ? folded
                ? `${formatStepDuration(Math.min(...durations))}–${formatStepDuration(Math.max(...durations))} each`
                : formatStepDuration(durations[0]!)
              : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
        {group.failed ? (
          <span className="text-destructive bg-destructive/10 flex-none rounded px-1 text-[10px] font-medium tabular-nums">
            {group.failed} failed
          </span>
        ) : null}
        {folded ? (
          <span className="bg-muted text-foreground flex-none rounded px-1 text-[10px] font-medium tabular-nums">
            {group.steps.length}×
          </span>
        ) : null}
      </button>
      {open ? (
        <div className="ml-4 flex min-w-0 flex-col border-l pl-2">
          {group.groups.map(groupRow)}
          {folded ? (
            <>
              <button
                type="button"
                aria-expanded={showSteps}
                className="text-muted-foreground hover:text-foreground flex items-center gap-1 self-start px-1 py-0.5 text-[11px]"
                onClick={() => setShowSteps((current) => !current)}
              >
                {showSteps ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                Each of the {group.steps.length}
              </button>
              {showSteps
                ? group.steps.map((step) => (
                    <div key={step.id} className="flex min-w-0 items-center gap-1.5 px-1 py-0.5 text-[11px]">
                      <StepIcon step={step} runTerminal={runTerminal} />
                      <span className="min-w-0 flex-1 truncate">{step.label}</span>
                      <span className="text-muted-foreground flex-none text-[10px] tabular-nums">
                        {step.calls.length} calls
                        {step.endedAt !== undefined ? ` · ${formatStepDuration(step.endedAt - step.startedAt)}` : ''}
                      </span>
                    </div>
                  ))
                : null}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** How deep a value opens before its children start collapsed. */
const OPEN_DEPTH = 2

/**
 * A JSON value as a readable tree: objects and arrays fold, with their size on the fold; strings
 * keep their line breaks. Built for a run's input and output, which are whatever the script chose.
 */
export function RunValueView({value}: {value: unknown}) {
  return (
    <div className="bg-muted/40 max-h-96 overflow-auto rounded-md p-2 font-mono text-[11px] leading-5">
      <ValueNode value={value} depth={0} />
    </div>
  )
}

function ValueNode({value, depth, name}: {value: unknown; depth: number; name?: string}) {
  const [open, setOpen] = useState(depth < OPEN_DEPTH)
  const label = name !== undefined ? <span className="text-cyan-700 dark:text-cyan-300">{name}: </span> : null
  if (value === null || typeof value !== 'object') {
    return (
      <div className="min-w-0 break-words whitespace-pre-wrap">
        {label}
        <ScalarValue value={value} />
      </div>
    )
  }
  const entries: Array<[string, unknown]> = Array.isArray(value)
    ? value.map((item, index) => [String(index), item])
    : Object.entries(value as Record<string, unknown>)
  const summary = Array.isArray(value)
    ? `[${entries.length} item${entries.length === 1 ? '' : 's'}]`
    : `{${entries.length} key${entries.length === 1 ? '' : 's'}}`
  if (!entries.length) {
    return (
      <div>
        {label}
        <span className="text-muted-foreground">{Array.isArray(value) ? '[]' : '{}'}</span>
      </div>
    )
  }
  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        className="hover:bg-muted -ml-1 flex items-center gap-0.5 rounded px-1 text-left"
        onClick={() => setOpen((current) => !current)}
      >
        {open ? <ChevronDown className="size-3 flex-none" /> : <ChevronRight className="size-3 flex-none" />}
        {label}
        <span className="text-muted-foreground">{summary}</span>
      </button>
      {open ? (
        <div className="border-border ml-1.5 border-l pl-3">
          {entries.slice(0, 200).map(([key, item]) => (
            <ValueNode key={key} name={key} value={item} depth={depth + 1} />
          ))}
          {entries.length > 200 ? <div className="text-muted-foreground">…{entries.length - 200} more</div> : null}
        </div>
      ) : null}
    </div>
  )
}

function ScalarValue({value}: {value: unknown}) {
  if (typeof value === 'string') {
    return (
      <span className="text-emerald-700 dark:text-emerald-300">
        {value.length > 2_000 ? `${value.slice(0, 2_000)}…` : value}
      </span>
    )
  }
  if (typeof value === 'number' || typeof value === 'boolean')
    return <span className="text-amber-700 dark:text-amber-300">{String(value)}</span>
  return <span className="text-muted-foreground">{String(value)}</span>
}
