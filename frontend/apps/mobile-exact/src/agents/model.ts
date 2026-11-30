import {resolveToolRowSummary, toolCallAddress, toolRowSourceChip} from './tool-summary'

/** Wire records retain their protocol fields until converted at the presentation boundary. */
export type Wire = Record<string, any>
/** A durable session event, ordered by the server's sequence number. */
export type SessionEvent = {id: string; seq: number; createdAt: number; event: Wire}
/** A transcript row shared by messages, errors, continuations, and tool disclosures. */
export type ChatRow = {
  id: string
  at: number
  kind: string
  text: string
  mine: boolean
  title: string
  status: string
  detail: string
  toolInput: string
  toolOutput: string
  url: string
  chip: string
  childSessionId: string
  childTitle: string
}
/** A descendant shown beneath its owning plan step, or beneath the plan when unassigned. */
export type ChildRun = {id: string; title: string; label: string; sessionId: string; depth: number}
/** A compact run card, including plan steps and actionable waiting states. */
export type RunRow = {
  id: string
  title: string
  status: string
  label: string
  live: boolean
  waiting: boolean
  signal: string
  note: string
  usage: string
  steps: {id: string; label: string; status: string; automatic: boolean; children: ChildRun[]}[]
  children: ChildRun[]
  sessionId: string
  child: boolean
  at: number
  pinned: boolean
  startedAt: number
  endedAt: number
  wakeAt: number
  tokens: string
}

/** Human-readable run labels, matching the React Native app. */
export function runLabel(status: string): string {
  return (
    (
      {
        queued: 'Queued',
        claimed: 'Starting',
        running: 'Working',
        waiting: 'Waiting',
        succeeded: 'Done',
        failed: 'Failed',
        canceled: 'Canceled',
      } as Record<string, string>
    )[status] ?? status
  )
}
/** Waiting runs stay live but do not block composing another message. */
export function runIsLive(status: string): boolean {
  return ['queued', 'claimed', 'running', 'waiting'].includes(status)
}
/** Token counts use the same thresholds as the mobile client. */
export function formatTokens(n: number): string {
  return n < 1000
    ? String(n)
    : n < 10000
      ? `${(n / 1000).toFixed(1)}k`
      : n < 1000000
        ? `${Math.round(n / 1000)}k`
        : `${(n / 1000000).toFixed(1)}M`
}
/** Dates use the caller's explicit clock; the Exact data module has no ambient time. */
export function relativeTime(at: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60000))
  return minutes < 1
    ? 'Just now'
    : minutes < 60
      ? `${minutes}m ago`
      : minutes < 1440
        ? `${Math.floor(minutes / 60)}h ago`
        : `${Math.floor(minutes / 1440)}d ago`
}
function detail(value: unknown): string {
  const s = JSON.stringify(value ?? null, null, 2)
  return s.length > 4000 ? `${s.slice(0, 4000)}\n… truncated` : s
}
function messageText(e: Wire): string {
  if (typeof e.rawMarkdown === 'string') return e.rawMarkdown
  if (typeof e.content === 'string') return e.content
  if (Array.isArray(e.content))
    return e.content
      .filter((p: Wire) => p.type === 'text')
      .map((p: Wire) => p.text)
      .join('\n')
  return ''
}

/** Replay is idempotent and out-of-order delivery cannot scramble the transcript. */
export function upsertEvent(events: SessionEvent[], event: SessionEvent): SessionEvent[] {
  return [...events.filter((e) => e.id !== event.id), event].sort((a, b) => a.seq - b.seq)
}

