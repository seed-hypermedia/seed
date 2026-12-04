// From mobile-exact: bun tools/pinned-sites/test-ios.ts --sim <udid>.
// Three independent loopback origins. No hosted data or writes are needed for the pinned sites.
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const gatewayUid = 'z6MkuBbsB1HbSNXLvJCRCrPhimY6g7tzhr4qvcYKPuSZzhno'
function site(label: string, registered = true) {
  const uid = registered ? `fixture-${label}` : gatewayUid
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      const id = url.searchParams.get('id')
      const api = (json: unknown) => Response.json({json})
      switch (url.pathname) {
        case '/hm/api/config':
          return Response.json(registered ? {registeredAccountUid: uid} : {})
        case '/api/Resource': {
          const name =
            id === `hm://${uid}`
              ? registered
                ? `Trail ${label}`
                : 'Gateway document'
              : id === `hm://${uid}/notes`
                ? `Notes ${label}`
                : ''
          return api(
            name ? {type: 'document', document: {metadata: {name}, content: [], authors: []}} : {type: 'not-found'},
          )
        }
        case '/api/Query':
          return api({results: []})
        case '/api/ListComments':
          return api({comments: [], authors: {}})
        default:
          return new Response('Not in this fixture', {status: 404})
      }
    },
  })
}

const groups = ['gateway', 'multisite', 'recents']
const only = process.env.PINNED_SITES_ONLY
if (only && !groups.includes(only)) throw new Error('Unknown PINNED_SITES_ONLY group')
const dir = await mkdtemp(join(tmpdir(), 'seed-pins-'))
const sites = [site('A'), site('B'), site('Gateway', false)]
try {
  const cases = []
  for (const name of only ? [only] : groups) {
    let text = await Bun.file(join(import.meta.dir, `${name}.contract.in`)).text()
    for (const [i, token] of ['SITE_A', 'SITE_B', 'GATEWAY'].entries())
      text = text.replaceAll(token, sites[i]!.url.origin)
    const file = join(dir, `${name}.test.contract`)
    await Bun.write(file, text)
    cases.push(file)
  }
  const p = Bun.spawn([process.execPath, 'exact.mjs', 'test', 'ios', ...process.argv.slice(2), ...cases], {
    stdout: 'inherit',
    stderr: 'inherit',
  })
  process.exitCode = await p.exited
} finally {
  for (const s of sites) s.stop(true)
  await rm(dir, {recursive: true, force: true})
}
