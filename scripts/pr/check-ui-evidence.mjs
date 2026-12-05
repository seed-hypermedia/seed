#!/usr/bin/env node
/**
 * check-ui-evidence.mjs — enforce the "a PR that changes UI must show it" rule.
 *
 * Inputs come from the environment (set by check-pr-ui-evidence.yml):
 *   PR_FILES   newline-separated changed files (or computed from BASE_REF)
 *   PR_BODY    the pull request description
 *   PR_DRAFT   'true' when the PR is a draft
 *   PR_LABELS  JSON array of label names
 *   BASE_REF   base branch; used for `git diff origin/<base>...HEAD`
 *
 * Passes when no UI file changed, the `ui-evidence:not-visible` label is set, a
 * `## How it looks` section embeds at least one reachable image/video hosted on
 * the `pr-assets/` orphan branch, or the PR is a draft whose first non-empty
 * body line starts with `Screenshots missing:`.
 */

import {execFileSync} from 'node:child_process'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

export const ASSET_PREFIX = 'https://raw.githubusercontent.com/seed-hypermedia/seed/pr-assets/'

export const FAILURE_MESSAGE = `This pull request changes UI files but its description has no screenshots. Capture the change in the running app from this branch: a before and an after screenshot at the same place (plus dark mode if it is styled), and a short recording for behaviour changes. Push the files to an orphan branch \`pr-assets/<pr-number>-<topic>\` and embed \`https://raw.githubusercontent.com/seed-hypermedia/seed/pr-assets/<pr-number>-<topic>/<file>\` under a \`## How it looks\` heading. If you cannot run the app, mark the PR as draft and start the description with \`Screenshots missing: <reason>\`. If no visible output changed, a maintainer can add the \`ui-evidence:not-visible\` label.`

const UI_INCLUDE = [/^frontend\/.*\.(tsx|jsx|css|scss|html)$/, /^frontend\/apps\/mobile-exact\/.*\.contract$/]
const UI_EXCLUDE = [
  /\.test\.[^/]+$/,
  /\/__tests__\//,
  /\/e2e\//,
  /\/tests\//,
  /\.stories\.[^/]+$/,
  /^frontend\/apps\/cli\//,
]

export function isUiFile(file) {
  return UI_INCLUDE.some((re) => re.test(file)) && !UI_EXCLUDE.some((re) => re.test(file))
}

/** Asset URLs embedded under the `## How it looks` heading of a PR body. */
export function evidenceUrls(body) {
  const lines = (body ?? '').split('\n')
  const start = lines.findIndex((l) => /^##\s+How it looks\b/.test(l))
  if (start === -1) return null
  const urls = []
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break
    for (const m of line.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) urls.push(m[1])
    for (const m of line.matchAll(/<(?:img|video)\b[^>]*\bsrc="([^"]+)"/g)) urls.push(m[1])
  }
  return urls
}

async function reachable(url) {
  for (const method of ['HEAD', 'GET']) {
    try {
      const res = await fetch(url, {method})
      const type = res.headers.get('content-type') ?? ''
      if (res.ok && (type.startsWith('image/') || type.startsWith('video/'))) return true
      if (method === 'HEAD') continue
      return false
    } catch {
      if (method === 'GET') return false
    }
  }
  return false
}

/**
 * Evaluate the PR. `fetchCheck` overrides the URL probe (tests pass a stub and
 * the CLI uses --offline or the network). Returns {ok, reason?}.
 */
export async function evaluate({
  files,
  body = '',
  draft = false,
  labels = [],
  offline = false,
  fetchCheck = reachable,
}) {
  if (!files.some(isUiFile)) return {ok: true}
  if (labels.includes('ui-evidence:not-visible')) return {ok: true}
  const firstLine = body.split('\n').find((l) => l.trim() !== '') ?? ''
  if (draft && firstLine.startsWith('Screenshots missing:')) return {ok: true}
  const urls = evidenceUrls(body)
  if (!urls || urls.length === 0) return {ok: false, reason: 'no-evidence'}
  for (const url of urls) {
    if (!url.startsWith(ASSET_PREFIX)) return {ok: false, reason: `asset not hosted on pr-assets: ${url}`}
  }
  if (!offline) {
    for (const url of urls) {
      if (!(await fetchCheck(url))) return {ok: false, reason: `asset unreachable or not an image/video: ${url}`}
    }
  }
  return {ok: true}
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const args = process.argv.slice(2)
  const offline = args.includes('--offline')
  const baseRef = process.env.BASE_REF ?? 'main'
  const files = (
    process.env.PR_FILES ?? execFileSync('git', ['diff', '--name-only', `origin/${baseRef}...HEAD`], {encoding: 'utf8'})
  )
    .split('\n')
    .filter(Boolean)
  let labels = []
  try {
    labels = JSON.parse(process.env.PR_LABELS ?? '[]')
  } catch {
    labels = []
  }
  const result = await evaluate({
    files,
    body: process.env.PR_BODY ?? '',
    draft: process.env.PR_DRAFT === 'true',
    labels,
    offline,
  })
  if (result.ok) {
    console.log('UI evidence check passed.')
  } else {
    console.log(FAILURE_MESSAGE)
    if (result.reason) console.log(`\n(${result.reason})`)
    process.exit(1)
  }
}
