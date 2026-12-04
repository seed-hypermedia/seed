// From mobile-exact: bun tools/test-publication-layout.ts <leased iPhone simulator UDID>
// Run at standard and maximum Dynamic Type. AX text alone cannot detect ink spilling out of its box.
import assert from 'node:assert/strict'
import {$} from 'bun'
import corpus from './test-server/read15-fixtures.json'
import {startRead15Fixtures} from './test-server/read15'

const sim = process.argv[2]
assert(sim, 'Pass a dedicated simulator UDID')
const address = `http://127.0.0.1:4792/hm/${corpus.uid}/apps/crm`
const servers = startRead15Fixtures()
try {
  const ops = [
    'fail fetch https://hyper.media',
    'tap open-site',
    'clock settle',
    `type site-url ${address}`,
    'tap site-url-open',
    'clock settle',
    'clock data',
    'layout publication-address',
  ]
  const output = await $`bun exact.mjs agent ios --sim ${sim} --storage publication-layout --json ${ops}`.text()
  const {node, viewport} = JSON.parse(output.trim().split('\n').at(-1)!)
  assert.equal(node.props.text, address)
  const box = node.geometry.presented
  assert(box.w > 0 && box.x >= 0 && box.x + box.w <= viewport.w + 1, 'Address box must fit the viewport')
  // Allow sub-point differences between CoreText measurement and the presented frame.
  assert(
    node.content.w <= box.w + 1 && node.content.h <= box.h + 1,
    `Address ink ${JSON.stringify(node.content)} overflows ${JSON.stringify(box)}`,
  )
  console.log('Address fits:', node.content, 'inside', box)
} finally {
  for (const server of servers) server.stop(true)
}
