/**
 * sync-hypermedia.ts — hypermedia/ (developer docs, Hypermedia schema library, agents docs) ⇄ its Hypermedia site.
 *
 *   cd frontend/apps/cli
 *   bun run src/sync-hypermedia.ts push [--dry-run] [--server <url>] [--key <name>] [--keep-stale]
 *   bun run src/sync-hypermedia.ts pull [--server <url>] [--space <uid>]
 *   bun run src/sync-hypermedia.ts dev  [--api <url>] [--daemon <url>] [--interval <ms>] [--no-push] [--no-watch] [--keep-stale]
 *   bun run src/sync-hypermedia.ts preflight
 *
 * This is `seed-cli space import / export / dev` (utils/space-sync.ts) with the
 * folder's own layout on top (see `layout` below): a tree of folders holding
 * the Hypermedia concepts at the root, the schema library (schema/), the API
 * (rpc/), the examples (example/), the guides (build/) and the agents docs (agent/),
 * where every page publishes at its path.
 *
 * Schema files are handled by the generic import: a type file becomes the
 * document's `schemaDefinition` blob, a `{$type, value}` file makes the
 * document conform to `$type`. On top of that, push and dev verify every
 * schema CID against schemas.lock.json first, and a pull that changed a schema
 * refreshes the lockfile and the bundled registry.
 *
 * push: publish the schema blobs, then import hypermedia/ as documents.
 *       Existing documents are updated by block id on their own history;
 *       unchanged documents publish nothing.
 * pull: export every document of the space back into hypermedia/.
 * dev:  the local editing loop against the desktop dev app (see `space dev`).
 * preflight: what a push would refuse to publish over, checked offline with no key (links, tree, CIDs).
 *       check.mjs runs it, so a pull request fails on what would otherwise fail the release's publish.
 */

import {spawnSync} from 'node:child_process'
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs'
import {dirname, join, relative, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

import {
  createSeedClient,
  fileToIpfsBlobs,
  parseMarkdown,
  type HMSigner,
  type SeedClient,
} from '@seed-hypermedia/client'
import {runDevLoop} from './utils/dev-loop'
import {resolveSigningKey} from './utils/keys'
import {createSignerFromKey} from './utils/signer'
import {
  checkLinks,
  checkTree,
  encodeSchemaBlob,
  exportSpace,
  importSpace,
  retireMissing,
  type ImportOptions,
  type SpaceLayout,
} from './utils/space-sync'

// ── Paths ─────────────────────────────────────────────────────────────────────

const DIR = dirname(fileURLToPath(import.meta.url)) // frontend/apps/cli/src
const REPO_ROOT = resolve(DIR, '../../../..')
const SCHEMAS_DIR = resolve(REPO_ROOT, 'hypermedia')

/** Every schema file under `dir`, relative to it (`block/image.schema.json`), sorted. */
function listSchemaFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const entry of readdirSync(d).sort()) {
      const full = join(d, entry)
      if (statSync(full).isDirectory()) {
        if (!entry.startsWith('.') && entry !== 'node_modules') walk(full)
      } else if (entry.endsWith('.schema.json')) {
        out.push(relative(dir, full))
      }
    }
  }
  walk(dir)
  return out.sort()
}

// ── Naming ────────────────────────────────────────────────────────────────────

/**
 * The folder never names the space it publishes to. Pages link to each other with relative links, and
 * absolute references to the docs space (schema bindings, links in examples) use `hm://hyper.media/…`.
 * The sync resolves that name to the space of the signing key on push, and writes it back on pull.
 */
const LIBRARY_AUTHORITY = 'hyper.media'

/**
 * How documents of the space map onto hypermedia/: every page publishes at its path.
 *   index.md      → the home document
 *   README.md     → not published (it describes the folder on GitHub)
 *   <x>.md        → /<x>         (block/image.md → /schema/block/image)
 * A schema file sits beside its document as <basename>.schema.json.
 */
