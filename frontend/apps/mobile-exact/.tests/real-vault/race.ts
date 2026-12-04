/** Native real-time regression: timers keep running during browser approval and network work. */
import assert from 'node:assert/strict'
import {mkdir, writeFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {startRealVault} from './server'
import {WebVault, closeBrowser} from './web'

const app = resolve(import.meta.dirname, '../..')
process.env.EXACT_APP_DIR = app
const {open, textOf} = await import(resolve(process.env.EXACT!, 'scripts/agent.mjs'))
const evidence = resolve(app, '.exact/real-vault/race')
await mkdir(evidence, {recursive: true})
const latency = Number(process.env.RACE_LATENCY_MS ?? 0)
let snapshots = 0
let mailboxReads = 0
let mailboxReadsAtFailure = 0
const server = await startRealVault({
  beforeRequest: async (request) => {
    const path = new URL(request.url).pathname
    // RACE_LATENCY_MS: every vault request answers as slowly as a phone talking to a hosted vault, so the
    // post-approval snapshot is still in flight while the app's own timers and status reads keep running.
    if (latency > 0) await Bun.sleep(latency)
    if (path.includes('/api/vault-connect/') && request.method === 'GET') mailboxReads++
    if (path.endsWith('/api/vault') && request.method === 'GET' && request.headers.has('authorization')) {
      if (++snapshots === 1 && latency === 0) {
        mailboxReadsAtFailure = mailboxReads
        return Response.json({error: 'Temporary test outage after approval'}, {status: 503})
      }
    }
  },
})
let s: any
async function until(check: () => Promise<boolean>, label: string) {
  const deadline = Date.now() + 25000 + latency * 20
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(50)
  }
  throw new Error(`Timed out: ${label}`)
}
try {
  const web = await WebVault.open(server.url, `race-${Date.now()}@example.com`, 'Correct-Horse-42', (e) =>
    server.code(e),
  )
  const principal = await web.signUp('Exact E2E')
  const extra = Number(process.env.RACE_ACCOUNTS ?? 6)
  for (let i = 0; i < extra; i++) await web.addAccount(`Remote ${i}`)
  await web.signOut()
  s = await open({
    host: 'ios',
    app,
    url: '/me/vault',
    chrome: 'platform',
    timing: 'platform',
    storage: 'real-vault-race',
    env: {EXACT_AGENT_STORAGE_FRESH: '1'},
  })
  const text = async (id: string) => {
    const {nodes} = await s.tree()
    const node = nodes.find((n: any) => n.props?.testId === id)
    return node ? textOf(nodes, node) : ''
  }
  await until(async () => (await text('vault-mode')) === 'Local', 'local vault')
  const withLocal = process.env.RACE_SKIP_LOCAL !== '1'
  if (withLocal) {
    await s.tap('vault-import')
    await s.type('me-import-text', JSON.stringify({keyB64: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc'}))
    await s.type('me-import-name', 'local-e2e')
    await s.tap('me-import-save')
    await until(async () => (await text('vault-mode')) === 'Local', 'local identity imported')
  }
  await s.type('vault-url', server.url)
  await s.tap('vault-connect')
  await until(async () => (await text('vault-connect-status')) === 'Approve this device', 'pending connection')
  const connectURL = await text('vault-connect-link')
  await until(
    async () => (await s.logs({all: true})).lines.filter((l: string) => /fulfil.*vaultChanged/.test(l)).length >= 2,
    'two empty mailbox polls',
  )
  console.log('Two real-time mailbox polls completed')
  await s.prefer({'visibility-state': 'hidden'})
  await web.approveConnect(connectURL)
  await s.prefer({'visibility-state': 'visible'})
  console.log('Browser approved; native timers continue at real speed')
  let capturedRetry = false
  await until(async () => {
    const failure = await text('vault-connect-failed')
    if (failure) throw new Error(failure)
    if (!capturedRetry && (await text('vault-poll-warning'))) {
      capturedRetry = true
      await s.screenshot(resolve(evidence, 'retrying.png'), true)
    }
    return (await text('vault-mode')) === 'Remote'
  }, 'remote vault')
  await s.screenshot(resolve(evidence, 'connected.png'), true)
  if (latency === 0) {
    assert(snapshots >= 2, 'retried the snapshot after a real HTTP failure')
    assert.equal(mailboxReads, mailboxReadsAtFailure, 'approval mailbox was consumed only once')
  } else {
    assert.equal(capturedRetry, false, 'a slow vault connects without an interrupted attempt')
  }
  assert.equal(
    (await s.state()).resources.meIds.length,
    extra + (withLocal ? 2 : 1),
    'local and all remote identities are available',
  )
  await writeFile(resolve(evidence, 'logs.json'), JSON.stringify(await s.logs({all: true})))
  await s.close()
  s = await open({
    host: 'ios',
    app,
    url: '/me/vault',
    chrome: 'platform',
    timing: 'platform',
    storage: 'real-vault-race',
  })
  await until(async () => (await text('vault-mode')) === 'Remote', 'remote vault after app relaunch')
  assert.equal((await s.state()).resources.meIds.length, extra + (withLocal ? 2 : 1))
  await s.screenshot(resolve(evidence, 'relaunched.png'), true)
  console.log(`PASS native real-time remote vault: ${principal}`)
} catch (error) {
  if (s) {
    await s.screenshot(resolve(evidence, 'failed.png'), true)
    await writeFile(resolve(evidence, 'logs.json'), JSON.stringify(await s.logs({all: true})))
    await writeFile(resolve(evidence, 'state.json'), JSON.stringify(await s.state()))
  }
  throw error
} finally {
  await s?.close()
  await closeBrowser()
  await server.stop()
}
