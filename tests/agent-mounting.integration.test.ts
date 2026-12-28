import {CID} from 'multiformats/cid'
import {resolveDocumentState} from '../frontend/packages/client/src/document-state'
import {createServer, type Server} from 'node:http'
import * as cbor from '../frontend/packages/client/src/cbor'
import {spawn, type ChildProcess} from 'node:child_process'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {chromium, type Browser} from 'playwright'
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest'
import {
  createSeedClient,
  unpackHmId,
  createDocumentBlobs,
  createChangeOps,
  createChange,
  createVersionRef,
} from '../frontend/packages/client/src'
import {nobleKeyPairFromSeed} from '../frontend/packages/client/src/blobs'
import {createSignerFromKey} from '../frontend/apps/cli/src/utils/signer'
import {createDocumentUpdate} from '../frontend/apps/cli/src/test/account-helpers'
import {FIXTURE_ACCOUNT} from '../frontend/apps/cli/src/test/fixture-seed'
import {postSignedAgentAction, signAgentActionWith} from '../frontend/packages/ui/src/agents/client'
import type {UnsignedAgentAction} from '../apps/protocol/src'
import {setupTestEnv, type TestEnv} from './integration'

let env: TestEnv | undefined
let browser: Browser | undefined
let agentProcess: ChildProcess | undefined
let agentDataDir: string | undefined
const localServerUrl = 'http://127.0.0.1:59415'
const serverUrl = localServerUrl
let modelServer: Server | undefined
const signer = nobleKeyPairFromSeed(FIXTURE_ACCOUNT.keyPair.privateKey)
let legacyId: string
let sessionId: string

async function send(action: UnsignedAgentAction) {
  return postSignedAgentAction(
    localServerUrl,
    await signAgentActionWith({signer, accountUid: FIXTURE_ACCOUNT.accountId, delegation: null, action}),
  )
}

