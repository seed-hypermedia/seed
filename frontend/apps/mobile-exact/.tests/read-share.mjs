// After building this app on iOS: bun .tests/read-share.mjs
// Inspect Exact's held share request, not just the DocPage that supplies it. Native Copy is a separate device check.
import assert from 'node:assert/strict'
import {resolve} from 'node:path'

const app = resolve(import.meta.dirname, '..')
const exact = resolve(app, process.env.EXACT2 ?? '../../../../exact')
process.env.EXACT_APP_DIR = app
const {open, textOf} = await import(resolve(exact, 'scripts/agent.mjs'))
const path = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno/i/mobile-every-seed-address'
const suffix = '?v=bafyreihz35ovqpimzth2l2pbqzclhnvlvsqsnia2ntedawqsmutyi6b2su#Qrxw_QGI[0:6]'
// An idle clock can precede the pushed page's first render. Require both observations from one tree.
// The pinned version renders its range, so a generic network failure (which shows doc-error) never passes.
async function shareButtonFor(session, address) {
  const deadline = performance.now() + 10_000
  let observed = ''
  do {
    await session.clock('settle')
    const {nodes} = await session.tree()
    const error = await session.find('doc-error', false, false, nodes)
    const title = await session.find('doc-title', false, false, nodes)
    const button = await session.find('share-doc', false, false, nodes)
    observed = error ? `error: ${textOf(nodes, error)}` : title ? `title: ${textOf(nodes, title)}` : '<not rendered>'
    if (!error && title && button) return button.id
    await Bun.sleep(100)
  } while (performance.now() < deadline)
  assert.fail(`Timed out waiting for the rendered range and Share on ${address}; last: ${observed}`)
}

for (const [field, prefix] of [
  ['text', 'hm://'],
  ['url', 'https://hyper.media/hm/'],
]) {
  const address = prefix + path + suffix
  const session = await open({
    host: 'ios',
    app,
    url: '/d/' + encodeURIComponent(address),
    storage: 'read-share',
    env: {EXACT_AGENT_STORAGE_FRESH: '1'},
    // readDocs also waits for the covered Read home. Fail only its site-config bootstrap, not document reads.
    failFetch: 'https://hyper.media/hm/api/config',
  })
  try {
    await session.tap(await shareButtonFor(session, address))
    const shares = (await session.state()).pending.filter((p) => p.device?.capability === 'share')
    assert.equal(shares.length, 1, `expected a share request for ${address}`)
    const {text, url} = shares[0].device.args
    assert.deepEqual({text, url}, {text: null, url: null, [field]: address})
    await session.tap(`@${shares[0].ticket}`, {choice: 'shared'})
    console.log(`PASS iOS: pinned range renders and Share ${field}=${address}`)
  } finally {
    await session.close()
  }
}
