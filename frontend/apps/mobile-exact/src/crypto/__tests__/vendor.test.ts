import {expect, test} from 'bun:test'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'

// The vendored codec must be what tools/crypto-vectors/vendor.ts builds from the locked
// dependencies. A dependency change (e.g. pinning @ipld/dag-cbor to a release that pulls a
// different cborg) would otherwise make the next regeneration silently swap codecs.
test('vendored codecs.js regenerates byte-identically from the lockfile', () => {
  const app = resolve(import.meta.dir, '../../..')
  const out = mkdtempSync(join(tmpdir(), 'codec-vendor-'))
  try {
    const run = Bun.spawnSync([process.execPath, 'tools/crypto-vectors/vendor.ts', '--out', out], {cwd: app})
    expect(run.exitCode).toBe(0)
    expect(readFileSync(join(out, 'codecs.js'), 'utf8')).toBe(
      readFileSync(join(app, 'src/crypto/vendor/codecs.js'), 'utf8'),
    )
  } finally {
    rmSync(out, {recursive: true, force: true})
  }
}, 30_000)
