import {useSelectedAccountId} from './account'
import {formatStepDuration} from './agent-run-status'
import {formatTokenCount} from './agent-run-status'
import {type ChatToolPart} from './chat-parts'
import {describeAgentError} from './errors'
import {AgentBreadcrumb} from './header'
import {ToolCallLine} from './message-rendering'
import {Markdown} from './markdown'
import {
  getDefaultAgentServerUrl,
  useAgentDetail,
  useAgentServerUrl,
  useCancelRun,
  useExplainRun,
  useRun,
  useRunIO,
} from './models'
import {useNavigate} from './navigation'
import {AgentsNoAccountPage} from './no-account'
import {RUN_STATUS_LABELS, RunActivityDrawer, RunSourceDrawer, runStatusClass} from './run-card'
import {ParkedRunActions} from './run-parked-actions'
import {RunCodeView} from './run-code'
import {RunTimeline, RunTraceList, RunValueView, useGroupColors} from './run-trace-view'
import {
  descendantsOf,
  isTerminalRun,
  journalToolParts,
  RunChildRow,
  RunErrorChip,
  runTitle,
  RunWorkHierarchy,
  useRunTreeView,
} from './run-work'
import {useOpenAgentRun} from './open-session-context'
import {buildRunTrace, type RunTrace} from '@seed-hypermedia/apps-protocol'
import {formattedDateMedium} from '@shm/shared/utils/date'
import {useNavRoute} from '@shm/shared/utils/navigation'
import {Button} from '@shm/ui/button'
import {Container, PanelContainer} from '@shm/ui/container'
import {Notice} from '@shm/ui/notice'
import {Spinner} from '@shm/ui/spinner'
import {SizableText} from '@shm/ui/text'
import {ChevronDown, ChevronRight, Sparkles} from 'lucide-react'
import React, {useEffect, useMemo, useState} from 'react'
import type {RunInfo} from './client'

/**
 * How a run's origin reads in the page's one meta line. Origin records the mechanism that started
 * the run, never the person — a 'user' run is one a chat message kicked off, and on a shared agent
 * that message could be any collaborator's, so the label must not say whose.
 */
const ORIGIN_LABELS: Record<RunInfo['origin'], string> = {
  user: 'started from chat',
  trigger: 'fired by a trigger',
  agent: 'started by an agent',
  workflow: 'started by a script',
  system: 'started by the system',
}

/**
 * The durable record of one run that has no transcript, as a page.
 *
 * A run with a session is read in that session, which holds everything it did, so this page never
 * renders one: it hands the address over to the session instead, and links copied before that rule
 * still land somewhere useful. What is left is scripts and session-less firings.
 *
 * A script page answers three questions in order: what did it produce (the result, or the error),
 * how did it get there (a timeline and the calls folded by call site, so a loop is one row with a
 * count), and what was it told to do (the code, formatted, with each line's call count in the
 * margin). The run's agent can explain all three in plain language on request. A run is a record,
 * not a conversation: nothing here is editable, and the only actions are the ones the run itself
 * still offers (cancel, parked questions) and asking for the explanation.
 */
