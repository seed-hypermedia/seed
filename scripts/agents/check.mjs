#!/usr/bin/env node
/**
 * check.mjs — executable checks for agent-facing text and toolchain pins.
 *
 * Replaces prose rules in AGENTS.md with checks that fail on the repo itself:
 *   CLAUDE             every tracked CLAUDE.md is a symlink to AGENTS.md next to
 *                      it, or a thin adapter starting with `@AGENTS.md`.
 *   SYMLINK            tracked symlinks under .agents/, .claude/, .cursor/ and
 *                      AGENTS.md/CLAUDE.md symlinks resolve inside the repo;
 *                      .claude/skills/* must point into .agents/skills/.
 *   SKILL-FRONTMATTER  every .agents/skills/<dir>/SKILL.md has `---` frontmatter
 *                      with name === <dir> (kebab-case) and a non-empty
 *                      description of at most 1024 characters.
 *   SKILL-DUP          no two tracked files under .agents/ are byte-identical
 *                      (files named LICENSE* are ignored).
 *   REF                inline-code spans in agent prose that name repo paths,
 *                      `pnpm` scripts, or `./dev` subcommands must resolve.
 *   TOOLCHAIN-PIN      toolchain versions in CI workflows, composite actions and
 *                      Dockerfiles match the versions pinned in mise.toml.
 *
 * CLI prints `path:line: [CHECK-ID] message` per violation and exits 1 if any.
 */

import {execFileSync, spawnSync} from 'node:child_process'
import {existsSync, lstatSync, readFileSync, readlinkSync, statSync} from 'node:fs'
import {createHash} from 'node:crypto'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

// ── Repo model ────────────────────────────────────────────────────────────────

/** A tracked file: repo-relative `path`, `mode` from the index (120000 = symlink). */
export function lsFiles(root = ROOT) {
  const out = execFileSync('git', ['-C', root, 'ls-files', '-s'], {encoding: 'utf8'})
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf('\t')
      const [mode, , ,] = line.slice(0, tab).split(' ')
      return {path: line.slice(tab + 1), mode}
    })
}

function readTracked(root, file) {
  return readFileSync(path.join(root, file.path), 'utf8')
}

/** Repo-root-relative real path of a symlink target, or null if it leaves the repo. */
function resolveLink(root, linkPath) {
  const target = readlinkSync(path.join(root, linkPath))
  const resolved = path.resolve(path.dirname(path.join(root, linkPath)), target)
  const rel = path.relative(root, resolved)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null
  return rel
}

/** Top-level directories present in the index (`apps`, `backend`, `.agents`, ...). */
export function topLevelDirs(files) {
  const dirs = new Set()
  for (const f of files) {
    const i = f.path.indexOf('/')
    if (i > 0) dirs.add(f.path.slice(0, i))
  }
  return dirs
}

// ── Tiny YAML frontmatter parser ──────────────────────────────────────────────

/**
 * Parse the `---` frontmatter of `text` into a flat {key: string} map.
 * Handles plain scalars, single/double-quoted scalars, `>`/`>-`/`|` block
 * scalars, and indented continuation lines. Returns null when absent.
 */
export function parseFrontmatter(text) {
  if (!text.startsWith('---')) return null
  const end = text.indexOf('\n---', 3)
  if (end === -1) return null
  const lines = text.slice(3, end).split('\n').slice(1)
  const map = {}
  let key = null
  for (const raw of lines) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(raw)
    if (m && !/^\s/.test(raw)) {
      key = m[1]
      let v = m[2].trim()
      if (/^[>|][-+]?$/.test(v)) {
        map[key] = {block: v, parts: []}
      } else if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) {
        map[key] = v.slice(1, -1)
      } else {
        map[key] = v
      }
      continue
    }
    if (key == null) continue
    const entry = map[key]
    const cont = raw.trim()
    if (entry && typeof entry === 'object' && entry.block !== undefined) {
      entry.parts.push(cont)
    } else if (typeof entry === 'string' && /^\s+\S/.test(raw)) {
      // Indented continuation of a plain scalar (`description:` on the next line).
      map[key] = entry === '' ? cont : `${entry} ${cont}`
    }
  }
  const out = {}
  for (const [k, v] of Object.entries(map)) {
    if (v && typeof v === 'object') {
      out[k] = v.parts.filter(Boolean).join(v.block.startsWith('|') ? '\n' : ' ')
    } else {
      out[k] = v
    }
  }
  return out
}

