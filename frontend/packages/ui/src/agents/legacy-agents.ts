import {isMountableAgentServerUrl} from '@seed-hypermedia/apps-protocol'
import type {AgentInfo} from './client'

/**
 * Agents the account owns that still live under an id of their server, with no document: the ones
 * made before agents were documents. Only the owner can give one a document, and only on a server
 * a document can name. Kept import-light so the models can use it.
 */
export function agentsWithoutDocument<T extends {serverUrl: string; agent: AgentInfo}>(options: T[]): T[] {
  return options.filter(
    ({serverUrl, agent}) =>
      agent.accessRole === 'owner' && !agent.id.startsWith('hm://') && isMountableAgentServerUrl(serverUrl),
  )
}
