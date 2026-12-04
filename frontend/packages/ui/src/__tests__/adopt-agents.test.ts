import {beforeEach, describe, expect, it, vi} from 'vitest'

/**
 * Agents are documents. An agent from before that rule has none, and the app gives it one in its
 * owner's space without asking: it publishes the document and tells the server (`MountAgent`).
 * These cases cover the order of those steps and what a retry does after each way it can fail.
 */

const {FakeServerError} = vi.hoisted(() => {
  class FakeServerError extends Error {
    constructor(
      readonly status: number,
      message: string,
    ) {
      super(message)
    }
  }
  return {FakeServerError}
})

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  prepare: vi.fn(),
  findFree: vi.fn(),
  invalidate: vi.fn(),
}))

vi.mock('../agents/client', () => ({sendAgentAction: mocks.send, AgentServerError: FakeServerError}))
vi.mock('../agents/mount', () => ({prepareAgentMount: mocks.prepare, findFreeAgentMountPath: mocks.findFree}))
vi.mock('../agents/models', () => ({useAgentLists: vi.fn(), useAgentServerUrls: vi.fn(), useSiteUidInView: vi.fn()}))
vi.mock('../site-agents', () => ({
  siteAgentMountsQueryKey: (uid: string) => ['mounts', uid],
  useSiteAgentMounts: vi.fn(),
}))
vi.mock('@shm/shared/models/query-client', () => ({invalidateQueries: mocks.invalidate}))
vi.mock('@shm/shared', () => ({
  hmId: (uid: string, opts?: {path?: string[]}) => ({
    uid,
    path: opts?.path ?? null,
    id: `hm://${uid}${opts?.path?.length ? `/${opts.path.join('/')}` : ''}`,
  }),
  useUniversalClient: vi.fn(),
  useUniversalAppContext: vi.fn(),
}))

import {
  ADOPT_RETRY_MS,
  adoptAgentIntoOwnSpace,
  adoptLegacyAgents,
  resetAdoptLegacyAgentsForTests,
} from '../agents/adopt-agents'
import type {AgentInfo} from '../agents/client'
import {setAgentsPlatform, type AgentsPlatform} from '../agents/platform'

const ME = 'z6MkMe'
const SERVER = 'https://site.example/hm/api/apps'
const DOC = `hm://${ME}/helper`
const BLOBS = [{cid: 'bafy-doc', data: new Uint8Array([1])}]

const legacy = (id = 'legacy-1', name = 'Helper'): AgentInfo =>
  ({id, accessRole: 'owner', definition: {name, systemPrompt: 'Be brief.'}}) as AgentInfo
const mounted = (): AgentInfo => ({id: DOC, accessRole: 'owner', definition: {name: 'Helper'}}) as AgentInfo

let settings: Map<string, unknown>
let published: unknown[]
let documents: Map<string, unknown>
const client = {
  getSigner: vi.fn(),
  publish: vi.fn(async (input: unknown) => void published.push(input)),
  request: vi.fn(async (_key: string, id: {id: string}) => documents.get(id.id) ?? {type: 'not-found'}),
} as any

const pending = () => settings.get('agent-adoptions-pending') as Record<string, string> | undefined
const mountCalls = () =>
  mocks.send.mock.calls.map(([call]) => call.action).filter((action) => action._ === 'MountAgent')

beforeEach(() => {
  vi.clearAllMocks()
  resetAdoptLegacyAgentsForTests()
  settings = new Map()
  published = []
  documents = new Map()
  setAgentsPlatform({
    defaultServerUrl: () => null,
    getSigner: vi.fn(),
    getSetting: async (key: string) => settings.get(key),
    setSetting: async (key: string, value: unknown) => void settings.set(key, value),
    useAccountUid: () => ME,
    useNavigate: () => vi.fn(),
    useOpenUrl: () => vi.fn(),
    CommentEditor: () => null,
  } as AgentsPlatform)
  mocks.findFree.mockImplementation(async () => ({uid: ME, path: ['helper'], id: DOC}))
  mocks.prepare.mockImplementation(async () => ({id: DOC, blobs: BLOBS}))
  mocks.send.mockImplementation(async ({action}: {action: {_: string}}) =>
    action._ === 'GetAgent' ? {_: 'GetAgentResponse', agent: legacy()} : {_: 'GetAgentResponse', agent: mounted()},
  )
})

