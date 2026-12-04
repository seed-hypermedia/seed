'use strict'
// The package patch switches Remix 2 flat-route ignores from minimatch.makeRe
// to minimatch.minimatch. Check route discovery rather than only the matcher API.
const assert = require('node:assert/strict')
const {test} = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {flatRoutes} = require('../../node_modules/@remix-run/dev/dist/config/flat-routes.js')

test('Remix flat-route manifest respects ignored files and folders', () => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-flat-routes-'))
  try {
    fs.mkdirSync(path.join(app, 'routes', 'visible'), {recursive: true})
    fs.mkdirSync(path.join(app, 'routes', '.hidden'), {recursive: true})
    for (const file of [
      'root.tsx', 'routes/_index.tsx', 'routes/about.tsx',
      'routes/about.test.tsx', 'routes/visible/route.tsx',
      'routes/.hidden/route.tsx', 'routes/skipped.spec.tsx',
    ]) {
      const target = path.join(app, file)
      fs.writeFileSync(target, 'export default function Route() {}\n')
    }
    const manifest = flatRoutes(app, ['**/*.test.*', '**/*.spec.*'])
    assert.deepEqual(Object.keys(manifest).sort(), [
      'routes/_index', 'routes/about', 'routes/visible',
    ])
  } finally {
    fs.rmSync(app, {recursive: true, force: true})
  }
})
