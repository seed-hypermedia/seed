import {registerWebAgentsPlatform} from '@/web-agents-platform'
import {useSelectedAccountId} from '@shm/ui/agents/account'
import {AgentActivityLiveUpdates, useSiteAgentReadBaseline} from '@shm/ui/agents/activity'
import {useAdoptLegacyAgents} from '@shm/ui/agents/adopt-agents'
import {useMountedSiteAgents} from '@shm/ui/agents/models'
import {useEffect, useMemo} from 'react'

registerWebAgentsPlatform()

/** What the site header needs to know about the signed-in account's agents here. */
export type WebAssistantAgents = {
  /** Whether the account can see at least one agent mounted in the site on screen. */
  usable: boolean
}

/**
 * Watches the agents of this site on behalf of the signed-in account, for the site header.
 *
 * What comes out of it is whether the account can use any of the site's mounted agents: each
 * mount is fetched by id, which the server answers for the owner, an accepted collaborator, or
 * any signed account once the agent is public, so a mount document alone proves nothing and a
 * reader the agents are not shared with gets no entry point. That is reported up to the assistant
 * host, which hands it to the header through the toggle context.
 *
 * It also moves the account's agents from before agents were documents into the account's own
 * space (see `useAdoptLegacyAgents`): on the deployment's server and on the servers the mounts
 * name, since a site is the only place a web reader's old agents can be found. And it keeps one
 * account socket per server the mounted agents live on, so the agent
 * lists stay current while the panel is closed.
 */
export default function WebAssistantActivity({onAgentsChange}: {onAgentsChange: (agents: WebAssistantAgents) => void}) {
  const accountUid = useSelectedAccountId()
  const site = useMountedSiteAgents(accountUid)
  useAdoptLegacyAgents(accountUid)
  const serverUrls = useMemo(() => Array.from(new Set(site.agents.map((entry) => entry.serverUrl))), [site.agents])
  const usable = site.agents.length > 0
  useEffect(() => {
    onAgentsChange({usable})
  }, [usable, onAgentsChange])
  // First run on this device: what already happened counts as read.
  useSiteAgentReadBaseline(accountUid)
  return <AgentActivityLiveUpdates serverUrls={serverUrls} accountUid={accountUid} />
}
