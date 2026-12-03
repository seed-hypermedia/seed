import {useSelectedAccountId} from './account'
import {formatStepDuration} from './agent-run-status'
import {formatTokenCount} from './agent-run-status'
import {type ChatToolPart} from './chat-parts'
import {describeAgentError} from './errors'
import {AgentBreadcrumb} from './header'
import {ToolCallLine} from './message-rendering'
import {getDefaultAgentServerUrl, useAgentDetail, useAgentServerUrl, useCancelRun, useRun} from './models'
import {useNavigate} from './navigation'
import {AgentsNoAccountPage} from './no-account'
import {RUN_STATUS_LABELS, RunActivityDrawer, RunSourceDrawer, runStatusClass} from './run-card'
import {ParkedRunActions} from './run-parked-actions'
import {
  descendantsOf,
  isTerminalRun,
  journalToolParts,
  RunErrorChip,
  runTitle,
  RunWorkHierarchy,
  useRunTreeView,
} from './run-work'
import {formattedDateMedium} from '@shm/shared/utils/date'
import {useNavRoute} from '@shm/shared/utils/navigation'
import {Button} from '@shm/ui/button'
import {Container, PanelContainer} from '@shm/ui/container'
import {Notice} from '@shm/ui/notice'
import {Spinner} from '@shm/ui/spinner'
import {SizableText} from '@shm/ui/text'
import {useEffect, useMemo, useState} from 'react'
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
 * still land somewhere useful. What is left is scripts and session-less firings. Deliberately
 * spare — one title line, one meta line, the work itself, and the code/activity drawers. A run is
 * a record, not a conversation: nothing here is editable, and the only actions are the ones the
 * run itself still offers (cancel, parked questions).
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

            {focus.error ? (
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
            <RunActivityDrawer journal={liveState.journal} />
          </>
        ) : null}
      </Container>
    </PanelContainer>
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
