import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  checkClaude,
  checkRefsInText,
  checkSkillDup,
  checkSkillFrontmatter,
  checkSymlinks,
  checkToolchainPins,
  devCommands,
  parseFrontmatter,
  refProseFiles,
} from './check.mjs'

function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'agents-check-'))
  const entries = []
  for (const [p, content] of Object.entries(files)) {
    const full = path.join(root, p)
    mkdirSync(path.dirname(full), {recursive: true})
    if (typeof content === 'object' && content.symlink) {
      symlinkSync(content.symlink, full)
      entries.push({path: p, mode: '120000'})
    } else {
      writeFileSync(full, content)
      entries.push({path: p, mode: '100644'})
    }
  }
  return {root, entries, cleanup: () => rmSync(root, {recursive: true, force: true})}
}

// ── parseFrontmatter ─────────────────────────────────────────────────────────

test('parseFrontmatter handles plain, quoted, folded and literal scalars', () => {
  const fm = parseFrontmatter(
    [
      '---',
      'name: grill-me',
      'description:',
      '  Interview the user relentlessly and keep',
      '  going until done.',
      'other: "quoted"',
      "again: 'sq'",
      'block: >-',
      '  folded one',
      '  folded two',
      '---',
      'body',
    ].join('\n'),
  )
  assert.equal(fm.name, 'grill-me')
  assert.equal(fm.description, 'Interview the user relentlessly and keep going until done.')
  assert.equal(fm.other, 'quoted')
  assert.equal(fm.again, 'sq')
  assert.equal(fm.block, 'folded one folded two')
  assert.equal(parseFrontmatter('no frontmatter'), null)
})

// ── CLAUDE ────────────────────────────────────────────────────────────────────

test('CLAUDE passes for a symlink to AGENTS.md and a thin @AGENTS.md adapter', () => {
  const {root, entries, cleanup} = fixture({
    'AGENTS.md': '# rules\n',
    'CLAUDE.md': {symlink: 'AGENTS.md'},
    'sub/AGENTS.md': '# rules\n',
    'sub/CLAUDE.md': '@AGENTS.md\n\nOnly adapter text.\n',
  })
  assert.deepEqual(checkClaude(root, entries), [])
  cleanup()
})

test('CLAUDE fails for a non-adapter file and a wrong symlink target', () => {
  const {root, entries, cleanup} = fixture({
    'AGENTS.md': '# rules\n',
    'CLAUDE.md': '# Claude Code does its own thing\n' + 'x'.repeat(700),
    'sub/AGENTS.md': '# rules\n',
    'sub/CLAUDE.md': {symlink: '../README.md'},
    'README.md': 'hi\n',
  })
  const out = checkClaude(root, entries)
  assert.equal(out.length, 2)
  assert.ok(out.every((v) => v.id === 'CLAUDE'))
  cleanup()
})

// ── SYMLINK ───────────────────────────────────────────────────────────────────

test('SYMLINK passes when .claude/skills links resolve into .agents/skills', () => {
  const {root, entries, cleanup} = fixture({
    '.agents/skills/run-release/SKILL.md': '---\nname: run-release\ndescription: x\n---\n',
    '.claude/skills/run-release': {symlink: '../../.agents/skills/run-release'},
  })
  assert.deepEqual(checkSymlinks(root, entries), [])
  cleanup()
})

test('SYMLINK fails for a dangling link and a .claude/skills link outside .agents/skills', () => {
  const {root, entries, cleanup} = fixture({
    '.claude/agents/security-auditor.md': {symlink: '../../.agents/security/auditor.md'},
    '.claude/skills/evil': {symlink: '../../outside/skill'},
    'outside/skill': 'x\n',
  })
  const out = checkSymlinks(root, entries)
  assert.equal(out.length, 2)
  assert.ok(out.every((v) => v.id === 'SYMLINK'))
  cleanup()
})

// ── SKILL-FRONTMATTER ────────────────────────────────────────────────────────

