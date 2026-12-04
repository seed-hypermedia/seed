import {markdownBlockNodesToHMBlockNodes, parseMarkdown} from '@seed-hypermedia/client'
import type {HMBlockNode} from '@seed-hypermedia/client/hm-types'
import {hmId, useUniversalAppContext, useUniversalClient} from '@shm/shared'
import {invalidateQueries} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import {useEffect, useMemo, useSyncExternalStore} from 'react'
import {siteAgentMountsQueryKey, useSiteAgentMounts} from '../site-agents'
import {AgentServerError, sendAgentAction, type AgentInfo} from './client'
import {agentsWithoutDocument} from './legacy-agents'
import {useAgentLists, useAgentServerUrls, useSiteUidInView} from './models'
import {findFreeAgentMountPath, prepareAgentMount, type PreparedAgentMount} from './mount'
import {getAgentsPlatform} from './platform'

/**
 * Agents are documents. An agent made before that rule lives on its server under an id of the
 * server's own, with no document, and nothing in the app lists or opens such an agent any more.
 * This module finishes the move for them: for each one the account owns, the app publishes a
 * document in the account's own space (the path comes from the agent's name) and tells the server
 * the agent lives there (`MountAgent`). The server keeps the agent's chats, memory and triggers.
 * Nobody is asked: the owner opens the app and finds the agent in their space.
 *
 * An agent that cannot be moved yet (it is working, or its server is down) is tried again later,
 * and the document published for it is remembered, so a retry never publishes a second one.
 */

type Client = ReturnType<typeof useUniversalClient>

/** One agent without a document, and the server it is on. */
export type LegacyAgent = {serverUrl: string; agent: AgentInfo}

/** An agent the app could not move into the account's space yet, and why. */
export type AdoptFailure = {serverUrl: string; agentId: string; name: string; message: string}

/** The setting that remembers the document published for each agent whose move has not finished. */
const PENDING_KEY = 'agent-adoptions-pending'
/** How long to leave an agent alone after a failed attempt. */
export const ADOPT_RETRY_MS = 5 * 60_000

const keyOf = (serverUrl: string, agentId: string) => `${serverUrl} ${agentId}`

/** Blobs signed in this app run, by document id: a retry in the same run sends the same ones. */
const preparedBlobs = new Map<string, PreparedAgentMount>()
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

async function readPending(): Promise<Record<string, string>> {
  const stored = await getAgentsPlatform().getSetting(PENDING_KEY)
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {}
  return Object.fromEntries(Object.entries(stored).filter(([, value]) => typeof value === 'string' && value)) as Record<
    string,
    string
  >
}

async function writePending(key: string, documentId: string | null): Promise<void> {
  const pending = await readPending()
  if (documentId) pending[key] = documentId
  else delete pending[key]
  await getAgentsPlatform().setSetting(PENDING_KEY, pending)
}

/**
 * Gives one agent a document in the account's own space and mounts it there. Returns the
 * document's id. Safe to call again after a failure at any step.
 */
export async function adoptAgentIntoOwnSpace({
  client,
  accountUid,
  serverUrl,
  agent,
  onPushPublished,
}: {
  client: Client
  accountUid: string
  serverUrl: string
  agent: AgentInfo
  onPushPublished?: (id: ReturnType<typeof hmId>) => void
}): Promise<string> {
  const key = keyOf(serverUrl, agent.id)
  const name = agent.definition.name?.trim() || 'Agent'
  let documentId: string | undefined = (await readPending())[key]
  let prepared = documentId ? preparedBlobs.get(documentId) : undefined
  if (documentId && !prepared) {
    // A document published in an earlier run. Its blobs are gone, so it is used only if it is
    // there to be read; one that never got published is forgotten and a new one is made.
    const existing = await client.request('Resource', hmId(accountUid, {path: pathOf(documentId, accountUid)}))
    const isMount = existing.type === 'document' && existing.document.metadata?.type === 'hm://hyper.media/agent'
    if (!isMount) documentId = undefined
  }
  if (!documentId) {
    const to = await findFreeAgentMountPath(client, hmId(accountUid), name)
    prepared = await prepareAgentMount({
      client,
      accountUid,
      serverUrl,
      to,
      name,
      // The agent's instructions become its document's body, which is its prompt from then on.
      content: storedPromptBlocks(agent.definition.systemPrompt),
    })
    documentId = prepared.id
    preparedBlobs.set(documentId, prepared)
    // Remembered before publishing: whatever happens next, the retry starts from this document.
    await writePending(key, documentId)
  }
  if (prepared) {
    await client.publish({blobs: prepared.blobs})
    const to = hmId(accountUid, {path: pathOf(documentId, accountUid)})
    invalidateQueries([queryKeys.ENTITY, to.id])
    invalidateQueries([queryKeys.DOC_LIST_DIRECTORY, to.uid])
    onPushPublished?.(to)
  }
  await sendAgentAction({
    serverUrl,
    accountUid,
    action: {_: 'MountAgent', agentId: agent.id, documentId, ...(prepared ? {blobs: prepared.blobs} : {})},
  })
  await writePending(key, null)
  preparedBlobs.delete(documentId)
  return documentId
}

/** The path segments of a document id in the account's own space. */
function pathOf(documentId: string, accountUid: string): string[] {
  const prefix = `hm://${accountUid}/`
  if (!documentId.startsWith(prefix)) throw new Error('The document remembered for this agent is in another space')
  return documentId.slice(prefix.length).split('/').filter(Boolean)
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
  onPushPublished?: (id: ReturnType<typeof hmId>) => void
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
      try {
        const current = await sendAgentAction({
          serverUrl,
          accountUid: input.accountUid,
          action: {_: 'GetAgent', agentId: agent.id},
        })
        // The server answers an old id with the agent as it is now: one that has a document
        // already was moved elsewhere, and there is nothing left to do.
        if (
          current._ !== 'GetAgentResponse' ||
          agentsWithoutDocument([{serverUrl, agent: current.agent}]).length === 0
        ) {
          await writePending(key, null)
          setFailure(key, null)
          adopted = true
          continue
        }
        await adoptAgentIntoOwnSpace({...input, serverUrl, agent: current.agent})
        setFailure(key, null)
        adopted = true
      } catch (error) {
        // Gone from the server: nothing to move, and nothing to report.
        if (error instanceof AgentServerError && error.status === 404) {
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
  const {onPushPublished} = useUniversalAppContext()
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
    void adoptLegacyAgents({client, accountUid, agents: legacy, onPushPublished})
    // A failed agent is tried again once it has been left alone long enough.
    const timer = setTimeout(() => invalidateQueries(['agents', 'list']), ADOPT_RETRY_MS + 1_000)
    return () => clearTimeout(timer)
  }, [accountUid, legacy, client, onPushPublished])
}

/** Test seam: forgets everything this module remembers within an app run. */
export function resetAdoptLegacyAgentsForTests(): void {
  preparedBlobs.clear()
  lastAttemptAt.clear()
  failures.clear()
  failureList = []
  running = Promise.resolve()
}

/** A stored prompt as document blocks: blocks as they are, plain text parsed as markdown. */
function storedPromptBlocks(prompt: AgentInfo['definition']['systemPrompt']): HMBlockNode[] | undefined {
  if (Array.isArray(prompt)) return prompt.length ? (prompt as unknown as HMBlockNode[]) : undefined
  if (!prompt?.trim()) return undefined
  return markdownBlockNodesToHMBlockNodes(
    parseMarkdown(prompt, {strictFrontmatter: false, strictResolvedRanges: false}).tree,
  )
}
