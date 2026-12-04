// Exclusive simulator: bun tools/test-reading-regressions.ts --sim <UDID>
// Uses local synthetic read/notify responses, never hosted reads or writes.
// Optional READ_REGRESSION_OUTPUT retains generated Contract inputs for evidence.
import {mkdtemp, mkdir, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {readFixture} from './test-server/read-fixture'

const retained = process.env.READ_REGRESSION_OUTPUT
const dir = retained ? resolve(retained) : await mkdtemp(join(tmpdir(), 'seed-reading-regressions-'))
if (retained) await mkdir(dir, {recursive: true})
const site = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: (req) => readFixture(new URL(req.url))})
const cases = (text: string) => [...text.matchAll(/^test "[^\n]+\n[\s\S]*?(?=^test "|$(?![\s\S]))/gm)].map((m) => m[0])
const offline = (text: string) => text.replace(/^(test "[^\n]+\n)/gm, '$1  fail fetch "https:"\n')
const only = new Set((process.env.READ_REGRESSION_ONLY ?? '').split(',').filter(Boolean))
const output: string[] = []
async function emit(name: string, text: string) {
  if (only.size && !only.has(name)) return
  const path = join(dir, name + '.test.contract')
  await Bun.write(path, text.replaceAll('SITE', site.url.origin))
  output.push(path)
}
try {
  const identity = cases(await Bun.file('me.test.contract').text()).map((test) =>
    test.includes('a custom server is checked against')
      ? test
          .replace('"hyper.media/some/page"', '"SITE/some/page"')
          .replace('server == "https://hyper.media"', 'server == "SITE"')
      : test,
  )
  if (identity.length !== 13) throw new Error('Identity suite changed; review local adaptations')
  await emit('identity', offline(identity.join('\n')))
  // Activity document ingress is an after(1) task. Drain its load after settling
  // the route task, rather than asserting against the transient Document shell.
  const activity = (await Bun.file('activity.test.contract').text()).replace(
    '  expect state nav.tab == "read"',
    '  clock data\n  clock settle\n  expect state readContextServer == "http://127.0.0.1:4790"\n  expect state docs.0.error == ""\n  expect tree missing "doc-error"\n  expect state nav.tab == "read"',
  )
  await emit('activity', offline(activity))
  const context = (await Bun.file('open-site-activity.test.contract').text())
    .replaceAll('https://hyper.media/protocol/documents', 'SITE/page-1')
    .replaceAll('"Documents"', '"Page 1"')
    .replaceAll('readContextServer == "https://hyper.media"', 'readContextServer == "SITE"')
  await emit('activity-context', offline(context))
  const read = cases(await Bun.file('read.test.contract').text()).filter((s) => s.includes('http://localhost:4790'))
  if (read.length !== 4) throw new Error(`Expected four local reader cases; found ${read.length}`)
  await emit('reader', read.join('\n'))
  const start = cases(await Bun.file('read-start.test.contract').text()).filter((s) =>
    s.includes('fresh unsigned launch'),
  )
  if (start.length !== 1) throw new Error('Missing unsigned-launch case')
  await emit('unsigned', start.join('\n'))
  await emit('pins-recents', await Bun.file(join(import.meta.dir, 'reading-regressions.contract.in')).text())
  await emit('tabs', await Bun.file(join(import.meta.dir, 'tab-history.contract.in')).text())
  if (!output.length || (only.size && output.length !== only.size))
    throw new Error('Unknown READ_REGRESSION_ONLY group')
  const child = Bun.spawn([process.execPath, 'exact.mjs', 'test', 'ios', ...process.argv.slice(2), ...output], {
    stdout: 'inherit',
    stderr: 'inherit',
    env: {...process.env, EXACT_LOCAL_READ: '1'},
  })
  process.exitCode = await child.exited
} finally {
  site.stop(true)
  if (!retained) await rm(dir, {recursive: true, force: true})
}
