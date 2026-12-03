import {Button} from '../button'
import {SizableText} from '../text'
import {retryAdoptingAgents, useAdoptFailures} from './adopt-agents'
import {describeAgentServer, useLocalAgentServerUrl} from './models'

/**
 * Says so when the app could not move one of the account's agents into its space (see
 * adopt-agents.ts): such an agent is listed nowhere until it has a document, so its owner has to
 * be told it still exists and why it is missing. Renders nothing otherwise, which is almost always.
 */
export function AdoptFailuresNotice() {
  const failures = useAdoptFailures()
  const localServerUrl = useLocalAgentServerUrl()
  if (failures.length === 0) return null
  return (
    <section
      aria-label="Agents waiting for a page"
      className="border-border bg-muted/40 flex flex-none flex-col gap-2 border-b px-3 py-2"
    >
      <SizableText size="sm" weight="bold">
        {failures.length === 1
          ? 'One agent is waiting for a page in your space'
          : `${failures.length} agents are waiting for a page in your space`}
      </SizableText>
      <ul className="flex flex-col gap-1">
        {failures.map((failure) => (
          <li key={`${failure.serverUrl} ${failure.agentId}`} className="flex min-w-0 flex-col">
            <SizableText size="sm" className="truncate">
              {failure.name} · {describeAgentServer(failure.serverUrl, localServerUrl.data)}
            </SizableText>
            <SizableText size="xs" color="muted">
              {failure.message}
            </SizableText>
          </li>
        ))}
      </ul>
      <SizableText size="xs" color="muted">
        Seed tries again every few minutes.
      </SizableText>
      <Button variant="link" size="sm" className="h-auto justify-start p-0" onClick={retryAdoptingAgents}>
        Try again now
      </Button>
    </section>
  )
}
