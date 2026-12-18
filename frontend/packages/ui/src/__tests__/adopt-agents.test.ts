import {beforeEach, describe, expect, it, vi} from 'vitest'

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
}))

import {
  ADOPT_RETRY_MS,
  adoptAgentIntoOwnSpace,
  adoptLegacyAgents,
  resetAdoptLegacyAgentsForTests,
} from '../agents/adopt-agents'
import type {AgentInfo} from '../agents/client'

const ME = 'z6MkMe'
const SERVER = 'https://site.example/hm/api/apps'
const DOC = `hm://${ME}/helper`
const BLOBS = [{cid: 'bafy-doc', data: new Uint8Array([1])}]

const legacy = (id = 'legacy-1', name = 'Helper'): AgentInfo =>
  ({id, accessRole: 'owner', definition: {name, systemPrompt: 'Be brief.'}}) as AgentInfo
const mounted = (): AgentInfo => ({id: DOC, accessRole: 'owner', definition: {name: 'Helper'}}) as AgentInfo

const client = {getSigner: vi.fn(), publish: vi.fn(), request: vi.fn()} as any
const adoptCalls = () =>
  mocks.send.mock.calls.map(([call]) => call.action).filter((action) => action._ === 'AdoptAgent')

beforeEach(() => {
  vi.clearAllMocks()
  resetAdoptLegacyAgentsForTests()
  mocks.findFree.mockImplementation(async () => ({uid: ME, path: ['helper'], id: DOC}))
  mocks.prepare.mockImplementation(async () => ({id: DOC, blobs: BLOBS}))
  mocks.send.mockImplementation(async ({action}: {action: {_: string}}) =>
    action._ === 'GetAgent' ? {_: 'GetAgentResponse', agent: legacy()} : {_: 'GetAgentResponse', agent: mounted()},
  )
})

describe('adoptAgentIntoOwnSpace', () => {
  it('proposes a signed page but uses the page actually chosen by the server', async () => {
    const winner = `${DOC}-2`
    mocks.send.mockResolvedValueOnce({_: 'GetAgentResponse', agent: {...mounted(), id: winner}})
    const id = await adoptAgentIntoOwnSpace({client, accountUid: ME, serverUrl: SERVER, agent: legacy()})
    expect(id).toBe(winner)
    expect(mocks.findFree).toHaveBeenCalledWith(client, expect.objectContaining({uid: ME, path: null}), 'Helper')
    expect(mocks.prepare).toHaveBeenCalledWith(
      expect.objectContaining({accountUid: ME, serverUrl: SERVER, name: 'Helper', content: undefined}),
    )
    expect(adoptCalls()).toEqual([{_: 'AdoptAgent', agentId: 'legacy-1', documentId: DOC, blobs: BLOBS}])
    expect(mocks.invalidate).toHaveBeenCalledWith(expect.arrayContaining([winner]))
    expect(client.publish).not.toHaveBeenCalled()
  })

  it('moves block instructions into the document', async () => {
    const blocks = [{block: {id: 'b1', type: 'Paragraph', text: 'Be brief.'}, children: []}]
    const agent = {...legacy(), definition: {name: 'Helper', systemPrompt: blocks}} as unknown as AgentInfo
    await adoptAgentIntoOwnSpace({client, accountUid: ME, serverUrl: SERVER, agent})
    expect(mocks.prepare).toHaveBeenCalledWith(expect.objectContaining({content: blocks}))
  })

  it('does not publish or fall back to MountAgent if the server cannot adopt', async () => {
    mocks.send.mockRejectedValueOnce(new FakeServerError(404, 'Unknown action'))
    await expect(adoptAgentIntoOwnSpace({client, accountUid: ME, serverUrl: SERVER, agent: legacy()})).rejects.toThrow(
      'Unknown action',
    )
    expect(adoptCalls()).toHaveLength(1)
    expect(mocks.send).toHaveBeenCalledTimes(1)
    expect(client.publish).not.toHaveBeenCalled()
  })
})

describe('adoptLegacyAgents', () => {
  const agents = [{serverUrl: SERVER, agent: legacy()}]

  it('moves each agent and refreshes the agent lists', async () => {
    await adoptLegacyAgents({client, accountUid: ME, agents})
    expect(adoptCalls()).toHaveLength(1)
    expect(mocks.invalidate).toHaveBeenCalledWith(['agents'])
    expect(mocks.invalidate).toHaveBeenCalledWith(['mounts', ME])
  })

  it('leaves an agent alone that another window or device already moved', async () => {
    mocks.send.mockImplementation(async () => ({_: 'GetAgentResponse', agent: mounted()}))
    await adoptLegacyAgents({client, accountUid: ME, agents})
    expect(adoptCalls()).toEqual([])
    expect(client.publish).not.toHaveBeenCalled()
    expect(mocks.invalidate).toHaveBeenCalledWith(['agents'])
  })

  it('treats an agent that is gone from its server as done', async () => {
    mocks.send.mockRejectedValue(new FakeServerError(404, 'Agent not found'))
    await adoptLegacyAgents({client, accountUid: ME, agents})
    expect(client.publish).not.toHaveBeenCalled()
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
    expect(adoptCalls().map((action) => action.agentId)).toEqual(['legacy-1', 'legacy-2'])

    now += ADOPT_RETRY_MS - 1
    await adoptLegacyAgents({client, accountUid: ME, agents, now: () => now})
    expect(adoptCalls()).toHaveLength(2)

    now += 2
    await adoptLegacyAgents({client, accountUid: ME, agents, now: () => now})
    expect(adoptCalls()).toHaveLength(3)
  })
})
