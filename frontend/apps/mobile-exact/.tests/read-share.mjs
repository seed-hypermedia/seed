// After building this app on iOS: bun .tests/read-share.mjs
// Inspect Exact's held share request, not just the DocPage that supplies it. Native Copy is a separate device check.
import assert from 'node:assert/strict'
import {resolve} from 'node:path'

const app = resolve(import.meta.dirname, '..')
const exact = resolve(app, process.env.EXACT2 ?? '../../../../exact')
process.env.EXACT_APP_DIR = app
const {open, textOf} = await import(resolve(exact, 'scripts/agent.mjs'))
const path = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno/i/mobile-every-seed-address'
const query = '?%76=bafyreihz35ovqpimzth2l2pbqzclhnvlvsqsnia2ntedawqsmutyi6b2su&tag=a%2fb&tag=a+b'
const literal = '#Qrxw_QGI[0:6]'
const escaped = '#Qrxw_QGI%5b0%3a6%5D'
// An idle clock can precede the pushed page's first render. Require both observations from one tree.
async function shareButtonFor(session, address) {
  const deadline = performance.now() + 10_000
  let observed = ''
  do {
    await session.clock('settle')
    const {nodes} = await session.tree()
    const error = await session.find('doc-error', false, false, nodes)
    const button = await session.find('share-doc', false, false, nodes)
    observed = error ? textOf(nodes, error) : '<address not rendered>'
    if (observed === address && button) {
      // A generic network failure can echo the same address. Require the local range fallback.
      await session.find('This reader cannot display the requested range focus.', true, true, nodes)
      return button.id
    }
    await Bun.sleep(100)
  } while (performance.now() < deadline)
  assert.fail(`Timed out waiting for Share on ${address}; last address: ${observed}`)
}

const web = `https://hyper.media/hm/${path}${query}`
for (const [field, address] of [
  ['text', `hm://${path}${query}${literal}`],
  ['text', web + literal],
  ['url', web + escaped],
  ['text', web + '&filter=[a]' + escaped],
]) {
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
    console.log(`PASS iOS: range fallback and Share ${field}=${address}`)
  } finally {
    await session.close()
  }
}
