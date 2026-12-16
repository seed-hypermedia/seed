import {afterEach, expect, test} from 'bun:test'
import {Database} from 'bun:sqlite'
import * as fs from 'node:fs'
import * as os from 'node:os'
import {serialize} from 'superjson'
import * as blobs from '@shm/shared/blobs'
import {unpackHmId} from '@seed-hypermedia/client'
import * as api from './api-service'
import * as sqlite from './sqlite'

const originalFetch = globalThis.fetch
const cleanup: (() => void)[] = []
afterEach(() => {
  globalThis.fetch = originalFetch
  while (cleanup.length) cleanup.pop()!()
})

/** An agent that signs as one account, on a server where `site.example` is `siteAccount`'s site. */
async function agentOn(siteAccount: (own: string) => string | null) {
  const db = new Database(':memory:')
  sqlite.openWithDatabase(db)
  const dir = fs.mkdtempSync(os.tmpdir() + '/site-address-')
  cleanup.push(() => {
    sqlite.closeDatabase(db)
    fs.rmSync(dir, {recursive: true, force: true})
  })
  const owner = blobs.generateNobleKeyPair()
  const own = blobs.principalToString(owner.principal)
  const service = new api.Service(db, dir, {hmServerUrl: 'https://hm.test'})
  const imported = await service.message(
    await api.createSignedEnvelope(owner, {action: {_: 'ImportSigningIdentity', seed: owner.seed}}),
  )
  if (imported._ !== 'ImportSigningIdentityResponse') throw Error('unexpected import')
  const server = {publishes: 0}
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const href = decodeURIComponent(String(url))
    if (href.includes('/api/PublishBlobs')) {
      server.publishes++
      return Response.json(serialize({cids: []}))
    }
    if (href.includes('/api/GetDomain')) {
      const domain = new URL(href).searchParams.get('domain') ?? ''
      return Response.json(
        serialize({
          domain,
          lastCheck: null,
          status: 'ok',
          lastSuccess: null,
          registeredAccountUid: domain === 'site.example' ? siteAccount(own) : null,
          peerId: null,
          isGateway: false,
          lastError: null,
        }),
      )
    }
    // A page that is not on a Seed site answers without the headers that name a document.
    if (init?.method === 'OPTIONS') return new Response(null, {status: 200})
    if (href.includes('/api/ListCapabilities')) return Response.json(serialize({capabilities: []}))
    return Response.json(serialize({type: 'not-found', id: unpackHmId(`hm://${own}/talk`)}))
  }) as unknown as typeof fetch
  const context = {
    db,
    accountId: own,
    agentId: 'site-address-test',
    definition: {signingKeys: [imported.identity.name]},
    hmServerUrl: 'https://hm.test',
    ipfsServerUrl: 'https://hm.test',
    publishEnabled: true,
    stateDir: dir,
  } as api.AgentServicePiToolContext
  return {context, own, server}
}

test('a web address is written in the space of its site, whether the document exists or not', async () => {
  const {context, own} = await agentOn((account) => account)
  for (const address of ['https://site.example/talk', 'hm://site.example/talk']) {
    const result = await api.executeWriteVerb(context, {
      address,
      content: 'A talk.',
      options: {name: 'Talk'},
      dryRun: true,
    })
    expect(result).toMatchObject({id: `hm://${own}/talk`, dryRun: true, command: 'document.create'})
  }
})

test('a site in a space the agent cannot write is refused there, and nothing is written elsewhere', async () => {
  const other = blobs.principalToString(blobs.generateNobleKeyPair().principal)
  const {context, server} = await agentOn(() => other)
  await expect(
    api.executeWriteVerb(context, {address: 'https://site.example/talk', content: 'A talk.', options: {name: 'Talk'}}),
  ).rejects.toThrow(other)
  expect(server.publishes).toBe(0)
})

test('an address that is on no Seed site is refused, with the instruction not to write elsewhere', async () => {
  const {context, server} = await agentOn(() => null)
  await expect(
    api.executeWriteVerb(context, {address: 'https://elsewhere.example/talk', content: 'A talk.', dryRun: true}),
  ).rejects.toThrow(/cannot tell which space https:\/\/elsewhere\.example\/talk is in.*do not write to another space/)
  expect(server.publishes).toBe(0)
})