export const layout: SpaceLayout = {
  pathForFile(file) {
    if (file === 'index.md') return ''
    if (file === 'README.md') return null
    return '/' + file.replace(/\.md$/, '')
  },
  fileForPath(path) {
    if (path === '') return 'index.md'
    return `${path.replace(/^\//, '')}.md`
  },
  schemaFileFor: (mdFile) => mdFile.replace(/\.md$/, '.schema.json'),
  selfAuthority: LIBRARY_AUTHORITY,
  // No page without a parent page, no parent without a card of each child (scripts/hypermedia/tree.mjs fixes cards).
  requireChildCards: true,
  fileForLinkPath(path) {
    if (path === '') return 'index.md'
    return `${path.replace(/^\//, '')}.md`
  },
}

// ── Schema blobs ──────────────────────────────────────────────────────────────

/** Encode every schema file and verify it against the lockfile; the blobs to publish. */
export async function loadSchemaBlobs(dir = SCHEMAS_DIR): Promise<Array<{data: Uint8Array; cid: string}>> {
  const lock = JSON.parse(readFileSync(resolve(dir, 'schemas.lock.json'), 'utf8')) as {schemas: Record<string, string>}
  const files = listSchemaFiles(dir)
  const blobs: Array<{data: Uint8Array; cid: string}> = []
  const mismatches: string[] = []
  for (const file of files) {
    const basename = file.replace(/\.schema\.json$/, '')
    const obj = JSON.parse(readFileSync(resolve(dir, file), 'utf8'))
    const {data, cid} = await encodeSchemaBlob(obj)
    const lockUrl = `hm://${LIBRARY_AUTHORITY}/${basename}`
    const expected = lock.schemas[lockUrl]
    if (!expected) {
      mismatches.push(`${file}: no lockfile entry for ${lockUrl}`)
    } else if (expected !== cid) {
      mismatches.push(`${file}: CID mismatch\n      computed ${cid}\n      lockfile ${expected}`)
    }
    blobs.push({data, cid})
  }
  if (mismatches.length > 0) {
    throw new Error(
      `${mismatches.join('\n')}\n${
        mismatches.length
      } schema CID mismatch(es). Run \`node scripts/hypermedia/publish.mjs\` and retry.`,
    )
  }
  return blobs
}

/** Load the release's schemas and home icon, verifying that the metadata names the bundled image. */
export async function loadPublicationBlobs(dir = SCHEMAS_DIR): Promise<Array<{data: Uint8Array; cid: string}>> {
  const schemas = await loadSchemaBlobs(dir)
  const icon = await fileToIpfsBlobs(readFileSync(resolve(dir, 'assets/HyperMedia_IconInverse.png')))
  const {metadata} = parseMarkdown(readFileSync(resolve(dir, 'index.md'), 'utf8'))
  if (metadata.icon !== `ipfs://${icon.cid}`) {
    throw new Error(`Home icon CID mismatch: set index.md icon to ipfs://${icon.cid}`)
  }
  return [...schemas, ...icon.blobs]
}

/** Refresh the lockfile and the bundled registry after schema files changed. */
function refreshSchemaArtifacts() {
  for (const script of [
    'scripts/hypermedia/publish.mjs',
    'scripts/hypermedia/gen-registry.mjs',
    'scripts/hypermedia/typegen.mjs',
  ]) {
    const run = spawnSync('node', [script], {cwd: REPO_ROOT, stdio: 'inherit'})
    if (run.status !== 0) throw new Error(`${script} failed`)
  }
}

// ── Commands ──────────────────────────────────────────────────────────────────

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  return idx >= 0 ? args[idx + 1] : undefined
}

/**
 * The web address of the site `serverUrl` serves, when the space it serves is `account`; null for any
 * other server (a gateway reached for a space it does not serve, a local dev site). Asked of the
 * server on every push, so a space is never given the address of a site that serves another space.
 */
