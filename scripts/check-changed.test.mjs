import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {defaultBase, packageDirFor, planChecks, testStepFor} from './check-changed.mjs'

const BASE = 'abc123'

const cmds = (steps) => steps.map((s) => s.cmd)

test('backend changes run gofmt, go test and golangci-lint, llama-go excluded', () => {
  const exists = () => true
  const steps = planChecks(['backend/daemon/http.go'], {base: BASE, exists})
  assert.deepEqual(cmds(steps), [
    'gofmt -l backend/daemon/http.go',
    'go test -tags cpu ./backend/...',
    `golangci-lint run --allow-parallel-runners --new-from-rev=${BASE} ./backend/...`,
  ])
  const gofmt = steps[0]
  assert.equal(gofmt.expectEmpty, true)
  assert.match(gofmt.hint, /gofmt -w/)
  assert.deepEqual(planChecks(['backend/util/llama-go/llama.cpp/x.c'], {base: BASE, exists}), [])
  // Deleted .go files are not gofmt-checked; go.mod/go.sum alone skip gofmt too.
  assert.deepEqual(cmds(planChecks(['backend/deleted.go'], {base: BASE, exists: () => false})), [
    'go test -tags cpu ./backend/...',
    `golangci-lint run --allow-parallel-runners --new-from-rev=${BASE} ./backend/...`,
  ])
  assert.equal(planChecks(['go.sum'], {base: BASE, exists}).length, 2)
})

test('a changed scripts/*.mjs runs its sibling *.test.mjs', () => {
  const exists = (rel) => rel === 'scripts/foo.test.mjs'
  const steps = planChecks(['scripts/foo.mjs'], {base: BASE, exists})
  assert.ok(cmds(steps).includes('node --test scripts/foo.test.mjs'))
  // A changed test file runs itself; a script without a sibling test adds nothing.
  assert.ok(
    cmds(planChecks(['scripts/foo.test.mjs'], {base: BASE, exists})).includes('node --test scripts/foo.test.mjs'),
  )
  assert.ok(
    !cmds(planChecks(['scripts/bar.mjs'], {base: BASE, exists: (r) => r === 'scripts/bar.mjs'})).includes(
      'node --test scripts/bar.test.mjs',
    ),
  )
})

test('fail-hint metadata is attached to format and lint steps', () => {
  const exists = () => true
  const steps = planChecks(['apps/src/x.ts', 'backend/a.go', 'frontend/apps/web/app/b.tsx'], {base: BASE, exists})
  const byCmd = Object.fromEntries(steps.map((s) => [s.name, s]))
  assert.match(byCmd['apps format'].hint, /format:write.*apps/)
  assert.match(byCmd['pnpm format:check (changed)'].hint, /format:write/)
  assert.match(byCmd['golangci-lint'].hint, /new since/)
})

test('keyline and keylinesqlite changes add race tests', () => {
  const steps = planChecks(['backend/keyline/keyline.go'], {base: BASE})
  assert.ok(cmds(steps).includes('go test -tags cpu -race ./backend/keyline/... ./backend/blob/keylinesqlite'))
  const steps2 = planChecks(['backend/blob/keylinesqlite/store.go'], {base: BASE})
  assert.ok(cmds(steps2).includes('go test -tags cpu -race ./backend/keyline/... ./backend/blob/keylinesqlite'))
})

test('schema and proto changes add a regen step that fails on a dirty tree', () => {
  const gen = planChecks(['backend/storage/schema.sql'], {base: BASE}).find((s) => s.name === 'regen backend')
  assert.equal(gen.cmd, './dev gen //backend/...')
  assert.equal(gen.post.message, 'commit the regenerated files')
  const genp = planChecks(['proto/x.proto'], {base: BASE}).find((s) => s.name === 'regen proto')
  assert.equal(genp.cmd, './dev gen //proto/...')
})

test('apps, vault and ops get their bun steps', () => {
  const apps = planChecks(['apps/src/main.ts'], {base: BASE})
  const appCmds = cmds(apps)
  for (const want of ['bun install --frozen-lockfile', 'bun run typecheck', 'bun test', 'bun run format:check']) {
    assert.ok(
      appCmds.some((c) => c === want),
      want,
    )
  }
  const install = apps.find((s) => s.cmd === 'bun install --frozen-lockfile')
  assert.equal(install.skipIfExists, 'node_modules')
  const ops = planChecks(['ops/deploy.ts'], {base: BASE})
  assert.deepEqual(cmds(ops), ['bun run typecheck', 'bun test', 'bun run build'])
  assert.deepEqual(ops.find((s) => s.name === 'ops build').post.paths, ['ops/dist/deploy.js'])
})

test('hypermedia and agent-text files map to their checks', () => {
  assert.ok(cmds(planChecks(['hypermedia/index.md'], {base: BASE})).includes('node scripts/hypermedia/check.mjs'))
  assert.ok(
    cmds(planChecks(['scripts/hypermedia/check.mjs'], {base: BASE})).includes('node scripts/hypermedia/check.mjs'),
  )
  assert.equal(planChecks(['AGENTS.md'], {base: BASE})[0].cmd, 'node scripts/agents/check.mjs')
  assert.ok(cmds(planChecks(['apps/Dockerfile'], {base: BASE})).includes('node scripts/agents/check.mjs'))
})