function AgentRunPage({
  runId,
  routeServerUrl,
  routeAgentId,
  selectedAccountId,
  embedded = false,
}: {
  runId: string
  routeServerUrl?: string
  routeAgentId?: string
  selectedAccountId: string
  /** Shown under a mounted agent document's tabs, which already name the agent. */
  embedded?: boolean
}) {
  const navigate = useNavigate()
  const replace = useNavigate('replace')
  const serverUrlQuery = useAgentServerUrl()
  const serverUrl = routeServerUrl || serverUrlQuery.data || getDefaultAgentServerUrl() || ''
  const run = useRun(serverUrl, selectedAccountId, runId)
  const seed = run.data ?? undefined
  const {runsById, liveState} = useRunTreeView(serverUrl, selectedAccountId, seed?.rootRunId, seed, true)
  const loaded = seed ? runsById[seed.id] ?? seed : undefined
  // Replaces rather than pushes, so Back leaves the run's address instead of bouncing off it.
  const redirectSessionId = loaded?.sessionId
  const redirectAgentId = routeAgentId || loaded?.agentId
  useEffect(() => {
    if (!redirectSessionId) return
    replace({key: 'agent-session', sessionId: redirectSessionId, agentId: redirectAgentId, serverUrl})
  }, [redirectSessionId, redirectAgentId, serverUrl, replace])
  // A run of a mounted agent lives at the agent document's `:run/<id>`, which web and desktop both
  // address the same way; the server-route form is only for agents that are not documents.
  const mountedAgentId = redirectSessionId || embedded ? undefined : routeAgentId || loaded?.agentId
  useEffect(() => {
    if (!mountedAgentId?.startsWith('hm://')) return
    replace({key: 'agent-run', runId, agentId: mountedAgentId, serverUrl})
  }, [mountedAgentId, runId, serverUrl, replace])
  // While the session takes over, the page shows the loading state, never a flash of the record.
  const focus = redirectSessionId ? undefined : loaded
  const children = useMemo(() => (focus ? descendantsOf(runsById, focus.id) : []), [runsById, focus?.id])
  const agentId = routeAgentId || focus?.agentId
  // Names the breadcrumb; a run of an agent the viewer cannot read still renders without it.
  const agent = useAgentDetail(serverUrl, selectedAccountId, agentId)
  const cancelRun = useCancelRun(serverUrl, selectedAccountId)
  const [confirmingCancel, setConfirmingCancel] = useState(false)
  const isScript = focus?.kind === 'workflow'
  const io = useRunIO(serverUrl, selectedAccountId, isScript ? focus?.id : undefined, focus?.status)
  const explain = useExplainRun(serverUrl, selectedAccountId)
  const trace = useMemo(
    () => (focus && isScript ? buildRunTrace(liveState.journal, focus.id) : undefined),
    [liveState.journal, focus?.id, isScript],
  )

  // The journaled call the run's terminal error points at, for the error chip's inspector.
  const errorToolPart = useMemo(() => {
    const callSeq = focus?.error?.callSeq
    if (!focus || typeof callSeq !== 'number') return undefined
    return journalToolParts(liveState.journal.filter((entry) => entry.runId === focus.id)).find(
      (part) => part.id === `wf-${focus.id}:${callSeq}`,
    )
  }, [liveState.journal, focus?.id, focus?.error?.callSeq])

  const renderToolPart = (part: ChatToolPart) => (
    <ToolCallLine item={part} serverUrl={serverUrl} accountUid={selectedAccountId} agentId={focus?.agentId} />
  )

  const meta = focus
    ? [
        focus.kind === 'workflow' ? 'Script' : 'Agent run',
        ORIGIN_LABELS[focus.origin],
        formattedDateMedium(new Date(focus.createdAt)),
        focus.startedAt && focus.finishedAt ? `ran ${formatStepDuration(focus.finishedAt - focus.startedAt)}` : null,
        (() => {
          const total = (focus.usage?.total ?? 0) + (focus.usage?.children?.total ?? 0)
          return total ? `${formatTokenCount(total)} tokens processed` : null
        })(),
      ]
        .filter(Boolean)
        .join(' · ')
    : ''

  return (
    <PanelContainer className="overflow-y-auto">
      <Container className="max-w-4xl gap-4 pt-4 pb-8">
        {embedded ? null : (
          <AgentBreadcrumb
            serverUrl={serverUrl}
            agentId={agentId}
            agentName={agent.data?.agent.definition.name}
            items={[{label: focus ? runTitle(focus) : 'Run'}]}
          />
        )}
        {(run.isLoading && !focus) || redirectSessionId ? (
          <div className="flex flex-1 items-center justify-center py-12">
            <Spinner size="large" className="text-muted-foreground" />
          </div>
        ) : null}
        {run.isError ? (
          <RunLoadNotice error={run.error} onRetry={() => void run.refetch()} retryPending={run.isFetching} />
        ) : null}
        {!run.isLoading && !run.isError && !loaded ? (
          <Notice tone="warning" title="Run not found">
            This run may have been removed, or it lives on a different server.
          </Notice>
        ) : null}
        {focus ? (
          <>
            <header className="flex flex-col gap-1.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span
                  className={`rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${runStatusClass(
                    focus.status,
                  )}`}
                >
                  {RUN_STATUS_LABELS[focus.status]}
                </span>
                <SizableText size="xl" weight="bold" className="min-w-0 flex-1 truncate" title={runTitle(focus)}>
                  {runTitle(focus)}
                </SizableText>
                {isScript ? (
                  <Button
                    size="sm"
                    variant="outline"
                    loading={explain.isLoading}
                    disabled={explain.isLoading}
                    title="Ask the agent to explain what this code does and what came of it"
                    onClick={() => explain.mutate({runId: focus.id, refresh: !!explain.data})}
                  >
                    <Sparkles className="size-3.5" />
                    {explain.data ? 'Explain again' : 'Explain'}
                  </Button>
                ) : null}
                {isTerminalRun(focus.status) ? null : confirmingCancel ? (
                  <span className="flex flex-none items-center gap-1">
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={cancelRun.isPending}
                      onClick={() => {
                        cancelRun.mutate(focus.id)
                        setConfirmingCancel(false)
                      }}
                    >
                      Cancel run
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmingCancel(false)}>
                      Keep
                    </Button>
                  </span>
                ) : (
                  <Button size="sm" variant="ghost" onClick={() => setConfirmingCancel(true)}>
                    Cancel
                  </Button>
                )}
              </div>
              <SizableText size="xs" color="muted">
                {meta}
              </SizableText>
            </header>

            {focus.error && !isScript ? (
              <div className="flex min-w-0 items-center">
                <RunErrorChip
                  run={focus}
                  error={focus.error}
                  errorToolPart={errorToolPart}
                  renderToolPart={renderToolPart}
                />
              </div>
            ) : null}

            <ParkedRunActions run={focus} serverUrl={serverUrl} accountUid={selectedAccountId} />

            {explain.isLoading || explain.data || explain.isError ? (
              <RunExplanation
                agentName={agent.data?.agent.definition.name}
                pending={explain.isLoading}
                explanation={explain.data?.explanation}
                model={explain.data?.model}
                error={explain.isError ? explain.error : undefined}
                onRetry={() => explain.mutate({runId: focus.id, refresh: true})}
              />
            ) : null}

            {isScript && trace ? (
              <ScriptRunBody
                run={focus}
                trace={trace}
                childRuns={children}
                input={io.data?.input}
                output={io.data?.output}
                serverUrl={serverUrl}
                renderToolPart={renderToolPart}
                errorToolPart={errorToolPart}
                onCancelRun={(id) => cancelRun.mutate(id)}
              />
            ) : (
              <>
                <section className="border-border bg-card flex flex-col gap-2 rounded-lg border p-3">
                  <RunWorkHierarchy
                    serverUrl={serverUrl}
                    run={focus}
                    childRuns={children}
                    plan={focus.plan}
                    journal={liveState.journal}
                    liveState={liveState}
                    onOpenSession={(sessionId, openAgentId) =>
                      navigate({key: 'agent-session', sessionId, agentId: openAgentId, serverUrl})
                    }
                    onCancelRun={(id) => cancelRun.mutate(id)}
                    cancelPending={cancelRun.isPending}
                    renderToolPart={renderToolPart}
                  />
                </section>

                <RunSourceDrawer runs={[focus, ...children]} />
              </>
            )}
            <RunActivityDrawer journal={liveState.journal} label="Raw journal" />
          </>
        ) : null}
      </Container>
    </PanelContainer>
  )
}

