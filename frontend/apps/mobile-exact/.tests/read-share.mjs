// After building this app on iOS: bun .tests/read-share.mjs
// Inspect Exact's held share request, not just the DocPage that supplies it. Native Copy is a separate device check.
import assert from 'node:assert/strict'
import {resolve} from 'node:path'

const app = resolve(import.meta.dirname, '..')
const exact = resolve(app, process.env.EXACT2 ?? '../../../../exact')
process.env.EXACT_APP_DIR = app
const {open} = await import(resolve(exact, 'scripts/agent.mjs'))
const path = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno/i/mobile-every-seed-address'
const suffix = '?v=bafyreihz35ovqpimzth2l2pbqzclhnvlvsqsnia2ntedawqsmutyi6b2su#Qrxw_QGI[0:6]'
for (const [field, prefix] of [
  ['text', 'hm://'],
  ['url', 'https://hyper.media/hm/'],
]) {
  const address = prefix + path + suffix
  const session = await open({host: 'ios', app, url: '/d/' + encodeURIComponent(address), storage: 'read-share'})
  try {
    await session.clock('data')
    await session.tap('share-doc')
    const shares = (await session.state()).pending.filter((p) => p.device?.capability === 'share')
    assert.equal(shares.length, 1, `expected a share request for ${address}`)
    const {text, url} = shares[0].device.args
    assert.deepEqual({text, url}, {text: null, url: null, [field]: address})
    await session.tap(`@${shares[0].ticket}`, {choice: 'shared'})
  } finally {
    await session.close()
  }
}
