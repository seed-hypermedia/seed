// On macOS, build the app with `bun exact.mjs ios`, set EXACT_SIM, then run `bun .tests/read-scoped.mjs`.
// A loopback gateway gives a deterministic origin distinct from the configured https://hyper.media.
import assert from 'node:assert/strict'
import {resolve} from 'node:path'

const app = resolve(import.meta.dirname, '..')
const exact = resolve(app, process.env.EXACT2 ?? '../../../../exact')
process.env.EXACT_APP_DIR = app
const {open, textOf} = await import(resolve(exact, 'scripts/agent.mjs'))
const uid = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno'
const version = 'bafyreihz35ovqpimzth2l2pbqzclhnvlvsqsnia2ntedawqsmutyi6b2su'
const source = `hm://${uid}/native-context-source`
const target = `hm://${uid}/native-context-target`
// The fixture returns the same CID in the daemon's default base32 spelling.
const requestedVersion = 'zdpuB3EqYVZAsZsYX5XywjfhMeHSs1FoJgYJtywiQ4EvozfaU'
const raw = `${target}?%76=${requestedVersion}&tag=a%2fb&tag=a+b`
const historical = `${target}?v=${requestedVersion}`
const reads = []
const json = (value) => Response.json({json: value})
const doc = (name, content) => json({type: 'document', document: {version, metadata: {name}, authors: [], content}})
const fixture = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(req) {
    const url = new URL(req.url)
    if (url.pathname !== '/api/Resource') return json({results: []})
    const id = url.searchParams.get('id')
    if (id === source) {
      return doc('Scoped link fixture', [
        {block: {id: 'link', type: 'Button', text: 'Open historical link', link: raw}},
      ])
    }
    reads.push([url.origin, id])
    if (id !== historical || reads.length === 1) return json({type: 'not-found'})
    return doc('Historical page from fixture origin', [
      {block: {id: 'body', type: 'Paragraph', text: 'Historical body'}},
    ])
  },
})
const origin = fixture.url.origin
let session
try {
  session = await open({
    host: 'ios',
    app,
    url: '/d/' + encodeURIComponent(`${origin}/hm/${uid}/native-context-source`),
    storage: 'read-scoped',
    env: {EXACT_AGENT_STORAGE_FRESH: '1'},
    failFetch: 'https://hyper.media', // Do not contact production to load the covered Read home.
  })
  const settle = async () => {
    await session.clock('settle')
    await session.clock('data')
  }
  const text = async (id) => {
    const {nodes} = await session.tree()
    return textOf(nodes, await session.find(id, true, true, nodes))
  }
  const assertShare = async () => {
    await session.tap('trail-share')
    const shares = (await session.state()).pending.filter((p) => p.device?.capability === 'share')
    assert.equal(shares.length, 1)
    const {text, url} = shares[0].device.args
    assert.deepEqual({text, url}, {text: raw, url: null})
    await session.tap(`@${shares[0].ticket}`, {choice: 'shared'})
  }
  await settle()
  assert.equal(await text('doc-title'), 'Scoped link fixture')
  await session.tap('block-button-0')
  await settle()
  assert.deepEqual(reads, [[origin, historical]])
  assert.equal(await text('doc-error'), raw)
  await assertShare()
  // StatusLine uses the same testId on the covered home. Tap only inside the requested document's content.
  const {nodes} = await session.tree()
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const paneOf = (node) => {
    while (node && node.props.testId !== 'doc-content') node = byId.get(node.parent)
    return node
  }
  const error = await session.find('doc-error', true, true, nodes)
  assert.equal(textOf(nodes, error), raw)
  const pane = paneOf(error)
  assert.ok(pane, 'expected the error inside the active document content')
  const retries = nodes.filter((n) => n.props.testId === 'retry' && paneOf(n) === pane)
  assert.equal(retries.length, 1, 'expected one Retry in the requested document')
  await session.tap(retries[0].id)
  await settle()
  assert.deepEqual(reads, [
    [origin, historical],
    [origin, historical],
  ])
  assert.equal(await text('doc-title'), 'Historical page from fixture origin')
  await assertShare()
  console.log(`PASS iOS: content tap and Retry both fetched ${origin} ${historical}; Share retained ${raw}`)
} finally {
  try {
    await session?.close()
  } finally {
    fixture.stop(true)
  }
}