/** A titled block of the page. */
function RunSection({
  title,
  aside,
  children,
  defaultOpen = true,
}: {
  title: string
  aside?: React.ReactNode
  children: React.ReactNode
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <button
        type="button"
        aria-expanded={open}
        className="flex min-w-0 items-center gap-1.5 self-stretch text-left"
        onClick={() => setOpen((current) => !current)}
      >
        {open ? (
          <ChevronDown className="text-muted-foreground size-3.5 flex-none" />
        ) : (
          <ChevronRight className="text-muted-foreground size-3.5 flex-none" />
        )}
        <span className="text-sm font-semibold">{title}</span>
        {aside ? <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">{aside}</span> : null}
      </button>
      {open ? children : null}
    </section>
  )
}

/**
 * The agent's plain-language account of the run. It is one model call with the agent's own model,
 * so it says whose words they are and offers to ask again rather than pretending to be the record.
 */
function RunExplanation({
  agentName,
  pending,
  explanation,
  model,
  error,
  onRetry,
}: {
  agentName?: string
  pending: boolean
  explanation?: string
  model?: string
  error?: unknown
  onRetry: () => void
}) {
  if (error && !pending) {
    const notice = describeAgentError(error, {failed: 'Couldn’t explain this run'})
    return (
      <Notice tone={notice.tone} title={notice.title} onRetry={onRetry} retryPending={pending}>
        {notice.detail}
      </Notice>
    )
  }
  return (
    <section
      aria-label="Explanation"
      aria-busy={pending}
      className="border-border bg-card flex flex-col gap-2 rounded-lg border p-3 text-sm"
    >
      <div className="text-muted-foreground flex items-center gap-1.5 text-xs">
        <Sparkles className="size-3.5 flex-none" />
        <span className="min-w-0 flex-1 truncate">
          {pending
            ? `Asking ${agentName ?? 'the agent'} to read the code and what it did…`
            : `Explained by ${agentName ?? 'the agent'}${model ? ` · ${model}` : ''}`}
        </span>
      </div>
      {pending && !explanation ? (
        <div className="flex flex-col gap-1.5" aria-hidden>
          <span className="bg-muted h-3 w-3/4 animate-pulse rounded motion-reduce:animate-none" />
          <span className="bg-muted h-3 w-2/3 animate-pulse rounded motion-reduce:animate-none" />
          <span className="bg-muted h-3 w-1/2 animate-pulse rounded motion-reduce:animate-none" />
        </div>
      ) : null}
      {explanation ? (
        <div className={pending ? 'opacity-50' : undefined}>
          <Markdown>{explanation}</Markdown>
        </div>
      ) : null}
    </section>
  )
}

/** One line of facts about the trace: how many calls of how many kinds, failures, sleeping. */
function traceFacts(trace: RunTrace): string {
  const failed = trace.calls.filter((call) => call.status === 'failed').length
  return [
    `${trace.calls.length} call${trace.calls.length === 1 ? '' : 's'}`,
    trace.groups.length > 1 ? `from ${trace.groups.length} places in the code` : null,
    failed ? `${failed} failed` : null,
    trace.steps.length ? `${trace.steps.length} step${trace.steps.length === 1 ? '' : 's'}` : null,
    trace.sleeps.length ? `slept ${trace.sleeps.length}× for ${formatStepDuration(trace.sleptMs)}` : null,
  ]
    .filter(Boolean)
    .join(' · ')
}

/**
 * A script run: what it produced, how it got there, and the code that did it. Picking a kind of
 * call anywhere — a timeline lane, a row, a count in the code's margin — picks it everywhere.
 */
function ScriptRunBody({
  run,
  trace,
  childRuns,
  input,
  output,
  serverUrl,
  renderToolPart,
  errorToolPart,
  onCancelRun,
}: {
  run: RunInfo
  trace: RunTrace
  childRuns: RunInfo[]
  input?: unknown
  output?: unknown
  serverUrl: string
  renderToolPart: (part: ChatToolPart) => React.ReactNode
  /** The journaled call the run's error points at, for the error's inspector. */
  errorToolPart?: ChatToolPart
  onCancelRun: (runId: string) => void
}) {
  const colorOf = useGroupColors(trace.groups)
  const [selectedKey, setSelectedKey] = useState<string | undefined>()
  const select = (key: string) => setSelectedKey((current) => (current === key ? undefined : key))
  const openRunFor = useOpenAgentRun()
  const terminal = isTerminalRun(run.status)
  const directChildren = childRuns.filter((child) => child.parentRunId === run.id)
  return (
    <>
      <RunSection
        title="Result"
        aside={
          !terminal
            ? 'still running'
            : run.status === 'succeeded'
              ? output === undefined
                ? 'returned nothing'
                : undefined
              : run.status === 'canceled'
                ? 'canceled before it returned'
                : 'failed before it returned'
        }
      >
        {run.error ? (
          <div className="border-destructive/30 bg-destructive/5 flex min-w-0 flex-col gap-1 rounded-md border p-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="text-destructive bg-destructive/10 flex-none rounded-full px-1.5 py-0.5 font-mono text-[10px]">
                {run.error.code}
              </span>
              {run.error.tool ? (
                <span className="text-muted-foreground min-w-0 truncate text-[11px]">in a {run.error.tool} call</span>
              ) : null}
            </div>
            <div className="flex min-w-0 text-xs">
              <RunErrorChip run={run} error={run.error} errorToolPart={errorToolPart} renderToolPart={renderToolPart} />
            </div>
          </div>
        ) : null}
        {output !== undefined ? <RunValueView value={output} /> : null}
        {input !== undefined ? (
          <RunSection title="Given" defaultOpen={false}>
            <RunValueView value={input} />
          </RunSection>
        ) : null}
      </RunSection>

      <RunSection title="How it ran" aside={traceFacts(trace)}>
        <div className="border-border bg-card flex min-w-0 flex-col gap-3 rounded-lg border p-3">
          <RunTimeline trace={trace} run={run} colorOf={colorOf} selectedKey={selectedKey} onSelect={select} />
          <RunTraceList
            trace={trace}
            run={run}
            childRuns={directChildren}
            plan={run.plan}
            colorOf={colorOf}
            selectedKey={selectedKey}
            onSelect={select}
            renderToolPart={renderToolPart}
            renderChildRun={(child) => (
              <RunChildRow
                run={child}
                ownerTerminal={terminal}
                onCancel={() => onCancelRun(child.id)}
                onOpen={() =>
                  openRunFor({runId: child.id, sessionId: child.sessionId, agentId: child.agentId, serverUrl})
                }
              />
            )}
          />
        </div>
      </RunSection>

      {run.sourceText ? (
        <RunSection title="Code">
          <RunCodeView
            source={run.sourceText}
            groups={trace.groups}
            colorOf={colorOf}
            selectedKey={selectedKey}
            onSelect={select}
          />
        </RunSection>
      ) : null}
    </>
  )
}

function RunLoadNotice({error, onRetry, retryPending}: {error: unknown; onRetry: () => void; retryPending: boolean}) {
  const notice = describeAgentError(error, {failed: 'Couldn’t load this run'})
  return (
    <Notice tone={notice.tone} title={notice.title} onRetry={onRetry} retryPending={retryPending}>
      {notice.detail}
    </Notice>
  )
}

/**
 * One run as a mounted agent's `:run/<id>` view, read with the signed-in account. The agent
 * document supplies the server and the agent; the run itself is loaded from there.
 */
export function AgentRunView({
  runId,
  routeServerUrl,
  routeAgentId,
}: {
  runId: string
  routeServerUrl?: string
  routeAgentId?: string
}) {
  const selectedAccountId = useSelectedAccountId()
  if (!selectedAccountId) return <AgentsNoAccountPage />
  return (
    <AgentRunPage
      runId={runId}
      routeServerUrl={routeServerUrl}
      routeAgentId={routeAgentId}
      selectedAccountId={selectedAccountId}
      embedded
    />
  )
}

export default function AgentRunRoutePage() {
  const route = useNavRoute()
  const selectedAccountId = useSelectedAccountId()
  if (route.key !== 'agent-run') return null
  // App environments reject unauthenticated requests; without an account there is nothing to load.
  if (!selectedAccountId) return <AgentsNoAccountPage />
  return (
    <AgentRunPage
      runId={route.runId}
      routeServerUrl={route.serverUrl}
      routeAgentId={route.agentId}
      selectedAccountId={selectedAccountId}
    />
  )
}