/** Convert durable and structured events without losing unknown parts or orphaned tools. */
export function chatRows(events: SessionEvent[], triggerContext?: Wire): ChatRow[] {
  const rows: ChatRow[] = []
  const results = new Map<string, Wire>()
  const spawns = new Map<string, Wire>()
  const calls = new Set<string>()
  for (const {event: e} of events) {
    if (e.type === 'tool_result') results.set(e.toolCallId, e)
    if (e.type === 'tool_spawn') spawns.set(e.toolCallId, e)
    if (e.type === 'tool_call') calls.add(e.id)
    if (e.type === 'message') {
      const parts = Array.isArray(e.parts) ? e.parts : Array.isArray(e.content) ? e.content : e.toolCalls ?? []
      for (const p of parts)
        if (p.id && (['tool', 'tool_call', 'tool-call', 'tool_use'].includes(p.type) || p.name)) calls.add(p.id)
    }
  }
  const base = (id: string, at: number): ChatRow => ({
    id,
    at,
    kind: 'message',
    text: '',
    mine: false,
    title: '',
    status: '',
    detail: '',
    toolInput: '',
    toolOutput: '',
    url: '',
    chip: '',
    childSessionId: '',
    childTitle: '',
  })
  let triggerInstructionsRead = false
  let trigger: ChatRow | undefined
  if (triggerContext) {
    trigger = {
      ...base(`trigger-${triggerContext.firingId}`, 0),
      kind: 'trigger',
      title: triggerContext.triggerName || 'Triggered conversation',
      text: triggerContext.activitySummary || '',
      chip: triggerContext.source?.type || '',
      status: triggerContext.status || '',
      detail: triggerContext.prompt || '',
    }
    rows.push(trigger)
  }
  function tool(id: string, at: number, e: Wire, result?: Wire, spawn?: Wire) {
    const name = e.name === 'execute_code' ? 'execute' : e.name || 'delegate'
    if (['plan', 'status'].includes(name)) return
    const input = e.input ?? e.args
    const output = result?.error ?? result?.output ?? e.rawOutput ?? e.result
    const part = {name, args: input, rawOutput: output}
    const summary = resolveToolRowSummary(part)
    const address = toolCallAddress(part) || ''
    const target = summary?.target
    const url =
      target?.type === 'url'
        ? target.url
        : target?.type === 'session'
          ? `/s/${encodeURIComponent(target.sessionId)}`
          : /^https?:\/\//.test(address) || address.startsWith('hm://')
            ? address
            : ''
    const child = spawn ?? e.child
    const failed = result?.error != null || e.isError === true
    rows.push({
      ...base(id, at),
      kind: 'tool',
      title:
        summary?.verb ||
        (
          {
            read: 'Read',
            write: 'Write',
            call: 'Call',
            delegate: 'Delegate',
            search: 'Search',
            query: 'Query',
            web_search: 'Web search',
            execute: 'Execute code',
            browser: 'Browser',
            navigate: 'Navigate',
            return_result: 'Return result',
          } as Record<string, string>
        )[name] ||
        name,
      text: summary?.label || input?.query || input?.description || child?.title || name,
      mine: (result?.actor ?? e.actor) === 'user',
      status: failed ? 'Failed' : result || e.rawOutput !== undefined || e.result !== undefined ? 'Done' : 'Running',
      toolInput: detail(input),
      toolOutput: detail(output),
      url,
      chip: toolRowSourceChip(part) || '',
      childSessionId: child?.sessionId || '',
      childTitle: child?.title || 'Child conversation',
    })
  }
  function textRow(id: string, at: number, text: string, e: Wire) {
    const actor = e.actor ?? (e.role === 'user' ? 'user' : 'agent')
    if (actor === 'system' && text.trimStart().startsWith('<session_continuation>')) {
      const predecessor = /<predecessor\b[^>]*session="([^"]*)"/.exec(text)?.[1] || ''
      const title =
        /<predecessor\b[^>]*title="([^"]*)"/.exec(text)?.[1]?.replace(/&quot;/g, '"') || 'Earlier conversation'
      const handoff = /<handoff>\n?([\s\S]*?)\n?<\/handoff>/.exec(text)?.[1]?.replace(/\\u003c/g, '<') || ''
      rows.push({
        ...base(id, at),
        kind: 'continuation',
        title: `Continued from “${title}”`,
        text: handoff.split('\n').find((line) => line.trim() && !line.startsWith('#')) || '',
        url: predecessor ? `/s/${encodeURIComponent(predecessor)}` : '',
      })
      return
    }
    if (e.role === 'user' && text.includes('<trigger_context>')) {
      if (!trigger) {
        trigger = {...base(`trigger-${id}`, 0), kind: 'trigger', title: 'Triggered conversation'}
        rows.unshift(trigger)
      }
      const instructions = /<trigger_instructions>\n?([\s\S]*?)\n?<\/trigger_instructions>/.exec(text)?.[1]?.trim()
      if (!triggerInstructionsRead) {
        if (instructions) trigger.detail = [trigger.detail, instructions].filter(Boolean).join('\n\n')
        triggerInstructionsRead = true
      }
      text = text
        .slice(0, text.indexOf('<trigger_context>'))
        .replace(/<trigger_data_warning>[\s\S]*?<\/trigger_data_warning>\s*$/, '')
        .trimEnd()
    }
    if (text)
      rows.push({...base(id, at), text, mine: actor === 'user', kind: actor === 'system' ? 'system' : 'message'})
  }
  for (const {id, createdAt: at, event: e} of [...events].sort((a, b) => a.seq - b.seq)) {
    if (e.type === 'message') {
      const parts: Wire[] | undefined =
        Array.isArray(e.parts) && e.parts.length ? e.parts : Array.isArray(e.content) ? e.content : undefined
      if (parts) {
        parts.forEach((p, i) => {
          const partId = i === 0 ? id : `${id}-part-${i}`
          if (p.type === 'text') textRow(partId, at, typeof p.text === 'string' ? p.text : '', e)
          else if (['tool', 'tool_call', 'tool-call', 'tool_use'].includes(p.type))
            tool(partId, at, {...p, actor: p.actor ?? e.actor}, results.get(p.id), spawns.get(p.id))
          else rows.push({...base(partId, at), kind: 'raw', title: p.type || 'Message part', detail: detail(p)})
        })
      } else {
        for (const [i, call] of (e.toolCalls ?? []).entries()) {
          const result = (e.toolResults ?? []).find((r: Wire) => (r.toolCallId ?? r.id) === call.id)
          tool(`${id}-tool-${i}`, at, call, result && {output: result.result ?? result.output, error: result.error})
        }
        textRow(id, at, messageText(e), e)
      }
      if (e.errorMessage) rows.push({...base(`${id}-error`, at), kind: 'message-error', text: String(e.errorMessage)})
      if (Array.isArray(e.blocks) && e.blocks.length && !messageText(e))
        rows.push({...base(`${id}-blocks`, at), kind: 'raw', title: 'Structured content', detail: detail(e.blocks)})
      if (e.content && typeof e.content === 'object' && !Array.isArray(e.content))
        rows.push({...base(`${id}-content`, at), kind: 'raw', title: 'Message content', detail: detail(e.content)})
      const context = Array.isArray(e.contextLines)
        ? e.contextLines.filter((line: unknown) => typeof line === 'string')
        : []
      if (context.length)
        rows.push({...base(`${id}-context`, at), kind: 'raw', title: 'Message context', detail: context.join('\n')})
      for (const attachment of Array.isArray(e.attachments) ? e.attachments : [])
        rows.push({
          ...base(`${id}-attachment-${attachment.id}`, at),
          kind: 'raw',
          title: attachment.name || 'Attachment',
          text: attachment.mimeType || '',
          detail: detail(attachment),
          chip: 'attachment',
        })
    } else if (e.type === 'tool_call') tool(id, at, e, results.get(e.id), spawns.get(e.id))
    else if (e.type === 'tool_spawn' && !calls.has(e.toolCallId)) {
      tool(id, at, e, results.get(e.toolCallId), e)
      calls.add(e.toolCallId)
    } else if (e.type === 'tool_result' && !calls.has(e.toolCallId) && !spawns.has(e.toolCallId)) tool(id, at, e, e)
    else if (e.type === 'error')
      rows.push({...base(id, at), kind: 'error', text: e.message || e.error || e.content || 'Unknown agent error'})
    else if (!['tool_result', 'tool_spawn'].includes(e.type))
      rows.push({...base(id, at), kind: 'raw', title: e.type || 'Event', detail: detail(e)})
  }
  if (trigger && triggerContext?.source)
    trigger.detail += `\n\n${detail({
      source: triggerContext.source,
      activity: triggerContext.activity,
      firedAt: triggerContext.firedAt,
      matchedConditions: triggerContext.matchedConditions,
      error: triggerContext.error,
    })}`
  return rows
}

