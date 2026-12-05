// On macOS with the pinned Exact checkout, build `bun exact.mjs ios --sim "$EXACT_SIM"`,
// then run `bun .tests/read-covered-history.mjs` with the same EXACT_SIM.
import assert from 'node:assert/strict'
import {resolve} from 'node:path'

const app = resolve(import.meta.dirname, '..')
const exact = resolve(app, process.env.EXACT2 ?? '../../../../exact')
process.env.EXACT_APP_DIR = app
const {open, textOf} = await import(resolve(exact, 'scripts/agent.mjs'))
const uid = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno'
const version = 'bafyreihz35ovqpimzth2l2pbqzclhnvlvsqsnia2ntedawqsmutyi6b2su'
const address = `hm://${uid}/covered-a?v=${version}`
const cover = `hm://${uid}/cover-b`
const homeTitle = 'Covered-address fixture Home'
const coverTitle = 'Cover document B'
const storage = 'read-covered-history'
let gate = Promise.withResolvers()
let holding = false
let aRequests = 0
let heldRequests = 0
let releasedReplies = 0
const json = (value) => Response.json({json: value})
const doc = (name) => json({type: 'document', document: {version, metadata: {name}, content: []}})
const fixture = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  idleTimeout: 0,
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === '/hm/api/config') return Response.json({registeredAccountUid: uid})
    if (url.pathname !== '/api/Resource') return json({results: []})
    const id = url.searchParams.get('id')
    if (id === `hm://${uid}`) return doc(homeTitle)
    if (id === cover) return doc(coverTitle)
    if (id === address) {
      aRequests++
      if (holding) {
        heldRequests++
        await gate.promise
        releasedReplies++
      }
    }
    return json({type: 'not-found'})
  },
})
let session

// Read the active tree without clock(data), which would wait on A's held response.
async function until(label, inspect) {
  const deadline = performance.now() + 5000
  let observed
  do {
    const {nodes} = await session.tree()
    const live = nodes.filter((n) => !n.inactive && !n.hidden)
    const get = (id) => live.find((n) => n.props.testId === id)
    const text = (node) => (node ? textOf(nodes, node, true) : null)
    const byId = new Map(nodes.map((n) => [n.id, n]))
    function within(node, ancestor) {
      if (!ancestor) return false
      for (let parent = byId.get(node?.parent); parent; parent = byId.get(parent.parent)) {
        if (parent === ancestor) return true
      }
      return false
    }
    const selected = live.find((n) => n.props.accessibilityRole === 'tab' && n.props.accessibilitySelected === true)
    const tab = selected?.props.testId
    const panel = live.find(
      (n) => n.props.accessibilityRole === 'tabpanel' && n.props.id === selected?.props.accessibilityControls,
    )
    const pane = get('doc-content')
    const screen = byId.get(pane?.parent)
    const value = inspect({get, text, live, within, tab, panel, pane, screen})
    if (value) return value
    observed = `tab=${tab ?? '-'} panel=${panel?.props.id ?? '-'} title=${
      text(get('doc-title')) ?? '-'
    } loading=${!!get('doc-loading')} error=${text(get('doc-error')) ?? '-'} share=${!!get('share-doc')}`
    await Bun.sleep(50)
  } while (performance.now() < deadline)
  assert.fail(`${label}: ${observed}; A requests=${aRequests} held=${heldRequests} released replies=${releasedReplies}`)
}

const readerTitle = (title) =>
  until(
    `Read shows ${title}`,
    ({get, text, within, tab, panel, pane}) =>
      tab === 'tab-read' && within(pane, panel) && text(get('doc-title')) === title,
  )
const agentsRoot = () =>
  until(
    'Agents root selected',
    ({get, within, tab, panel}) =>
      tab === 'tab-agents' && within(get('agents-placeholder'), panel) && !get('doc-content'),
  )