test('pnpm workspace files produce filter typecheck/format and per-package tests', () => {
  const globs = ['frontend/apps/*', '!frontend/apps/mobile-exact', 'frontend/packages/*', 'apps/protocol']
  assert.equal(packageDirFor('frontend/apps/web/app/root.tsx', globs), 'frontend/apps/web')
  assert.equal(packageDirFor('frontend/packages/shared/src/x.ts', globs), 'frontend/packages/shared')
  assert.equal(packageDirFor('frontend/apps/mobile-exact/app.ts', globs), null)
  assert.equal(packageDirFor('apps/protocol/src/index.ts', globs), 'apps/protocol')
  assert.equal(packageDirFor('scripts/check-changed.mjs', globs), null)

  const root = mkdtempSync(path.join(tmpdir(), 'check-changed-'))
  try {
    mkdirSync(path.join(root, 'frontend/apps/desktop'), {recursive: true})
    mkdirSync(path.join(root, 'frontend/apps/web'), {recursive: true})
    mkdirSync(path.join(root, 'frontend/packages/shared'), {recursive: true})
    writeFileSync(
      path.join(root, 'frontend/apps/desktop/package.json'),
      JSON.stringify({
        name: '@shm/desktop',
        scripts: {test: 'NODE_ENV=test pnpm package:test && pnpm e2e', 'test:unit': 'vitest run'},
      }),
    )
    writeFileSync(
      path.join(root, 'frontend/apps/web/package.json'),
      JSON.stringify({name: '@shm/web', scripts: {test: 'vitest'}}),
    )
    writeFileSync(
      path.join(root, 'frontend/packages/shared/package.json'),
      JSON.stringify({name: '@shm/shared', scripts: {test: 'vitest --run'}}),
    )
    assert.equal(testStepFor('frontend/apps/desktop', root).cmd, 'pnpm --filter @shm/desktop run test:unit')
    assert.equal(testStepFor('frontend/apps/web', root).cmd, 'pnpm --filter @shm/web run test -- run')
    assert.equal(testStepFor('frontend/packages/shared', root).cmd, 'pnpm --filter @shm/shared run test')
    assert.equal(testStepFor('apps/protocol', root), null)
  } finally {
    rmSync(root, {recursive: true, force: true})
  }
})

test('plan dedupes steps and every rule is covered', () => {
  const files = [
    'backend/storage/schema.sql',
    'backend/keyline/keyline.go',
    'proto/a.proto',
    'apps/src/x.ts',
    'vault/src/y.ts',
    'ops/deploy.ts',
    'hypermedia/index.md',
    'frontend/apps/web/app/z.tsx',
    'AGENTS.md',
  ]
  const names = planChecks(files, {base: BASE, exists: () => true}).map((s) => s.name)
  assert.equal(new Set(names).size, names.length, 'no duplicate steps')
  for (const want of [
    'go test',
    'golangci-lint',
    'keyline race tests',
    'regen backend',
    'regen proto',
    'apps typecheck',
    'vault typecheck',
    'ops build',
    'hypermedia check',
    'pnpm typecheck (changed)',
    'pnpm format:check (changed)',
    'test @shm/web',
    'agent text',
  ]) {
    assert.ok(names.includes(want), want)
  }
})

