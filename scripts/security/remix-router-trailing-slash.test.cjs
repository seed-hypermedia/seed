'use strict'
// GHSA-x8j4-g9rr-8j87: https://github.com/advisories/GHSA-x8j4-g9rr-8j87
// REMIX_ROUTER_PACKAGE supports proving this exact regression against the unpatched package.
const assert = require('node:assert/strict')
const {test} = require('node:test')
const {createRequire} = require('node:module')
const path = require('node:path')
// Resolve the copy Remix 2 routes the web app with: React Router 6 keeps its matching here.
const webRequire = createRequire(path.join(__dirname, '../../frontend/apps/web/package.json'))
const remixRequire = createRequire(webRequire.resolve('@remix-run/react'))
const packageDir =
  process.env.REMIX_ROUTER_PACKAGE || path.dirname(path.dirname(remixRequire.resolve('@remix-run/router')))
// Every build the package ships; a bundler or a server may pick any of them.
const builds = ['router.cjs.js', 'router.umd.js', 'router.umd.min.js']
// Unpatched, 60 000 slashes take about five seconds per call and the time grows with the square.
const slashes = '/'.repeat(200_000)
const LIMIT_MS = 1_000
const timed = (run) => {
  const start = process.hrtime.bigint()
  const result = run()
  return {result, ms: Number(process.hrtime.bigint() - start) / 1e6}
}
// Long runs make the package warn about double slashes, quoting the whole path each time.
const quiet = (run) => {
  const warn = console.warn
  console.warn = () => {}
  try {
    return run()
  } finally {
    console.warn = warn
  }
}

for (const build of builds) {
  const router = require(path.join(packageDir, 'dist', build))

  test(`${build}: a long run of slashes is matched and resolved in linear time`, () => {
    quiet(() => {
      const splat = timed(() => router.matchPath('/a/*', `/a${slashes}x`))
      assert.equal(splat.result.pathnameBase, '/a')
      assert.ok(splat.ms < LIMIT_MS, `matchPath took ${splat.ms} ms`)

      const routes = timed(() => router.matchRoutes([{path: '/a', children: [{path: '*'}]}], `/a${slashes}x`))
      assert.equal(routes.result.length, 2)
      assert.ok(routes.ms < LIMIT_MS, `matchRoutes took ${routes.ms} ms`)

      const resolved = timed(() => router.resolvePath('b', `/a${slashes}x`))
      assert.ok(resolved.result.pathname.endsWith('/b'))
      assert.ok(resolved.ms < LIMIT_MS, `resolvePath took ${resolved.ms} ms`)

      const normalized = timed(() => router.normalizePathname(`${slashes}a`))
      assert.ok(normalized.ms < LIMIT_MS, `normalizePathname took ${normalized.ms} ms`)
    })
  })

  test(`${build}: trailing slashes are trimmed as before`, () => {
    const bases = [
      ['/a/*', '/a/b/c//', '/a'],
      ['/a', '/a///', '/a'],
      ['/', '/', '/'],
      ['/a/*', '/a', '/a'],
      ['/a/*', '/a/', '/a'],
      ['/:x/*', '/q//w//', '/q'],
      [{path: '/a', end: false}, '/a//b', '/a'],
      ['*', '///', '/'],
    ]
    for (const [pattern, pathname, pathnameBase] of bases) {
      assert.equal(
        router.matchPath(pattern, pathname).pathnameBase,
        pathnameBase,
        `${JSON.stringify(pattern)} ${pathname}`,
      )
    }
    assert.equal(router.resolvePath('..', '/a/b/').pathname, '/a')
    assert.equal(router.resolvePath('c', '/a/b///').pathname, '/a/b/c')
    assert.equal(router.joinPaths(['/a/', '/b/']), '/a/b/')
    assert.equal(router.normalizePathname('a///'), '/a')
    assert.equal(router.normalizePathname('///'), '/')
    assert.equal(router.normalizePathname(''), '/')
  })
}