// ── Checks ────────────────────────────────────────────────────────────────────

export function checkClaude(root, files) {
  const out = []
  for (const f of files) {
    if (path.basename(f.path) !== 'CLAUDE.md') continue
    if (f.mode === '120000') {
      const target = resolveLink(root, f.path)
      if (target !== path.join(path.dirname(f.path), 'AGENTS.md')) {
        out.push({
          path: f.path,
          line: 1,
          id: 'CLAUDE',
          message: `CLAUDE.md must be a symlink to AGENTS.md in the same directory (points to ${
            target ?? 'outside the repo'
          })`,
        })
      }
      continue
    }
    const content = readTracked(root, f)
    const size = Buffer.byteLength(content)
    if (content.split('\n')[0] !== '@AGENTS.md' || size > 600) {
      out.push({
        path: f.path,
        line: 1,
        id: 'CLAUDE',
        message: `CLAUDE.md must start with \`@AGENTS.md\` and be at most 600 bytes (is ${size})`,
      })
    }
  }
  return out
}

export function checkSymlinks(root, files) {
  const out = []
  for (const f of files) {
    if (f.mode !== '120000') continue
    const inScope =
      f.path.startsWith('.agents/') ||
      f.path.startsWith('.claude/') ||
      f.path.startsWith('.cursor/') ||
      path.basename(f.path) === 'AGENTS.md' ||
      path.basename(f.path) === 'CLAUDE.md'
    if (!inScope) continue
    const rel = resolveLink(root, f.path)
    if (rel == null || !existsSync(path.join(root, rel))) {
      out.push({
        path: f.path,
        line: 1,
        id: 'SYMLINK',
        message: `symlink target ${readlinkSync(path.join(root, f.path))} does not resolve inside the repo`,
      })
      continue
    }
    if (f.path.startsWith('.claude/skills/') && !rel.startsWith('.agents/skills/')) {
      out.push({
        path: f.path,
        line: 1,
        id: 'SYMLINK',
        message: `.claude/skills/* must symlink into .agents/skills/ (points to ${rel})`,
      })
    }
  }
  return out
}

const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/

export function checkSkillFrontmatter(root, files) {
  const out = []
  for (const f of files) {
    const m = /^\.agents\/skills\/([^/]+)\/SKILL\.md$/.exec(f.path)
    if (!m || f.mode === '120000') continue
    const dir = m[1]
    const fm = parseFrontmatter(readTracked(root, f))
    if (!fm) {
      out.push({
        path: f.path,
        line: 1,
        id: 'SKILL-FRONTMATTER',
        message: 'SKILL.md must start with `---` YAML frontmatter',
      })
      continue
    }
    if (fm.name !== dir || !SKILL_NAME.test(fm.name ?? '')) {
      out.push({
        path: f.path,
        line: 2,
        id: 'SKILL-FRONTMATTER',
        message: `frontmatter name ${JSON.stringify(fm.name)} must equal the directory name "${dir}" (${SKILL_NAME})`,
      })
    }
    const desc = fm.description ?? ''
    if (desc.length === 0 || desc.length > 1024) {
      out.push({
        path: f.path,
        line: 3,
        id: 'SKILL-FRONTMATTER',
        message: `frontmatter description must be non-empty and at most 1024 characters (is ${desc.length})`,
      })
    }
  }
  return out
}

