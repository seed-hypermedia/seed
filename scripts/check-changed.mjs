#!/usr/bin/env node
/**
 * check-changed.mjs — run the checks a change actually needs.
 *
 *   node scripts/check-changed.mjs [--base <ref>] [--dry-run]
 *
 * Base defaults to `git merge-base HEAD origin/main` (falls back to `main`).
 * Changed files are `git diff --name-only <base>` plus untracked files.
 * Prints each command, streams its output, and ends with a PASS/FAIL summary;
 * exits 1 if any step failed.
 */

import {execFileSync, spawnSync} from 'node:child_process'
import {existsSync, readFileSync} from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Paths that make the agent-text check relevant (same set the CI workflow triggers on). */
export const AGENT_TEXT_PATTERNS = [
  /(^|\/)AGENTS\.md$/,
  /(^|\/)CLAUDE\.md$/,
  /^\.agents\//,
  /^\.claude\//,
  /^\.cursor\//,
  /^skills-lock\.json$/,
  /^mise\.toml$/,
  /^\.github\/workflows\//,
  /^\.github\/actions\//,
  /(^|\/)Dockerfile[^/]*$/,
  /\.Dockerfile$/,
  /^dev$/,
  /^package\.json$/,
  /^scripts\/agents\//,
]

/** Packages whose `test` script is not a run-once unit suite; maps package dir → script name. */
const TEST_SCRIPT_OVERRIDE = {
  // The CLI's `test` starts a daemon for its fixture suite.
  'frontend/apps/cli': 'test:unit',
  // desktop's `test` also runs package tests and Playwright e2e; test:unit is vitest run.
  'frontend/apps/desktop': 'test:unit',
}

