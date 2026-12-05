/**
 * apps/ is a self-contained Bun workspace: no source file may reach outside it
 * with a relative import. Cross-repo code comes in through `file:` deps.
 */
import {expect, test} from 'bun:test'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {dirname, join, normalize, resolve} from 'node:path'

const ROOT = resolve(import.meta.dir, '..')

// Dev script reusing the integration tree fuzzer from the repo-level tests/ package.
const ALLOWED_ESCAPES = new Set(['scripts/prepare-change-write.ts: ../../tests/integration/tree-fuzz'])

const SPECIFIER =
  /(?:import|export)\s+(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g

function trackedFiles(): string[] {
  return execFileSync('git', ['ls-files'], {cwd: ROOT, encoding: 'utf8'})
    .split('\n')
    .filter((f) => /\.(ts|tsx|js|mjs)$/.test(f) && !f.includes('node_modules'))
}

function escapes(file: string): string[] {
  const text = readFileSync(join(ROOT, file), 'utf8')
  const out: string[] = []
  for (const m of text.matchAll(SPECIFIER)) {
    const spec = m[1] ?? m[2] ?? m[3]
    if (!spec || !spec.startsWith('.')) continue
    const resolved = normalize(join(dirname(file), spec))
    if (resolved.startsWith('..') && !ALLOWED_ESCAPES.has(`${file}: ${spec}`)) out.push(`${file}: ${spec}`)
  }
  return out
}

test('no relative import escapes the apps/ workspace root', () => {
  const violations = trackedFiles().flatMap(escapes)
  expect(violations).toEqual([])
})