const errorPane = (label, expectedTab) =>
  until(label, ({get, text, live, within, tab, panel, pane, screen}) => {
    const error = get('doc-error')
    const share = get('share-doc')
    if (tab !== expectedTab || !within(pane, panel) || !within(error, pane) || text(error) !== address || !share)
      return false
    // Match Retry in this pane: the covered Read visit can also have a StatusLine.
    const retry = live.find((n) => n.props.testId === 'retry' && within(n, pane) && text(n) === 'Retry')
    return retry && within(share, screen) && share
  })

async function openSite(value) {
  await session.tap('open-site')
  await session.type('site-url', value)
  await session.tap('site-url-open')
}

try {
  session = await open({
    host: 'ios',
    app,
    url: '/me/server',
    storage,
    env: {EXACT_AGENT_STORAGE_FRESH: '1'},
    failFetch: 'https://hyper.media', // Isolate setup only. The actual drive uses the saved loopback server.
  })
  await session.type('me-server-input', fixture.url.origin)
  await session.tap('me-server-connect')
  await session.clock('data')
  await session.clock('settle')
  await until('save loopback server', ({get}) => get('me-saved-0'))
  await session.close()
  session = null

  for (const entry of process.argv.slice(2).length ? process.argv.slice(2) : ['swipe', 'agents']) {
    assert.ok(['swipe', 'agents'].includes(entry))
    gate = Promise.withResolvers()
    holding = false
    aRequests = heldRequests = releasedReplies = 0
    session = await open({
      host: 'ios',
      app,
      storage,
      url: '/',
      ...(entry === 'swipe' ? {chrome: 'platform', touch: 'drag'} : {}),
    })
    await readerTitle(homeTitle)
    if (entry === 'swipe') await session.type('app', address)
    else await openSite(address)
    await errorPane('A settled to its exact error in Read', 'tab-read')
    assert.ok(aRequests > 0, 'A must have settled from a real Resource response, not an address-parse error')
    const readsBeforeCover = aRequests
    if (entry === 'swipe') await session.type('app', cover)
    else await openSite(cover)
    await readerTitle(coverTitle)

    holding = true
    if (entry === 'swipe') {
      await session.clock('settle')
      // UIKit reveals the existing covered tree during an interactive pop, *before* Back runs.
      const {nodes} = await session.tree()
      assert.ok(
        nodes.some((n) => n.inactive && n.props.text === address),
        'covered A must already render its exact error address',
      )
      assert.equal(aRequests, readsBeforeCover, 'no request to populate the pane under the finger')
      assert.ok(
        (
          await session.carrier.touches.ask(
            {op: 'drag', point: [4, 310], to: [360, 310], press: 0.1, hold: 0, velocity: 600},
            10000,
          )
        ).done,
      )
      await session.clock('settle')
      assert.equal((await session.state()).navigation?.url, '/d/' + encodeURIComponent(address))
    } else {
      await session.tap('tab-agents')
      await agentsRoot()
      // Warm hm:// delivery goes through app.json’s native protocol handler and the root navigate= action.
      // go() only matches another tab's top; A is under B, so the new document visit belongs to Agents.
      await session.type('app', address)
    }
    const share = await errorPane(`${entry}: A visible before release`, entry === 'swipe' ? 'tab-read' : 'tab-agents')
    await session.tap(share.id)
    const shares = (await session.state()).pending.filter((p) => p.device?.capability === 'share')
    assert.equal(shares.length, 1)
    const {text, url} = shares[0].device.args
    assert.deepEqual({text, url}, {text: address, url: null})
    await session.tap(`@${shares[0].ticket}`, {choice: 'shared'})
    assert.equal(releasedReplies, 0, 'restoring A must not wait for its next response')
    if (entry === 'swipe') assert.ok(heldRequests > 0, 'Back must be tested during the outstanding reload')

    gate.resolve()
    if (entry === 'agents') {
      await session.back()
      await agentsRoot()
      await session.tap('tab-read')
      await readerTitle(coverTitle)
    }
    console.log(
      `PASS iOS ${entry}: A kept its exact address, Retry and Share before release; requests=${aRequests} held=${heldRequests}`,
    )
    await session.close()
    session = null
  }
} finally {
  gate.resolve()
  try {
    await session?.close()
  } finally {
    fixture.stop(true)
  }
}