beforeAll(async () => {
  env = await setupTestEnv({
    webPort: 3495,
    daemonHttpPort: 59411,
    daemonGrpcPort: 59412,
    daemonP2pPort: 59413,
    skipBuild: process.env.SKIP_BUILD === 'true',
    // The web app's default app environment, which the sidebar's Create Agent dialog targets.
    agentServerUrl: localServerUrl,
  })
  agentDataDir = mkdtempSync(path.join(tmpdir(), 'seed-agent-mount-'))
  modelServer = createServer((_request, response) => {
    response.writeHead(200, {'content-type': 'application/json'})
    response.end(JSON.stringify({data: [{id: 'test', object: 'model', owned_by: 'test'}]}))
  })
  await new Promise<void>((resolve) => modelServer!.listen(0, '127.0.0.1', resolve))
  const modelPort = (modelServer.address() as import('node:net').AddressInfo).port
  const agentEnv = {
    ...process.env,
    SEED_APPS_HTTP_HOSTNAME: '127.0.0.1',
    SEED_APPS_HTTP_PORT: '59415',
    SEED_APPS_DB_PATH: path.join(agentDataDir, 'agents.sqlite'),
    SEED_APPS_DATA_DIR: agentDataDir,
    SEED_APPS_HM_SERVER_URL: env.web.baseUrl,
    SEED_APPS_TITLE_GENERATION: 'false',
  }
  // An agent from before agents were documents: it has no document, a chat and a memory file. A
  // running server refuses to make one, so it is put in the database before the server starts.
  // Not a blocking call: this process serves the model stand-in and drains the other servers'
  // output, and both must keep going while the seed publishes the agent's account.
  const seedOutput = await new Promise<string>((resolve, reject) => {
    const seed = spawn('bun', ['scripts/seed-agent-without-document.ts'], {
      cwd: path.resolve(__dirname, '../apps'),
      env: {
        ...process.env,
        SEED_PATH_DB: agentEnv.SEED_APPS_DB_PATH,
        SEED_DATA_DIR: agentDataDir!,
        SEED_HM_URL: env!.web.baseUrl,
        SEED_OWNER_KEY: Buffer.from(FIXTURE_ACCOUNT.keyPair.privateKey).toString('hex'),
        SEED_MODEL_URL: `http://127.0.0.1:${modelPort}`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    seed.stdout.on('data', (data) => (stdout += String(data)))
    seed.stderr.on('data', (data) => (stderr += String(data)))
    seed.once('error', reject)
    seed.once('exit', (code) =>
      code === 0 ? resolve(stdout) : reject(new Error(`Seeding the agent failed (exit ${code}): ${stderr || stdout}`)),
    )
  })
  const seeded = JSON.parse(seedOutput.trim().split('\n').at(-1)!) as {agentId: string; sessionId: string}
  legacyId = seeded.agentId
  sessionId = seeded.sessionId
  agentProcess = spawn('bun', ['src/main.ts'], {
    cwd: path.resolve(__dirname, '../apps'),
    env: agentEnv,
    stdio: 'pipe',
  })
  agentProcess.stderr?.on('data', (data) => console.error('[agents]', String(data)))
  agentProcess.stdout?.on('data', () => {})
  await vi.waitFor(async () => expect((await fetch(`${localServerUrl}/agents/api/health`)).ok).toBe(true), {
    timeout: 30_000,
  })
  await createDocumentUpdate(env.web.baseUrl, FIXTURE_ACCOUNT, '/server-directory', [
    {
      type: 'SetAttributes',
      attrs: [
        {key: ['name'], value: 'Server directory'},
        {key: ['agentServerUrl'], value: serverUrl},
      ],
    },
  ])
  await createDocumentUpdate(env.web.baseUrl, FIXTURE_ACCOUNT, '/team', [
    {type: 'SetAttributes', attrs: [{key: ['name'], value: 'Site team'}]},
  ])
  // A space advertising agentServerUrl on its own is not an agent; the home document carries it so
  // the site's pages prove that. The Create Agent dialog targets the web app's default server.
  await createDocumentUpdate(env.web.baseUrl, FIXTURE_ACCOUNT, '', [
    {type: 'SetAttributes', attrs: [{key: ['agentServerUrl'], value: serverUrl}]},
  ])
  browser = await chromium.launch({headless: true})
}, 600_000)

afterAll(async () => {
  for (const context of browser?.contexts() || []) {
    for (const page of context.pages()) {
      console.log('Final browser state:', await page.locator('body').innerText())
      await page.screenshot({path: path.join(tmpdir(), 'seed-agent-mount-final.png')})
    }
  }
  await browser?.close()
  if (agentProcess && agentProcess.exitCode === null) {
    const closed = new Promise<void>((resolve) => agentProcess!.once('exit', () => resolve()))
    agentProcess.kill('SIGTERM')
    await closed
  }
  if (modelServer) await new Promise<void>((resolve) => modelServer!.close(() => resolve()))
  await env?.cleanup()
  if (agentDataDir) rmSync(agentDataDir, {recursive: true, force: true})
})

describe('agent mounting', () => {
  it('leaves an agent without a document dormant until its owner mounts it, and serves document/session URLs', async () => {
    const page = await browser!.newPage({viewport: {width: 1440, height: 1000}})
    const errors: string[] = []
    page.on('pageerror', (error) => {
      errors.push(error.message)
      console.error('Browser error:', error.message)
    })
    await page.goto(env!.web.baseUrl)
    // Install only this test's deterministic identity in this isolated browser context.
    await page.evaluate(
      async ({seed, publicKey, accountId}) => {
        const prefix = [48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 112, 4, 34, 4, 32]
        const privateKey = await crypto.subtle.importKey(
          'pkcs8',
          new Uint8Array([...prefix, ...seed]),
          {name: 'Ed25519'},
          false,
          ['sign'],
        )
        const key = await crypto.subtle.importKey('raw', new Uint8Array(publicKey), {name: 'Ed25519'}, true, ['verify'])
        await new Promise<void>((resolve, reject) => {
          const request = indexedDB.open('keyStore-04')
          request.onerror = () => reject(request.error)
          request.onsuccess = () => {
            const db = request.result
            const transaction = db.transaction('keys-01', 'readwrite')
            transaction.objectStore('keys-01').put(privateKey, 'privateKey')
            transaction.objectStore('keys-01').put(key, 'publicKey')
            // The key is the account's own key: record it as the signed-in account so the web
            // page treats this identity as an editor (local-only keys are comment-only).
            transaction.objectStore('keys-01').put(accountId, 'delegatedAccountUid')
            transaction.oncomplete = () => {
              db.close()
              resolve()
            }
            transaction.onerror = () => reject(transaction.error)
          }
        })
      },
      {
        seed: Array.from(FIXTURE_ACCOUNT.keyPair.privateKey),
        publicKey: Array.from(FIXTURE_ACCOUNT.keyPair.publicKey),
        accountId: FIXTURE_ACCOUNT.accountId,
      },
    )
    const directoryUrl = `${env!.web.baseUrl}/server-directory`
    await page.goto(`${directoryUrl}/:sessions`)
    await page.getByRole('alert').filter({hasText: 'This agent is not shared with your account'}).waitFor()
    expect(await page.getByRole('link', {name: 'Sessions', exact: true}).count()).toBe(0)
    await page.goto(directoryUrl)
    await page.getByText('Server directory', {exact: true}).first().waitFor()
    expect(await page.getByRole('link', {name: 'Sessions', exact: true}).count()).toBe(0)
    // A successful lookup for a different ID (such as a server alias) is not a mount at this document.
    const directoryId = `hm://${FIXTURE_ACCOUNT.accountId}/server-directory`
    const otherAgent = await send({_: 'GetAgent', agentId: legacyId})
    await page.route(`${localServerUrl}/api/message`, async (request) => {
      const body = request.request().postDataBuffer()
      const envelope = body ? cbor.decode<{action?: {_: string; agentId?: string}}>(new Uint8Array(body)) : null
      if (envelope?.action?._ === 'GetAgent' && envelope.action.agentId === directoryId) {
        await request.fulfill({
          status: 200,
          contentType: 'application/cbor',
          body: Buffer.from(cbor.encode(otherAgent)),
        })
      } else await request.continue()
    })
    await page.goto(`${directoryUrl}/:sessions`)
    await page.getByRole('alert').filter({hasText: 'No agent is registered at this document.'}).waitFor()
    expect(await page.getByRole('link', {name: 'Sessions', exact: true}).count()).toBe(0)
    await page.unroute(`${localServerUrl}/api/message`)
    // The owner signed in and opened the site. The apps leave an agent without a document alone:
    // it stays dormant under its old id, and nobody can start a chat with it.
    expect(await send({_: 'GetAgent', agentId: legacyId})).toMatchObject({agent: {id: legacyId}})
    await expect(send({_: 'CreateSession', agentId: legacyId})).rejects.toThrow()
    // Its owner can still give it a document, through the signed API.
    const id = `hm://${FIXTURE_ACCOUNT.accountId}/mount-test-agent`
    await createDocumentUpdate(env!.web.baseUrl, FIXTURE_ACCOUNT, '/mount-test-agent', [
      {
        type: 'SetAttributes',
        attrs: [
          {key: ['name'], value: 'Mount test agent'},
          {key: ['type'], value: 'hm://hyper.media/agent'},
          {key: ['agentServerUrl'], value: serverUrl},
        ],
      },
    ])
    expect(await send({_: 'MountAgent', agentId: legacyId, documentId: id})).toMatchObject({agent: {id}})
    const dialog = page.getByRole('dialog')
    const docUrl = `${env!.web.baseUrl}/mount-test-agent`
    await page.goto(`${docUrl}/:sessions`)
    await page.getByText('Existing conversation', {exact: true}).first().waitFor()
    expect(await page.getByRole('region', {name: 'Adopt agent'}).count()).toBe(0)
    expect(await page.getByRole('button', {name: 'Adopt agent', exact: true}).count()).toBe(0)
    // Once moved, it is an agent like any other: a new chat starts.
    expect((await send({_: 'CreateSession', agentId: id}))._).toBe('CreateSessionResponse')
    const client = createSeedClient(env!.web.baseUrl)
    const document = await client.request('Resource', unpackHmId(id)!)
    expect(document).toMatchObject({
      type: 'document',
      document: {metadata: {type: 'hm://hyper.media/agent', agentServerUrl: serverUrl}},
    })
    if (document.type !== 'document') throw new Error('Missing mount document')
    expect(Object.keys(document.document.metadata).sort()).toEqual(['agentServerUrl', 'name', 'type'])
    // Opening the ordinary document URL also discovers the server-side registration.
    await page.goto(docUrl)
    await page.getByRole('link', {name: 'Sessions', exact: true}).waitFor()
    // The base URL opens the agent's Home: its document, which is its instructions.
    expect(
      await page
        .locator('a[data-tab="document"]')
        .filter({hasText: /^Home$/})
        .count(),
    ).toBeGreaterThan(0)
    await page.getByRole('link', {name: 'Sessions', exact: true}).click()
    await page.waitForURL(`${docUrl}/:sessions`)
    await page.getByText('Existing conversation', {exact: true}).first().waitFor()
    expect(await send({_: 'GetAgent', agentId: legacyId})).toMatchObject({agent: {id}})
    expect(await send({_: 'ReadAgentMemoryFile', agentId: id, path: 'notes.md'})).toMatchObject({
      file: {content: 'Preserve this memory'},
    })
    for (const view of ['triggers', 'settings', 'sessions']) {
      const label = view[0]!.toUpperCase() + view.slice(1)
      await page.getByRole('link', {name: label, exact: true}).click()
      await page.waitForURL(`${docUrl}/:${view}`)
      expect(await page.getByRole('link', {name: 'Content', exact: true}).count()).toBe(0)
      expect(await page.getByRole('link', {name: 'Tools', exact: true}).count()).toBe(0)
      await page.reload()
      await page.getByRole('link', {name: label, exact: true}).waitFor()
    }
    // The old Tools tab is the Permissions page under Settings; the old URL still opens it.
    await page.goto(`${docUrl}/:tools`)
    await page.getByRole('button', {name: 'Back to agent settings'}).waitFor()
    // Search, web search, execute, integrated browser, publish.
    expect(await page.getByRole('checkbox').count()).toBe(5)
    await page.getByRole('button', {name: 'Back to agent settings'}).click()
    await page.waitForURL(`${docUrl}/:settings`)
    await page.getByRole('button', {name: 'Edit MCP servers'}).click()
    await page.waitForURL(`${docUrl}/:settings/mcp`)
    await page.getByRole('button', {name: 'Add server'}).waitFor()
    await page.goto(`${docUrl}/:session/${sessionId}`)
    await page.getByPlaceholder('Untitled session').waitFor()
    expect(await page.getByPlaceholder('Untitled session').inputValue()).toBe('Existing conversation')
    await page.screenshot({path: path.join(tmpdir(), 'seed-agent-mount-session.png')})
    await page.goto(`${env!.web.baseUrl}/hm/agents/agent/${legacyId}?server=${encodeURIComponent(serverUrl)}`)
    await page.waitForURL(`${docUrl}/:sessions`)
    await page.setViewportSize({width: 390, height: 844})
    await page.getByText('Existing conversation', {exact: true}).first().waitFor()
    await page.screenshot({path: path.join(tmpdir(), 'seed-agent-mount-mobile.png')})

    // A server refuses to create an agent anywhere but at a document.
    await expect(
      send({
        _: 'CreateAgent',
        definition: {
          name: 'Personal helper',
          systemPrompt: 'Test agent',
          modelProvider: 'test',
          model: 'test',
          tools: [],
        },
      }),
    ).rejects.toThrow('created as a document')
    await page.setViewportSize({width: 1440, height: 1000})
    // The document toolbar offers document creation, with no Agent entry on home or its children.
    for (const url of [`${env!.web.baseUrl}/team`, env!.web.baseUrl]) {
      await page.goto(url)
      await page.getByRole('button', {name: 'New', exact: true}).click()
      expect(await page.getByRole('menuitem', {name: 'Document', exact: true}).count()).toBe(1)
      expect(await page.getByRole('menuitem', {name: 'Agent', exact: true}).count()).toBe(0)
      await page.keyboard.press('Escape')
    }
    // The sidebar still creates agents as children of home, at a path derived from their name.
    // The server sees one CreateAgent action with that document ID.
    await page.getByRole('button', {name: 'Open sidebar', exact: true}).click()
    await page.getByRole('button', {name: 'Create root document', exact: true}).click()
    await page.getByRole('menuitem', {name: 'Agent', exact: true}).click()
    await dialog.getByLabel('Name', {exact: true}).fill('New local helper')
    expect(await dialog.getByRole('button', {name: 'Choose location', exact: true}).count()).toBe(0)
    expect(await dialog.getByText('System prompt', {exact: true}).count()).toBe(0)
    expect(await dialog.getByText('Thoroughness').count()).toBe(0)
    const createButton = dialog.getByRole('button', {name: 'Create Agent', exact: true})
    // The button enables once the provider's model list has been discovered through the server.
    await vi.waitFor(async () => expect(await createButton.isEnabled()).toBe(true), {timeout: 15_000})
    await page.screenshot({path: path.join(tmpdir(), 'seed-agent-create-location.png')})
    let createRequests = 0
    await page.route(`${localServerUrl}/api/message`, async (route) => {
      const body = route.request().postDataBuffer()
      const envelope = body ? cbor.decode<{action?: {_: string}}>(new Uint8Array(body)) : null
      if (envelope?.action?._ !== 'CreateAgent') return route.continue()
      createRequests++
      if (createRequests !== 1) return route.continue()
      // The server completes creation, but its response is lost. Retry must reuse the same identity and request.
      await route.fetch()
      await route.fulfill({
        status: 503,
        contentType: 'application/cbor',
        body: Buffer.from(cbor.encode({_: 'Error', message: 'Test response lost'})),
      })
    })
    await createButton.click()
    await page.getByText('Test response lost', {exact: true}).waitFor()
    const newId = `hm://${FIXTURE_ACCOUNT.accountId}/new-local-helper`
    expect(await send({_: 'GetAgent', agentId: newId})).toMatchObject({agent: {id: newId}})
    // Retry reuses the published document, the signing identity and the request.
    await dialog.getByRole('button', {name: 'Retry', exact: true}).click()
    // A new agent opens on its Home: its document, with the box to start the first session.
    await page.waitForURL(`${env!.web.baseUrl}/new-local-helper`)
    expect(createRequests).toBe(2)
    await page.reload()
    await page.getByRole('link', {name: 'Settings', exact: true}).waitFor()
    expect(await page.getByRole('region', {name: 'Adopt agent'}).count()).toBe(0)
    await page.getByRole('link', {name: 'Sessions', exact: true}).click()
    await page.getByText('No sessions yet.', {exact: true}).waitFor()
    await page.screenshot({path: path.join(tmpdir(), 'seed-agent-created-local.png')})
    const newAgent = await send({_: 'GetAgent', agentId: newId})
    const identities = await send({_: 'ListSigningIdentities', agentId: newId})
    if (newAgent._ !== 'GetAgentResponse' || identities._ !== 'ListSigningIdentitiesResponse')
      throw new Error('Agent identity unavailable')
    const identity = identities.identities.find((identity) => identity.name === newAgent.agent.definition.signingKey)!
    const home = unpackHmId(`hm://${identity.accountId}`)!
    const {capabilities} = await client.request('ListCapabilities', {targetId: home})
    const grants = capabilities.filter((cap) => cap.delegate === FIXTURE_ACCOUNT.accountId && cap.role === 'WRITER')
    expect(grants).toHaveLength(1)
    const grant = grants[0]!
    expect(grant.path || '').toBe('')
    expect(grant.noRecursive).not.toBe(true)
    expect(grant.isExact).not.toBe(true)
    // Prove the mount space's key can edit the agent's existing root and create descendants.
    const homeState = await resolveDocumentState(client, home.id)
    const mountOwnerSigner = createSignerFromKey(FIXTURE_ACCOUNT.keyPair)
    const change = createChangeOps({
      genesisCid: CID.parse(homeState.genesis),
      deps: homeState.heads.map((head) => CID.parse(head)),
      depth: homeState.headDepth + 1,
      ops: [{type: 'SetAttributes', attrs: [{key: ['summary'], value: 'Edited by mount owner'}]}],
    })
    const signedChange = await createChange(change.unsignedBytes, mountOwnerSigner)
    const ref = await createVersionRef(
      {
        space: home.uid,
        path: '',
        genesis: homeState.genesis,
        version: signedChange.cid.toString(),
        generation: Number(change.ts),
        capability: grant.id,
      },
      mountOwnerSigner,
    )
    await client.publish({
      blobs: [{cid: signedChange.cid.toString(), data: new Uint8Array(signedChange.bytes)}, ...ref.blobs],
    })
    const child = await createDocumentBlobs(mountOwnerSigner, {
      space: home.uid,
      path: '/owner-note',
      capability: grant.id,
      ops: [{type: 'SetAttributes', attrs: [{key: ['name'], value: 'Owner note'}]}],
    })
    await client.publish({blobs: child.blobs})
    expect(await client.request('Resource', home)).toMatchObject({
      document: {metadata: {summary: 'Edited by mount owner'}},
    })
    expect(await client.request('Resource', unpackHmId(`${home.id}/owner-note`)!)).toMatchObject({
      document: {metadata: {name: 'Owner note'}},
    })
    // A new agent's document is its system prompt: it starts as one embed of the Agent Guide.
    const created = await client.request('Resource', unpackHmId(newId)!)
    if (created.type !== 'document') throw new Error('Missing agent document')
    expect(created.document.content.map((node) => node.block.type)).toEqual(['Embed'])
    await page.goto(`${env!.web.baseUrl}/new-local-helper`)
    // The agent's base URL opens its Home (its document); the agent views have no Content tab and
    // none of the document chrome (title, byline) above the agent tabs.
    await page.getByRole('link', {name: 'Sessions', exact: true}).waitFor()
    expect(
      await page
        .locator('a[data-tab="document"]')
        .filter({hasText: /^Home$/})
        .count(),
    ).toBeGreaterThan(0)
    await page.goto(`${env!.web.baseUrl}/new-local-helper/:sessions`)
    await page.getByRole('link', {name: 'Sessions', exact: true}).waitFor()
    expect(await page.getByText('This is an agentic account.', {exact: true}).count()).toBe(0)
    expect(await page.getByRole('link', {name: 'Open home document', exact: true}).count()).toBe(0)
    expect(await page.getByRole('link', {name: 'Content', exact: true}).count()).toBe(0)
    expect(await page.getByRole('link', {name: 'Prompt', exact: true}).count()).toBe(0)
    expect(await page.getByRole('heading', {name: 'New local helper', exact: true}).count()).toBe(0)
    await page.screenshot({path: path.join(tmpdir(), 'seed-agent-home.png')})
    // The prompt's readable domain reference resolves before Resource/discovery sees an account ID.
    await createDocumentUpdate(env!.web.baseUrl, FIXTURE_ACCOUNT, '/agent/guide', [
      {type: 'SetAttributes', attrs: [{key: ['name'], value: 'Fixture agent guide'}]},
      {type: 'MoveBlocks', blocks: ['guide-text'], parent: ''},
      {
        type: 'ReplaceBlock',
        block: {id: 'guide-text', type: 'Paragraph', text: 'Domain guide content loaded', attributes: {}},
      },
    ])
    // The agent's document is its prompt: embed the guide by its readable domain reference.
    await createDocumentUpdate(env!.web.baseUrl, FIXTURE_ACCOUNT, '/new-local-helper', [
      {type: 'MoveBlocks', blocks: ['guide-embed'], parent: ''},
      {
        type: 'ReplaceBlock',
        block: {id: 'guide-embed', type: 'Embed', link: 'hm://hyper.media/agent/guide', attributes: {view: 'Content'}},
      },
    ])
    await page.route('**/api/GetDomain*', async (request) => {
      if (!request.request().url().includes('hyper.media')) return request.continue()
      await request.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          domain: 'hyper.media',
          registeredAccountUid: FIXTURE_ACCOUNT.accountId,
          isGateway: true,
          status: 'success',
          lastCheck: null,
          lastSuccess: null,
          peerId: null,
          lastError: null,
        }),
      })
    })
    await page.goto(`${env!.web.baseUrl}/new-local-helper`)
    await page.getByText('Domain guide content loaded', {exact: true}).first().waitFor()
    // The prompt page of a mounted agent points at its document.
    await page.goto(`${env!.web.baseUrl}/new-local-helper/:settings/prompt`)
    await page.getByText('This agent’s system prompt is its document', {exact: false}).waitFor()
    // The prompt page is a subpage of Settings: a back button, and Settings stays the lit tab.
    await page.getByRole('button', {name: 'Back to agent settings', exact: true}).click()
    await page.waitForURL(`${env!.web.baseUrl}/new-local-helper/:settings`)
    // Settings' Instructions row opens the agent's Home: its instructions are its document.
    await page.getByRole('button', {name: 'Open Home', exact: true}).click()
    await page.waitForURL(`${env!.web.baseUrl}/new-local-helper`)
    await page.screenshot({path: path.join(tmpdir(), 'seed-agent-prompt.png')})
    expect(await page.getByText('failed to parse account hyper.media', {exact: false}).count()).toBe(0)

    expect(errors).toEqual([])
    await page.close()
  }, 120_000)
})