export async function registeredSiteUrl(
  client: Pick<SeedClient, 'request'>,
  serverUrl: string,
  account: string,
): Promise<string | null> {
  const {hostname, origin} = new URL(serverUrl)
  const info = await client.request('GetDomain', {domain: hostname}).catch(() => null)
  return info?.registeredAccountUid === account ? origin : null
}

/**
 * The home document's metadata as it is published to one server, keeping the source unchanged: the
 * `siteUrl` of the site that serves the space (which is what lets an app show `hyper.media/tool`
 * rather than the gateway form of the address), and a staging label on the staging site. A `siteUrl`
 * in the source is dropped: the folder never names the site it publishes to.
 */
export function publicationMetadataFor(serverUrl: string, siteUrl?: string | null): ImportOptions['metadataFor'] {
  const staging = new URL(serverUrl).hostname === 'staging.hyper.media'
  return (file, metadata) => {
    if (file !== 'index.md') return metadata
    const {siteUrl: _source, ...rest} = metadata
    return {...rest, ...(staging ? {name: `${metadata.name} [STAGING]`} : {}), ...(siteUrl ? {siteUrl} : {})}
  }
}

/** Publish the schema and icon blobs, then import hypermedia/ into `account` on `client`. */
async function pushTo(serverUrl: string, signer: HMSigner, account: string, dryRun: boolean, keepStale = false) {
  const client = createSeedClient(serverUrl)
  const blobs = await loadPublicationBlobs()
  console.log(`Publication blobs: ${blobs.length} encoded, schema and icon CIDs verified.`)
  if (!dryRun) {
    // One request per blob through the daemon's blob endpoint: a site's API may cap its request
    // bodies at a few KB (staging does, at 4 KB), and the daemon route carries file-sized bodies.
    console.log(`Publishing ${blobs.length} schema and icon blobs...`)
    // The documents that use these blobs live in the space's default area.
    for (const blob of blobs) await client.putBlob(blob, {space: account, area: 'default'})
    console.log('  done.\n')
  }
  const siteUrl = await registeredSiteUrl(client, serverUrl, account)
  console.log(siteUrl ? `Site:    ${siteUrl}\n` : `Site:    ${serverUrl} does not serve this space; no siteUrl is set.\n`)
  const result = await importSpace({
    client,
    signer,
    account,
    dir: SCHEMAS_DIR,
    layout,
    dryRun,
    metadataFor: publicationMetadataFor(serverUrl, siteUrl),
    movedFromFor: movedDocsPaths,
    log: (line) => console.log('  ' + line),
  })
  const movedFrom = new Set(result.moved.map((m) => m.split(' -> ')[0]!))
  const retired = keepStale
    ? []
    : await retireMissing({
        client,
        signer,
        account,
        dir: SCHEMAS_DIR,
        layout,
        dryRun,
        skip: movedFrom,
        log: (line) => console.log('  ' + line),
      })
  console.log(
    `\n${dryRun ? 'DRY RUN' : 'DONE'}: ${result.created.length} created, ${result.moved.length} moved, ${
      result.updated.length
    } updated, ${result.unchanged.length} unchanged, ${retired.length} retired.`,
  )
  return result
}

/**
 * Where each page lived before the knowledge base was regrouped (agent/, build/, operate/, contribute/,
 * software/, and the concept pages app, trigger). Block ids identify a moved page on their own; this
 * covers a page that has none, so the old address still becomes a redirect.
 */
