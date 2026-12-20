#!/usr/bin/env node
// Release blog post for the run-release skill.
//
//   release-blog.mjs check <version>
//       Which local signing key can publish the post? Prints the usable keys and exits 0, or says
//       what is missing and exits 1. Run it BEFORE tagging: a release nobody here can announce
//       should not start.
//
//   release-blog.mjs publish <version> --key <name> --notes <file> --summary <text> [--intro <text>] [--dry-run]
//       Turns the GitHub release notes into the blog document and publishes it at
//       /blog/release-<version without dots>, then reads it back from the site.
//
// The blog document is the release notes with: a Download button on top, one intro paragraph,
// headings one level up (the title is the document name), and no "Full Changelog" line.
import {execFileSync, spawnSync} from 'node:child_process'
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'

const SPACE = process.env.SEED_RELEASE_BLOG_SPACE || 'z6Mko5npVz4Bx9Rf4vkRUf2swvb568SDbhLwStaha3HzgrLS'
const SITE = (process.env.SEED_RELEASE_BLOG_SITE || 'https://seedteamtalks.hyper.media').replace(/\/$/, '')
const PARENT_PATH = 'blog'
const DOWNLOAD_URL = 'https://seed.hyper.media/hm/download'

function fail(message) {
  console.error(`✗ ${message}`)
  process.exit(1)
}

// npx must not run inside this repo (its package.json breaks it), so every call runs from tmp.
function seedCli(args, {inherit = false} = {}) {
  const hasGlobal = spawnSync('seed-cli', ['--version'], {stdio: 'ignore'}).status === 0
  const [cmd, prefix] = hasGlobal ? ['seed-cli', []] : ['npx', ['-y', '@seed-hypermedia/cli@latest']]
  return execFileSync(cmd, [...prefix, ...args], {
    cwd: tmpdir(),
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  })
}

function postPath(version) {
  if (!/^\d{4}\.\d{1,2}\.\d+$/.test(version || '')) fail(`Not a release version (YYYY.M.N): ${version}`)
  return `${PARENT_PATH}/release-${version.replaceAll('.', '')}`
}

async function resource(path) {
  const res = await fetch(`${SITE}/api/Resource?id=${encodeURIComponent(`hm://${SPACE}/${path}`)}`)
  if (!res.ok) fail(`${SITE} answered HTTP ${res.status} for hm://${SPACE}/${path}`)
  return (await res.json()).json
}

async function resourceType(path) {
  return (await resource(path))?.type
}

/** Local keys that may write under /blog: the space's own key, or a WRITER/AGENT delegate of it. */
function usableKeys() {
  const keys = JSON.parse(seedCli(['key', 'list', '--json']))
  const {capabilities} = JSON.parse(
    seedCli(['account', 'capabilities', `hm://${SPACE}/${PARENT_PATH}`, '--json', '-s', SITE]),
  )
  const covers = (capPath) =>
    !capPath || `/${PARENT_PATH}`.startsWith(capPath.startsWith('/') ? capPath : `/${capPath}`)
  const roles = new Map()
  for (const c of capabilities) {
    if ((c.role === 'WRITER' || c.role === 'AGENT') && covers(c.path)) roles.set(c.delegate, c.role)
  }
  return keys.map((k) => ({...k, role: k.accountId === SPACE ? 'OWNER' : roles.get(k.accountId)})).filter((k) => k.role)
}

async function check(version) {
  const path = postPath(version)
  if ((await resourceType(PARENT_PATH)) !== 'document') fail(`No blog document at ${SITE}/hm/${SPACE}/${PARENT_PATH}`)
  if ((await resourceType(path)) === 'document') fail(`The post already exists: ${SITE}/hm/${SPACE}/${path}`)
  const keys = usableKeys()
  if (!keys.length) {
    fail(
      `No local signing key can write hm://${SPACE}/${PARENT_PATH}.\n` +
        `  Fix before tagging: import a key that has access (seed-cli key import), or have a writer of the\n` +
        `  space delegate one of yours (seed-cli capability create --delegate <your account> --role WRITER).\n` +
        `  Local keys: seed-cli key list. Writers of the space: seed-cli account capabilities hm://${SPACE}`,
    )
  }
  console.log(`Post: ${SITE}/hm/${SPACE}/${path} (free)`)
  console.log(`Keys on this machine that can publish it${keys.length > 1 ? ' (ask the user which one)' : ''}:`)
  for (const k of keys) console.log(`  --key ${k.name}   ${k.accountId}   ${k.role}`)
}

export function buildPost({version, notes, summary, intro}) {
  const body = notes
    .split('\n')
    .filter((line) => !/^\**Full Changelog\**:/i.test(line.trim()))
    .map((line) => line.replace(/^#(#+ )/, '$1'))
    .join('\n')
    .trim()
  // The block comment needs an id for `type:` to be read; without one the line is a plain link.
  const button = `<${DOWNLOAD_URL}> <!-- id:dl${version.replaceAll('.', '')} type:Button attrs:${JSON.stringify({
    alignment: 'center',
    name: `Download ${version}`,
  })} -->`
  return [
    '---',
    `name: ${JSON.stringify(`Release ${version}`)}`,
    `summary: ${JSON.stringify(summary)}`,
    '---',
    button,
    '',
    intro || summary,
    '',
    body,
    '',
  ].join('\n')
}

async function publish(version, opts) {
  const path = postPath(version)
  for (const name of ['key', 'notes', 'summary']) if (!opts[name]) fail(`publish needs --${name}`)
  const markdown = buildPost({
    version,
    notes: readFileSync(resolve(opts.notes), 'utf8'),
    summary: opts.summary,
    intro: opts.intro,
  })
  if (opts['dry-run']) return console.log(markdown)
  const key = usableKeys().find((k) => k.name === opts.key || k.accountId === opts.key)
  if (!key) fail(`Key ${opts.key} cannot write hm://${SPACE}/${PARENT_PATH}. Run: release-blog.mjs check ${version}`)
  const file = join(mkdtempSync(join(tmpdir(), 'release-blog-')), 'post.md')
  writeFileSync(file, markdown)
  const args = ['document', 'create', '-f', file, '-p', path, '-k', key.name, '-s', SITE]
  if (key.accountId !== SPACE) args.push('-a', SPACE)
  seedCli(args, {inherit: true})
  const published = await resource(path)
  if (published?.type !== 'document') fail(`Published, but ${SITE} does not serve hm://${SPACE}/${path} yet`)
  if (published.document?.content?.[0]?.block?.type !== 'Button') {
    fail(`Published at ${SITE}/hm/${SPACE}/${path}, but its first block is not the Download button: fix it by hand`)
  }
  console.log(`✓ ${SITE}/hm/${SPACE}/${path}`)
}

const [command, version, ...rest] = process.argv.slice(2)
const opts = {}
for (let i = 0; i < rest.length; i++) {
  if (!rest[i].startsWith('--')) fail(`Unexpected argument: ${rest[i]}`)
  const name = rest[i].slice(2)
  opts[name] = name === 'dry-run' ? true : rest[++i]
}
if (command === 'check') await check(version)
else if (command === 'publish') await publish(version, opts)
else fail('Usage: release-blog.mjs check <version> | publish <version> --key <name> --notes <file> --summary <text>')
