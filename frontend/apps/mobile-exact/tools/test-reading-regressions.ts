import {offlineReadingInput, splitContracts} from './reading-regression-input'
// Exclusive simulator: bun tools/test-reading-regressions.ts --sim <UDID>
// Uses synthetic loopback fixtures. Contract input generation alone: --generate-only.
import {mkdtemp, mkdir, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {readFixture} from './test-server/read-fixture'

const app = resolve(import.meta.dir, '..')
const args = process.argv.slice(2)
const generateOnly = args.includes('--generate-only')
const retained = process.env.READ_REGRESSION_OUTPUT
if (generateOnly && !retained) throw new Error('--generate-only requires READ_REGRESSION_OUTPUT')
const dir = retained ? resolve(retained) : await mkdtemp(join(tmpdir(), 'seed-reading-regressions-'))
if (retained) await mkdir(dir, {recursive: true})
const site = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: (req) => readFixture(new URL(req.url))})
const split = splitContracts
const cases = (text: string) => split(text).filter((t) => t.startsWith('test "'))
const only = new Set(
  (process.env.READ_REGRESSION_ONLY ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
)
const output: string[] = []
const combined = 'http://127.0.0.1:4790'

function localDocument(text: string) {
  return text
    .replaceAll('https://hyper.media/protocol/documents', 'SITE/page-1')
    .replaceAll('"Documents"', '"Page 1"')
    .replaceAll('readContextServer == "https://hyper.media"', 'readContextServer == "SITE"')
}
const useLocalServer = `  clock data
  tap "trail-address"
  clock settle
  tap "browser-identity"
  clock settle
  tap "me-server"
  clock settle
  type "me-server-input" "${combined}"
  tap "me-server-connect"
  clock data
  expect state server == "${combined}"
  back
  clock settle
  tap "identity-close"
  clock settle
`
const file = (name: string) => Bun.file(join(app, name)).text()
async function emit(name: string, source: () => Promise<string>) {
  if (only.size && !only.has(name)) return
  const text = await source()
  if (!cases(text).length) throw new Error(`No cases for ${name}`)
  const path = join(dir, name + '.test.contract')
  await Bun.write(path, offlineReadingInput(text).replaceAll('SITE', site.url.origin))
  output.push(path)
}
try {
  await emit('app', async () =>
    split(await file('app.test.contract'))
      .map((t) => {
        if (t.includes("nav bar's discussion button"))
          return t.replace(
            '  tap "start-use-home"',
            '  request POST "/chrome/reset" {"mode":"discuss"}\n' + useLocalServer + '  tap "start-use-home"',
          )
        return localDocument(t).replaceAll('https://hyper.media/glossary', 'SITE/glossary')
      })
      .join(''),
  )
  await emit('identity', async () =>
    (await file('me.test.contract'))
      .replace('"hyper.media/some/page"', '"SITE/some/page"')
      .replace(
        '"The server is checked before it is used."\n  expect state server == "https://hyper.media"',
        '"The server is checked before it is used."\n  expect state server == "SITE"',
      ),
  )
  await emit('activity', async () => localDocument(await file('activity.test.contract')))
  await emit('activity-context', async () => localDocument(await file('open-site-activity.test.contract')))
  for (const name of ['discuss', 'agents', 'profile', 'vault']) await emit(name, () => file(`${name}.test.contract`))
  await emit('reader', async () =>
    cases(await file('read.test.contract'))
      .filter((t) => t.includes('http://localhost:4790'))
      .join('\n'),
  )
  await emit('unsigned', async () =>
    cases(await file('read-start.test.contract'))
      .filter((t) => t.includes('fresh unsigned launch'))
      .join('\n'),
  )
  await emit('start', async () =>
    cases(await file('read-start.test.contract'))
      .filter((t) => !t.includes('fresh unsigned launch'))
      .map((t) => {
        if (t.includes('an hm recent retains'))
          return t
            .replace('  tap "start-open"', useLocalServer + '  tap "start-open"')
            .replace('readRecents.0.server == "https://hyper.media"', `readRecents.0.server == "${combined}"`)
            .replace('readContextServer == "https://hyper.media"', `readContextServer == "${combined}"`)
        return localDocument(t)
          .replace(/(expect text "start-pin-0" == )"https:\/\/hyper\.media"/g, '$1"SITE"')
          .replaceAll('Seed · https://hyper.media/protocol/documents', 'Seed · SITE/page-1')
          .replaceAll('  tap "start-use-home"', useLocalServer + '  tap "start-use-home"')
          .replace('expect state server == "https://hyper.media"\n\n', `expect state server == "${combined}"\n\n`)
      })
      .join('\n'),
  )
  await emit('pins-recents', () => file('tools/reading-regressions.contract.in'))
  await emit('tabs', () => file('tools/tab-history.contract.in'))
  if (!output.length || (only.size && output.length !== only.size))
    throw new Error('Unknown READ_REGRESSION_ONLY group')
  if (generateOnly) {
    console.log(output.join('\n'))
  } else {
    const child = Bun.spawn([process.execPath, 'exact.mjs', 'test', 'ios', ...args, ...output], {
      cwd: app,
      stdout: 'inherit',
      stderr: 'inherit',
      env: {...process.env, EXACT_LOCAL_READ: '1'},
    })
    process.exitCode = await child.exited
  }
} finally {
  site.stop(true)
  if (!retained) await rm(dir, {recursive: true, force: true})
}