const MOVED_FROM: Record<string, string> = {
  'agent/actor': 'app-environment/actor',
  'agent/attachment': 'app-environment/attachment',
  'agent/batch-step': 'app-environment/batch-step',
  'agent/brief': 'app-environment/brief',
  'agent/call': 'app-environment/call',
  'agent/child': 'app-environment/child',
  'agent/continue-as-new': 'app-environment/continue-as-new',
  'agent/contract': 'app-environment/contract',
  'agent/delegate': 'app-environment/delegate',
  'agent/durable-sessions': 'app-environment/durable-sessions',
  'agent/effect-outbox': 'app-environment/effect-outbox',
  'agent/firing': 'app-environment/firing',
  'agent/glossary': 'app-environment/glossary',
  'agent/grants': 'app-environment/grants',
  'agent/guide': 'app-environment/guide',
  'agent/how-it-works': 'app-environment/system-overview',
  'agent/in-the-app': 'app-environment/desktop-ui',
  'agent/journal': 'app-environment/journal',
  'agent/log': 'app-environment/log',
  'agent/mcp': 'app-environment/mcp',
  'agent/model-providers': 'app-environment/model-providers',
  'agent/park': 'app-environment/park',
  'agent/plan': 'app-environment/plan',
  'agent/promotion': 'app-environment/promotion',
  'agent/prompt': 'app-environment/prompt-injection-map',
  'agent/read': 'app-environment/read',
  'agent/runs': 'app-environment/runs',
  'agent/script': 'app-environment/script',
  'agent/security': 'app-environment/security',
  'agent/session-continuation': 'app-environment/session-continuation',
  'agent/space': 'app-environment/space',
  'agent/space-index': 'app-environment/space-index',
  'agent/step': 'app-environment/step',
  'agent/tool-document': 'app-environment/tool-document',
  'agent/tools': 'app-environment/tools',
  'agent/triggers': 'app-environment/triggers',
  'agent/typed-result': 'app-environment/typed-result',
  'agent/wake-source': 'app-environment/wake-source',
  'agent/wrench-palette': 'app-environment/wrench-palette',
  'agent/write': 'app-environment/write',
  app: 'apps/apps-and-tools',
  'build/custom-pages': 'apps/document-pages',
  'build/signed-api': 'app-environment/signed-api',
  'build/websocket-subscriptions': 'app-environment/websocket-subscriptions',
  'contribute/contributing': 'build/contributing',
  'contribute/development': 'app-environment/development',
  'contribute/local-ci': 'build/local-ci',
  'contribute/releasing': 'build/releasing',
  'contribute/sentry': 'build/sentry',
  'operate/environments': 'app-environment/environments',
  'operate/operations': 'app-environment/operations',
  'operate/persistence': 'app-environment/persistence',
  'operate/self-hosting': 'build/self-hosting',
  'operate/troubleshooting': 'app-environment/troubleshooting',
  'schema/workflows': 'schema/user-stories',
  software: 'apps',
  'software/app-environment': 'apps/app-environment',
  'software/cli': 'apps/cli',
  'software/daemon': 'apps/daemon',
  'software/desktop': 'apps/desktop',
  'software/explorer': 'apps/explorer',
  'software/mobile': 'apps/mobile',
  'software/notify': 'apps/notify',
  'software/vault': 'apps/vault',
  'software/web': 'apps/web',
  trigger: 'apps/triggers',
}

