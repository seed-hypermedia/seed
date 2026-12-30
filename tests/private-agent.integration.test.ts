import {spawn, type ChildProcess} from 'node:child_process'
import {createServer, type Server} from 'node:http'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {chromium, type Browser} from 'playwright'
import {afterAll, beforeAll, expect, it, vi} from 'vitest'
import {
  createSeedClient,
  unpackHmId,
  createDocumentBlobs,
  clientBuiltDocumentUpdateBlobs,
  resolveDocumentState,
} from '../frontend/packages/client/src'
import {createProfile, nobleKeyPairFromSeed} from '../frontend/packages/client/src/blobs'
import {FIXTURE_ACCOUNT} from '../frontend/apps/cli/src/test/fixture-seed'
import {postSignedAgentAction, signAgentActionWith} from '../frontend/packages/ui/src/agents/client'
import type {UnsignedAgentAction} from '../apps/protocol/src'
import {setupTestEnv, type TestEnv} from './integration'
import {installFixtureIdentity} from './integration/agent-identity'

const accountUid = FIXTURE_ACCOUNT.accountId
const signer = nobleKeyPairFromSeed(FIXTURE_ACCOUNT.keyPair.privateKey)
const agentUrl = 'http://127.0.0.1:59435'
const send = async (action: UnsignedAgentAction) =>
  postSignedAgentAction(agentUrl, await signAgentActionWith({signer, accountUid, delegation: null, action}))
let owner: TestEnv | undefined
let hosted: TestEnv | undefined
let browser: Browser | undefined
let agent: ChildProcess | undefined
let model: Server | undefined
const agentData = mkdtempSync(path.join(tmpdir(), 'private-agent-'))
const prompts: string[] = []
let guide: Awaited<ReturnType<typeof createDocumentBlobs>>