export function checkSkillDup(root, files) {
  const out = []
  const seen = new Map() // hash -> path
  for (const f of files) {
    if (!f.path.startsWith('.agents/') || f.mode === '120000') continue
    if (path.basename(f.path).startsWith('LICENSE')) continue
    const hash = createHash('sha256')
      .update(readFileSync(path.join(root, f.path)))
      .digest('hex')
    const prev = seen.get(hash)
    if (prev) {
      out.push({
        path: f.path,
        line: 1,
        id: 'SKILL-DUP',
        message: `byte-identical to ${prev}; vendored content lives once, reference it instead`,
      })
    } else {
      seen.set(hash, f.path)
    }
  }
  return out
}

// ── REF ───────────────────────────────────────────────────────────────────────

const PNPM_BUILTINS = new Set([
  'install',
  'i',
  'add',
  'exec',
  'dlx',
  'run',
  'test',
  '-r',
  '--filter',
  '--dir',
  '-C',
  'audit',
  'why',
  'list',
  'ls',
  'update',
  'up',
  'remove',
  'rm',
])

const CMD_PREFIXES = new Set(['bun', 'node', 'python3', 'bash', 'sh'])

/** Strip trailing punctuation and `:<line>` suffixes from a path token. */
function cleanToken(token) {
  let t = token
  for (;;) {
    const s = t.replace(/:\d+$/, '').replace(/[.,;:!?)'"\]]+$/, '')
    if (s === t) return t
    t = s
  }
}

/** Words a `dev` file registers via `@cmd(cmds, "<name>", ...)` (multi-line form included). */
export function devCommands(root) {
  const src = readFileSync(path.join(root, 'dev'), 'utf8')
  const names = new Set()
  for (const m of src.matchAll(/cmds,\s*"([^"]+)"/g)) names.add(m[1])
  return names
}

/**
 * REF violations in one prose file. `exists(rel)` answers repo-root-relative
 * existence and `isIgnored(rel)` is true for git-ignored paths (build outputs);
 * `topDirs` is the tracked top-level dir set; `devs` the ./dev subcommands;
 * `scripts` the root package.json script names.
 */
export function checkRefsInText(filePath, text, {exists, isIgnored = () => false, topDirs, devs, scripts}) {
  const out = []
  const spanRe = /(?<!`)`([^`\n]+)`(?!`)/g
  const lineStart = (i) => text.slice(0, i).split('\n').length
  const pathExists = (rel) => {
    if (exists(rel) || isIgnored(rel)) return true
    if (rel.startsWith('./')) {
      const rels = [rel.slice(2), path.posix.join(path.posix.dirname(filePath), rel.slice(2))]
      return rels.some((r) => exists(r) || isIgnored(r))
    }
    return false
  }
  const checkPath = (token, line, span) => {
    const t = cleanToken(token)
    if (/[<>*{$]/.test(t) || t.includes('...')) return
    if (t.startsWith('./')) {
      if (!pathExists(t)) {
        out.push({path: filePath, line, id: 'REF', message: `\`${span}\` names ${t} which does not exist`})
      }
      return
    }
    const top = t.split('/')[0]
    if (t.includes('/') && topDirs.has(top) && !pathExists(t)) {
      out.push({path: filePath, line, id: 'REF', message: `\`${span}\` names ${t} which does not exist`})
    }
  }
  for (const m of text.matchAll(spanRe)) {
    const span = m[1]
    const line = lineStart(m.index)
    const words = span.trim().split(/\s+/)
    if (words[0] === 'pnpm' && words.length > 1) {
      const word = words[1] === 'run' ? words[2] : words[1]
      if (word && !PNPM_BUILTINS.has(word) && !scripts.has(word)) {
        out.push({
          path: filePath,
          line,
          id: 'REF',
          message: `\`${span}\`: pnpm script "${word}" is not a root package.json script`,
        })
      }
      continue
    }
    if (words[0] === './dev' && words.length > 1) {
      if (!devs.has(words[1])) {
        out.push({path: filePath, line, id: 'REF', message: `\`${span}\`: "${words[1]}" is not a ./dev subcommand`})
      }
      continue
    }
    if (CMD_PREFIXES.has(words[0])) {
      if (words.length > 1) checkPath(words[1], line, span)
      continue
    }
    checkPath(words[0], line, span)
  }
  return out
}