/** The addresses a page may have lived at before, most likely first, in the caller's path form. */
export function movedDocsPaths(path: string): string[] {
  const slash = path.startsWith('/') ? '/' : ''
  const clean = path.replace(/^\//, '')
  const from = MOVED_FROM[clean]
  if (!from) return []
  // Pages under app-environment/ lived under agent/ before that, which is where production may still hold them.
  const older = from.startsWith('app-environment/') ? [`agent/${from.slice('app-environment/'.length)}`] : []
  return [from, ...older].filter((p) => p !== clean).map((p) => slash + p)
}

/**
 * Everything a push refuses to publish over that can be known without a key or a server: a schema
 * or icon CID that does not match, a link that would break, a page outside the tree. These are the
 * same functions the push calls, so a tree that passes here is not refused there for these reasons.
 * The space is a placeholder: no rule depends on which account the tree is published to.
 */
export async function preflightProblems(dir = SCHEMAS_DIR): Promise<string[]> {
  const problems: string[] = []
  try {
    await loadPublicationBlobs(dir)
  } catch (err) {
    problems.push((err as Error).message)
  }
  const opts = {account: PREFLIGHT_ACCOUNT, dir, layout} as ImportOptions
  const prepared = new Map()
  // A link is printed as the source wrote it where it can be: the placeholder space means nothing to a reader.
  const shown = (link: string) => link.replace(`hm://${PREFLIGHT_ACCOUNT}`, `hm://${LIBRARY_AUTHORITY}`)
  for (const b of checkLinks(opts, undefined, prepared))
    problems.push(`${b.file}: broken link ${shown(b.link)} (${b.reason})`)
  for (const v of checkTree(opts, prepared)) problems.push(`${v.file}: ${v.message}`)
  return problems
}

const PREFLIGHT_ACCOUNT = 'z6MkpreflightPlaceholderSpaceNoDocumentIsPublishedHere'

async function preflight() {
  const problems = await preflightProblems()
  if (problems.length) {
    console.error(`${problems.length} problem(s) a push of hypermedia/ would be refused over:`)
    for (const p of problems) console.error(`  ${p}`)
    process.exit(1)
  }
  console.log('hypermedia/ is publishable: schema and icon CIDs match, no broken links, the tree is whole.')
}

/** `main`, unless the environment supplies the key (CI), in which case the environment's key is used. */
function defaultKeyName(): string | undefined {
  return process.env.SEED_CLI_KEYFILE || process.env.SEED_CLI_MNEMONIC ? undefined : 'main'
}

function noSigner(): HMSigner {
  const fail = () => {
    throw new Error('no signing key (dry run)')
  }
  return {getPublicKey: fail, sign: fail}
}

/**
 * The hyper.media documentation space is release-derived: refuse to publish to
 * it directly unless the tagged-release workflow opted in with
 * SEED_DOCS_RELEASE_PUBLISH=1 (set in sync-hypermedia.yml's publish step).
 */
export function assertMayPublish({
  account,
  dryRun,
  env,
}: {
  account: string
  dryRun: boolean
  env: Record<string, string | undefined>
}) {
  if (dryRun) return
  if (account !== 'z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB') return
  if (env.SEED_DOCS_RELEASE_PUBLISH === '1') return
  throw new Error(
    'hm://z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB is the hyper.media documentation space. Its content comes only from hypermedia/ in a tagged Seed release (sync-hypermedia.yml). Edit the files and ship them in a release; use `pnpm hypermedia:dev` for previews.',
  )
}

async function push(args: string[]) {
  const dryRun = args.includes('--dry-run')
  const serverUrl = argValue(args, '--server') ?? 'https://hyper.media'
  // The main key by default; in CI the key comes from SEED_CLI_KEYFILE or SEED_CLI_MNEMONIC (see utils/keys.ts).
  const keyName = argValue(args, '--key') ?? defaultKeyName()

  // A dry run needs no signer: it only diffs against the server, so it may name the space with --space.
  const key = dryRun
    ? await resolveSigningKey(keyName, {dev: false}).catch(() => null)
    : await resolveSigningKey(keyName, {dev: false})
  const account = key?.accountId ?? argValue(args, '--space')
  if (!account) {
    console.error(
      `No signing key "${keyName ?? '(from the environment)'}" found. Pass --key, or --space <uid> for a dry run.`,
    )
    process.exit(2)
  }
  const signer = key ? createSignerFromKey(key) : noSigner()
  console.log(`Account: ${account}${key ? '' : '  (no key)'}`)
  console.log(`Server:  ${serverUrl}`)
  console.log(`Mode:    ${dryRun ? 'DRY RUN' : 'PUBLISH'}\n`)

  assertMayPublish({account, dryRun, env: process.env})
  await pushTo(serverUrl, signer, account, dryRun, args.includes('--keep-stale'))
  console.log(`Root: hm://${account}`)
}

async function pull(args: string[]) {
  const serverUrl = argValue(args, '--server') ?? 'https://hyper.media'
  const uid =
    argValue(args, '--space') ??
    (await resolveSigningKey(argValue(args, '--key') ?? defaultKeyName(), {dev: false}).catch(() => null))?.accountId
  if (!uid) {
    console.error('Pass --space <uid>, or have the main key (or --key <name>) so the space can be found.')
    process.exit(2)
  }
  console.log(`Space:  hm://${uid}`)
  console.log(`Server: ${serverUrl}\n`)

  const client = createSeedClient(serverUrl)
  const result = await exportSpace({client, uid, dir: SCHEMAS_DIR, layout, log: (line) => console.log('  ' + line)})
  console.log(`\nPulled: ${result.written.length} written, ${result.unchanged.length} unchanged.`)
  if (result.written.some((f) => f.endsWith('.schema.json'))) refreshSchemaArtifacts()
}

/** `space dev` on hypermedia/ with its layout; schema blobs go up before the documents. */
async function dev(args: string[]) {
  await runDevLoop({
    dir: SCHEMAS_DIR,
    apiUrl: argValue(args, '--api') ?? 'http://localhost:58004',
    daemonUrl: argValue(args, '--daemon') ?? 'http://localhost:58001',
    intervalMs: Number(argValue(args, '--interval') ?? 2000),
    push: !args.includes('--no-push'),
    watchFiles: !args.includes('--no-watch'),
    retireStale: !args.includes('--keep-stale'),
    // The dev site is current now; say whether the canonical Hypermedia site on
    // hyper.media is, so stale data there is never a surprise.
    afterStart: async () => {
      const server = argValue(args, '--server') ?? 'https://hyper.media'
      const key = await resolveSigningKey(argValue(args, '--key') ?? defaultKeyName(), {dev: false}).catch(() => null)
      if (!key) {
        console.log(`No main key here, so the published site on ${server} is not compared with this folder.`)
        return
      }
      try {
        const result = await importSpace({
          client: createSeedClient(server),
          signer: noSigner(),
          account: key.accountId,
          dir: SCHEMAS_DIR,
          layout,
          dryRun: true,
        })
        const behind = result.created.length + result.updated.length + result.moved.length
        if (behind === 0) console.log(`The published site on ${server} matches this folder.`)
        else
          console.log(
            `⚠ The published site on ${server} (hm://${key.accountId}) is BEHIND this folder: ${result.created.length} to create, ${result.moved.length} to move, ${result.updated.length} to update. Production docs follow Seed releases. Keep edits in hypermedia/ and publish through the tagged release workflow; direct production edits are prohibited.`,
          )
      } catch (err) {
        console.log(`Could not compare with ${server}: ${(err as Error).message}`)
      }
    },
    layout,
    beforePush: async ({client}) => {
      const blobs = await loadPublicationBlobs()
      console.log(`Publication blobs: ${blobs.length} encoded, schema and icon CIDs verified. Publishing...`)
      await client.publish({blobs})
    },
    onWritten: (files) => {
      if (files.some((f) => f.endsWith('.schema.json'))) refreshSchemaArtifacts()
    },
    // A schema edited on disk was pushed with its new CID; keep the lockfile and registry in step.
    onPushed: (files) => {
      if (files.some((f) => existsSync(resolve(SCHEMAS_DIR, f.replace(/\.md$/, '.schema.json')))))
        refreshSchemaArtifacts()
    },
  })
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'push') return push(args)
  if (command === 'pull') return pull(args)
  if (command === 'dev') return dev(args)
  if (command === 'preflight') return preflight()
  console.error(
    [
      'usage: sync-hypermedia.ts push [--dry-run] [--server <url>] [--key <name>]',
      '       sync-hypermedia.ts pull [--server <url>] [--space <uid>]',
      '       sync-hypermedia.ts dev  [--api <url>] [--daemon <url>] [--interval <ms>] [--no-push]',
      '       sync-hypermedia.ts preflight',
    ].join('\n'),
  )
  process.exit(2)
}

// A test imports the batching helper; only a direct run is the CLI.
if (import.meta.main) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
