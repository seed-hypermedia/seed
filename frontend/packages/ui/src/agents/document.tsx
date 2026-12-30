import {useAcceptAgentInvite, useAgentDetail, useAgentInvites} from './models'
import {toast} from '../toast'
import {AgentServerError} from './client'
import {Spinner} from '../spinner'
import {Button} from '../button'
import {SizableText} from '../text'
import type {AgentDocumentViewProps} from '../agent-document-view'
import {isMountableAgentServerUrl} from '@seed-hypermedia/apps-protocol'
import {AgentDetailPage} from './detail'
import {AgentSessionPage} from './session'
import {AgentRunView} from './run'
import {AgentsNoAccountPage} from './no-account'
import {getAgentsPlatform} from './platform'
import {useEffect} from 'react'

/** How often an out-of-reach agent is asked for again, so a grant or an accepted invite shows up on its own. */
const OUT_OF_REACH_POLL_MS = 10_000

/** Renders agent controls using the document's server attribute and canonical identity. */
export default function MountedAgentDocument({document, route, children, homeNotice}: AgentDocumentViewProps) {
  const accountUid = getAgentsPlatform().useAccountUid()
  const serverUrl = document.metadata.agentServerUrl
  const validServer =
    (document.metadata.type === undefined || document.metadata.type === 'hm://hyper.media/agent') &&
    !!serverUrl &&
    isMountableAgentServerUrl(serverUrl)
  const agent = useAgentDetail(validServer ? serverUrl : undefined, accountUid, route.id.id)
  const hasAgent = !!accountUid && validServer && !agent.isError && agent.data?.agent.id === route.id.id
  // An invited account cannot see the agent until it accepts, so the invite is offered here, on
  // the page the owner would link to, rather than on a screen of its own.
  const notFound = agent.error instanceof AgentServerError && agent.error.status === 404
  const invites = useAgentInvites(validServer && notFound ? serverUrl : undefined, accountUid)
  const invite = invites.data?.find((candidate) => candidate.agentId === route.id.id)
  const acceptInvite = useAcceptAgentInvite(validServer ? serverUrl : undefined, accountUid)
  // Nothing on this page changes the server's answer except someone else's grant or an invite, so
  // keep asking while the agent is out of reach instead of offering a Retry button.
  // The Home notice sits on a page whose tab bar already asks again: one timer per page is enough.
  const polling = !homeNotice && !!accountUid && validServer && !agent.isInitialLoading && !hasAgent
  const refetchAgent = agent.refetch
  const refetchInvites = invites.refetch
  useEffect(() => {
    if (!polling) return
    const timer = setInterval(() => {
      void refetchAgent()
      void refetchInvites()
    }, OUT_OF_REACH_POLL_MS)
    return () => clearInterval(timer)
  }, [polling, refetchAgent, refetchInvites])
  if (children) return children(hasAgent)
  // The server answers 404 both for an agent that is not shared with this account and for one it
  // does not host: deleted, or never created there because the document's address was written by
  // hand. The document says an agent lives here, so name every cause.
  const serverHost = (() => {
    try {
      return new URL(serverUrl || '').host
    } catch {
      return serverUrl
    }
  })()
  const invalidServer = (
    <p role="alert" className="p-5">
      This document has no valid app environment address.
    </p>
  )
  const outOfReach = (forEditor: boolean) => (
    <section
      role="alert"
      className="border-border bg-card flex w-full max-w-md flex-col items-center gap-3 rounded-lg border p-6 text-center"
    >
      {agent.error && !notFound ? (
        <SizableText>Could not verify this agent. Check your access and server connection.</SizableText>
      ) : invite ? (
        <>
          <SizableText size="lg" weight="bold">
            You are invited to this agent
          </SizableText>
          <SizableText color="muted" className="break-words">
            The owner of this agent invited you as a {invite.role}.
          </SizableText>
          <Button
            variant="default"
            size="lg"
            className="mt-2"
            disabled={acceptInvite.isLoading}
            onClick={() =>
              acceptInvite.mutate(route.id.id, {
                onSuccess: () => void agent.refetch(),
                onError: (error) => toast.error(error instanceof Error ? error.message : 'Could not accept the invite'),
              })
            }
          >
            Accept invite
          </Button>
        </>
      ) : notFound ? (
        <>
          <SizableText size="lg" weight="bold">
            {/* Someone who can edit the document may be its owner, so "not shared" would be wrong. */}
            {forEditor ? `No agent for this document at ${serverHost}` : 'This agent is not shared with your account'}
          </SizableText>
          <SizableText color="muted" className="break-words">
            The app environment at {serverHost} has no agent for this document that your signed-in account can see. Ask
            the agent's owner to share it with you from its People tab, or sign in as the owner. If the agent was
            deleted, or this document's server address was changed after the agent was created, the server does not know
            this document: an agent cannot be moved by changing the address.
          </SizableText>
          <SizableText size="xs" color="muted">
            This page checks again every few seconds.
          </SizableText>
        </>
      ) : (
        <SizableText>No agent is registered at this document.</SizableText>
      )}
    </section>
  )
  if (homeNotice) {
    // A reader came for the document; only an invite concerns them. Before the server answers
    // there is nothing to say, and a signed-out visitor is never told about access.
    if (!accountUid || hasAgent || (validServer && agent.isInitialLoading)) return null
    if (!invite && !homeNotice.canEdit) return null
    return (
      <div className="flex justify-center px-4 py-4">
        {validServer ? outOfReach(homeNotice.canEdit) : invalidServer}
      </div>
    )
  }
  if (!validServer) return invalidServer
  if (!accountUid) return <AgentsNoAccountPage />
  if (agent.isInitialLoading)
    return (
      <div className="flex justify-center p-8">
        <Spinner />
      </div>
    )
  if (!hasAgent) return <div className="flex flex-1 items-start justify-center p-6">{outOfReach(false)}</div>
  return (
    // The page gives this column its height (see fixedHeightMain in resource-page-common).
    <div className="flex min-h-0 flex-1 flex-col">
      {route.agentView === 'session' && route.agentSessionId ? (
        <AgentSessionPage
          embedded
          sessionId={route.agentSessionId}
          routeAgentId={route.id.id}
          routeServerUrl={serverUrl}
        />
      ) : route.agentView === 'run' && route.agentRunId ? (
        <AgentRunView runId={route.agentRunId} routeAgentId={route.id.id} routeServerUrl={serverUrl} />
      ) : (
        <AgentDetailPage
          embedded
          agentId={route.id.id}
          documentName={document.metadata.name}
          routeServerUrl={serverUrl}
          tab={
            route.agentView === 'access'
              ? 'collaborators'
              : route.agentView === 'session' || route.agentView === 'run'
                ? 'sessions'
                : route.agentView === 'tools'
                  ? 'permissions'
                  : route.agentView ?? 'sessions'
          }
          triggerId={route.agentTriggerId}
          memoryPath={route.agentMemoryPath}
        />
      )}
    </div>
  )
}
