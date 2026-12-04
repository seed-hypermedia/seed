import {describe, expect, it} from 'vitest'
import type {AgentInfo} from '../agents/client'
import {
  agentSpaceUid,
  findAssistantSession,
  groupAssistantAgentsBySpace,
  listedOwnAgents,
  mergeAssistantSessions,
  orderAssistantAgents,
  resolveAssistantSelection,
} from '../agents/assistant-selection'

/**
 * The assistant panel's agent picker groups by the space an agent lives in, never by server: a
 * person knows their spaces, not which host runs which agent. An agent the reader owns that has no
 * document is not listed (the app is moving it into their space); ones other people own and share
 * close the list.
 */

const agent = (id: string, name: string, accessRole: AgentInfo['accessRole'] = 'owner'): AgentInfo =>
  ({id, definition: {name}, accessRole}) as AgentInfo
const HOSTED = 'https://agents.example.com'
const LOCAL = 'http://localhost:3050'

describe('groupAssistantAgentsBySpace', () => {
  it('reads the space from a document id and nothing from a legacy id', () => {
    expect(agentSpaceUid('hm://z6MkSpace/agents/scout')).toBe('z6MkSpace')
    expect(agentSpaceUid('hm://z6MkSpace')).toBe('z6MkSpace')
    expect(agentSpaceUid('legacy-id')).toBeNull()
  })

  it('groups by space in order of first appearance, across servers', () => {
    const groups = groupAssistantAgentsBySpace([
      {serverUrl: HOSTED, agent: agent('hm://z6MkTeam/scout', 'Scout')},
      {serverUrl: LOCAL, agent: agent('hm://z6MkMine/editor', 'Editor')},
      {serverUrl: LOCAL, agent: agent('hm://z6MkTeam/writer', 'Writer')},
    ])
    expect(groups.map((group) => group.spaceUid)).toEqual(['z6MkTeam', 'z6MkMine'])
    expect(groups[0]!.options.map((option) => option.agent.definition.name)).toEqual(['Scout', 'Writer'])
  })

  it('closes the list with agents in no space that someone else owns', () => {
    const groups = groupAssistantAgentsBySpace([
      {serverUrl: HOSTED, agent: agent('legacy-theirs', 'Theirs', 'writer')},
      {serverUrl: HOSTED, agent: agent('hm://z6MkTeam/scout', 'Scout')},
    ])
    expect(groups.map((group) => group.kind)).toEqual(['space', 'shared'])
    expect(groups[1]!.options.map((option) => option.agent.definition.name)).toEqual(['Theirs'])
  })

  it("does not list an agent of the reader's own that has no document", () => {
    const own = [
      {serverUrl: HOSTED, agent: agent('legacy-theirs', 'Theirs', 'writer')},
      {serverUrl: LOCAL, agent: agent('legacy-mine', 'Mine')},
      // A server from before roles: the reader was the owner.
      {serverUrl: HOSTED, agent: agent('legacy-old-server', 'Old', undefined)},
      {serverUrl: HOSTED, agent: agent('hm://z6MkTeam/scout', 'Scout')},
    ]
    expect(listedOwnAgents(own).map((option) => option.agent.definition.name)).toEqual(['Theirs', 'Scout'])
    expect(groupAssistantAgentsBySpace(own).flatMap((group) => group.options)).toHaveLength(2)
  })
})

/**
 * One server answers at several URLs: a hosted one has its gateway path and its own host name, and
 * the app can remember both while a space's mount document names either. An agent that lives in a
 * space is its document, so it is listed once however many of those URLs returned it.
 */
