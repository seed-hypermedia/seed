// Build with `bun exact.mjs ios --sim "$EXACT_SIM"`, then `bun .tests/read-pending-home.mjs`.
import assert from 'node:assert/strict'
import {resolve} from 'node:path'

const app = resolve(import.meta.dirname, '..')
const exact = resolve(app, process.env.EXACT2 ?? '../../../../exact')
process.env.EXACT_APP_DIR = app
const {open, textOf} = await import(resolve(exact, 'scripts/agent.mjs'))
const uid = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno'
const pin = 'bafyreihz35ovqpimzth2l2pbqzclhnvlvsqsnia2ntedawqsmutyi6b2su'
const address = `hm://${uid}/i/mobile-every-seed-address?v=${pin}#Qrxw_QGI[0:6]`
const fallback = 'This reader cannot display the requested range focus.'
const homeTitle = 'Home from the delayed response'
const storage = 'read-pending-home'
let home // The setup drive answers immediately. Each test drive gets its own unreleased gate.
const fixture = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  idleTimeout: 0,
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === '/hm/api/config') return Response.json({registeredAccountUid: uid})
    if (url.pathname !== '/api/Resource') return Response.json({json: {results: []}})
    if (url.searchParams.get('id') !== `hm://${uid}`) return Response.json({json: {type: 'not-found'}})
    if (home) {
      const held = home
      held.sockets.push(req.signal)
      await held.gate.promise
      held.replies++
    }
    return Response.json({json: {type: 'document', document: {version: pin, metadata: {name: homeTitle}, content: []}}})
  },
})
let session
// Don't use `clock data` while Home is held: that waits on the very request the reader must not wait on.
async function until(label, inspect) {
  const deadline = performance.now() + 5000
  let observed
  do {
    const {nodes} = await session.tree()
    const live = nodes.filter((n) => !n.inactive)
    const get = (id) => live.find((n) => n.props.testId === id)
    const value = inspect({live, get, text: (id) => (get(id) ? textOf(nodes, get(id)) : null)})
    if (value) return value
    observed = `title=${get('doc-title')?.props.text ?? '-'} loading=${!!get('doc-loading')} error=${!!get(
      'doc-error',
    )} share=${!!get('share-doc')}`
    await Bun.sleep(50)
  } while (performance.now() < deadline)
  const pending = home?.sockets.filter((socket) => !socket.aborted).length ?? 0
  assert.fail(
    `${label}: ${observed}; Home Resource requests=${home?.sockets.length ?? 0} open=${pending} replies=${
      home?.replies ?? 0
    }`,
  )
}
const rangePane = (label) =>
  until(label, ({live, get, text}) => {
    if (text('doc-error') !== address || !get('share-doc')) return false
    const pane = get('doc-content')
    if (!pane) return false
    const within = live.slice(live.indexOf(pane) + 1)
    const end = within.findIndex((n) => n.depth <= pane.depth)
    const content = end < 0 ? within : within.slice(0, end)
    const retry = content.find((n) => n.props.testId === 'retry')
    return retry && content.includes(get('doc-error')) && content.some((n) => n.props.text === fallback)
      ? {retry: retry.id, share: get('share-doc').id}
      : false
  })
try {
  // Select loopback through the app, not a production hook. Keep only this scratch store across launches.
  session = await open({
    host: 'ios',
    app,
    url: '/me/server',
    storage,
    env: {EXACT_AGENT_STORAGE_FRESH: '1'},
    failFetch: 'https://hyper.media', // Isolate initial setup. No fault injection in either test drive.
  })
  await session.type('me-server-input', fixture.url.origin)
  await session.tap('me-server-connect')
  await session.clock('data')
  await session.clock('settle')
  await until('connect fixture', ({get}) => get('me-saved-0'))
  await session.close()
  session = null

  for (const entry of ['Open site', 'cold range']) {
    home = {gate: Promise.withResolvers(), sockets: [], replies: 0}
    const cold = entry === 'cold range'
    session = await open({host: 'ios', app, storage, url: cold ? '/d/' + encodeURIComponent(address) : '/'})
    if (!cold) {
      // Ensure there really is an outstanding Home request when the user navigates away.
      await until('start Home request', ({get}) => home.sockets.some((s) => !s.aborted) && get('doc-loading'))
      await session.tap('open-site')
      await session.type('site-url', address)
      await session.tap('site-url-open')
    }
    // A cold deep link may skip the covered request altogether; don't require redundant network work.
    const pane = await rangePane(`${entry}: range fallback before releasing Home`)
    await session.tap(pane.retry)
    const retried = await rangePane(`${entry}: range fallback after Retry`)
    await session.tap(retried.share)
    const shares = (await session.state()).pending.filter((p) => p.device?.capability === 'share')
    assert.equal(shares.length, 1)
    const {text, url} = shares[0].device.args
    assert.deepEqual({text, url}, {text: address, url: null})
    await session.tap(`@${shares[0].ticket}`, {choice: 'shared'})
    assert.equal(home.replies, 0)
    home.gate.resolve()
    await session.clock('data')
    await rangePane(`${entry}: late Home response must not replace range`)
    await session.back()
    await session.clock('data')
    await until(`${entry}: Back to fixture Home`, ({text}) => text('doc-title') === homeTitle)
    assert.ok(home.replies > 0, 'expected the loopback Home response by Back')
    console.log(
      `PASS iOS ${entry}: pinned range, Retry and exact Share before releasing Home; Back restored fixture Home`,
    )
    await session.close()
    session = null
  }
} finally {
  home?.gate.resolve()
  try {
    await session?.close()
  } finally {
    fixture.stop(true)
  }
}