beforeAll(async () => {
  owner = await setupTestEnv({
    isolated: true,
    webPort: 3497,
    daemonHttpPort: 59431,
    daemonGrpcPort: 59432,
    daemonP2pPort: 59433,
    agentServerUrl: agentUrl,
    skipBuild: process.env.SKIP_BUILD === 'true',
  })
  hosted = await setupTestEnv({
    isolated: true,
    webPort: 3498,
    daemonHttpPort: 59441,
    daemonGrpcPort: 59442,
    daemonP2pPort: 59443,
    serverMode: true,
    skipBuild: true,
  })
  const profile = await createProfile(signer, {name: 'Private team', private: true}, Date.now())
  await createSeedClient(owner.web.baseUrl).publish({blobs: [{cid: profile.cid.toString(), data: profile.data}]})
  guide = await createDocumentBlobs(signer, {
    space: accountUid,
    path: '/team-guide',
    ops: [
      {type: 'SetAttributes', attrs: [{key: ['name'], value: 'Team guide'}]},
      {type: 'MoveBlocks', blocks: ['welcome'], parent: ''},
      {
        type: 'ReplaceBlock',
        block: {id: 'welcome', type: 'Paragraph', text: 'Help the team plan its weekly meetings.', attributes: {}},
      },
    ],
  })
  await createSeedClient(owner.web.baseUrl).publish({blobs: guide.blobs})
  model = createServer(async (req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, {'content-type': 'application/json'})
      res.end(JSON.stringify({data: [{id: 'test', object: 'model', owned_by: 'test'}]}))
      return
    }
    let body = ''
    for await (const chunk of req) body += chunk
    prompts.push(body)
    res.writeHead(200, {'content-type': 'text/event-stream'})
    for (const item of [
      {delta: {role: 'assistant', content: 'Ready to help.'}, finish_reason: null},
      {delta: {}, finish_reason: 'stop'},
    ]) {
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'chat-1',
            object: 'chat.completion.chunk',
            model: 'test',
            choices: [{index: 0, ...item}],
          }) +
          '\n\n',
      )
    }
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>((resolve) => model!.listen(0, '127.0.0.1', resolve))
  const modelPort = (model.address() as import('node:net').AddressInfo).port
  agent = spawn('bun', ['src/main.ts'], {
    cwd: path.resolve(__dirname, '../apps'),
    env: {
      ...process.env,
      SEED_APPS_HTTP_HOSTNAME: '127.0.0.1',
      SEED_APPS_HTTP_PORT: '59435',
      SEED_APPS_DB_PATH: path.join(agentData, 'agents.sqlite'),
      SEED_APPS_DATA_DIR: agentData,
      SEED_APPS_HM_SERVER_URL: hosted.web.baseUrl,
      // A separate local file gateway must not select the trusted desktop API transport.
      SEED_APPS_IPFS_SERVER_URL: 'http://127.0.0.1:59441',
      SEED_APPS_DEFAULT_PROMPT_URL: 'hm://' + accountUid + '/team-guide',
      SEED_APPS_TITLE_GENERATION: 'false',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  agent.stderr?.on('data', (data) => console.error('[private agent]', String(data)))
  await vi.waitFor(async () => expect((await fetch(agentUrl + '/agents/api/health')).ok).toBe(true), {timeout: 30000})
  await send({_: 'SetSecret', name: 'test-key', value: new TextEncoder().encode('unused')})
  await send({
    _: 'SetModelProvider',
    name: 'test',
    provider: {type: 'custom', baseUrl: 'http://127.0.0.1:' + modelPort, secretRefs: {apiKey: 'test-key'}},
  })
  browser = await chromium.launch({headless: true, slowMo: process.env.AGENT_VIDEO_DIR ? 260 : 0})
}, 600000)

afterAll(async () => {
  await browser?.close()
  if (agent && agent.exitCode === null) {
    const closed = new Promise<void>((resolve) => agent!.once('exit', () => resolve()))
    agent.kill('SIGTERM')
    await closed
  }
  model?.close()
  await hosted?.cleanup()
  await owner?.cleanup()
  rmSync(agentData, {recursive: true, force: true})
})

it('creates a private hosted agent with an explicit grant and reads the mount as the agent on its first turn', async () => {
  const page = await browser!.newPage({
    viewport: {width: 1280, height: 900},
    ...(process.env.AGENT_VIDEO_DIR
      ? {recordVideo: {dir: process.env.AGENT_VIDEO_DIR, size: {width: 1280, height: 900}}}
      : {}),
  })
  page.setDefaultTimeout(15000)
  try {
    await page.goto(owner!.web.baseUrl)
    await installFixtureIdentity(page)
    await page.reload()
    await page.getByRole('button', {name: 'Open sidebar', exact: true}).click()
    await page.getByRole('button', {name: 'Create root document', exact: true}).click()
    await page.getByRole('menuitem', {name: 'Agent', exact: true}).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Name', {exact: true}).fill('Private helper')
    const create = dialog.getByRole('button', {name: 'Create Agent', exact: true})
    await dialog.getByText(/read and write every document/).waitFor()
    expect(await create.isDisabled()).toBe(true)
    await dialog.getByRole('radio', {name: /The whole space/}).click()
    await create.click()
    await page.waitForURL(owner!.web.baseUrl + '/private-helper')
    const agentId = 'hm://' + accountUid + '/private-helper'
    await page.getByRole('link', {name: 'Settings', exact: true}).waitFor()
    await page.getByText('Help the team plan its weekly meetings.', {exact: true}).first().waitFor()
    const result = await send({_: 'GetAgent', agentId})
    expect(result).toMatchObject({agent: {id: agentId}})
    const remote = createSeedClient(hosted!.web.baseUrl)
    expect(await remote.request('StrictAccount', accountUid)).toMatchObject({isPrivate: true})
    expect(await remote.request('Resource', unpackHmId(agentId)!)).toMatchObject({
      type: 'error',
      message: expect.stringMatching(/permission.denied/i),
    })
    await remote.publish({blobs: guide.blobs})
    // The same owner and the same server cannot lend this grant to another agent.
    const other = await send({_: 'CreateSigningIdentity', label: 'Outside agent'})
    if (other._ !== 'CreateSigningIdentityResponse') throw new Error('Missing second identity')
    const otherDoc = await createDocumentBlobs(signer, {
      space: accountUid,
      path: '/outside',
      ops: [
        {
          type: 'SetAttributes',
          attrs: [
            {key: ['name'], value: 'Outside'},
            {key: ['type'], value: 'hm://hyper.media/agent'},
            {key: ['agentServerUrl'], value: agentUrl},
          ],
        },
      ],
    })
    await remote.publish({blobs: otherDoc.blobs})
    await expect(
      send({
        _: 'CreateAgent',
        definition: {
          name: 'Outside',
          modelProvider: 'test',
          model: 'test',
          tools: [],
          systemPrompt: 'No access',
          signingKey: other.identity.name,
        },
        mount: {documentId: 'hm://' + accountUid + '/outside'},
      }),
    ).rejects.toMatchObject({status: 403, message: expect.stringMatching(/cannot read its document/)})
    // Only the mounted document on the remote node has this instruction. The definition
    // saved with CreateAgent and the owner's original document both still have the guide.
    const state = await resolveDocumentState(createSeedClient(owner!.web.baseUrl), agentId)
    const instruction = 'A private instruction added after registration'
    const updated = await clientBuiltDocumentUpdateBlobs({
      signer,
      account: accountUid,
      path: '/private-helper',
      state,
      ops: [
        {type: 'MoveBlocks', blocks: ['secret'], parent: ''},
        {type: 'ReplaceBlock', block: {id: 'secret', type: 'Paragraph', text: instruction, attributes: {}}},
      ],
    })
    await remote.publish({blobs: updated.blobs})
    await page.getByText('New Chat with Private helper', {exact: true}).click()
    const composer = page.locator('[contenteditable=true]:visible').last()
    await composer.click()
    await page.keyboard.type('Can you help me prepare for the meeting?')
    await page.keyboard.press('Enter')
    await page.getByText('Ready to help.', {exact: true}).first().waitFor({timeout: 30000})
    expect(
      prompts.some((body) => body.includes(instruction) && body.includes('Help the team plan its weekly meetings.')),
    ).toBe(true)
    if (process.env.AGENT_VIDEO_DIR) await page.waitForTimeout(1800)
    await page.close()
    const sessions = await send({_: 'ListSessions', agentId})
    if (result._ !== 'GetAgentResponse' || sessions._ !== 'ListSessionsResponse' || !sessions.sessions[0])
      throw new Error('Expected a registered agent and a first session')
    const sessionId = sessions.sessions[0].id
    const read = await send({
      _: 'InvokeSessionTool',
      sessionId,
      verb: 'read',
      input: {address: agentId},
      continueAgent: false,
    })
    if (read._ !== 'InvokeSessionToolResponse') throw new Error('Expected a read result')
    expect(read.error).toBeUndefined()
    expect(JSON.stringify(read.output)).toContain(instruction)
    // Switch just the primary identity. Keeping the original key enabled must not allow
    // an automatic retry as the more privileged account or reuse its cached instructions.
    const primary = result.agent.definition.signingKey
    if (!primary) throw new Error('No primary signing identity')
    const switched = await send({
      _: 'UpdateAgent',
      agentId,
      definition: {
        ...result.agent.definition,
        signingKeys: [primary, other.identity.name],
        signingKey: other.identity.name,
      },
    })
    expect(switched).toMatchObject({agent: {definition: {signingKey: other.identity.name}}})
    await expect(send({_: 'GetSession', sessionId})).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/cannot read its document/),
    })
  } catch (error) {
    if (!page.isClosed()) console.log('Private UI:', await page.locator('body').innerText())
    throw error
  } finally {
    await page.close()
  }
}, 120000)
