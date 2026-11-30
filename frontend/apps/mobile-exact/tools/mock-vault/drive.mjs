// Browser approval needs the generated token; Contract `request` only takes literal JSON.
// Run after ./exact.mjs test <host>, with the combined test server (or serve.ts) running.
import assert from 'node:assert/strict'
import {mkdir} from 'node:fs/promises'
import {homedir} from 'node:os'
import {resolve} from 'node:path'

const host = process.argv[2] ?? 'web'
const app = resolve(import.meta.dirname, '../..')
process.env.EXACT_APP_DIR = app
const exact = process.env.EXACT ?? resolve(homedir(), 'Code/exact')
const {open, textOf} = await import(resolve(exact, 'scripts/agent.mjs'))
const shots = resolve(homedir(), '.local/state/seed-mobile-exact/screenshots/vault')
await mkdir(shots, {recursive: true})
const base = 'http://127.0.0.1:4790/vault'
async function control(path, body = {}) {
  const response = await fetch(`${base}/__test/${path}`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body),
  })
  assert.equal(response.status, 200)
  return response.json()
}
async function session(run) {
  await control('reset')
  const s = await open({
    host,
    app,
    webDist: resolve(app, 'target/web-dist'),
    url: '/me/vault',
    storage: 'vault-remote-drive',
    seed: 42,
    env: {EXACT_AGENT_STORAGE_FRESH: '1'},
    ...(host === 'ios' ? {chrome: 'platform'} : {}),
  })
  async function text(id) {
    const {nodes} = await s.tree()
    return textOf(nodes, await s.find(id, true, true, nodes))
  }
  async function expectText(id, value) {
    assert.equal(await text(id), value, id)
  }
  async function settle() {
    await s.clock('data')
    await s.clock('settle')
  }
  async function shot(name) {
    await s.screenshot(resolve(shots, `${host}-${name}-light.png`), host === 'ios')
    await s.prefer({'color-scheme': 'dark'})
    await s.screenshot(resolve(shots, `${host}-${name}-dark.png`), host === 'ios')
    await s.prefer({'color-scheme': 'light'})
  }
  async function approve(options = {}) {
    await s.type('vault-url', base)
    await s.tap('vault-connect')
    await settle()
    await expectText('vault-connect-status', 'Approve this device')
    const url = new URL(await text('vault-connect-link'))
    await control('approve', {token: new URLSearchParams(url.hash.slice(1)).get('token'), ...options})
    await s.clock('+2000')
    await s.clock('data')
  }
  try {
    await settle()
    await run({s, text, expectText, settle, shot, approve})
  } catch (e) {
    console.error(JSON.stringify(await s.logs()))
    throw e
  } finally {
    await s.close()
  }
}

await session(async ({s, expectText, settle, shot, approve}) => {
  await expectText('vault-mode', 'Local')
  await shot('local')
  await s.type('vault-url', base)
  await s.tap('vault-connect')
  await settle()
  await shot('connect')
  await s.tap('vault-connect-cancel')
  await settle()
  await approve()
  await expectText('vault-connect-status', 'Connected')
  await s.clock('+2000')
  await settle()
  await expectText('vault-mode', 'Remote')
  await shot('remote')
  await s.back()
  await settle()
  await expectText('me-current-name', 'remote-alice')
  await s.type('app', '/me/vault')
  await settle()
  await control('configure', {conflicts: 1})
  await s.tap('vault-import')
  await settle()
  await s.type('me-import-text', JSON.stringify({keyB64: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc'}))
  await s.type('me-import-name', 'phone')
  await s.clock('data')
  await s.tap('me-import-save')
  await settle()
  await s.tap('vault-sync')
  await settle()
  const remote = await control('state')
  assert(remote.names.includes('phone'), 'local import uploaded')
  assert(remote.writes >= 2, '409 refetched and retried')
  await s.prefer({'visibility-state': 'hidden'})
  await control('remote-add')
  const readsBefore = (await control('state')).reads
  await s.clock('+30000')
  await settle()
  assert.equal((await control('state')).reads, readsBefore, 'background sync stays paused')
  await s.prefer({'visibility-state': 'visible'})
  await settle()
  await s.back()
  await settle()
  assert(await s.find('me-id-remote-bob'), 'remote change appears in Me')
  await s.type('app', '/me/vault')
  await settle()
  await control('configure', {corruptDEK: true})
  await s.tap('vault-sync')
  await settle()
  await expectText('vault-sync-error', 'Failed to decrypt wrapped DEK for the remote credential.')
  await shot('sync-error')
  await control('configure', {corruptDEK: false})
  await s.tap('vault-sync')
  await settle()
  assert.equal(await s.find('vault-sync-error', false), undefined)
  await s.tap('vault-lock')
  await settle()
  await shot('locked')
  await s.tap('vault-unlock')
  await settle()
  await expectText('vault-mode', 'Remote')
  await s.tap('vault-local')
  await settle()
  await expectText('vault-mode', 'Local')
  console.log(
    `${host}: connect, Me identities, 409, upload/download, wrong remote key, lock and local disconnect passed`,
  )
})
await session(async ({s, expectText, settle, shot, approve}) => {
  await approve({wrongKey: true})
  await expectText('vault-connect-failed', 'Failed to decrypt vault connect payload.')
  await shot('connect-error')
  await s.tap('vault-connect-cancel')
  await settle()
  await expectText('vault-mode', 'Local')
  await approve()
  await expectText('vault-connect-status', 'Connected')
  await s.clock('+2000')
  await settle()
  await s.tap('vault-logout')
  await settle()
  await s.tap('vault-logout-confirm')
  await settle()
  await expectText('vault-mode', 'Local')
  assert(await s.find('vault-empty'))
  console.log(`${host}: wrong mailbox key, retry, and confirmed logout passed`)
})
