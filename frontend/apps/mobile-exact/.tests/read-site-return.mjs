// With the pinned Exact iOS app already built, run `bun .tests/read-site-return.mjs` on its EXACT_SIM.
import assert from 'node:assert/strict'
import {resolve} from 'node:path'

const app = resolve(import.meta.dirname, '..')
const exact = resolve(app, process.env.EXACT2 ?? '../../../../exact')
process.env.EXACT_APP_DIR = app
const {open, textOf} = await import(resolve(exact, 'scripts/agent.mjs'))

// Give the configured servers a different home UID so their legitimate home traffic cannot mask a leak.
const uid = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno'
const homeUid = 'z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB'
const version = 'bafyreihz35ovqpimzth2l2pbqzclhnvlvsqsnia2ntedawqsmutyi6b2su'
const address = `hm://${uid}/site-return?v=${version}`
const peer = `hm://${homeUid}/agents-handoff`
const docRoute = '/d/' + encodeURIComponent(address)
const dirRoute = '/dir/' + uid
const noStore = {headers: {'Cache-Control': 'no-store'}}
const json = (value) => Response.json({json: value}, noStore)
const doc = (name) =>
  json({type: 'document', document: {version, metadata: {name, summary: `${name} body`}, authors: [], content: []}})

function fixture(name) {
  const requests = []
  const site = {requests}
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url)
      requests.push(url)
      const id = url.searchParams.get('id')
      if (url.pathname === '/hm/api/config') {
        await site.validation?.hold(req)
        return Response.json({registeredAccountUid: name === 'Gateway' ? uid : homeUid}, noStore)
      }
      if (url.pathname === '/api/Resource') {
        if (id === address) {
          if (site.target) await site.target.hold(req)
          else if (site.status) return new Response(null, {...noStore, status: site.status})
          return doc(`${name} target`)
        }
        if (id === peer) return doc(`${name} peer`)
        if (id === `hm://${homeUid}`) return doc(`${name} home`)
        return json({type: 'not-found'})
      }
      if (url.pathname === '/api/Account') return json({metadata: {name: `${name} directory`}})
      if (url.pathname === '/api/Query') {
        const includes = JSON.parse(url.searchParams.get('includes') ?? '[]')
        if (includes.some((i) => i.space === uid && i.mode === 'AllDescendants')) {
          return json({results: [{id: {uid, path: ['child']}, metadata: {name: `${name} only row`}}]})
        }
      }
      return json({results: []})
    },
  })
  return Object.assign(site, {origin: server.url.origin, stop: () => server.stop(true)})
}

function gate() {
  const {promise, resolve: release} = Promise.withResolvers()
  const sockets = []
  let released = false
  return {
    hold(req) {
      sockets.push(req.signal)
      return promise
    },
    get pending() {
      return !released && sockets.some((signal) => !signal.aborted)
    },
    release() {
      released = true
      release()
    },
  }
}

let session
async function view() {
  const {nodes} = await session.tree()
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const live = nodes.filter((n) => !n.inactive && !n.hidden && !n.unshown)
  function within(node, ancestor) {
    if (!ancestor) return false
    for (let n = node; n; n = byId.get(n.parent)) if (n === ancestor) return true
    return false
  }
  const tab = live.find((n) => n.props.accessibilityRole === 'tab' && n.props.accessibilitySelected === true)
  const panel = live.find(
    (n) => n.props.accessibilityRole === 'tabpanel' && n.props.id === tab?.props.accessibilityControls,
  )
  const get = (id, root = panel) => live.find((n) => n.props.testId === id && within(n, root))
  const text = (n) => (n ? textOf(nodes, n, true) : null)
  const list = get('directory-list')
  const content = get('doc-content')
  const screen = byId.get((list ?? content)?.parent)
  const error = get('doc-error', content)
  const selected = live.find(
    (n) => n.props.testId?.startsWith('me-saved-') && n.props.accessibilityChecked === true && within(n, panel),
  )
  return {
    tab: tab?.props.testId,
    server: text(selected),
    serverInput: !!get('me-server-input'),
    agentsRoot: !!get('agents-placeholder'),
    directoryMounted: !!list,
    directory: text(get('directory-title', screen)),
    row: text(get('dir-row-1', list)),
    title: text(get('doc-title', screen)),
    summary: text(get('doc-summary', content)),
    loading: !!get('doc-loading', content),
    address: text(error),
    message: error ? text(content) : null,
  }
}

async function until(label, predicate) {
  const deadline = performance.now() + 5000
  let v
  do {
    v = await view()
    if (predicate(v)) return v
    // Poll actual UI/HTTP state; do not use the data clock while a response is held.
    await session.clock('+1')
    await Bun.sleep(30)
  } while (performance.now() < deadline)
  assert.fail(`${label}: ${JSON.stringify(v)}`)
}

const tap = (id) => session.tap(id)
const data = () => session.clock('data')
const read = (v) => v.tab === 'tab-read'
const readerDoc = (v, title) => read(v) && v.title === title && v.summary === `${title} body` && !v.address
const readerError = (v, status) =>
  read(v) && v.address === address && v.message?.includes(`The server answered ${status}.`)
const gatewayDirectory = (v) => read(v) && v.directory === 'Gateway directory' && v.row === 'Gateway only row'
const route = async (expected) => assert.equal((await session.state()).navigation?.url, expected)
const selectedServer = (site) => until(`selected ${site.origin}`, (v) => v.server?.includes(site.origin))