describe('adoptAgentIntoOwnSpace', () => {
  it('publishes a document in the account space, then mounts the agent there', async () => {
    const onPushPublished = vi.fn()
    const id = await adoptAgentIntoOwnSpace({
      client,
      accountUid: ME,
      serverUrl: SERVER,
      agent: legacy(),
      onPushPublished,
    })
    expect(id).toBe(DOC)
    expect(mocks.findFree).toHaveBeenCalledWith(client, expect.objectContaining({uid: ME, path: null}), 'Helper')
    // A prompt kept as plain text is parsed as markdown and becomes the document's body.
    expect(mocks.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        accountUid: ME,
        serverUrl: SERVER,
        name: 'Helper',
        content: [expect.objectContaining({block: expect.objectContaining({type: 'Paragraph', text: 'Be brief.'})})],
      }),
    )
    expect(published).toEqual([{blobs: BLOBS}])
    expect(onPushPublished).toHaveBeenCalledWith(expect.objectContaining({id: DOC}))
    expect(mountCalls()).toEqual([{_: 'MountAgent', agentId: 'legacy-1', documentId: DOC, blobs: BLOBS}])
    expect(pending()).toEqual({})
  })

  it('moves block instructions into the document', async () => {
    const blocks = [{block: {id: 'b1', type: 'Paragraph', text: 'Be brief.'}, children: []}]
    const agent = {...legacy(), definition: {name: 'Helper', systemPrompt: blocks}} as unknown as AgentInfo
    await adoptAgentIntoOwnSpace({client, accountUid: ME, serverUrl: SERVER, agent})
    expect(mocks.prepare).toHaveBeenCalledWith(expect.objectContaining({content: blocks}))
  })

  it('retries with the same document and blobs after the server refuses', async () => {
    mocks.send.mockRejectedValueOnce(new FakeServerError(409, 'Wait for this agent’s running work to finish'))
    await expect(adoptAgentIntoOwnSpace({client, accountUid: ME, serverUrl: SERVER, agent: legacy()})).rejects.toThrow(
      'running work',
    )
    expect(pending()).toEqual({[`${SERVER} legacy-1`]: DOC})

    await adoptAgentIntoOwnSpace({client, accountUid: ME, serverUrl: SERVER, agent: legacy()})
    expect(mocks.prepare).toHaveBeenCalledTimes(1)
    expect(mocks.findFree).toHaveBeenCalledTimes(1)
    expect(mountCalls().at(-1)).toEqual({_: 'MountAgent', agentId: 'legacy-1', documentId: DOC, blobs: BLOBS})
    expect(pending()).toEqual({})
  })

  it('in a later app run, mounts at the document already published without publishing again', async () => {
    settings.set('agent-adoptions-pending', {[`${SERVER} legacy-1`]: DOC})
    documents.set(DOC, {type: 'document', document: {metadata: {type: 'hm://hyper.media/agent'}}})
    await adoptAgentIntoOwnSpace({client, accountUid: ME, serverUrl: SERVER, agent: legacy()})
    expect(mocks.prepare).not.toHaveBeenCalled()
    expect(published).toEqual([])
    expect(mountCalls()).toEqual([{_: 'MountAgent', agentId: 'legacy-1', documentId: DOC}])
    expect(pending()).toEqual({})
  })

  it('makes a new document when the remembered one was never published', async () => {
    settings.set('agent-adoptions-pending', {[`${SERVER} legacy-1`]: `hm://${ME}/lost`})
    await adoptAgentIntoOwnSpace({client, accountUid: ME, serverUrl: SERVER, agent: legacy()})
    expect(mocks.prepare).toHaveBeenCalledTimes(1)
    expect(mountCalls()).toEqual([{_: 'MountAgent', agentId: 'legacy-1', documentId: DOC, blobs: BLOBS}])
  })
})

describe('adoptLegacyAgents', () => {
  const agents = [{serverUrl: SERVER, agent: legacy()}]

  it('moves each agent and refreshes the agent lists', async () => {
    await adoptLegacyAgents({client, accountUid: ME, agents})
    expect(mountCalls()).toHaveLength(1)
    expect(mocks.invalidate).toHaveBeenCalledWith(['agents'])
    expect(mocks.invalidate).toHaveBeenCalledWith(['mounts', ME])
  })

  it('leaves an agent alone that another window or device already moved', async () => {
    mocks.send.mockImplementation(async () => ({_: 'GetAgentResponse', agent: mounted()}))
    await adoptLegacyAgents({client, accountUid: ME, agents})
    expect(mountCalls()).toEqual([])
    expect(published).toEqual([])
    expect(mocks.invalidate).toHaveBeenCalledWith(['agents'])
  })

  it('treats an agent that is gone from its server as done', async () => {
    mocks.send.mockRejectedValue(new FakeServerError(404, 'Agent not found'))
    await adoptLegacyAgents({client, accountUid: ME, agents})
    expect(published).toEqual([])
  })

  it('waits before trying a failed agent again, and carries on with the others', async () => {
    let now = 1_000
    const two = [...agents, {serverUrl: SERVER, agent: legacy('legacy-2', 'Other')}]
    mocks.send.mockImplementation(async ({action}: {action: {_: string; agentId: string}}) => {
      if (action._ === 'GetAgent') return {_: 'GetAgentResponse', agent: legacy(action.agentId)}
      if (action.agentId === 'legacy-1') throw new FakeServerError(409, 'busy')
      return {_: 'GetAgentResponse', agent: mounted()}
    })
    await adoptLegacyAgents({client, accountUid: ME, agents: two, now: () => now})
    expect(mountCalls().map((action) => action.agentId)).toEqual(['legacy-1', 'legacy-2'])

    now += ADOPT_RETRY_MS - 1
    await adoptLegacyAgents({client, accountUid: ME, agents, now: () => now})
    expect(mountCalls()).toHaveLength(2)

    now += 2
    await adoptLegacyAgents({client, accountUid: ME, agents, now: () => now})
    expect(mountCalls()).toHaveLength(3)
  })
})