function tmpRepo(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'check-changed-base-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  const git = (...args) =>
    execFileSync('git', ['-C', dir, '-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], {
      encoding: 'utf8',
      env: {...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'},
    }).trim()
  git('init', '-q', '-b', 'main')
  const commit = (name) => {
    writeFileSync(path.join(dir, name), name)
    git('add', name)
    git('commit', '-qm', name)
    return git('rev-parse', 'HEAD')
  }
  return {dir, git, commit}
}

test('defaultBase: branch created at origin/main tip uses merge-base', (t) => {
  const {dir, git, commit} = tmpRepo(t)
  const c1 = commit('a')
  const c2 = commit('b')
  git('update-ref', 'refs/remotes/origin/main', c2)
  git('checkout', '-q', '-b', 'feat')
  commit('c')
  const base = defaultBase(dir)
  assert.equal(base.sha, c2)
  assert.equal(base.source, 'merge-base with origin/main')
  assert.notEqual(base.sha, c1)
})

test('defaultBase: stacked branch uses its own start', (t) => {
  const {dir, git, commit} = tmpRepo(t)
  commit('a')
  const c2 = commit('b')
  git('update-ref', 'refs/remotes/origin/main', c2)
  git('checkout', '-q', '-b', 'lower')
  const c3 = commit('c')
  git('checkout', '-q', '-b', 'stacked')
  commit('d')
  const base = defaultBase(dir)
  assert.equal(base.sha, c3)
  assert.equal(base.source, 'branch start')
})

test('defaultBase: branch start no longer ancestor of HEAD falls back to merge-base', (t) => {
  const {dir, git, commit} = tmpRepo(t)
  const c1 = commit('a')
  const c2 = commit('b')
  git('update-ref', 'refs/remotes/origin/main', c2)
  git('checkout', '-q', '-b', 'feat')
  commit('c')
  git('reset', '-q', '--hard', c1)
  commit('d')
  const base = defaultBase(dir)
  assert.equal(base.sha, c1)
  assert.equal(base.source, 'merge-base with origin/main')
})

test('defaultBase: detached HEAD uses merge-base', (t) => {
  const {dir, git, commit} = tmpRepo(t)
  commit('a')
  const c2 = commit('b')
  git('update-ref', 'refs/remotes/origin/main', c2)
  git('checkout', '-q', c2)
  commit('c')
  const base = defaultBase(dir)
  assert.equal(base.sha, c2)
  assert.equal(base.source, 'merge-base with origin/main')
})

test('root install precedes steps that need root node_modules', () => {
  // hypermedia/ file → install before the hypermedia check
  const h = planChecks(['hypermedia/index.md'], {base: BASE})
  assert.equal(h[0].cmd, 'pnpm install --frozen-lockfile')
  assert.equal(h[0].skipIfExists, 'node_modules')
  assert.equal(h[1].cmd, 'node scripts/hypermedia/check.mjs')

  // pnpm-workspace file → install before the pnpm --filter steps
  const p = planChecks(['frontend/apps/web/app/b.tsx'], {base: BASE})
  const install = p.find((s) => s.name === 'root install')
  assert.ok(install)
  assert.ok(p.indexOf(install) < p.findIndex((s) => s.cmd.includes('pnpm --filter')))

  // deduped when both kinds changed
  const both = planChecks(['hypermedia/index.md', 'frontend/apps/web/app/b.tsx'], {base: BASE})
  assert.equal(both.filter((s) => s.name === 'root install').length, 1)

  // backend-only change → no root install
  const b = planChecks(['backend/daemon/http.go'], {base: BASE, exists: () => true})
  assert.ok(!b.some((s) => s.name === 'root install'))
})

// ── docsToReview ────────────────────────────────────────────────────────────

import {readFileSync} from 'node:fs'

import {docsToReview} from './check-changed.mjs'

const COUPLING = [
  {
    code: ['apps/src/api-service.ts'],
    docs: ['hypermedia/agent/write.md'],
    why: 'w',
  },
  {
    code: ['backend/blob/index_access.go', 'backend/hmnet/syncing/**'],
    docs: ['hypermedia/protocol/privacy.md'],
    why: 'n',
  },
]

test('docsToReview reports coupling hits and suppresses when docs changed', () => {
  const hits = docsToReview(['apps/src/api-service.ts'], COUPLING)
  assert.equal(hits.length, 1)
  assert.deepEqual(hits[0].changed, ['apps/src/api-service.ts'])
  assert.deepEqual(hits[0].docs, ['hypermedia/agent/write.md'])
  assert.equal(hits[0].why, 'w')

  // no code file changed → nothing
  assert.deepEqual(docsToReview(['apps/src/unrelated.ts'], COUPLING), [])
  // docs changed together → suppressed
  assert.deepEqual(docsToReview(['apps/src/api-service.ts', 'hypermedia/agent/write.md'], COUPLING), [])
  // ** glob reaches nested files
  const nested = docsToReview(['backend/hmnet/syncing/deep/nested.go'], COUPLING)
  assert.equal(nested.length, 1)
  assert.deepEqual(nested[0].changed, ['backend/hmnet/syncing/deep/nested.go'])
})

test('scripts/docs-coupling.json: docs exist and code globs match tracked files', () => {
  const root = new URL('..', import.meta.url).pathname
  const coupling = JSON.parse(readFileSync(new URL('./docs-coupling.json', import.meta.url), 'utf8'))
  const tracked = execFileSync('git', ['-C', root, 'ls-files'], {encoding: 'utf8'}).split('\n').filter(Boolean)
  const exists = (p) => tracked.includes(p)
  const globToRe = (g) =>
    new RegExp(
      `^${g
        .split('/')
        .map((seg) => (seg === '**' ? '.*' : seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')))
        .join('/')}$`,
    )
  for (const entry of coupling) {
    for (const d of entry.docs) assert.ok(exists(d), `docs path missing: ${d}`)
    for (const g of entry.code) {
      assert.ok(
        tracked.some((f) => globToRe(g).test(f)),
        `code glob matches nothing: ${g}`,
      )
    }
  }
})

test('publication policy changes check platform consumers as well as the client', () => {
  const steps = planChecks(['frontend/packages/client/src/document-placement.ts'], {base: BASE})
  assert.equal(testStepFor('frontend/apps/cli').cmd, 'pnpm --filter @seed-hypermedia/cli run test:unit')
  for (const name of [
    'test @seed-hypermedia/cli',
    'test @seed-hypermedia/client',
    'test @shm/shared',
    'test @shm/desktop',
    'test @shm/web',
    'apps test',
  ])
    assert.ok(
      steps.some((step) => step.name === name),
      name,
    )
})