describe('one row per agent across the URLs of one server', () => {
  const GATEWAY = 'https://site.example/hm/api/apps'
  const HOST = 'https://apps.example.com'
  const ION = 'hm://z6MkTeam/ion'
  const session = (id: string, agentId: string, updatedAt: number) => ({id, agentId, updatedAt})

  it('lists a space agent once, under the URL its mount document names', () => {
    const agents = orderAssistantAgents(
      [{serverUrl: HOST, agent: agent(ION, 'Ion')}],
      [
        {serverUrl: HOST, agent: agent(ION, 'Ion')},
        {serverUrl: GATEWAY, agent: agent(ION, 'Ion')},
        {serverUrl: GATEWAY, agent: agent('hm://z6MkMine/editor', 'Editor')},
      ],
    )
    expect(agents.map((option) => [option.serverUrl, option.agent.id])).toEqual([
      [HOST, ION],
      [GATEWAY, 'hm://z6MkMine/editor'],
    ])
  })

  it('lists an agent of another space once when two remembered URLs both return it', () => {
    const agents = orderAssistantAgents(
      [],
      [
        {serverUrl: HOST, agent: agent(ION, 'Ion')},
        {serverUrl: GATEWAY, agent: agent(ION, 'Ion')},
      ],
    )
    expect(agents).toHaveLength(1)
    expect(agents[0]!.serverUrl).toBe(HOST)
  })

  it('still tells agents without a document apart by server', () => {
    const agents = orderAssistantAgents(
      [],
      [
        {serverUrl: HOSTED, agent: agent('legacy-1', 'One')},
        {serverUrl: LOCAL, agent: agent('legacy-1', 'Other')},
      ],
    )
    expect(agents).toHaveLength(2)
  })

  it('keeps a remembered agent choice that names another URL of the server', () => {
    const agents = [{serverUrl: HOST, agent: agent(ION, 'Ion')}]
    const selection = resolveAssistantSelection({
      agents,
      sessions: [],
      chosenAgent: {serverUrl: GATEWAY, agentId: ION},
      storedSession: null,
    })
    expect(selection.filterAgent).toBe(agents[0])
  })

  it('does not match a remembered choice of an agent without a document on another server', () => {
    const selection = resolveAssistantSelection({
      agents: [{serverUrl: HOSTED, agent: agent('legacy-1', 'One')}],
      sessions: [],
      chosenAgent: {serverUrl: LOCAL, agentId: 'legacy-1'},
      storedSession: null,
    })
    expect(selection.filterAgent).toBeNull()
  })

  it('lists a chat once when it arrives through several URLs, newest first', () => {
    const own = [
      {serverUrl: HOST, session: session('s1', ION, 30)},
      {serverUrl: GATEWAY, session: session('s1', ION, 30)},
      {serverUrl: GATEWAY, session: session('s2', 'hm://z6MkMine/editor', 20)},
    ]
    const space = [
      {serverUrl: HOST, session: session('s1', ION, 30)},
      {serverUrl: HOST, session: session('s3', ION, 40)},
    ]
    const merged = mergeAssistantSessions(own, space)
    expect(merged.map((entry) => entry.session.id)).toEqual(['s3', 's1', 's2'])
    expect(merged.find((entry) => entry.session.id === 's1')!.serverUrl).toBe(HOST)
  })

  it('keeps chats with the same id on two servers apart for agents without a document', () => {
    const merged = mergeAssistantSessions(
      [
        {serverUrl: HOSTED, session: session('s1', 'legacy-1', 2)},
        {serverUrl: LOCAL, session: session('s1', 'legacy-1', 1)},
      ],
      [],
    )
    expect(merged).toHaveLength(2)
  })

  it('returns the own list itself when the space adds nothing', () => {
    const own = [{serverUrl: HOST, session: session('s1', ION, 1)}]
    expect(mergeAssistantSessions(own, [{serverUrl: GATEWAY, session: session('s1', ION, 1)}])).toBe(own)
  })

  it('finds an open chat listed under another URL of its server', () => {
    const sessions = [{serverUrl: HOST, session: session('s1', ION, 1)}]
    expect(findAssistantSession(sessions, {serverUrl: GATEWAY, sessionId: 's1'})).toBe(sessions[0])
    const legacy = [{serverUrl: HOSTED, session: session('s1', 'legacy-1', 1)}]
    expect(findAssistantSession(legacy, {serverUrl: LOCAL, sessionId: 's1'})).toBeUndefined()
  })
})