/** Convert a run snapshot to a card; unfinished plan steps freeze when the run ends. */
export function runRow(run: Wire, sessionPlan?: Wire, tree: Wire[] = []): RunRow {
  const live = runIsLive(run.status)
  const plan =
    run.plan ??
    (sessionPlan?.ownerRunId
      ? sessionPlan.ownerRunId === run.id
        ? sessionPlan
        : undefined
      : live
        ? sessionPlan
        : undefined)
  const frozenAt =
    plan?.settledAt && plan.steps?.every((step: Wire) => ['done', 'failed', 'skipped'].includes(step.status))
      ? plan.settledAt
      : undefined
  const descendants = tree.filter((child) => child.id !== run.id && child.rootRunId === (run.rootRunId || run.id))
  const attaches = (child: Wire, step: Wire) =>
    child.planStepId ? child.planStepId === step.id : !!child.stepLabel && child.stepLabel === step.label
  const childRow = (child: Wire): ChildRun => ({
    id: child.id,
    title: child.title || 'Child run',
    label: runLabel(child.status),
    sessionId: child.sessionId || '',
    depth: Math.max(1, child.depth ?? 1),
  })
  const wait = run.wait
  const note =
    run.error?.message ??
    (wait
      ? wait.reason === 'budget-pause'
        ? 'Paused on its budget. Resume to continue.'
        : wait.reason === 'children'
          ? `Waiting on ${wait.pendingChildren ?? 0} sub-sessions.`
          : wait.reason === 'timer'
            ? 'Waiting on a timer.'
            : wait.label || 'Waiting for an answer.'
      : '')
  const seconds = Math.max(0, Math.floor(((run.finishedAt ?? run.updatedAt) - (run.startedAt ?? run.createdAt)) / 1000))
  return {
    id: run.id,
    title: run.title || 'Agent run',
    status: run.status,
    label: runLabel(run.status),
    live,
    waiting: run.status === 'waiting',
    signal: wait?.answerWith || (wait?.reason === 'budget-pause' ? 'resume' : ''),
    note,
    usage: `${seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`}${
      run.usage?.total ? ` · ${formatTokens(run.usage.total)} tokens` : ''
    }`,
    steps: (plan?.steps ?? []).map((s: Wire) => ({
      id: s.id,
      label: s.label,
      status: !live && s.status === 'running' ? 'done' : !live && s.status === 'pending' ? 'skipped' : s.status,
      children: descendants.filter((child) => attaches(child, s)).map(childRow),
      automatic: s.resolvedBy === 'runtime',
    })),
    children: descendants
      .filter((child) => !(plan?.steps ?? []).some((step: Wire) => attaches(child, step)))
      .map(childRow),
    sessionId: run.sessionId || '',
    child: !!run.parentRunId,
    at: frozenAt ?? run.finishedAt ?? run.updatedAt,
    startedAt: run.startedAt ?? run.createdAt,
    endedAt: run.finishedAt ?? run.updatedAt,
    wakeAt: wait?.wakeAt ?? 0,
    tokens: run.usage?.total ? `${formatTokens(run.usage.total)} tokens` : '',
    pinned: live && (run.status === 'waiting' || !frozenAt),
  }
}