/** Files with these owners never produce a check step. */
const IGNORED = [/^backend\/util\/llama-go\//]

function isGo(file) {
  return (file.startsWith('backend/') && !IGNORED.some((r) => r.test(file))) || file === 'go.mod' || file === 'go.sum'
}

function globToRe(glob) {
  const re = glob
    .split('/')
    .map((seg) => (seg === '**' ? '.*' : seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')))
    .join('/')
  return new RegExp(`^${re}$`)
}

/** pnpm workspace globs from pnpm-workspace.yaml (positive and `!`-negated). */
export function workspaceGlobs(root = ROOT) {
  const src = readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8')
  const block = /^packages:\n((?:[ \t]+[^\n]*\n)+)/m.exec(src)?.[1] ?? ''
  const globs = []
  for (const m of block.matchAll(/^\s*-\s*'?([^'\s]+)'?\s*$/gm)) globs.push(m[1])
  return globs
}

/** Map a file to its pnpm workspace package dir, or null when outside the workspace. */
export function packageDirFor(file, globs = workspaceGlobs()) {
  const positive = globs.filter((g) => !g.startsWith('!'))
  const negated = globs.filter((g) => g.startsWith('!')).map((g) => globToRe(g.slice(1)))
  const inWorkspace = (dir) => positive.some((g) => globToRe(g).test(dir)) && !negated.some((re) => re.test(dir))
  let dir = path.posix.dirname(file)
  while (dir !== '.' && dir !== '/') {
    if (inWorkspace(dir)) return dir
    dir = path.posix.dirname(dir)
  }
  return null
}

/**
 * The unit-test command for a changed package: the override table wins, then a
 * plain `test` script (with `-- run` appended when it is a vitest watch), else
 * nothing. E2E/Playwright suites never run here.
 */
export function testStepFor(packageDir, root = ROOT) {
  const script = TEST_SCRIPT_OVERRIDE[packageDir] ?? 'test'
  const pkgPath = path.join(root, packageDir, 'package.json')
  if (!existsSync(pkgPath)) return null
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  const test = pkg.scripts?.[script]
  if (!test) return null
  const suffix = /\bvitest\b/.test(test) && !/(^|\s)(--)?run\b/.test(test) ? ' -- run' : ''
  return {
    name: `test ${pkg.name}`,
    cwd: '.',
    cmd: `pnpm --filter ${pkg.name} run ${script}${suffix}`,
  }
}

/**
 * The ordered, deduped check plan for `files` (repo-relative changed paths).
 * Steps: {name, cwd, cmd} plus optional `hint` (printed under a FAIL in the
 * summary), `skipIfExists` (cwd-relative dir that skips the step),
 * `expectEmpty` (step fails unless the command prints nothing), and `post`
 * ({paths, message} checked with `git status --porcelain --untracked-files=no`
 * after the command).
 */
export function planChecks(files, {base = 'origin/main', exists = defaultExists} = {}) {
  const steps = []
  const add = (step) => {
    if (!steps.some((s) => s.name === step.name && s.cwd === step.cwd && s.cmd === step.cmd)) steps.push(step)
  }

  const goFiles = files.filter((f) => f.endsWith('.go') && !IGNORED.some((r) => r.test(f)) && exists(f))
  if (files.some(isGo)) {
    if (goFiles.length) {
      add({
        name: 'gofmt',
        cwd: '.',
        cmd: `gofmt -l ${goFiles.join(' ')}`,
        expectEmpty: true,
        hint: `gofmt -w ${goFiles.join(' ')}`,
      })
    }
    // Same tags as CI (test-go.yml): the default Linux build links Vulkan for llama.cpp.
    add({name: 'go test', cwd: '.', cmd: 'go test -tags cpu ./backend/...'})
    add({
      name: 'golangci-lint',
      cwd: '.',
      cmd: `golangci-lint run --allow-parallel-runners --new-from-rev=${base} ./backend/...`,
      hint: `only issues new since ${base} are shown; fix them`,
    })
  }
  if (files.some((f) => f.startsWith('backend/keyline/') || f.startsWith('backend/blob/keylinesqlite'))) {
    add({
      name: 'keyline race tests',
      cwd: '.',
      cmd: 'go test -tags cpu -race ./backend/keyline/... ./backend/blob/keylinesqlite',
    })
  }
  if (files.some((f) => f === 'backend/storage/schema.sql' || f === 'backend/storage/storage_migrations.go')) {
    add({
      name: 'regen backend',
      cwd: '.',
      cmd: './dev gen //backend/...',
      post: {paths: ['backend'], message: 'commit the regenerated files'},
    })
  }
  if (files.some((f) => f.startsWith('proto/'))) {
    add({
      name: 'regen proto',
      cwd: '.',
      cmd: './dev gen //proto/...',
      post: {paths: ['proto', 'frontend'], message: 'commit the regenerated files'},
    })
  }

  const publicationPolicyChanged = files.some((f) =>
    /^frontend\/packages\/client\/src\/(document-placement|embed-reference|publication|app-types|__fixtures__\/document-placement)(\.|\/)/.test(
      f,
    ),
  )
  for (const dir of ['apps', 'vault']) {
    if (!files.some((f) => f.startsWith(`${dir}/`)) && !(dir === 'apps' && publicationPolicyChanged)) continue
    add({name: `${dir} install`, cwd: dir, cmd: 'bun install --frozen-lockfile', skipIfExists: 'node_modules'})
    add({name: `${dir} typecheck`, cwd: dir, cmd: 'bun run typecheck'})
    add({name: `${dir} test`, cwd: dir, cmd: 'bun test'})
    add({name: `${dir} format`, cwd: dir, cmd: 'bun run format:check', hint: `run \`bun run format:write\` in ${dir}`})
  }
  if (files.some((f) => f.startsWith('ops/'))) {
    add({name: 'ops typecheck', cwd: 'ops', cmd: 'bun run typecheck'})
    add({name: 'ops test', cwd: 'ops', cmd: 'bun test'})
    add({
      name: 'ops build',
      cwd: 'ops',
      cmd: 'bun run build',
      post: {paths: ['ops/dist/deploy.js'], message: 'ops/dist/deploy.js changed; commit the rebuilt bundle'},
    })
  }
  const globs = workspaceGlobs()
  const pkgs = new Set(files.map((f) => packageDirFor(f, globs)).filter(Boolean))
  if (publicationPolicyChanged) {
    for (const dir of ['frontend/packages/shared', 'frontend/apps/desktop', 'frontend/apps/web', 'frontend/apps/cli'])
      pkgs.add(dir)
  }
  const needsRootInstall =
    files.some((f) => f.startsWith('hypermedia/') || f.startsWith('scripts/hypermedia/')) || pkgs.size > 0
  if (needsRootInstall) {
    add({name: 'root install', cwd: '.', cmd: 'pnpm install --frozen-lockfile', skipIfExists: 'node_modules'})
  }
  if (files.some((f) => f.startsWith('hypermedia/') || f.startsWith('scripts/hypermedia/'))) {
    add({name: 'hypermedia check', cwd: '.', cmd: 'node scripts/hypermedia/check.mjs'})
  }

  if (pkgs.size) {
    add({name: 'pnpm typecheck (changed)', cwd: '.', cmd: `pnpm --filter "...[${base}]" run typecheck`})
    add({
      name: 'pnpm format:check (changed)',
      cwd: '.',
      cmd: `pnpm --filter "[${base}]" --if-present run format:check`,
      hint: `pnpm --filter "[${base}]" --if-present run format:write`,
    })
    for (const dir of [...pkgs].sort()) {
      const step = testStepFor(dir)
      if (step) add(step)
    }
  }
  if (files.some((f) => AGENT_TEXT_PATTERNS.some((re) => re.test(f)))) {
    add({name: 'agent text', cwd: '.', cmd: 'node scripts/agents/check.mjs'})
  }

  // A changed scripts/*.mjs runs its sibling *.test.mjs; a changed test file runs itself.
  for (const f of files) {
    if (!/^scripts\/.+\.mjs$/.test(f)) continue
    const testFile = f.endsWith('.test.mjs') ? f : f.replace(/\.mjs$/, '.test.mjs')
    if (exists(testFile)) add({name: `test ${testFile}`, cwd: '.', cmd: `node --test ${testFile}`})
  }
  return steps
}

const defaultExists = (rel) => existsSync(path.join(ROOT, rel))

/**
 * Docs coupled to changed code (see scripts/docs-coupling.json). One result
 * per entry whose code globs match a changed file while none of its docs
 * changed: {changed, docs, why}. Advisory only.
 */
export function docsToReview(files, coupling) {
  const out = []
  for (const entry of coupling) {
    const changed = files.filter((f) => entry.code.some((g) => globToRe(g).test(f)))
    if (!changed.length) continue
    if (entry.docs.some((d) => files.includes(d))) continue
    out.push({changed, docs: entry.docs, why: entry.why})
  }
  return out
}

function printDocsToReview(files) {
  let coupling = []
  try {
    coupling = JSON.parse(readFileSync(path.join(ROOT, 'scripts/docs-coupling.json'), 'utf8'))
  } catch {
    // missing or invalid coupling file: advisory only, nothing to print
  }
  const items = docsToReview(files, coupling)
  if (!items.length) return
  console.log('\n── Docs to review (advisory, not a failure) ──')
  for (const item of items) {
    console.log(`  changed: ${item.changed.join(', ')}`)
    console.log(`  docs:    ${item.docs.join(', ')}`)
    console.log(`  why:     ${item.why}\n`)
  }
}

// ── CLI ───────────────────────────────────────────────────────────────────────

function git(args) {
  return execFileSync('git', ['-C', ROOT, ...args], {encoding: 'utf8'})
}

export function defaultBase(root = ROOT) {
  const gitR = (args) => execFileSync('git', ['-C', root, ...args], {encoding: 'utf8'})
  let mb
  try {
    mb = gitR(['merge-base', 'HEAD', 'origin/main']).trim()
  } catch {
    return {sha: 'main', source: 'merge-base with origin/main'}
  }
  // A stacked branch starts from a commit ahead of origin/main; check only
  // its own work by basing on the commit it was created from.
  let start = ''
  try {
    const branch = gitR(['symbolic-ref', '-q', '--short', 'HEAD']).trim()
    if (branch) {
      const entries = gitR(['reflog', 'show', '--format=%H', `refs/heads/${branch}`])
        .trim()
        .split('\n')
        .filter(Boolean)
      start = entries[entries.length - 1] ?? ''
    }
  } catch {
    // detached HEAD or missing reflog
  }
  const isAncestor = (a, b) => {
    try {
      execFileSync('git', ['-C', root, 'merge-base', '--is-ancestor', a, b])
      return true
    } catch {
      return false
    }
  }
  if (start && start !== mb && isAncestor(mb, start) && isAncestor(start, 'HEAD')) {
    return {sha: start, source: 'branch start'}
  }
  return {sha: mb, source: 'merge-base with origin/main'}
}

export function changedFiles(base) {
  const tracked = git(['diff', '--name-only', base]).split('\n').filter(Boolean)
  const untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)
  return [...new Set([...tracked, ...untracked])]
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const args = process.argv.slice(2)
  const dryRun = args.includes('--dry-run')
  const {sha: base, source} = args.includes('--base')
    ? {sha: args[args.indexOf('--base') + 1], source: '--base'}
    : defaultBase()
  const files = changedFiles(base)
  const steps = planChecks(files, {base})
  console.log(`Base: ${base} (${source})\nChanged files: ${files.length}\nSteps: ${steps.length}\n`)
  if (dryRun) {
    for (const s of steps)
      console.log(`(cd ${s.cwd} && ${s.cmd})${s.skipIfExists ? `  # skipped when ${s.skipIfExists} exists` : ''}`)
    printDocsToReview(files)
    process.exit(0)
  }
  const results = []
  for (const s of steps) {
    console.log(`\n$ (cd ${s.cwd} && ${s.cmd})`)
    if (s.skipIfExists && existsSync(path.join(ROOT, s.cwd, s.skipIfExists))) {
      console.log(`  skipped: ${s.skipIfExists} exists`)
      results.push([s, 'SKIP'])
      continue
    }
    const statusBefore = s.post ? git(['status', '--porcelain', '--', ...s.post.paths]) : ''
    const r = spawnSync(s.cmd, {
      shell: true,
      stdio: s.expectEmpty ? 'pipe' : 'inherit',
      cwd: path.join(ROOT, s.cwd),
    })
    if (s.expectEmpty && r.stdout) process.stdout.write(r.stdout)
    if (s.expectEmpty && r.stderr) process.stderr.write(r.stderr)
    let ok = r.status === 0 && (!s.expectEmpty || (r.stdout ?? '').toString().trim() === '')
    if (ok && s.post) {
      const statusAfter = git(['status', '--porcelain', '--', ...s.post.paths]).trim()
      const newEntries = statusAfter
        .split('\n')
        .filter((l) => l && !statusBefore.includes(l))
        .join('\n')
      const touched = newEntries || statusBefore.trim() !== statusAfter
      if (touched) {
        console.log(`\n${s.name}: ${s.post.message}\n${newEntries || statusAfter}`)
        ok = false
      }
    }
    results.push([s, ok ? 'PASS' : 'FAIL'])
  }
  console.log('\n── Summary ──')
  for (const [s, status] of results) {
    console.log(`${status}  ${s.name}: ${s.cmd}`)
    if (status === 'FAIL' && s.hint) console.log(`      hint: ${s.hint}`)
  }
  const failed = results.filter(([, s]) => s === 'FAIL')
  console.log(failed.length ? `\nFAIL (${failed.length} step(s) failed)` : '\nPASS')
  printDocsToReview(files)
  process.exit(failed.length ? 1 : 0)
}
