import type {AgentInfo} from './client'
import type {AssistantSessionRef} from './assistant-session-ref'
import type {AgentSessionListEntry} from './models'

/**
 * Selection model for the assistant sidebar.
 *
 * The sidebar mirrors the Agents page: the dropdown at the top filters the chat list to one agent
 * or to all of them, the list shows those chats with a composer below it, and opening a chat
 * replaces the list until the back button returns to it. This module decides, from raw inputs,
 * which filter and which open chat are in effect; it is deliberately free of React and fetching so
 * the rules are directly testable.
 */

/** Identity of an agent across servers: ids are only unique per server. */
export type AssistantAgentKey = {serverUrl: string; agentId: string}

/** One selectable agent in the dropdown. */
export type AssistantAgentOption = {serverUrl: string; agent: AgentInfo}

export type AssistantSelectionInput = {
  /** Every agent on every configured server, in dropdown order (see {@link orderAssistantAgents}). */
  agents: AssistantAgentOption[]
  /** Every chat across servers, newest first. */
  sessions: AgentSessionListEntry[]
  /** Agent the list is filtered to; null lists every agent's chats. */
  chosenAgent: AssistantAgentKey | null
  /** Chat restored from window state or opened from the list. */
  storedSession: AssistantSessionRef | null
  /** The stored chat's agent as reported by its own fetch, for before the lists include it. */
  storedSessionAgentId?: string
  /**
   * True once the stored chat's own fetch was answered with a refusal (deleted, or no longer
   * readable): the chat is closed. A fetch that never reached the server leaves this false and the
   * chat open, since the server may just be down.
   */
  storedSessionUnavailable?: boolean
  /**
   * False while any agent list is still loading. A remembered agent choice that has not shown up
   * yet is then pending rather than gone. Defaults to true.
   */
  agentsSettled?: boolean
  /**
   * True where the dropdown lists only the agents of the site in view (web) and the stored chat was
   * restored from an earlier page rather than opened just now. A chat whose agent is not listed
   * then belongs to some other site: once the lists have settled and the chat's agent is known, it
   * is closed instead of resumed, so the panel never opens onto a conversation unrelated to the
   * page. Desktop lists the account's own agents everywhere and keeps its window's chat regardless.
   */
  listedAgentsOnly?: boolean
}

export type AssistantSelection = {
  /** Agent the list is filtered to, or null for all agents. */
  filterAgent: AssistantAgentOption | null
  /** True while a remembered agent choice has not appeared in lists that are still loading. */
  filterPending: boolean
  /** Open chat, or null while the list is showing. */
  session: AssistantSessionRef | null
  /** The open chat's agent, once a list or the chat's own fetch names it. */
  sessionAgent: AssistantAgentOption | null
}

/**
 * What makes two listed agents the same agent.
 *
 * An agent that lives in a space is its document: the `hm://` id names it wherever it was found,
 * and the server is something the document says about it. One server answers at several URLs (a
 * hosted one has its gateway path and its own host name), so the same agent arrives once from its
 * mount document and once from each remembered URL of its server. Only an agent without a document
 * is named by its server, since its id means nothing anywhere else.
 */
export function assistantAgentIdentity(serverUrl: string, agentId: string): string {
  return agentSpaceUid(agentId) ? agentId : `${serverUrl}:${agentId}`
}

/**
 * What makes two listed sessions the same session. A session id is unique per server only, so the
 * server is part of it, except under an agent that lives in a space: there the agent's document id
 * stands for the server, whichever URL the session was listed through.
 */
export function assistantSessionIdentity(serverUrl: string, session: {id: string; agentId: string}): string {
  return agentSpaceUid(session.agentId) ? `${session.agentId}:${session.id}` : `${serverUrl}:${session.id}`
}

/**
 * Orders the agents in the dropdown (and the composer's agent picker under "All agents").
 *
 * The space in view leads, so a reader on a space finds the agents that space put first at the
 * top, and the composer falls back to them. The user's own agents follow in server order, with
 * the app's local server first. An agent reachable more than one way appears once, in the leading
 * position (see {@link assistantAgentIdentity}).
 */
export function orderAssistantAgents(
  spaceAgents: AssistantAgentOption[],
  ownAgents: AssistantAgentOption[],
): AssistantAgentOption[] {
  const options: AssistantAgentOption[] = []
  const seen = new Set<string>()
  for (const option of [...spaceAgents, ...ownAgents]) {
    const key = assistantAgentIdentity(option.serverUrl, option.agent.id)
    if (seen.has(key)) continue
    seen.add(key)
    options.push(option)
  }
  return options
}

/**
 * The agents of the account's own lists that the panel shows. An agent the reader owns that has no
 * document is left out: the app is moving it into the reader's space, where it is listed once it
 * arrives. An agent without a document that someone else owns stays, since only its owner can
 * give it one.
 */
export function listedOwnAgents(agents: AssistantAgentOption[]): AssistantAgentOption[] {
  return agents.filter((option) => agentSpaceUid(option.agent.id) || isSharedWithReader(option.agent))
}

/** A missing role comes from a server that predates roles, where the reader was the owner. */
function isSharedWithReader(agent: AgentInfo): boolean {
  return !!agent.accessRole && agent.accessRole !== 'owner'
}