test('SKILL-FRONTMATTER passes for a name matching the directory', () => {
  const {root, entries, cleanup} = fixture({
    '.agents/skills/grill-me/SKILL.md': '---\nname: grill-me\ndescription: Ask questions.\n---\n\nBody\n',
  })
  assert.deepEqual(checkSkillFrontmatter(root, entries), [])
  cleanup()
})

test('SKILL-FRONTMATTER fails for missing frontmatter and a mismatched name', () => {
  const {root, entries, cleanup} = fixture({
    '.agents/skills/bare/SKILL.md': '# no frontmatter\n',
    '.agents/skills/testing-seed-web/SKILL.md': '---\nname: Testing Seed web app\ndescription: x\n---\n',
    '.agents/skills/nodesc/SKILL.md': '---\nname: nodesc\n---\n',
  })
  const out = checkSkillFrontmatter(root, entries)
  assert.equal(out.length, 3)
  assert.ok(out.every((v) => v.id === 'SKILL-FRONTMATTER'))
  cleanup()
})

// ── SKILL-DUP ─────────────────────────────────────────────────────────────────

test('SKILL-DUP passes for distinct files and fails for identical bytes', () => {
  const good = fixture({'.agents/a.md': 'one\n', '.agents/b.md': 'two\n'})
  assert.deepEqual(checkSkillDup(good.root, good.entries), [])
  good.cleanup()
  const bad = fixture({'.agents/a.md': 'same\n', '.agents/nested/b.md': 'same\n', '.agents/LICENSE.txt': 'same\n'})
  const out = checkSkillDup(bad.root, bad.entries)
  assert.equal(out.length, 1)
  assert.equal(out[0].id, 'SKILL-DUP')
  bad.cleanup()
})

// ── REF ───────────────────────────────────────────────────────────────────────

function refCtx(overrides = {}) {
  return {
    exists: (rel) => rel === 'backend/AGENTS.md' || rel === 'dev' || rel === 'docs/ok.md' || rel === 'scripts/real.sh',
    topDirs: new Set(['backend', 'docs', 'scripts', 'frontend']),
    devs: new Set(['gen', 'run-web']),
    scripts: new Set(['typecheck', 'web:test']),
    ...overrides,
  }
}

test('REF passes for existing paths, pnpm scripts and ./dev subcommands', () => {
  const text = [
    'See `backend/AGENTS.md` and `docs/ok.md:42`.',
    'Run `pnpm typecheck` and `pnpm install` and `./dev gen //backend/...`.',
    'Use `node scripts/real.sh`, `pnpm --filter x typecheck`.',
    'Globs like `backend/**` and `testdata/fuzz/<Fuzz name>/` are skipped, as is `agents/` (not a top dir).',
  ].join('\n')
  assert.deepEqual(checkRefsInText('AGENTS.md', text, refCtx()), [])
})

test('REF fails for missing paths, unknown pnpm scripts and ./dev words', () => {
  const text = [
    '`docs/missing.md` `frontend/apps/web/build` `./nothing.sh`',
    '`pnpm nonexistent-script` `./dev frobnicate` `node scripts/missing.mjs`',
  ].join('\n')
  const out = checkRefsInText('AGENTS.md', text, refCtx())
  assert.equal(out.length, 6)
  assert.ok(out.every((v) => v.id === 'REF'))
})

test('REF accepts git-ignored paths like build outputs', () => {
  const ctx = refCtx({isIgnored: (rel) => rel === 'frontend/apps/web/build'})
  const text = 'The app serves `frontend/apps/web/build`.'
  assert.deepEqual(checkRefsInText('AGENTS.md', text, ctx), [])
  // Still fails when the path neither exists nor is ignored.
  const out = checkRefsInText('AGENTS.md', '`frontend/apps/web/out`', ctx)
  assert.equal(out.length, 1)
})

