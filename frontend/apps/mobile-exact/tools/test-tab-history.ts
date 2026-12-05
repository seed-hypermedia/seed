// From mobile-exact: bun tools/test-tab-history.ts --sim <UDID> [additional.test.contract ...].
// A numeric loopback host is a valid typed site; the combined localhost fixture is single-label.
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {readFixture} from './test-server/read-fixture'

const dir = await mkdtemp(join(tmpdir(), 'seed-tab-history-'))
const site = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: req => readFixture(new URL(req.url))})
try {
  const file = join(dir, 'tab-history.test.contract')
  const source = await Bun.file(join(import.meta.dir, 'tab-history.contract.in')).text()
  await Bun.write(file, source.replaceAll('SITE', site.url.origin))
  const child = Bun.spawn([process.execPath, 'exact.mjs', 'test', 'ios', ...process.argv.slice(2), file], {
    stdout: 'inherit', stderr: 'inherit',
  })
  process.exitCode = await child.exited
} finally {
  site.stop(true)
  await rm(dir, {recursive: true, force: true})
}
