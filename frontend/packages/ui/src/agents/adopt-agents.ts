import type {HMBlockNode} from '@seed-hypermedia/client/hm-types'
import {hmId, useUniversalClient} from '@shm/shared'
import {invalidateQueries} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import {useEffect, useMemo, useSyncExternalStore} from 'react'
import {siteAgentMountsQueryKey, useSiteAgentMounts} from '../site-agents'
import {AgentServerError, sendAgentAction, type AgentInfo} from './client'
import {agentsWithoutDocument} from './legacy-agents'
import {useAgentLists, useAgentServerUrls, useSiteUidInView} from './models'
import {findFreeAgentMountPath, prepareAgentMount} from './mount'

/**
 * The app proposes a signed page for each older agent it owns. Only the app environment
 * publishes it: AdoptAgent chooses the winning proposal and keeps it across retries.
 * Never fall back to client publication when the app environment cannot adopt an agent.
 */

type Client = ReturnType<typeof useUniversalClient>

/** One agent without a document, and the server it is on. */
export type LegacyAgent = {serverUrl: string; agent: AgentInfo}

/** An agent the app could not move into the account's space yet, and why. */
export type AdoptFailure = {serverUrl: string; agentId: string; name: string; message: string}

/** How long to leave an agent alone after a failed attempt. */
export const ADOPT_RETRY_MS = 5 * 60_000

const keyOf = (serverUrl: string, agentId: string) => `${serverUrl} ${agentId}`

const lastAttemptAt = new Map<string, number>()
const failures = new Map<string, AdoptFailure>()
let failureList: AdoptFailure[] = []
const listeners = new Set<() => void>()
let running: Promise<void> = Promise.resolve()

function setFailure(key: string, failure: AdoptFailure | null) {
  if (failure) failures.set(key, failure)
  else if (!failures.delete(key)) return
  failureList = Array.from(failures.values())
  listeners.forEach((listener) => listener())
}

/** Proposes a page and returns the document the server actually chose. */
export async function adoptAgentIntoOwnSpace({
  client,
  accountUid,
  serverUrl,
  agent,
}: {
  client: Client
  accountUid: string
  serverUrl: string
  agent: AgentInfo
}): Promise<string> {
  const name = agent.definition.name?.trim() || 'Agent'
  const to = await findFreeAgentMountPath(client, hmId(accountUid), name)
  const {id, blobs} = await prepareAgentMount({
    client,
    accountUid,
    serverUrl,
    to,
    name,
    // The agent's block instructions become its document body. Plain text stays in the definition.
    content: Array.isArray(agent.definition.systemPrompt)
      ? (agent.definition.systemPrompt as unknown as HMBlockNode[])
      : undefined,
  })
  const response = await sendAgentAction({
    serverUrl,
    accountUid,
    action: {_: 'AdoptAgent', agentId: agent.id, documentId: id, blobs},
  })
  if (response._ !== 'GetAgentResponse' || !response.agent.id.startsWith(`hm://${accountUid}/`)) {
    throw new Error('The app environment did not return an adopted agent page')
  }
  invalidateQueries([queryKeys.ENTITY, response.agent.id])
  invalidateQueries([queryKeys.DOC_LIST_DIRECTORY, accountUid])
  return response.agent.id
}

/**
 * Moves each of the given agents, one at a time. Only one pass runs at a time in a window, and
 * across the windows of the app where the browser offers locks. Each agent is asked for again
 * first: another window or device may have moved it already.
 */
export function adoptLegacyAgents(input: {
  client: Client
  accountUid: string
  agents: LegacyAgent[]
  now?: () => number
}): Promise<void> {
  const pass = async () => {
    const now = input.now ?? Date.now
    let adopted = false
    for (const {serverUrl, agent} of input.agents) {
      const key = keyOf(serverUrl, agent.id)
      const attemptedAt = lastAttemptAt.get(key)
      if (attemptedAt !== undefined && now() - attemptedAt < ADOPT_RETRY_MS) continue
      lastAttemptAt.set(key, now())
      const name = agent.definition.name?.trim() || 'Agent'
      let adopting = false
      try {
        const current = await sendAgentAction({
          serverUrl,
          accountUid: input.accountUid,
          action: {_: 'GetAgent', agentId: agent.id},
        })
        // The server answers an old id with the agent as it is now: one that has a document
        // already was moved elsewhere, and there is nothing left to do.
        if (current._ !== 'GetAgentResponse') throw new Error('The app environment did not return the agent')
        if (agentsWithoutDocument([{serverUrl, agent: current.agent}]).length === 0) {
          setFailure(key, null)
          adopted = true
          continue
        }
        adopting = true
        await adoptAgentIntoOwnSpace({...input, serverUrl, agent: current.agent})
        setFailure(key, null)
        adopted = true
      } catch (error) {
        // Gone from the server: nothing to move, and nothing to report.
        if (!adopting && error instanceof AgentServerError && error.status === 404) {
          setFailure(key, null)
          adopted = true
          continue
        }
        setFailure(key, {
          serverUrl,
          agentId: agent.id,
          name,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
    if (adopted) {
      invalidateQueries(['agents'])
      invalidateQueries(siteAgentMountsQueryKey(input.accountUid))
    }
  }
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  const run = () => (locks ? locks.request('seed-adopt-legacy-agents', pass) : pass())
  running = running.then(run, run)
  return running
}

/** Lets a failed agent be tried again now (the Retry button). */
export function retryAdoptingAgents(): void {
  lastAttemptAt.clear()
  invalidateQueries(['agents', 'list'])
}

/** Agents the app could not move into the account's space yet. Empty almost always. */
export function useAdoptFailures(): AdoptFailure[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => failureList,
    () => failureList,
  )
}

/**
 * Moves the account's agents that have no document into its own space, in the background, for as
 * long as the caller is mounted. Mounted once per window where the agents entry point lives. It
 * looks on the servers the app talks to anyway (the local one and the remembered ones) and on the
 * servers the mount documents of the space on screen name: the one `ListAgents` a client makes
 * beyond the mounted agents, since nothing else can surface an agent from before.
 */
export function useAdoptLegacyAgents(accountUid: string | null | undefined): void {
  const client = useUniversalClient()
  const own = useAgentServerUrls()
  const mounts = useSiteAgentMounts(useSiteUidInView())
  const serverUrls = useMemo(() => {
    if (!own.data) return undefined
    return Array.from(new Set([...own.data, ...(mounts.data ?? []).map((mount) => mount.serverUrl)]))
  }, [own.data, mounts.data])
  const lists = useAgentLists(serverUrls, accountUid)
  const signature = lists.map((query) => query.dataUpdatedAt).join(',')
  const legacy = useMemo(
    () =>
      agentsWithoutDocument(
        (serverUrls ?? []).flatMap((serverUrl, index) =>
          (lists[index]?.data ?? []).map((agent) => ({serverUrl, agent})),
        ),
      ),
    // The queries array is new on every render; the lists changed only when one was fetched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [serverUrls, signature],
  )
  useEffect(() => {
    if (!accountUid || legacy.length === 0 || !client.getSigner) return
    void adoptLegacyAgents({client, accountUid, agents: legacy})
    // A failed agent is tried again once it has been left alone long enough.
    const timer = setTimeout(() => invalidateQueries(['agents', 'list']), ADOPT_RETRY_MS + 1_000)
    return () => clearTimeout(timer)
  }, [accountUid, legacy, client])
}

/** Test seam: forgets everything this module remembers within an app run. */
export function resetAdoptLegacyAgentsForTests(): void {
  lastAttemptAt.clear()
  failures.clear()
  failureList = []
  running = Promise.resolve()
}