async function connect(site) {
  await session.type('me-server-input', site.origin)
  await tap('me-server-connect')
}

async function serverPicker() {
  await tap('tab-me')
  await until('Me selected', (v) => v.tab === 'tab-me')
  if (!(await view()).serverInput) await tap('me-server')
  await until('server picker', (v) => v.serverInput)
}

async function start(mode, site, name) {
  const storage = `read-site-return-${mode}`
  session = await open({
    host: 'ios',
    app,
    storage,
    url: '/me/server',
    env: {EXACT_AGENT_STORAGE_FRESH: '1'},
    failFetch: 'https://hyper.media',
  })
  await connect(site)
  await data()
  await selectedServer(site)
  await session.close()
  session = await open({host: 'ios', app, storage, url: '/'})
  await until(`${name} home`, (v) => readerDoc(v, `${name} home`))
}

async function openSite(value) {
  await tap('open-site')
  await session.type('site-url', value)
  await tap('site-url-open')
}

async function directory(a, b, gateway) {
  await start('directory', a, 'A')
  await tap('tab-agents')
  await until('Agents root', (v) => v.tab === 'tab-agents' && v.agentsRoot)
  await session.type('app', peer)
  await until('warm Agents document', (v) => v.tab === 'tab-agents' && v.title === 'A peer')
  await tap('tab-read')
  await until('Read selected', read)
  await openSite(`${gateway.origin}/hm/${uid}/site-return?v=${version}`)
  await until('explicit gateway document', (v) => readerDoc(v, 'Gateway target'))
  await tap('open-directory')
  await until('initial gateway Directory', gatewayDirectory)
  await route(dirRoute)
  const targetReads = () =>
    gateway.requests.filter((u) => u.pathname === '/api/Resource' && u.searchParams.get('id') === address).length
  const initialReads = targetReads()
  assert.ok(initialReads > 0, 'expected the gateway to serve the explicit pinned document')

  // Directory is a native modal; a warm protocol handoff to the other tab's top leaves the sheet on Read.
  const handoff = Bun.spawnSync(['xcrun', 'simctl', 'openurl', process.env.EXACT_SIM, peer])
  assert.equal(handoff.exitCode, 0, handoff.stderr.toString())
  await until('protocol selected Agents', (v) => v.tab === 'tab-agents' && v.title === 'A peer')
  await session.back()
  await until('back to Agents root', (v) => v.tab === 'tab-agents' && v.agentsRoot)
  await serverPicker()
  await connect(b)
  await selectedServer(b)

  await tap('tab-read')
  const returned = await until('Read Directory active after server change', (v) => read(v) && v.directoryMounted)
  await route(dirRoute)
  assert.ok(gatewayDirectory(returned), `gateway Directory must retain its row on return: ${JSON.stringify(returned)}`)
  await data()
  const settled = await view()
  assert.ok(gatewayDirectory(settled), `gateway Directory after settling: ${JSON.stringify(settled)}`)
  const leaked = b.requests.filter(
    (url) => url.pathname.includes(uid) || [...url.searchParams.values()].some((value) => value.includes(uid)),
  )
  assert.deepEqual(
    leaked.map((url) => url.pathname + url.search),
    [],
    'B must not receive gateway UID traffic (including Account and Query)',
  )
  assert.equal(targetReads(), initialReads, 'returning to Directory must not refetch its covered document')
  console.log('PASS iOS directory: retained gateway row with no cross-origin or covered document requests on return')
}

async function plain(a, b) {
  // Prime different errors for the exact same originless address, in a fresh native session/store.
  a.status = 410
  b.status = 409
  await start('plain', b, 'B')
  await openSite(address)
  await until('B 409', (v) => readerError(v, 409))
  await serverPicker()
  await connect(a)
  await selectedServer(a)
  await tap('tab-read')
  await until('A 410', (v) => readerError(v, 410))
  await route(docRoute)

  await serverPicker()
  b.validation = gate()
  await connect(b)
  await until('B validation pending', () => b.validation.pending)
  await tap('tab-read')
  await until('A is still selected while validation is held', (v) => readerError(v, 410))
  assert.ok(b.validation.pending, 'B validation must still be in flight on Read')

  b.target = gate()
  b.validation.release()
  await until('B pinned Resource pending', () => b.target.pending)
  const pending = await view()
  await route(docRoute)
  // While B has not replied, allow its own previous error or a neutral loading pane, never A's result.
  assert.ok(
    read(pending) && (readerError(pending, 409) || (pending.loading && !pending.address && !pending.summary)),
    `Read showed a stale result while B was pending: ${JSON.stringify(pending)}`,
  )
  assert.ok(b.target.pending, 'the B response must still be held at the pending assertion')
  b.target.release()
  await data()
  await until('B target after release', (v) => readerDoc(v, 'B target'))
  await route(docRoute)
  console.log('PASS iOS plain: same address followed B without showing A while B was pending')
}

const cases = {directory, plain}
const modes = process.argv.slice(2)
for (const mode of modes.length ? modes : Object.keys(cases)) {
  assert.ok(Object.hasOwn(cases, mode), `unknown case: ${mode}`)
  const a = fixture('A')
  const b = fixture('B')
  const gateway = mode === 'directory' ? fixture('Gateway') : null
  try {
    await cases[mode](a, b, gateway)
  } finally {
    b.validation?.release()
    b.target?.release()
    try {
      await session?.close()
    } finally {
      session = null
      gateway?.stop()
      b.stop()
      a.stop()
    }
  }
}
