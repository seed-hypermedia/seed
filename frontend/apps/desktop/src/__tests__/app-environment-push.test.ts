import type {HMDocument, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {describe, expect, it, vi} from 'vitest'
import {appEnvironmentSeedHost, hasHost} from '../models/app-environment-push'

const doc = (metadata: Record<string, unknown>) => ({metadata, content: []}) as unknown as HMDocument

const agentId = hmId('alice', {path: ['importer']})
const agent = doc({type: 'hm://hyper.media/agent', agentServerUrl: 'https://staging.apps.example'})

/**
 * Lookups for a space that holds one agent, which runs on a server that reads through `seedHost`.
 * Null is a server whose health names no Seed server.
 */
function lookups(seedHost: string | null = 'https://staging.example') {
  return {
    readDocument: vi.fn(async (id: UnpackedHypermediaId) => (id.id === agentId.id ? agent : doc({}))),
    serverOf: vi.fn(async (_id: UnpackedHypermediaId, host: HMDocument) =>
      String((host.metadata as {agentServerUrl?: string}).agentServerUrl ?? ''),
    ),
    seedHostOf: vi.fn(async (_serverUrl: string) => seedHost ?? undefined),
  }
}

describe('where a published document is pushed for the app environment that runs it', () => {
  it('names the Seed server of the environment an agent runs on', async () => {
    const using = lookups()
    expect(await appEnvironmentSeedHost(agentId, agent, using)).toBe('https://staging.example')
    expect(using.seedHostOf).toHaveBeenCalledWith('https://staging.apps.example')
    // The agent is its own host: nothing above it is read.
    expect(using.readDocument).not.toHaveBeenCalled()
  })

  it('names the same server for a tool directly under the agent', async () => {
    const toolId = hmId('alice', {path: ['importer', 'clean']})
    const using = lookups()
    expect(await appEnvironmentSeedHost(toolId, doc({type: 'hm://hyper.media/tool'}), using)).toBe(
      'https://staging.example',
    )
    expect(using.serverOf).toHaveBeenCalledWith(expect.objectContaining({id: agentId.id}), agent)
  })

  it('names none for an ordinary document, or for a tool that sits in no agent or app', async () => {
    const using = lookups()
    expect(await appEnvironmentSeedHost(hmId('alice', {path: ['notes', 'today']}), doc({}), using)).toBeNull()
    expect(
      await appEnvironmentSeedHost(hmId('alice', {path: ['datalab']}), doc({type: 'hm://hyper.media/tool'}), using),
    ).toBeNull()
    expect(await appEnvironmentSeedHost(hmId('alice'), doc({}), using)).toBeNull()
    expect(using.seedHostOf).not.toHaveBeenCalled()
  })

  it('names none when the host names no server, or the server does not say what it reads through', async () => {
    const serverless = doc({type: 'hm://hyper.media/app'})
    expect(await appEnvironmentSeedHost(hmId('alice', {path: ['weather']}), serverless, lookups())).toBeNull()
    expect(await appEnvironmentSeedHost(agentId, agent, lookups(null))).toBeNull()
  })
})

describe('hasHost', () => {
  it('knows a server by its origin, whatever the trailing slash', () => {
    expect(hasHost(['https://hyper.media'], 'https://hyper.media/')).toBe(true)
    expect(hasHost(new Set(['https://hyper.media']), 'https://staging.hyper.media')).toBe(false)
  })
})