/** Files REF applies to: AGENTS.md, CLAUDE.md, .cursor/rules/*.mdc, and non-vendored SKILL.md entry points. */
export function refProseFiles(root, files) {
  const vendored = new Set()
  const lockPath = path.join(root, 'skills-lock.json')
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    for (const name of Object.keys(lock.skills ?? {})) vendored.add(name)
  }
  return files.filter((f) => {
    if (f.mode === '120000') return false
    const base = path.basename(f.path)
    if (base === 'AGENTS.md' || base === 'CLAUDE.md') return true
    if (/^\.cursor\/rules\/[^/]+\.mdc$/.test(f.path)) return true
    const sm = /^\.agents\/skills\/([^/]+)\/SKILL\.md$/.exec(f.path)
    if (sm && !vendored.has(sm[1])) return true
    return false
  })
}

// ── TOOLCHAIN-PIN ─────────────────────────────────────────────────────────────

/** `mise.toml` [tools] versions for the named tools. */
export function miseTools(root) {
  const src = readFileSync(path.join(root, 'mise.toml'), 'utf8')
  const section = /\[tools\]([\s\S]*?)(?:\n\[|$)/.exec(src)?.[1] ?? ''
  const tools = {}
  for (const line of section.split('\n')) {
    const m = /^(?:"([^"]+)"|([\w.-]+))\s*=\s*"([^"]+)"/.exec(line.trim())
    if (m) tools[m[1] ?? m[2]] = m[3]
  }
  return tools
}

/** True when `pin` equals `mise` at the pin's own precision (`22` OK for `22.22.0`). */
function pinMatches(pin, mise) {
  const p = pin.replace(/^v/, '')
  return mise === p || mise.startsWith(p + '.') || mise.startsWith(p + '-')
}

/**
 * Documented exceptions to TOOLCHAIN-PIN, keyed by {file, tool, pin}: the pin
 * stays legal only while it equals the recorded value — a listed file whose
 * pinned value changes fails again.
 */
export const TOOLCHAIN_PIN_EXCEPTIONS = [
  {
    file: '.github/workflows/publish-client.yml',
    tool: 'node',
    pin: '24',
    reason: 'npm trusted publishing needs npm >= 11.5, bundled with Node 24',
  },
  {
    file: '.github/workflows/agents-ui.yml',
    tool: 'node',
    pin: '24',
    reason: 'npm trusted publishing needs npm >= 11.5, bundled with Node 24',
  },
  {
    file: '.github/workflows/seed-exact.yml',
    tool: 'bun',
    pin: '1.4.2',
    reason: 'the external exact app pins its own Bun, separate from the repo toolchain',
  },
]

function checkPin(out, file, line, tool, pin, mise) {
  if (pin == null) return
  const p = pin.replace(/^v/, '').replace(/-.*$/, '')
  if (pinMatches(p, mise)) return
  const exception = TOOLCHAIN_PIN_EXCEPTIONS.find((e) => e.file === file && e.tool === tool)
  if (exception?.pin === p) return
  const why = exception ? ` (allowed value: ${exception.pin} — ${exception.reason})` : ''
  out.push({
    path: file,
    line,
    id: 'TOOLCHAIN-PIN',
    message: `${tool} pinned to ${pin} but mise.toml pins ${mise}${why}`,
  })
}

const TOOL_OF_KEY = {'go-version': 'go', 'node-version': 'node', 'bun-version': 'bun'}
const FROM_TOOL = {golang: 'go', node: 'node', 'oven/bun': 'bun'}

export function checkToolchainPins(root, files, tools) {
  const out = []
  for (const f of files) {
    const isWorkflow =
      /^\.github\/workflows\/[^/]+\.yml$/.test(f.path) || /^\.github\/actions\/.*\/action\.yml$/.test(f.path)
    const isDocker = /(^|\/)Dockerfile[^/]*$|\.Dockerfile$/.test(f.path)
    if (!isWorkflow && !isDocker) continue
    const lines = readTracked(root, f).split('\n')
    let stepUses = null // action name of the current step, when it is pin-checked
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const no = i + 1
      const uses = /uses:\s*(\S+)/.exec(line)
      if (uses) stepUses = uses[1]
      const kv = /^\s*(go-version|node-version|bun-version):\s*'?([^'"\s]+)'?/.exec(line)
      if (isWorkflow && kv) {
        const tool = TOOL_OF_KEY[kv[1]]
        if (tools[tool]) checkPin(out, f.path, no, tool, kv[2], tools[tool])
      }
      const ver = /^\s*version:\s*'?([^'"\s]+)'?/.exec(line)
      if (isWorkflow && ver) {
        if (stepUses?.startsWith('golangci/golangci-lint-action') && tools['golangci-lint']) {
          checkPin(out, f.path, no, 'golangci-lint', ver[1], tools['golangci-lint'])
        } else if (stepUses?.startsWith('pnpm/action-setup') && tools['pnpm']) {
          checkPin(out, f.path, no, 'pnpm', ver[1], tools['pnpm'])
        }
      }
      if (isDocker) {
        const from = /^\s*FROM\s+([^:\s]+):([^\s]+)/.exec(line)
        if (from && FROM_TOOL[from[1]] && tools[FROM_TOOL[from[1]]]) {
          checkPin(out, f.path, no, FROM_TOOL[from[1]], from[2], tools[FROM_TOOL[from[1]]])
        }
      }
    }
  }
  return out
}

/** All package.json script names across the repo (root and workspace packages). */
function scriptNames(root, files) {
  const names = new Set()
  for (const f of files) {
    if (path.basename(f.path) !== 'package.json' || f.path.includes('node_modules/')) continue
    try {
      for (const s of Object.keys(JSON.parse(readFileSync(path.join(root, f.path), 'utf8')).scripts ?? {})) names.add(s)
    } catch {
      // Not JSON (unusual) — ignore.
    }
  }
  return names
}

// ── Driver ────────────────────────────────────────────────────────────────────

/** Run every check against the repo at `root`; returns all violations. */
export function runChecks(root = ROOT, files = lsFiles(root)) {
  // Deleted-but-unstaged index entries are not checked; lstat sees broken
  // symlinks that existsSync would miss.
  const present = (rel) => {
    try {
      lstatSync(path.join(root, rel))
      return true
    } catch {
      return false
    }
  }
  files = files.filter((f) => present(f.path))
  const exists = (rel) => existsSync(path.join(root, rel))
  const ignoredCache = new Map()
  const isIgnored = (rel) => {
    if (!ignoredCache.has(rel)) {
      const r = spawnSync('git', ['-C', root, 'check-ignore', '-q', rel])
      ignoredCache.set(rel, r.status === 0)
    }
    return ignoredCache.get(rel)
  }
  const ctx = {
    exists,
    isIgnored,
    topDirs: topLevelDirs(files),
    devs: existsSync(path.join(root, 'dev')) ? devCommands(root) : new Set(),
    // Root scripts plus every workspace package's scripts: prose runs `pnpm <script>`
    // inside whichever package the skill/document is about.
    scripts: scriptNames(root, files),
  }
  const out = [
    ...checkClaude(root, files),
    ...checkSymlinks(root, files),
    ...checkSkillFrontmatter(root, files),
    ...checkSkillDup(root, files),
    ...checkToolchainPins(root, files, miseTools(root)),
  ]
  for (const f of refProseFiles(root, files)) {
    out.push(...checkRefsInText(f.path, readTracked(root, f), ctx))
  }
  return out.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const violations = runChecks()
  for (const v of violations) console.log(`${v.path}:${v.line}: [${v.id}] ${v.message}`)
  if (violations.length) {
    console.log(`\n${violations.length} violation(s)`)
    process.exit(1)
  }
}