test('refProseFiles is limited to entry-point files, not support docs', () => {
  const files = [
    {path: 'AGENTS.md', mode: '100644'},
    {path: 'CLAUDE.md', mode: '100644'},
    {path: '.cursor/rules/web.mdc', mode: '100644'},
    {path: '.agents/skills/x/SKILL.md', mode: '100644'},
    {path: '.agents/skills/x/references/detail.md', mode: '100644'},
    {path: '.agents/skills/x/resources/y.md', mode: '100644'},
    {path: '.agents/skills/seed-cli/SKILL.md', mode: '100644'}, // vendored
    {path: '.agents/skills/seed-cli/references/z.md', mode: '100644'},
    {path: 'sub/CLAUDE.md', mode: '120000'}, // symlink
  ]
  const root = mkdtempSync(path.join(tmpdir(), 'agents-ref-scope-'))
  writeFileSync(path.join(root, 'skills-lock.json'), JSON.stringify({skills: {'seed-cli': {}}}))
  const picked = refProseFiles(root, files).map((f) => f.path)
  assert.deepEqual(picked, ['AGENTS.md', 'CLAUDE.md', '.cursor/rules/web.mdc', '.agents/skills/x/SKILL.md'])
  rmSync(root, {recursive: true, force: true})
})

// ── TOOLCHAIN-PIN ─────────────────────────────────────────────────────────────

const MISE = {go: '1.27.3', node: '22.22.0', bun: '1.3.10', pnpm: '11.28.10', 'golangci-lint': '2.15.0'}

test('TOOLCHAIN-PIN passes at the pin’s own precision and when unpinned', () => {
  const {root, entries, cleanup} = fixture({
    '.github/workflows/w.yml': [
      'steps:',
      '  - uses: actions/setup-node@v4',
      '    with:',
      '      node-version: 22',
      '  - uses: actions/setup-go@v5',
      '    with:',
      "      go-version: '1.27.3'",
      '  - uses: golangci/golangci-lint-action@v9',
      '    with:',
      '      version: v2.15.0',
      '  - uses: pnpm/action-setup@v4',
    ].join('\n'),
    'apps/Dockerfile': 'FROM oven/bun:1.3.10 AS base\nFROM node:22-alpine\nFROM golang:1.27.3-trixie AS b\n',
  })
  assert.deepEqual(checkToolchainPins(root, entries, MISE), [])
  cleanup()
})

test('TOOLCHAIN-PIN fails for versions that do not match mise', () => {
  const {root, entries, cleanup} = fixture({
    '.github/workflows/w.yml': [
      'steps:',
      '  - uses: actions/setup-node@v4',
      '    with:',
      "      node-version: '24'",
      '  - uses: oven-sh/setup-bun@v2',
      '    with:',
      "      bun-version: '1.4.2'",
      '  - uses: golangci/golangci-lint-action@v9',
      '    with:',
      '      version: v2.10.0',
    ].join('\n'),
    'x.Dockerfile': 'FROM golang:1.26-alpine\n',
  })
  const out = checkToolchainPins(root, entries, MISE)
  assert.equal(out.length, 4)
  assert.ok(out.every((v) => v.id === 'TOOLCHAIN-PIN'))
  cleanup()
})

test('TOOLCHAIN-PIN exceptions pass at their recorded value and fail once changed', () => {
  const workflow = (v) =>
    ['steps:', '  - uses: actions/setup-node@v4', '    with:', `      node-version: ${v}`].join('\n')
  const ok = fixture({'.github/workflows/publish-client.yml': workflow('24')})
  assert.deepEqual(checkToolchainPins(ok.root, ok.entries, MISE), [])
  ok.cleanup()
  const changed = fixture({'.github/workflows/publish-client.yml': workflow('25')})
  const out = checkToolchainPins(changed.root, changed.entries, MISE)
  assert.equal(out.length, 1)
  assert.match(out[0].message, /allowed value: 24/)
  changed.cleanup()
  const otherFile = fixture({'.github/workflows/other.yml': workflow('24')})
  assert.equal(checkToolchainPins(otherFile.root, otherFile.entries, MISE).length, 1)
  otherFile.cleanup()
})

// ── devCommands (parses the real ./dev) ───────────────────────────────────────

test('devCommands finds single-line and multi-line @cmd registrations', () => {
  const devs = devCommands(path.resolve(import.meta.dirname, '../..'))
  assert.ok(devs.has('gen'))
  assert.ok(devs.has('run-desktop'))
})