/**
 * One section of the agent picker: a space's agents, or agents in no space that someone else owns
 * and shares with the reader.
 */
export type AssistantAgentGroup = {
  /** The space's account uid, or null for the shared section. */
  spaceUid: string | null
  kind: 'space' | 'shared'
  options: AssistantAgentOption[]
}

/**
 * Groups agents by the space they live in (the account of their document id), in the order the
 * spaces first appear. Agents in no space that their owners share with the reader close the list.
 * The server an agent runs on is not a grouping: it is where the agent lives that people know.
 */
export function groupAssistantAgentsBySpace(agents: AssistantAgentOption[]): AssistantAgentGroup[] {
  const bySpace = new Map<string, AssistantAgentOption[]>()
  const shared: AssistantAgentOption[] = []
  for (const option of agents) {
    const spaceUid = agentSpaceUid(option.agent.id)
    if (!spaceUid) {
      if (isSharedWithReader(option.agent)) shared.push(option)
      continue
    }
    const list = bySpace.get(spaceUid)
    if (list) list.push(option)
    else bySpace.set(spaceUid, [option])
  }
  const groups: AssistantAgentGroup[] = Array.from(bySpace, ([spaceUid, options]) => ({
    spaceUid,
    kind: 'space' as const,
    options,
  }))
  if (shared.length) groups.push({spaceUid: null, kind: 'shared', options: shared})
  return groups
}

/** The account uid of the space an agent's document lives in, or null for an agent without one. */
export function agentSpaceUid(agentId: string): string | null {
  const match = /^hm:\/\/([^/?#]+)/.exec(agentId)
  return match?.[1] ?? null
}

/**
 * The listed agent a remembered choice points at. A choice remembered under another URL of the
 * same server still finds an agent that lives in a space, which is listed once under one of them.
 */
function findAgent(agents: AssistantAgentOption[], key: {serverUrl: string; agentId: string}) {
  const identity = assistantAgentIdentity(key.serverUrl, key.agentId)
  return (
    agents.find((option) => option.serverUrl === key.serverUrl && option.agent.id === key.agentId) ??
    agents.find((option) => assistantAgentIdentity(option.serverUrl, option.agent.id) === identity) ??
    null
  )
}

/**
 * Resolves the filter and the open chat.
 *
 * The filter is the agent the user chose, or all agents when they chose none (or chose one that
 * no longer exists once the lists have settled). The open chat is the stored one until its server
 * refuses it, or — with `listedAgentsOnly` — until the settled lists show its agent is not one of
 * this site's: a chat is never opened from the list on the user's behalf, and never closed just
 * because lists are still loading or the filter points elsewhere — the list is one back-press away.
 */
export function resolveAssistantSelection(input: AssistantSelectionInput): AssistantSelection {
  const agentsSettled = input.agentsSettled ?? true
  const filterAgent = input.chosenAgent ? findAgent(input.agents, input.chosenAgent) : null
  const filterPending = !!input.chosenAgent && !filterAgent && !agentsSettled
  const stored = input.storedSession
  if (!stored || input.storedSessionUnavailable) return {filterAgent, filterPending, session: null, sessionAgent: null}
  const entry = findAssistantSession(input.sessions, stored)
  const agentId = entry?.session.agentId ?? input.storedSessionAgentId
  const sessionAgent = agentId ? findAgent(input.agents, {serverUrl: stored.serverUrl, agentId}) : null
  if (input.listedAgentsOnly && agentsSettled && agentId && !sessionAgent) {
    return {filterAgent, filterPending, session: null, sessionAgent: null}
  }
  return {filterAgent, filterPending, session: stored, sessionAgent}
}

/**
 * The panel's chat list: the account's own chats plus the chats of the space's agents, newest
 * first, each chat once (see {@link assistantSessionIdentity}). The first copy of a chat is kept,
 * so the account's own listing wins over the space's. Returns `own` itself when nothing is added
 * or dropped, so an unchanged list keeps its identity.
 */
export function mergeAssistantSessions<Entry extends {serverUrl: string; session: AssistantSessionEntry}>(
  own: Entry[],
  space: Entry[],
): Entry[] {
  const seen = new Set<string>()
  const merged: Entry[] = []
  for (const entry of [...own, ...space]) {
    const identity = assistantSessionIdentity(entry.serverUrl, entry.session)
    if (seen.has(identity)) continue
    seen.add(identity)
    merged.push(entry)
  }
  if (merged.length === own.length && merged.every((entry, index) => entry === own[index])) return own
  return merged.sort((a, b) => b.session.updatedAt - a.session.updatedAt)
}

type AssistantSessionEntry = {id: string; agentId: string; updatedAt: number}

/**
 * The listed entry of a chat known by server and id. A chat of an agent that lives in a space is
 * listed once, possibly under another URL of the same server than the one the reference
 * remembers, so such an entry is also found by its id alone.
 */
export function findAssistantSession<Entry extends {serverUrl: string; session: AssistantSessionEntry}>(
  sessions: Entry[],
  ref: {serverUrl: string; sessionId: string},
): Entry | undefined {
  return (
    sessions.find((entry) => entry.serverUrl === ref.serverUrl && entry.session.id === ref.sessionId) ??
    sessions.find((entry) => entry.session.id === ref.sessionId && !!agentSpaceUid(entry.session.agentId))
  )
}
