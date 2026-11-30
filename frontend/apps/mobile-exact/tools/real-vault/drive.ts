/** Actual Exact app + real browser approval + isolated real vault server. */
import assert from 'node:assert/strict'
import {mkdir, writeFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {startRealVault} from './server'
import {WebVault, closeBrowser} from './web'

const host = process.argv[2] ?? 'ios'
const app = resolve(import.meta.dirname, '../..')
process.env.EXACT_APP_DIR = app
const {open, textOf} = await import(resolve(process.env.EXACT!, 'scripts/agent.mjs'))
const evidence = resolve(app, '.exact/real-vault', host)
await mkdir(evidence, {recursive: true})
const server = await startRealVault()
let session: Awaited<ReturnType<typeof open>>
try {
  const web = await WebVault.open(server.url, `native-${Date.now()}@example.com`, 'Correct-Horse-42', (e) =>
    server.code(e),
  )
  const principal = await web.signUp('Exact E2E')
  await web.signOut()
  console.log('Real vault account created; browser signed out')
  session = await open({
    host,
    app,
    webDist: resolve(app, 'target/web-dist'),
    url: '/me/vault',
    storage: 'real-vault-e2e',
    env: {EXACT_AGENT_STORAGE_FRESH: '1'},
    ...(host === 'ios' ? {chrome: 'platform'} : {}),
  })
  const s = session
  const settle = async () => {
    await s.clock('data')
    await s.clock('settle')
  }
  const text = async (id: string) => {
    const {nodes} = await s.tree()
    return textOf(nodes, await s.find(id, true, true, nodes))
  }
  await settle()
  assert.equal(await text('vault-mode'), 'Local')
  await s.type('vault-url', server.url)
  await s.tap('vault-connect')
  await settle()
  assert.equal(await text('vault-connect-status'), 'Approve this device')
  const connectURL = await text('vault-connect-link')
  await s.screenshot(resolve(evidence, 'pending.png'), host === 'ios')
  await s.prefer({'visibility-state': 'hidden'})
  try {
    await web.approveConnect(connectURL)
  } catch (error) {
    await web.screenshot(resolve(evidence, 'browser-failed.png'))
    console.error('Browser failure:', new URL(web.page.url()).pathname, await web.page.locator('body').innerText())
    throw error
  }
  console.log('Real browser sign-in and device approval passed')
  await s.prefer({'visibility-state': 'visible'})
  await s.clock('+2000')
  await settle()
  await s.screenshot(resolve(evidence, 'returned.png'), host === 'ios')
  assert.equal(await text('vault-connect-status'), 'Connected')
  await s.clock('+2000')
  await settle()
  assert.equal(await text('vault-mode'), 'Remote')
  await s.screenshot(resolve(evidence, 'connected.png'), host === 'ios')
  console.log(`PASS ${host}: browser login → approval → remote vault (${principal})`)
} catch (error) {
  if (session) {
    await writeFile(resolve(evidence, 'failure-log.json'), JSON.stringify(await session.logs({all: true})))
    await writeFile(resolve(evidence, 'failure-state.json'), JSON.stringify(await session.state()))
  }
  throw error
} finally {
  await session?.close()
  await closeBrowser()
  await server.stop()
}
