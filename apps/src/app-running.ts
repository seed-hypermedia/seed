/**
 * Running apps on this server (hypermedia/app.md). An app document names this server
 * with its `appEnvironmentUrl`; a writer of the app's space runs it here with its private config,
 * which the server keeps encrypted (host-config.ts). While it runs, its writers and triggers may
 * call its tools, and viewers where a tool allows them: each call runs the tool's code in the
 * sandbox as `(input, ctx)`, and is recorded for the host's writers and the caller to see.
 */

import type {Database} from 'bun:sqlite'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  appEmbeddedChildren,
  HM_AGENT_TYPE,
  HM_TOOL_TYPE,
  hostListsChild,
  hostToolReference,
  hostToolReferences,
  type HostToolReference,
  isRunnableType,
  isToolHostType,
  parentDocumentId,
  TOOL_ENTRY_FILE,
} from '@seed-hypermedia/client/apps'
import {resolveCapability} from '@seed-hypermedia/client/capability'
import type {createSeedClient} from '@seed-hypermedia/client'
import {followRedirects} from '@seed-hypermedia/client/document-state'
import {unpackHmId, packHmId, type HMDocument, type UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {structFields, validate as validateSchema} from '@seed-hypermedia/client/schema-engine'
import {loadSchemaRef} from '@seed-hypermedia/client/schema-resolve'
import {memoryRootPath} from '@/agent-memory'
import type * as api from '@/api'
import {
  APP_PRIVATE_CONFIG_ENV,
  APP_TOOL_CALL_DIR,
  APP_TOOL_INPUT_FILE,
  APP_TOOL_OUTPUT_FILE,
  APP_TOOL_SEED_TOKEN_ENV,
  APP_TOOL_SEED_URL_ENV,
  APP_TOOL_SOURCE_FILE,
  buildAppToolProgram,
  type CodeExecutor,
} from '@/code-exec'
import {discoverDocument as discoverOnNetwork} from '@/document-discovery'
import {validateToolCode} from '@/tool-code'
import {MAX_TOOL_INPUT_BYTES, MAX_TOOL_OUTPUT_BYTES, recordedJson} from '@/tool-files'
import * as hostConfig from '@/host-config'

type SeedClient = ReturnType<typeof createSeedClient>

/** What running apps needs from the server. */
export type AppRunDeps = {
  db: Database
  client: SeedClient
  ipfsServerUrl: string
  dataDir: string
  codeExec: CodeExecutor
  encrypt: (plain: Uint8Array) => Uint8Array
  decrypt: (ciphertext: Uint8Array) => Uint8Array
  /** This server's identity (its /health `serverId`), to recognize the server an app names as this one. */
  serverId: string
  /** The URL clients reach this server at, when configured: an app naming it needs no lookup. */
  publicUrl?: string
  /** Whether `accountId` holds the signing key of `keyAccount` on this server (its own server accounts). */
  holdsSigningKey: (accountId: string, keyAccount: string) => boolean
  /**
   * A key belongs to one host. `usedBy` names another host (not `exceptHostId`) that signs with the
   * key, or null; `remove` deletes a key the holder took off its host, unless a host still signs
   * with it. Without these, keys are neither checked nor deleted. `export` hands out the key
   * itself (its 32-byte seed), or null when this server does not hold it.
   */
  hostKeys?: {
    usedBy(keyAccount: string, exceptHostId: string): string | null
    remove(holder: string, keyAccount: string): void
    export?(keyAccount: string): {seed: Uint8Array; label?: string} | null
  }
  /**
   * Seed access for tools (`ctx.seed`): where a tool sends its requests and the host port its
   * sandbox may reach for that. Without it, tools have no Seed access.
   */
  toolSeed?: {url: string; hostPort?: number}
  /**
   * Publishes a document signed by a key this server holds (the host's attached key), with the
   * same checks as an agent's write: the key's account must be able to write there.
   */
  publishAs?: (
    keyAccount: string,
    document: ToolSeedDocument & {id: UnpackedHypermediaId},
  ) => Promise<{version: string}>
  /**
   * An agent's built-in `signing` private config field, kept in its definition: `get` answers null
   * for a host that is not an agent here; `set` is the owner's change (see {@link api.HostConfigInfo}).
   */
  agentSigning?: {
    get(hostId: string): AgentSigning | null
    set(signer: string, hostId: string, signing: unknown): void
  }
  /** An agent's state directory (its memory lives in it), or null when the host is not an agent here. */
  agentStateDir?: (hostId: string) => string | null
  /** Called after a tool changed its agent host's memory, so clients watching it refresh. */
  onAgentMemoryChanged?: (hostId: string) => void
  /** Starts a background session with an agent host (`ctx.agent.start`); returns its id. */
  startAgentSession?: (
    hostId: string,
    start: {message: string; title?: string; systemPrompt?: string; tools?: string[]; runId: string},
  ) => Promise<{sessionId: string}>
  /** What this server runs (tools on their own, apps, agents); all of them when omitted. */
  features?: readonly api.AppEnvironmentFeature[]
}

/** How many sessions one tool call may start with its agent (`ctx.agent.start`). */
export const MAX_SESSIONS_PER_TOOL_CALL = 3

/** The accounts an agent publishes as, and which one is its default. */
export type AgentSigning = {keys: {account: string; label?: string}[]; primary?: string}

/** What a tool publishes with `ctx.seed.publish(id, document)`. */
export type ToolSeedDocument = {
  name?: string
  metadata?: Record<string, unknown>
  /** The body as markdown; replaces the old body. */
  content?: string
}

/** The schema type of a private config field that names a signing key the server holds. */
export const SIGNING_KEY_TYPE = 'hm://hyper.media/signing-key'

/** An error with an HTTP status, which the service turns into its own APIError. */
export class AppRunError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

type AppRunRow = {
  app_id: string
  space_uid: string
  started_by: string
  created_at: number
  updated_at: number
}

type ToolCallRow = {
  id: string
  app_id: string
  tool_id: string
  caller: string
  tool_version: string | null
  input_json: string
  output_json: string | null
  error: string | null
  duration_ms: number | null
  created_at: number
  effects_json?: string | null
}

/** A tool call's Seed access: alive only while the call runs, found by the call's token. */
type ToolSeedSession = {
  callId: string
  host: UnpackedHypermediaId
  toolMetadata: Record<string, unknown>
  caller: string
  /** Signing-key field -> the account it names, from the host's private config. */
  signingKeys: Record<string, string>
  /** The key used when a publish names none and there are several (an agent's primary). */
  defaultKey?: string
  /**
   * Whether the tool is the host's own (under it, or the host itself). A tool the host only
   * references is someone else's code: it does not get the host's agent.
   */
  ownTool: boolean
  writes: api.AppToolWrite[]
  sessions: {sessionId: string; at: number}[]
}

const toolSeedSessions = new Map<string, ToolSeedSession>()

/**
 * Makes the folder of one call inside a host's workspace. Tool code can write anywhere in the
 * workspace and it outlives a call, so a link left where the calls' folder belongs is removed first:
 * the server must never write a call's input through it.
 */
function makeCallDir(workspace: string, callId: string): string {
  const root = path.join(workspace, APP_TOOL_CALL_DIR)
  const stat = fs.lstatSync(root, {throwIfNoEntry: false})
  if (stat && !stat.isDirectory()) fs.rmSync(root, {force: true})
  fs.mkdirSync(root, {recursive: true})
  const callDir = path.join(root, callId)
  fs.mkdirSync(callDir)
  return callDir
}

/** Whether a call's folder is still the real folder the server made, not a link put in its place. */
function isOwnCallDir(workspace: string, callDir: string): boolean {
  try {
    return fs.realpathSync(callDir) === path.join(fs.realpathSync(workspace), path.relative(workspace, callDir))
  } catch {
    return false
  }
}

/**
 * Reads the value a tool program left in its call folder. The tool controls that folder, so the
 * file is opened without following a link and must be a regular file inside the folder itself.
 */
function readToolOutput(workspace: string, callDir: string): {hasResult: false} | {hasResult: true; result: unknown} {
  if (!isOwnCallDir(workspace, callDir)) throw new AppRunError(400, 'The tool replaced its call folder')
  let fd: number
  try {
    fd = fs.openSync(path.join(callDir, APP_TOOL_OUTPUT_FILE), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return {hasResult: false}
    throw new AppRunError(400, 'The tool left a result that is not a regular file')
  }
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new AppRunError(400, 'The tool left a result that is not a regular file')
    if (stat.size > MAX_TOOL_OUTPUT_BYTES)
      throw new AppRunError(
        400,
        `The tool returned ${stat.size} bytes of JSON; a call returns at most ${MAX_TOOL_OUTPUT_BYTES}`,
      )
    return {hasResult: true, result: JSON.parse(fs.readFileSync(fd, 'utf8')) as unknown}
  } finally {
    fs.closeSync(fd)
  }
}

function versionless(raw: string, what: string): UnpackedHypermediaId {
  const id = unpackHmId(raw)
  if (!id) throw new AppRunError(400, `Not a valid hm:// ${what} id: ${raw}`)
  const plain = {...id, version: null, blockRef: null, blockRange: null, latest: true}
  return {...plain, id: packHmId(plain)}
}

async function loadDocument(
  client: SeedClient,
  id: UnpackedHypermediaId,
  type: string | ((type: unknown) => boolean),
  what: string,
) {
  return (await loadDocumentAt(client, id, type, what, false)).document
}

/** A document with the address it was read from. */
type LoadedDocument = {id: UnpackedHypermediaId; document: HMDocument}

/**
 * Loads the document at `id`. With `followMoves`, a document that has moved is read at its new
 * address, and the answer's `id` is that address.
 *
 * A moved document leaves a redirect at its old address. Whoever links the old address means the
 * document, wherever it lives now, so the redirect is followed for them. Without `followMoves` a
 * redirect is no document, and the load fails as it does for an address that holds nothing.
 */
async function loadDocumentAt(
  client: SeedClient,
  id: UnpackedHypermediaId,
  type: string | ((type: unknown) => boolean),
  what: string,
  followMoves: boolean,
): Promise<LoadedDocument> {
  let at = id
  let resource = await client.request('Resource', at).catch(() => null)
  if (followMoves && resource?.type === 'redirect') {
    const followed = await followRedirects(client, at).catch((cause) => {
      throw new AppRunError(404, `No ${what} at ${id.id}: ${cause instanceof Error ? cause.message : String(cause)}`)
    })
    at = versionless(packHmId(followed.targetId), what)
    resource = followed.resource
  }
  // This server's node may simply not hold the document yet: it was published through another
  // node (the author's desktop, another site). Ask the node to find it before saying it is not there.
  if (resource?.type !== 'document' && (await discoverDocument(client, at))) {
    resource = await client.request('Resource', at).catch(() => null)
  }
  const moved = at.id === id.id ? '' : ` (${id.id} moved there)`
  if (resource?.type !== 'document') throw new AppRunError(404, `No ${what} at ${at.id}${moved}`)
  const matches =
    typeof type === 'string' ? resource.document.metadata?.type === type : type(resource.document.metadata?.type)
  if (!matches)
    throw new AppRunError(400, `${at.id}${moved} is not ${what === 'app' ? 'an app, an agent or a tool' : 'a tool'}`)
  return {id: at, document: resource.document as HMDocument}
}

/** How long RunApp waits for a newer version of an app that names another server. */
const STALE_APP_WAIT_MS = 8_000

/** True once this server's node holds the latest version of a document it was asked to find. */
async function discoverDocument(client: SeedClient, id: UnpackedHypermediaId, timeoutMs?: number): Promise<boolean> {
  return (await discoverOnNetwork(client, {...id, version: null, latest: true}, timeoutMs)) === 'found'
}

/**
 * The server an app runs on, as the app itself says: its `appEnvironmentUrl` (an agent's
 * `agentServerUrl`), else the app environment the site of its space advertises (the space home's
 * `siteUrl`, whose `/hm/api/config` names it). Null when neither names one: the app runs nowhere.
 */
export async function appServerUrl(
  deps: AppRunDeps,
  appId: UnpackedHypermediaId,
  app: HMDocument,
): Promise<string | null> {
  const {appEnvironmentUrl, agentServerUrl} = app.metadata as {appEnvironmentUrl?: unknown; agentServerUrl?: unknown}
  if (typeof appEnvironmentUrl === 'string' && appEnvironmentUrl) return appEnvironmentUrl
  if (typeof agentServerUrl === 'string' && agentServerUrl) return agentServerUrl
  const home = await deps.client.request('Resource', unpackHmId(`hm://${appId.uid}`)!).catch(() => null)
  const siteUrl = home?.type === 'document' ? home.document.metadata.siteUrl : undefined
  if (typeof siteUrl !== 'string' || !siteUrl) return null
  try {
    const response = await fetch(`${siteUrl.replace(/\/$/, '')}/hm/api/config`)
    if (!response.ok) return null
    const config = (await response.json()) as {appEnvironmentUrl?: string; agentServerUrl?: string}
    return config.appEnvironmentUrl || config.agentServerUrl || null
  } catch {
    return null
  }
}

/** How long "that URL is (or is not) this server" is remembered. */
const SELF_CHECK_TTL_MS = 60_000
const selfChecks = new Map<string, {isThis: boolean; at: number}>()

/** The health endpoint of a server URL: canonical bases serve `/health`, legacy origins `/api/health`. */
function healthUrl(url: string): string {
  const base = url.replace(/\/+$/, '')
  return /\/hm\/api\/(apps|agents)$/.test(base) ? `${base}/health` : `${base}/api/health`
}

/** Whether `url` reaches this server: the configured public URL, or a server answering with this server's id. */
async function isThisServer(deps: AppRunDeps, url: string): Promise<boolean> {
  const normalized = url.replace(/\/+$/, '')
  if (deps.publicUrl && normalized === deps.publicUrl.replace(/\/+$/, '')) return true
  const key = `${deps.serverId} ${normalized}`
  const cached = selfChecks.get(key)
  if (cached && Date.now() - cached.at < SELF_CHECK_TTL_MS) return cached.isThis
  let isThis = false
  try {
    const response = await fetch(healthUrl(normalized), {signal: AbortSignal.timeout(5_000)})
    const health = response.ok ? ((await response.json()) as {serverId?: string}) : null
    isThis = health?.serverId === deps.serverId
  } catch {}
  selfChecks.set(key, {isThis, at: Date.now()})
  return isThis
}

/**
 * Throws unless this server runs what `host` is: an agent, an app, or a tool that is in neither
 * (a tool is its own host only then). A server may have any of the three turned off.
 */
function requireFeature(deps: AppRunDeps, host: HMDocument): void {
  if (!deps.features) return
  const type = host.metadata?.type
  const feature: api.AppEnvironmentFeature =
    type === HM_TOOL_TYPE ? 'tools' : type === HM_AGENT_TYPE ? 'agents' : 'apps'
  if (deps.features.includes(feature)) return
  const what = {tools: 'tools on their own', apps: 'apps', agents: 'agents'}[feature]
  throw new AppRunError(403, `This app environment does not run ${what}.`)
}

/** Throws unless the app names this server as the one it runs on: an app or its tools run nowhere else. */
async function requireRunsHere(deps: AppRunDeps, appId: UnpackedHypermediaId, app: HMDocument): Promise<void> {
  const url = await appServerUrl(deps, appId, app)
  if (!url)
    throw new AppRunError(
      409,
      'This app names no server, so it cannot run anywhere. Set its metadata.appEnvironmentUrl to the server that should run it (or have its space’s site advertise an app environment), then run it there.',
    )
  if (!(await isThisServer(deps, url))) throw new AppRunError(409, `This app runs on ${url}, not on this server.`)
}

/** Throws unless `signer` may write the app's space: its own space, or a WRITER/AGENT capability there. */
/** Whether `account` can write the space `id` lives in (its owner, or a writer capability at or above `id`). */
export async function isSpaceWriter(client: SeedClient, id: UnpackedHypermediaId, account: string): Promise<boolean> {
  if (id.uid === account) return true
  const path = id.path?.length ? `/${id.path.join('/')}` : ''
  return !!(await resolveCapability(client, id.uid, account, path).catch(() => undefined))
}

async function requireSpaceWriter(
  client: SeedClient,
  appId: UnpackedHypermediaId,
  signer: string,
  refusal = 'Only someone who can write to the app’s space can run it, stop it or change its config',
) {
  if (!(await isSpaceWriter(client, appId, signer))) throw new AppRunError(403, refusal)
}

/**
 * The app or agent that lists `toolId` as one of its tools: its parent document, when that is a
 * host and carries the tool's card. Null for a tool that stands on its own, which is its own host.
 */
async function listingHost(
  client: SeedClient,
  toolId: UnpackedHypermediaId,
): Promise<{id: UnpackedHypermediaId; document: HMDocument} | null> {
  const parent = parentDocumentId(toolId)
  if (!parent) return null
  const parentId = versionless(packHmId(parent), 'app')
  const resource = await client.request('Resource', parentId).catch(() => null)
  if (resource?.type !== 'document') return null
  const document = resource.document as HMDocument
  return hostListsChild(parentId, document, toolId) ? {id: parentId, document} : null
}

/**
 * Loads what a server can run: an app, an agent, or a tool that stands on its own. A tool that an
 * app or an agent lists is refused: it runs under that host, with that host's config.
 */
async function loadRunHost(deps: AppRunDeps, appId: UnpackedHypermediaId): Promise<HMDocument> {
  const host = await loadDocument(deps.client, appId, isRunnableType, 'app')
  if (host.metadata?.type === HM_TOOL_TYPE) {
    const listing = await listingHost(deps.client, appId)
    if (listing) throw new AppRunError(400, `${appId.id} is a tool of ${listing.id.id}: run that instead`)
  }
  return host
}

/**
 * A tool with the document that hosts it: the app or agent that lists it, or the tool itself.
 * `referenced` is for a tool the host uses without holding it: a card of a tool that lives
 * somewhere else, at the version the card pins or at the latest.
 */
type ToolWithHost = {
  appId: UnpackedHypermediaId
  app: HMDocument
  /** Where the tool was read from: the address that was called, or the one the tool moved to. */
  toolId: UnpackedHypermediaId
  tool: HMDocument
  standalone: boolean
  referenced: boolean
}

/**
 * The tool a host references, at the version its card pins, or at the latest when it pins none.
 *
 * A card that pins nothing follows the tool when it moves: its author could publish any new version
 * at the old address anyway, so a move gives them nothing they did not have. A card that pins a
 * version asks for that exact code, and a move never changes what it runs.
 */
async function loadReferencedTool(
  deps: AppRunDeps,
  toolId: UnpackedHypermediaId,
  version: string | null,
): Promise<LoadedDocument> {
  if (!version) return loadDocumentAt(deps.client, toolId, HM_TOOL_TYPE, 'tool', true)
  const pinned = {...toolId, version, latest: false}
  const document = await loadDocument(deps.client, {...pinned, id: packHmId(pinned)}, HM_TOOL_TYPE, 'tool')
  return {id: toolId, document}
}

/**
 * The reference by which `host` uses the tool at `toolId`, or null when it has none.
 *
 * A card that pins nothing follows its tool when it moves, so a host has a moved tool at both of its
 * addresses: the one its card names, and the one the tool lives at now. Reading the tool gives the
 * new address, and that is the address a caller uses next. A card that pins a version names that
 * version at the address it was published at, and nothing else.
 */
async function referenceOfHost(
  client: SeedClient,
  hostId: UnpackedHypermediaId,
  host: HMDocument | null,
  toolId: UnpackedHypermediaId,
): Promise<HostToolReference | null> {
  const named = hostToolReference(hostId, host, toolId)
  if (named || !host || !isToolHostType(host.metadata?.type)) return named
  const following = hostToolReferences(hostId, host.content).filter((reference) => !reference.version)
  const movedHere = await Promise.all(
    following.map(async (reference) => {
      const resource = await client.request('Resource', reference.id).catch(() => null)
      if (resource?.type !== 'redirect') return false
      const followed = await followRedirects(client, reference.id).catch(() => null)
      return !!followed && versionless(packHmId(followed.targetId), 'tool').id === toolId.id
    }),
  )
  return following.find((_reference, index) => movedHere[index]) ?? null
}

/**
 * Finds a tool's host. `rawAppId` is the host the caller names: an app or agent that lists the tool
 * as its own or references it, or the tool's own id for a tool that stands on its own. Without it
 * the host is worked out from the documents: the tool's parent when that lists it, else `preferHost`
 * (the agent that is calling) when that references it, else the tool itself.
 *
 * A tool can be referenced by many hosts, so nothing but the caller can say which one a call is
 * for: a referenced tool called with no host named is the tool on its own.
 */
async function resolveToolHost(
  deps: AppRunDeps,
  rawAppId: string | undefined,
  toolId: UnpackedHypermediaId,
  preferHost?: string,
): Promise<ToolWithHost> {
  const named = rawAppId ? versionless(rawAppId, 'app') : null
  if (named && named.id !== toolId.id) {
    const app = await loadDocument(deps.client, named, isToolHostType, 'app')
    if (appEmbeddedChildren(named, app.content).some((child) => child.id.id === toolId.id)) {
      const tool = await loadDocument(deps.client, toolId, HM_TOOL_TYPE, 'tool')
      return {appId: named, app, toolId, tool, standalone: false, referenced: false}
    }
    const reference = await referenceOfHost(deps.client, named, app, toolId)
    if (!reference) throw new AppRunError(404, `${toolId.id} is not a tool of this app`)
    const tool = await loadReferencedTool(deps, toolId, reference.version)
    return {appId: named, app, toolId: tool.id, tool: tool.document, standalone: false, referenced: true}
  }
  const listing = await listingHost(deps.client, toolId)
  if (listing) {
    if (named) throw new AppRunError(400, `${toolId.id} is a tool of ${listing.id.id}: call it there`)
    const tool = await loadDocument(deps.client, toolId, HM_TOOL_TYPE, 'tool')
    return {appId: listing.id, app: listing.document, toolId, tool, standalone: false, referenced: false}
  }
  const calling = !named && preferHost ? unpackHmId(preferHost) : null
  if (calling) {
    const hostId = versionless(packHmId(calling), 'app')
    const host = await deps.client.request('Resource', hostId).catch(() => null)
    const document = host?.type === 'document' ? (host.document as HMDocument) : null
    const reference = await referenceOfHost(deps.client, hostId, document, toolId)
    if (document && reference) {
      const tool = await loadReferencedTool(deps, toolId, reference.version)
      return {appId: hostId, app: document, toolId: tool.id, tool: tool.document, standalone: false, referenced: true}
    }
  }
  const loaded = await loadDocumentAt(deps.client, toolId, HM_TOOL_TYPE, 'tool', true)
  // Called at an address it has moved away from, the tool is what it is at its new address: a tool
  // of the app that lists it there, or a tool on its own in the space it now lives in.
  if (loaded.id.id !== toolId.id) return resolveToolHost(deps, undefined, loaded.id, preferHost)
  return {appId: toolId, app: loaded.document, toolId, tool: loaded.document, standalone: true, referenced: false}
}

const NOT_RUNNING = 'This app is not running here. Run it from the app’s Settings first.'
const STANDALONE_ONLY_WRITERS =
  'This tool is in no app or agent, so only someone who can write its space can run it. Add it to an app or an agent to use it there.'

function toRunInfo(row: AppRunRow, deps: AppRunDeps): api.AppRunInfo {
  return {
    appId: row.app_id,
    spaceUid: row.space_uid,
    startedBy: row.started_by,
    privateConfigKeys: hostConfig.hostConfigState(deps.db, deps, row.app_id).privateConfigKeys,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * How an app or agent runs here. An app runs once someone runs it (an `app_runs` row); an agent
 * mounted on this server is always running, so its tools run with no Run step. Private config is
 * kept apart from runs (host-config.ts), so an agent has it without being run.
 */
function effectiveRun(db: Database, hostId: string): AppRunRow | null {
  const row = getRunRow(db, hostId)
  if (row) return row
  const agent = db.query('SELECT account_id, created_at, updated_at FROM agents WHERE id = ?').get(hostId) as {
    account_id: string
    created_at: number
    updated_at: number
  } | null
  if (!agent) return null
  return {
    app_id: hostId,
    space_uid: unpackHmId(hostId)?.uid ?? agent.account_id,
    started_by: agent.account_id,
    created_at: agent.created_at,
    updated_at: agent.updated_at,
  }
}

function getRunRow(db: Database, appId: string): AppRunRow | null {
  return (db.query('SELECT * FROM app_runs WHERE app_id = ?').get(appId) as AppRunRow | null) ?? null
}

/** Checks a value against an HM schema reference; returns readable violations, or none without a schema. */
/** A struct schema's fields as a caller reads them: `{owner?: string, perPage: integer}`, or null. */
async function expectedFields(client: SeedClient, ref: unknown): Promise<string | null> {
  if (typeof ref !== 'string' || !ref) return null
  const loaded = await loadSchemaRef(client, ref).catch(() => null)
  const fields = loaded ? structFields(loaded.schema) : []
  if (!fields.length) return null
  const kind = (schema: unknown) => {
    const type = (schema as {type?: unknown})?.type
    return typeof type === 'string' ? type.replace('hm://hyper.media/', '') : 'value'
  }
  return `{${fields.map((field) => `${field.name}${field.required ? '' : '?'}: ${kind(field.schema)}`).join(', ')}}`
}

async function schemaViolations(
  client: SeedClient,
  ref: unknown,
  value: unknown,
  options: {partial?: boolean} = {},
): Promise<string[]> {
  if (typeof ref !== 'string' || !ref) return []
  const loaded = await loadSchemaRef(client, ref).catch(() => null)
  if (!loaded) return [`schema ${ref} could not be loaded`]
  // Partial: every value given must have its field's type, but required fields may still be
  // missing (a config is filled in steps; a tool call checks it is complete).
  const schema = options.partial ? withoutRequired(loaded.schema) : loaded.schema
  return validateSchema(schema, value, '$', {}, loaded.registry).map((violation) =>
    typeof violation === 'string' ? violation : JSON.stringify(violation),
  )
}

/** A struct schema whose top-level fields are all optional. */
function withoutRequired<T>(schema: T): T {
  const properties = (schema as {properties?: Record<string, Record<string, unknown>>}).properties
  if (!properties) return schema
  return {
    ...schema,
    properties: Object.fromEntries(
      Object.entries(properties).map(([name, entry]) => [name, {...entry, required: false}]),
    ),
  }
}

/**
 * Starts (or restarts) an app on this server. The signer must be able to write the app's space.
 * `privateConfig` replaces what was stored; omit it to keep the stored values.
 *
 * For a tool that is in no app or agent, this only gives the server the private config the tool's
 * writers run it with: such a tool is never open to other callers.
 */
export async function runApp(
  deps: AppRunDeps,
  signer: string,
  action: {appId: string; privateConfig?: Record<string, unknown>},
): Promise<api.AppRunInfo> {
  const appId = versionless(action.appId, 'app')
  const app = await loadHostHere(deps, appId)
  await requireSpaceWriter(deps.client, appId, signer)
  if (action.privateConfig !== undefined) await savePrivateConfig(deps, signer, appId, app, action.privateConfig)
  const existing = getRunRow(deps.db, appId.id)
  const now = Date.now()
  deps.db
    .query(
      `INSERT INTO app_runs (app_id, space_uid, started_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (app_id) DO UPDATE SET started_by = excluded.started_by, updated_at = excluded.updated_at`,
    )
    .run(appId.id, appId.uid, signer, existing?.created_at ?? now, now)
  return toRunInfo(getRunRow(deps.db, appId.id)!, deps)
}

/**
 * The host document, after checking this server runs it: an app or an agent that names this
 * server, or a tool that is in neither. Such a tool names no server: its writers keep its secrets
 * on the server they use.
 */
async function loadHostHere(deps: AppRunDeps, hostId: UnpackedHypermediaId) {
  let host = await loadRunHost(deps, hostId)
  requireFeature(deps, host)
  if (host.metadata?.type === HM_TOOL_TYPE) return host
  try {
    await requireRunsHere(deps, hostId, host)
  } catch (error) {
    // A client names this server on the app and runs it straight away, so this node can still
    // hold the version from before: look for a newer one once, then let the answer stand.
    if (!(error instanceof AppRunError) || !(await discoverDocument(deps.client, hostId, STALE_APP_WAIT_MS)))
      throw error
    host = await loadRunHost(deps, hostId)
    await requireRunsHere(deps, hostId, host)
  }
  return host
}

/** Merges `changes` into the host's private config, checks it against the host's schema, and stores it. */
async function savePrivateConfig(
  deps: AppRunDeps,
  signer: string,
  hostId: UnpackedHypermediaId,
  host: {metadata: {privateConfigSchema?: unknown}},
  changes: Record<string, unknown>,
) {
  const stored = hostConfig.readPrivateConfig(deps.db, deps, hostId.id)
  const merged = hostConfig.mergePrivateConfig(stored, changes)
  // The host's schema covers the fields it declares. The rest are kept for its tools, each of
  // which declares what it needs and is checked when it is called.
  const violations = await schemaViolations(
    deps.client,
    host.metadata.privateConfigSchema,
    await declaredPart(deps.client, host.metadata.privateConfigSchema, merged),
    {partial: true},
  )
  if (violations.length) throw new AppRunError(400, `Private config does not match: ${violations.join('; ')}`)
  // A signing key is attached only by someone who holds it here: a writer of the host cannot lend
  // the host a key that belongs to someone else. Detaching (null) and keeping a key are allowed.
  // A key belongs to the one host it was made for. It is never lent to a second host, and taking it
  // off its host deletes it: there is no pool of spare keys on the server to pick from later.
  const removed: string[] = []
  for (const field of await signingKeyFields(deps.client, host.metadata.privateConfigSchema)) {
    const value = changes[field]
    if (value === undefined || value === stored[field]) continue
    const before = stored[field]
    if (typeof before === 'string' && before) {
      if (!deps.holdsSigningKey(signer, before))
        throw new AppRunError(403, `Only the account that holds the key in ${field} on this server can delete it.`)
      removed.push(before)
    }
    if (value === null) continue
    if (typeof value !== 'string' || !deps.holdsSigningKey(signer, value))
      throw new AppRunError(
        403,
        `${field} must be a signing key your account holds on this server: generate one for this host, or import a key file, in its settings.`,
      )
    const other = deps.hostKeys?.usedBy(value, hostId.id)
    if (other)
      throw new AppRunError(
        409,
        `That key already signs for ${other}. A key belongs to one app, agent or tool: generate a key for this one, or import a key file.`,
      )
  }
  hostConfig.writePrivateConfig(deps.db, deps, {hostId: hostId.id, spaceUid: hostId.uid}, merged, signer)
  for (const key of removed) if (!Object.values(merged).includes(key)) deps.hostKeys?.remove(signer, key)
}

/** The private config fields whose type is a signing key. */
async function signingKeyFields(client: SeedClient, ref: unknown): Promise<string[]> {
  if (typeof ref !== 'string' || !ref) return []
  const loaded = await loadSchemaRef(client, ref).catch(() => null)
  return structFields(loaded?.schema)
    .filter((field) => (field.schema as {type?: unknown}).type === SIGNING_KEY_TYPE)
    .map((field) => field.name)
}

/**
 * A host's config on this server: which private config fields are set (never their values), and
 * the account each signing-key field names (public: it is who the host publishes as).
 */
export async function getHostConfig(deps: AppRunDeps, action: {hostId: string}): Promise<api.HostConfigInfo> {
  const hostId = versionless(action.hostId, 'host')
  const state = hostConfig.hostConfigState(deps.db, deps, hostId.id)
  const agentSigning = deps.agentSigning?.get(hostId.id)
  const info: api.HostConfigInfo = {
    hostId: hostId.id,
    ...state,
    ...(agentSigning?.keys.length
      ? {privateConfigKeys: [...state.privateConfigKeys, 'signing'].sort(), agentSigning}
      : {}),
  }
  if (!state.privateConfigKeys.length) return info
  const host = await loadDocument(deps.client, hostId, isRunnableType, 'app').catch(() => null)
  const fields = host ? await signingKeyFields(deps.client, host.metadata.privateConfigSchema) : []
  const values = fields.length ? hostConfig.readPrivateConfig(deps.db, deps, hostId.id) : {}
  const signingKeys = Object.fromEntries(
    fields.filter((field) => typeof values[field] === 'string').map((field) => [field, values[field] as string]),
  )
  return Object.keys(signingKeys).length ? {...info, signingKeys} : info
}

/**
 * Changes a host's private config: a value replaces that field, a null removes it, and fields not
 * named keep their values. The host (an app or an agent that names this server, or a tool that is
 * in neither) must be one this server runs, and the signer must be able to write its space. An app
 * does not need to be running.
 */
export async function setHostPrivateConfig(
  deps: AppRunDeps,
  signer: string,
  action: {hostId: string; privateConfig: Record<string, unknown>},
): Promise<api.HostConfigInfo> {
  const hostId = versionless(action.hostId, 'host')
  if (!action.privateConfig || typeof action.privateConfig !== 'object' || Array.isArray(action.privateConfig))
    throw new AppRunError(400, 'privateConfig is an object of field values (null removes a field)')
  const host = await loadHostHere(deps, hostId)
  await requireSpaceWriter(deps.client, hostId, signer)
  // An agent's keys are its built-in `signing` field, kept with the agent; the rest is its
  // schema-described private config, kept here.
  const {signing, ...changes} = action.privateConfig
  if (signing !== undefined) {
    if (!deps.agentSigning?.get(hostId.id))
      throw new AppRunError(
        400,
        'Only an agent has the built-in signing field. An app names its keys with signing-key fields in its privateConfigSchema.',
      )
    deps.agentSigning.set(signer, hostId.id, signing)
  }
  if (Object.keys(changes).length) await savePrivateConfig(deps, signer, hostId, host, changes)
  return getHostConfig(deps, {hostId: hostId.id})
}

/**
 * A host's private config with its values, for someone who could have written them: the signer
 * must be able to write the host's space. An agent's built-in `signing` field comes back in the
 * shape it is set with. Signing-key fields hold the key's account, never the key: that leaves the
 * server only through {@link exportHostSigningKey}.
 */
export async function readHostPrivateConfig(
  deps: AppRunDeps,
  signer: string,
  action: {hostId: string},
): Promise<{hostId: string; privateConfig: Record<string, unknown>}> {
  const hostId = versionless(action.hostId, 'host')
  await loadHostHere(deps, hostId)
  await requireSpaceWriter(deps.client, hostId, signer)
  const privateConfig = hostConfig.readPrivateConfig(deps.db, deps, hostId.id)
  const agentSigning = deps.agentSigning?.get(hostId.id)
  if (agentSigning?.keys.length)
    privateConfig.signing = {
      keys: Object.fromEntries(agentSigning.keys.map((key) => [key.account, true])),
      ...(agentSigning.primary ? {primary: agentSigning.primary} : {}),
    }
  return {hostId: hostId.id, privateConfig}
}

/**
 * Hands a host's signing key to someone who can write the host's space, so the account can be kept
 * or moved elsewhere. Only a key this host signs with: one named by a signing-key field of its
 * private config, or one of an agent's `signing` keys.
 */
export async function exportHostSigningKey(
  deps: AppRunDeps,
  signer: string,
  action: {hostId: string; account: string},
): Promise<{account: string; seed: Uint8Array; label?: string}> {
  const hostId = versionless(action.hostId, 'host')
  if (typeof action.account !== 'string' || !action.account) throw new AppRunError(400, 'account is the key’s account')
  const host = await loadHostHere(deps, hostId)
  await requireSpaceWriter(deps.client, hostId, signer)
  const values = hostConfig.readPrivateConfig(deps.db, deps, hostId.id)
  const fields = await signingKeyFields(deps.client, host.metadata.privateConfigSchema)
  const signsWith =
    fields.some((field) => values[field] === action.account) ||
    (deps.agentSigning?.get(hostId.id)?.keys.some((key) => key.account === action.account) ?? false)
  const exported = signsWith ? deps.hostKeys?.export?.(action.account) : null
  if (!exported)
    throw new AppRunError(404, `${hostId.id} does not sign with a key of ${action.account} on this server.`)
  return {account: action.account, ...exported}
}

/**
 * Whether this server would run the app for `signer`, without running it: the app exists and is an
 * app (or agent), and the signer can write its space. Which server the app names is not checked:
 * a client asks this before it publishes the choice.
 */
export async function checkAppRun(
  deps: AppRunDeps,
  signer: string,
  action: {appId: string},
): Promise<{allowed: boolean; reason?: string; run: api.AppRunInfo | null}> {
  const appId = versionless(action.appId, 'app')
  const run = getAppRun(deps, action)
  try {
    await loadRunHost(deps, appId)
    await requireSpaceWriter(deps.client, appId, signer)
    return {allowed: true, run}
  } catch (error) {
    if (error instanceof AppRunError) return {allowed: false, reason: error.message, run}
    throw error
  }
}

/** Stops an app and forgets its private config. The signer must be able to write the app's space. */
export async function stopApp(deps: AppRunDeps, signer: string, action: {appId: string}): Promise<void> {
  const appId = versionless(action.appId, 'app')
  await requireSpaceWriter(deps.client, appId, signer)
  deps.db.query('DELETE FROM app_runs WHERE app_id = ?').run(appId.id)
  hostConfig.deletePrivateConfig(deps.db, appId.id)
}

/** Whether an app runs here, with the names (never the values) of its private config. */
export function getAppRun(deps: AppRunDeps, action: {appId: string}): api.AppRunInfo | null {
  const row = effectiveRun(deps.db, versionless(action.appId, 'app').id)
  return row ? toRunInfo(row, deps) : null
}

function toCallInfo(row: ToolCallRow): api.AppToolCallInfo {
  return {
    id: row.id,
    appId: row.app_id,
    toolId: row.tool_id,
    caller: row.caller,
    ...(row.tool_version ? {toolVersion: row.tool_version} : {}),
    input: JSON.parse(row.input_json),
    ...(row.output_json !== null ? {output: JSON.parse(row.output_json)} : {}),
    ...(row.error !== null ? {error: row.error} : {}),
    ...(row.duration_ms !== null ? {durationMs: row.duration_ms} : {}),
    ...(row.effects_json ? (JSON.parse(row.effects_json) as Pick<api.AppToolCallInfo, 'writes' | 'sessions'>) : {}),
    createdAt: row.created_at,
  }
}

/**
 * Serves one `ctx.seed` request from a running tool. Reads return public documents. A publish is
 * signed with one of the host's attached keys, after checking that the caller may make the host
 * publish (a writer of the host, which its triggers are, unless the tool allows viewers) and, in the
 * write itself, that the key's account can write there. Every publish is recorded on the call.
 */
export async function toolSeedRequest(deps: AppRunDeps, token: string, body: unknown): Promise<unknown> {
  const session = toolSeedSessions.get(token)
  if (!session) throw new AppRunError(401, 'This tool call is over, or the token is not one this server gave out')
  if (!body || typeof body !== 'object') throw new AppRunError(400, 'A ctx.seed request is a JSON object')
  const request = body as {op?: unknown; id?: unknown; document?: unknown; as?: unknown}
  if (request.op === 'startAgent') return startAgentFromTool(deps, session, body as Record<string, unknown>)
  const id = typeof request.id === 'string' ? unpackHmId(request.id) : null
  if (!id) throw new AppRunError(400, `ctx.seed.${String(request.op)} needs an hm:// address`)
  const target = {...id, version: null, latest: true, blockRef: null, blockRange: null}
  switch (request.op) {
    case 'resource': {
      const resource = await deps.client.request('Resource', target)
      if (resource.type !== 'document') throw new AppRunError(404, `No document at ${id.id}`)
      if (resource.document.visibility === 'PRIVATE')
        throw new AppRunError(403, `${id.id} is private: tools read only public documents`)
      return {
        url: id.id,
        version: resource.document.version,
        metadata: resource.document.metadata,
        content: resource.document.content,
      }
    }
    case 'directory': {
      const result = await deps.client.request('Query', {
        includes: [{space: id.uid, path: id.path?.length ? `/${id.path.join('/')}` : '', mode: 'Children'}],
      })
      return (result?.results ?? [])
        .filter((info) => (info as {visibility?: unknown}).visibility !== 'PRIVATE')
        .map((info) => ({
          url: info.id.id,
          id: {id: info.id.id, uid: info.id.uid, path: info.id.path},
          metadata: info.metadata,
          updateTime: isoTime(info.updateTime),
        }))
    }
    case 'publish': {
      if (!deps.publishAs) throw new AppRunError(503, 'This app environment cannot publish for tools')
      const keyAccount = chooseSigningKey(session, request.as)
      const document = (request.document ?? {}) as ToolSeedDocument
      if (typeof document !== 'object' || Array.isArray(document))
        throw new AppRunError(400, 'ctx.seed.publish(id, {name?, metadata?, content?})')
      const {version} = await deps.publishAs(keyAccount, {...document, id: target})
      session.writes.push({id: id.id, version, as: keyAccount, at: Date.now()})
      return {url: id.id, version}
    }
    default:
      throw new AppRunError(400, `ctx.seed has no ${String(request.op)}: use resource, directory or publish`)
  }
}

/**
 * Starts a session with the tool's agent (`ctx.agent.start(message, options)`): the check-first
 * pattern, where cheap code decides whether there is work and only then wakes the model. Only a
 * call acting for the agent may, at most {@link MAX_SESSIONS_PER_TOOL_CALL} times per call.
 */
async function startAgentFromTool(deps: AppRunDeps, session: ToolSeedSession, body: Record<string, unknown>) {
  if (!session.ownTool)
    throw new AppRunError(
      403,
      'ctx.agent.start works in an agent’s own tools. This tool is one the agent links to, so it cannot start the agent.',
    )
  if (!deps.startAgentSession || !deps.agentStateDir?.(session.host.id))
    throw new AppRunError(
      409,
      "ctx.agent.start works in an agent's tools: an app has no agent to start. Use a trigger document under the agent for that work.",
    )
  if (session.sessions.length >= MAX_SESSIONS_PER_TOOL_CALL)
    throw new AppRunError(429, `A tool call may start the agent at most ${MAX_SESSIONS_PER_TOOL_CALL} times`)
  const message = typeof body.message === 'string' ? body.message.trim() : ''
  if (!message) throw new AppRunError(400, 'ctx.agent.start(message): the message is the session’s first message')
  const options = (body.options ?? {}) as Record<string, unknown>
  const tools = Array.isArray(options.tools)
    ? options.tools.filter((tool): tool is string => typeof tool === 'string')
    : undefined
  const {sessionId} = await deps.startAgentSession(session.host.id, {
    message,
    runId: `tool-call-${session.callId}-${session.sessions.length + 1}`,
    ...(typeof options.title === 'string' && options.title ? {title: options.title} : {}),
    ...(typeof options.systemPrompt === 'string' && options.systemPrompt ? {systemPrompt: options.systemPrompt} : {}),
    ...(tools?.length ? {tools} : {}),
  })
  session.sessions.push({sessionId, at: Date.now()})
  return {sessionId}
}

/** A daemon time (an ISO string, or a protobuf timestamp with BigInt seconds) as an ISO string. */
function isoTime(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && 'seconds' in value)
    return new Date(Number((value as {seconds: bigint | number}).seconds) * 1000).toISOString()
  return undefined
}

/** The account to publish as: the one named by `as` (a key field or its account), or the only key. */
function chooseSigningKey(session: ToolSeedSession, as: unknown): string {
  const keys = session.signingKeys
  const accounts = Object.values(keys)
  if (typeof as === 'string' && as) {
    const account = keys[as] ?? (accounts.includes(as) ? as : undefined)
    if (!account) throw new AppRunError(403, `${as} is not a signing key of this app`)
    return account
  }
  if (accounts.length === 1) return accounts[0]!
  if (session.defaultKey && accounts.includes(session.defaultKey)) return session.defaultKey
  if (!accounts.length)
    throw new AppRunError(
      409,
      "This app has no signing key: add a signing-key field to its private config schema and attach a key in the app's Settings",
    )
  throw new AppRunError(
    400,
    `This app has several signing keys (${Object.keys(keys).join(', ')}): pass {as: ctx.privateConfig.<field>}`,
  )
}

async function fetchToolSource(ipfsServerUrl: string, code: unknown): Promise<string> {
  if (typeof code !== 'string' || !code.startsWith('ipfs://')) throw new AppRunError(400, 'This tool has no code')
  const cid = code.slice('ipfs://'.length).split(/[/?#]/, 1)[0]
  const response = await fetch(`${ipfsServerUrl.replace(/\/$/, '')}/ipfs/${cid}/${TOOL_ENTRY_FILE}`)
  if (!response.ok) throw new AppRunError(502, `Could not load the tool's ${TOOL_ENTRY_FILE} (HTTP ${response.status})`)
  return response.text()
}

/** What one execution of a tool's code needs. */
type ToolExecution = {
  appId: UnpackedHypermediaId
  source: string
  inputJson: string
  publicConfig: unknown
  privateConfig: Record<string, unknown>
  callId: string
  timeoutSecs?: unknown
  /** The call's Seed access (`ctx.seed`, `ctx.agent`), open while the code runs. */
  session?: ToolSeedSession
}

/**
 * Runs a tool's code once in its host's sandbox and returns what it returned and what it printed.
 * The sandbox mounts the host's workspace as its working directory. The tool's source, the input
 * and the result cross it as files in a folder of this call (see buildAppToolProgram), which is
 * removed afterwards.
 *
 * The workspace is the host's memory (`ctx.memory`): the app's private memory on this server, or,
 * for an agent's own tool, the agent's memory. A tool an agent only references is someone else's
 * code, so it works in a memory of its own for that agent, never in the agent's.
 */
async function executeTool(deps: AppRunDeps, run: ToolExecution): Promise<{output: unknown; logs: string}> {
  if (!deps.codeExec.runtimes.includes('ts')) throw new AppRunError(503, 'This server cannot run TypeScript tools')
  const agentStateDir = run.session?.ownTool ? deps.agentStateDir?.(run.appId.id) ?? null : null
  const stateDir =
    agentStateDir ??
    path.join(deps.dataDir, 'app-runs', crypto.createHash('sha256').update(run.appId.id).digest('hex').slice(0, 24))
  // The call's Seed access: a token only this call holds, forgotten when it ends.
  const seedToken = run.session && deps.toolSeed ? crypto.randomBytes(32).toString('base64url') : null
  const workspace = memoryRootPath(stateDir)
  fs.mkdirSync(workspace, {recursive: true})
  const callDir = makeCallDir(workspace, run.callId)
  try {
    if (seedToken && run.session) toolSeedSessions.set(seedToken, run.session)
    fs.writeFileSync(path.join(callDir, APP_TOOL_SOURCE_FILE), run.source)
    fs.writeFileSync(path.join(callDir, APP_TOOL_INPUT_FILE), run.inputJson)
    const execution = await deps.codeExec.execute({
      principal: {accountId: run.appId.uid, agentId: `app:${run.appId.id}`, sessionId: run.callId},
      stateDir,
      runtime: 'ts',
      code: buildAppToolProgram({
        app: run.appId.id,
        publicConfig: run.publicConfig ?? {},
        callId: run.callId,
        callDir: path.relative(workspace, callDir),
      }),
      env: {
        [APP_PRIVATE_CONFIG_ENV]: JSON.stringify(run.privateConfig),
        ...(seedToken && deps.toolSeed
          ? {[APP_TOOL_SEED_URL_ENV]: deps.toolSeed.url, [APP_TOOL_SEED_TOKEN_ENV]: seedToken}
          : {}),
      },
      ...(seedToken && deps.toolSeed?.hostPort ? {hostPort: deps.toolSeed.hostPort} : {}),
      // The executor clamps it to the longest a sandbox run may take.
      ...(typeof run.timeoutSecs === 'number' && Number.isFinite(run.timeoutSecs)
        ? {timeoutSecs: run.timeoutSecs}
        : {}),
    })
    // The call's own folder is not memory: only what the tool changed outside it counts.
    const callFiles = `${APP_TOOL_CALL_DIR}/`
    if (agentStateDir && execution.changedFiles?.some((file) => !file.path.replace(/^\/+/, '').startsWith(callFiles)))
      deps.onAgentMemoryChanged?.(run.appId.id)
    if (!execution.success) {
      const detail = readableToolError(execution.stderr.trim() || execution.stdout.trim())
      throw new AppRunError(400, `The tool failed (exit ${execution.exitCode})${detail ? `:\n${detail}` : ''}`)
    }
    const parsed = readToolOutput(workspace, callDir)
    if (!parsed.hasResult) throw new AppRunError(400, 'The tool finished without returning a value')
    return {output: parsed.result, logs: execution.stdout.trim()}
  } finally {
    if (seedToken) toolSeedSessions.delete(seedToken)
    // Removing a link the tool put in the folder's place removes the link, not what it points at.
    // The calls' folder itself is checked, since a path through a link would be followed.
    if (fs.lstatSync(path.dirname(callDir), {throwIfNoEntry: false})?.isDirectory())
      fs.rmSync(callDir, {recursive: true, force: true})
  }
}

/** The call's input as JSON text, refused when it is over the limit. */
function inputJsonOf(input: unknown): string {
  const inputJson = JSON.stringify(input ?? null)
  const inputBytes = Buffer.byteLength(inputJson)
  if (inputBytes > MAX_TOOL_INPUT_BYTES)
    throw new AppRunError(413, `The input is ${inputBytes} bytes of JSON; a call takes at most ${MAX_TOOL_INPUT_BYTES}`)
  return inputJson
}

/** The part of a config that a struct schema declares, by field name. All of it without a schema. */
async function declaredPart(
  client: SeedClient,
  ref: unknown,
  config: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (typeof ref !== 'string' || !ref) return config
  const loaded = await loadSchemaRef(client, ref).catch(() => null)
  // A schema that cannot be loaded is reported by the check that follows.
  if (!loaded) return config
  const declared = new Set(structFields(loaded.schema).map((field) => field.name))
  return Object.fromEntries(Object.entries(config).filter(([name]) => declared.has(name)))
}

/**
 * The private config one tool runs with. The host holds the secrets, and a tool says which ones it
 * needs in its own `privateConfigSchema`: it then gets those fields, matched by name, and nothing
 * else the host holds. A tool that declares none gets all of the host's private config, as tools
 * always have. A missing field is refused, saying where to set it.
 */
async function privateConfigFor(deps: AppRunDeps, host: ToolWithHost): Promise<Record<string, unknown>> {
  const held = hostConfig.readPrivateConfig(deps.db, deps, host.appId.id)
  const hostSchema = host.app.metadata.privateConfigSchema
  const own = await declaredPart(deps.client, hostSchema, held)
  const hostViolations = await schemaViolations(deps.client, hostSchema, own)
  if (hostViolations.length)
    throw new AppRunError(
      409,
      host.standalone
        ? `This tool needs private config it does not have: ${hostViolations.join('; ')}. Set it on the tool’s page.`
        : `The app’s private config is incomplete: ${hostViolations.join('; ')}. Set it in the app’s Settings.`,
    )
  const toolSchema = host.tool.metadata.privateConfigSchema
  if (host.standalone) return own
  // A tool the host holds and that declares nothing gets all the host's secrets, as tools always
  // have: its writers are the host's. A referenced tool is someone else's code, perhaps at a
  // version published after the host pointed at it: it gets what it declares, and nothing when it
  // declares nothing. Dropping the declaration must never be a way to be handed every secret.
  if (typeof toolSchema !== 'string' || !toolSchema) return host.referenced ? {} : held
  const needed = await declaredPart(deps.client, toolSchema, held)
  const toolViolations = await schemaViolations(deps.client, toolSchema, needed)
  if (toolViolations.length)
    throw new AppRunError(
      409,
      `This tool needs private config its app does not have: ${toolViolations.join(
        '; ',
      )}. Set it in the app’s Settings.`,
    )
  return needed
}

/**
 * Gives a call the keys it may publish with (`ctx.seed.publish`): the host's signing-key fields that
 * are among the private config the tool runs with, so a referenced tool signs only with the keys it
 * declares. A host's own tool under an agent also publishes as the agent's keys, its primary unless
 * it names another.
 */
async function attachSigningKeys(
  deps: AppRunDeps,
  host: ToolWithHost,
  privateConfig: Record<string, unknown>,
  session: ToolSeedSession,
): Promise<void> {
  for (const field of await signingKeyFields(deps.client, host.app.metadata.privateConfigSchema))
    if (typeof privateConfig[field] === 'string') session.signingKeys[field] = privateConfig[field] as string
  if (!session.ownTool) return
  const agentSigning = deps.agentSigning?.get(host.appId.id)
  for (const key of agentSigning?.keys ?? []) session.signingKeys[key.account] = key.account
  if (agentSigning?.primary) session.defaultKey = agentSigning.primary
}

/** A call's Seed access before it runs: no keys yet, nothing published. */
function newToolSession(host: ToolWithHost, callId: string, caller: string): ToolSeedSession {
  return {
    callId,
    host: host.appId,
    toolMetadata: host.tool.metadata as Record<string, unknown>,
    caller,
    ownTool: !host.referenced,
    signingKeys: {},
    writes: [],
    sessions: [],
  }
}

/**
 * Who may call a host's tool. Its writers may, and its triggers (they call as their author, a
 * writer). Viewers may only when the tool's document says `callableBy: "viewers"`; for a private
 * host that still means writers, since this server cannot yet tell who may read it. A call that is
 * allowed runs with all of the host: its memory, its keys and (for an agent) the agent.
 */
async function requireMayCall(
  deps: AppRunDeps,
  hostId: UnpackedHypermediaId,
  host: {visibility?: unknown},
  tool: {metadata: Record<string, unknown>},
  caller: string,
): Promise<void> {
  if (await isSpaceWriter(deps.client, hostId, caller)) return
  if (tool.metadata.callableBy === 'viewers' && host.visibility !== 'PRIVATE') return
  throw new AppRunError(
    403,
    tool.metadata.callableBy === 'viewers'
      ? 'This tool’s host is private: only its writers and its triggers may call its tools.'
      : 'Only the writers of this app or agent, and its triggers, may call this tool. Its document can allow viewers with callableBy: "viewers".',
  )
}

/**
 * Calls a tool of a running app: its latest code, with the app's public config and private config
 * as `ctx`. Its host's writers and triggers may call (viewers when the tool allows them; see
 * requireMayCall). The call is recorded whether it succeeds or fails.
 *
 * `appId` names the tool's host: the app or agent that lists it, or the tool itself when it stands
 * on its own. Without it the host is worked out from the documents.
 *
 * The answer carries the tool's whole output. The record keeps what {@link recordedJson} allows: a
 * file as its name, type and size, and a long value as its size. The answer's `input` is the
 * recorded one, since the caller already has what it sent.
 */
export async function callAppTool(
  deps: AppRunDeps,
  caller: string,
  action: {
    appId?: string
    toolId: string
    input: unknown
    /** A host to try when none is named: the agent that is calling, which may reference the tool. */
    preferHost?: string
  },
): Promise<api.AppToolCallInfo> {
  const toolId = versionless(action.toolId, 'tool')
  // A host that does not run here is refused before any document is fetched.
  const named = action.appId ? versionless(action.appId, 'app') : null
  if (named && named.id !== toolId.id && !effectiveRun(deps.db, named.id)) throw new AppRunError(409, NOT_RUNNING)
  const host = await resolveToolHost(deps, action.appId, toolId, action.preferHost)
  const {appId, app, tool, standalone} = host
  requireFeature(deps, app)
  const run = effectiveRun(deps.db, appId.id)
  // A tool in no app or agent is its author's to try: there is nothing to turn on, nobody else can
  // run it, and it names no server, so it runs on whichever one its writer asks. An app's or an
  // agent's tools run once it runs, on the server it names, for the callers the tool allows.
  if (standalone) await requireSpaceWriter(deps.client, appId, caller, STANDALONE_ONLY_WRITERS)
  else {
    if (!run) throw new AppRunError(409, NOT_RUNNING)
    await requireRunsHere(deps, appId, app)
    await requireMayCall(deps, appId, app, tool, caller)
  }

  const startedAt = Date.now()
  const callId = crypto.randomUUID()
  let output: unknown
  let error: string | undefined
  const session = newToolSession(host, callId, caller)
  try {
    const inputJson = inputJsonOf(action.input)
    const inputViolations = await schemaViolations(deps.client, tool.metadata.inputSchema, action.input)
    if (inputViolations.length) {
      // Say what the tool does take, so the caller can fix the call without looking it up.
      const expected = await expectedFields(deps.client, tool.metadata.inputSchema)
      throw new AppRunError(
        400,
        `Input does not match the tool: ${inputViolations.join('; ')}${expected ? `. It takes ${expected}.` : ''}`,
      )
    }
    const privateConfig = await privateConfigFor(deps, host)
    await attachSigningKeys(deps, host, privateConfig, session)
    const source = await fetchToolSource(deps.ipfsServerUrl, tool.metadata.code)
    const result = await executeTool(deps, {
      appId,
      source,
      inputJson,
      publicConfig: app.metadata.publicConfig,
      privateConfig,
      callId,
      timeoutSecs: tool.metadata.timeoutSecs,
      session,
    })
    const outputViolations = await schemaViolations(deps.client, tool.metadata.outputSchema, result.output)
    if (outputViolations.length)
      throw new AppRunError(400, `The tool returned a value its output schema rejects: ${outputViolations.join('; ')}`)
    output = result.output
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause)
  }
  const row: ToolCallRow = {
    id: callId,
    app_id: appId.id,
    // The tool that ran. After a move that is not the address that was called.
    tool_id: host.toolId.id,
    caller,
    tool_version: tool.version ?? null,
    input_json: recordedJson(action.input),
    output_json: error === undefined ? recordedJson(output) : null,
    error: error ?? null,
    duration_ms: Date.now() - startedAt,
    created_at: startedAt,
    effects_json:
      session.writes.length || session.sessions.length
        ? JSON.stringify({
            ...(session.writes.length ? {writes: session.writes} : {}),
            ...(session.sessions.length ? {sessions: session.sessions} : {}),
          })
        : null,
  }
  deps.db
    .query(
      `INSERT INTO app_tool_calls (id, app_id, tool_id, caller, tool_version, input_json, output_json, error, duration_ms, created_at, effects_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.app_id,
      row.tool_id,
      row.caller,
      row.tool_version,
      row.input_json,
      row.output_json,
      row.error,
      row.duration_ms,
      row.created_at,
      row.effects_json ?? null,
    )
  return {...toCallInfo(row), ...(error === undefined ? {output: output ?? null} : {})}
}

/**
 * A tool as a caller needs to know it before calling: its name, the version that would run, and
 * its documentation, which is the body of the tool's document. The host is found as a call finds
 * it, so a tool a host references is described at the version the host pins.
 */
export async function describeTool(
  deps: AppRunDeps,
  action: {appId?: string; toolId: string; preferHost?: string},
): Promise<{toolId: string; appId: string; version: string | null; name: string; content: HMDocument['content']}> {
  const {appId, toolId, tool} = await resolveToolHost(
    deps,
    action.appId,
    versionless(action.toolId, 'tool'),
    action.preferHost,
  )
  return {
    toolId: toolId.id,
    appId: appId.id,
    version: tool.version ?? null,
    name: tool.metadata.name || toolId.path?.at(-1) || toolId.id,
    content: tool.content ?? [],
  }
}

/** The most bytes of source a test run takes. */
export const MAX_TOOL_TEST_SOURCE_BYTES = 1024 * 1024

/**
 * Runs code that is not published yet, once, as the tool at `toolId` would run it: in its host's
 * sandbox, with the host's public config and the private config the server holds. It is how an
 * author tries a draft before publishing it.
 *
 * The code is whatever the caller sends, and it runs with the host's secrets, so only someone who
 * can write the host's space may ask. The host need not be running, but it must name this server.
 * A tool in no app or agent names no server: it runs on the one its writer asks.
 * Nothing is recorded, and the draft's schemas are not checked here: the caller holds them.
 */
export async function testAppTool(
  deps: AppRunDeps,
  signer: string,
  action: {appId?: string; toolId: string; source: string; publicConfig?: unknown; input: unknown},
): Promise<api.AppToolTestInfo> {
  const toolId = versionless(action.toolId, 'tool')
  if (typeof action.source !== 'string' || !action.source.trim()) throw new AppRunError(400, 'There is no code to run')
  const sourceBytes = new TextEncoder().encode(action.source)
  if (sourceBytes.byteLength > MAX_TOOL_TEST_SOURCE_BYTES)
    throw new AppRunError(
      413,
      `The code is ${sourceBytes.byteLength} bytes; a test run takes at most ${MAX_TOOL_TEST_SOURCE_BYTES}`,
    )
  const host = await resolveToolHost(deps, action.appId, toolId)
  const {appId, app, tool, standalone} = host
  requireFeature(deps, app)
  await requireSpaceWriter(
    deps.client,
    appId,
    signer,
    'Only someone who can write to the tool’s space can run its unpublished code',
  )
  if (!standalone) await requireRunsHere(deps, appId, app)

  const startedAt = Date.now()
  try {
    try {
      validateToolCode([{path: TOOL_ENTRY_FILE, content: sourceBytes}])
    } catch (cause) {
      throw new AppRunError(400, cause instanceof Error ? cause.message : String(cause))
    }
    const privateConfig = await privateConfigFor(deps, host)
    const session = newToolSession(host, crypto.randomUUID(), signer)
    await attachSigningKeys(deps, host, privateConfig, session)
    const result = await executeTool(deps, {
      appId,
      source: action.source,
      inputJson: inputJsonOf(action.input),
      // A draft may change the public config too; only a writer gets here, so theirs is taken.
      publicConfig: action.publicConfig ?? app.metadata.publicConfig,
      privateConfig,
      callId: session.callId,
      timeoutSecs: tool.metadata.timeoutSecs,
      session,
    })
    return {
      output: result.output ?? null,
      durationMs: Date.now() - startedAt,
      ...(result.logs ? {logs: result.logs} : {}),
    }
  } catch (cause) {
    return {error: cause instanceof Error ? cause.message : String(cause), durationMs: Date.now() - startedAt}
  }
}

/**
 * Whether any of `readers` may read every call of a host's tools: a writer of the host's space.
 * Everyone else reads only the calls they made. (A call's input and output can hold what the tool
 * read from its host's memory or private config.)
 */
async function readsAllCalls(deps: AppRunDeps, hostId: string, readers: string[]): Promise<boolean> {
  const host = unpackHmId(hostId)
  if (!host) return false
  for (const reader of readers) if (await isSpaceWriter(deps.client, host, reader)) return true
  return false
}

/** One recorded call by id: for writers of its host, and for whoever made it. */
export async function getAppToolCall(
  deps: AppRunDeps,
  action: {callId: string},
  readers: string[],
): Promise<api.AppToolCallInfo> {
  const row = deps.db.query('SELECT * FROM app_tool_calls WHERE id = ?').get(action.callId) as ToolCallRow | null
  // Someone else's call answers as no call at all, so its existence does not leak either.
  if (!row || (!readers.includes(row.caller) && !(await readsAllCalls(deps, row.app_id, readers))))
    throw new AppRunError(404, 'No such run')
  return toCallInfo(row)
}

/**
 * A tool's recorded calls, newest first: the ones made under a host `readers` can write, and the
 * ones `readers` made themselves.
 */
export async function listAppToolCalls(
  deps: AppRunDeps,
  action: {toolId: string; limit?: number; before?: number},
  readers: string[],
): Promise<api.AppToolCallInfo[]> {
  const toolId = versionless(action.toolId, 'tool')
  const limit = Math.max(1, Math.min(200, Math.floor(action.limit ?? 50)))
  const rows = deps.db
    .query(`SELECT * FROM app_tool_calls WHERE tool_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT ?`)
    .all(toolId.id, action.before ?? Number.MAX_SAFE_INTEGER, 1000) as ToolCallRow[]
  // A tool can be called under several hosts (its own, and every one that links to it): a writer
  // of a host reads the calls made under that host.
  const readsHost = new Map<string, boolean>()
  const calls: api.AppToolCallInfo[] = []
  for (const row of rows) {
    if (calls.length >= limit) break
    if (!readers.includes(row.caller)) {
      if (!readsHost.has(row.app_id)) readsHost.set(row.app_id, await readsAllCalls(deps, row.app_id, readers))
      if (!readsHost.get(row.app_id)) continue
    }
    calls.push(toCallInfo(row))
  }
  return calls
}

/** Recent calls with nothing they carried (no input, output, error text or writes): for unsigned readers. */
export function listAppToolCallSummaries(
  deps: AppRunDeps,
  action: {toolId: string; limit?: number},
): api.AppToolCallSummary[] {
  const toolId = versionless(action.toolId, 'tool')
  const limit = Math.max(1, Math.min(200, Math.floor(action.limit ?? 50)))
  const rows = deps.db
    .query(`SELECT * FROM app_tool_calls WHERE tool_id = ? ORDER BY created_at DESC LIMIT ?`)
    .all(toolId.id, limit) as ToolCallRow[]
  return rows.map((row) => ({
    id: row.id,
    toolId: row.tool_id,
    ok: row.error === null,
    ...(row.duration_ms !== null ? {durationMs: row.duration_ms} : {}),
    createdAt: row.created_at,
  }))
}

/** Every app running on this server, most recently started or updated first. */
export function listAppRuns(deps: AppRunDeps): api.AppRunInfo[] {
  const rows = deps.db.query('SELECT * FROM app_runs ORDER BY updated_at DESC').all() as AppRunRow[]
  return rows.map((row) => toRunInfo(row, deps))
}

/** A tool as the HTTP API describes it. */
export type RunningAppTool = {
  id: string
  name: string
  summary?: string
  inputSchema?: unknown
  outputSchema?: unknown
}

/** A running app with its tools (the app's card-embedded tool documents), or null when it does not run here. */
export async function describeRunningApp(
  deps: AppRunDeps,
  rawAppId: string,
): Promise<{run: api.AppRunInfo; name: string; summary?: string; tools: RunningAppTool[]} | null> {
  const appId = versionless(rawAppId, 'app')
  const row = effectiveRun(deps.db, appId.id)
  if (!row) return null
  const app = await loadDocument(deps.client, appId, isToolHostType, 'app')
  // The app's own tools, then the ones it references, each at the version its card says.
  const listed = [
    ...appEmbeddedChildren(appId, app.content).map((child) => ({id: child.id, version: null as string | null})),
    ...hostToolReferences(appId, app.content),
  ]
  const tools = await Promise.all(
    listed.map(async (child) => {
      const doc = (await loadReferencedTool(deps, child.id, child.version).catch(() => null))?.document
      if (!doc) return null
      return {
        id: child.id.id,
        name: doc.metadata.name ?? child.id.path?.at(-1) ?? child.id.id,
        ...(doc.metadata.summary ? {summary: doc.metadata.summary} : {}),
        ...(doc.metadata.inputSchema ? {inputSchema: doc.metadata.inputSchema} : {}),
        ...(doc.metadata.outputSchema ? {outputSchema: doc.metadata.outputSchema} : {}),
      } satisfies RunningAppTool
    }),
  )
  return {
    run: toRunInfo(row, deps),
    name: app.metadata.name ?? appId.path?.at(-1) ?? appId.id,
    ...(app.metadata.summary ? {summary: app.metadata.summary} : {}),
    tools: tools.filter((tool) => tool !== null) as RunningAppTool[],
  }
}

/**
 * A failed tool's output as its reader should see it: the last lines, with the tool's code (loaded
 * from a base64 data URL) named index.ts instead of printed as base64 in every stack frame.
 */
export function readableToolError(output: string): string {
  const lines = output
    .replace(/data:text\/typescript;base64,[A-Za-z0-9+/=_-]+/g, 'index.ts')
    // The tool's source is a file in its call's folder: name it without the folder.
    .replace(/[^\s()]*\.seed-tool-calls\/[\w-]+\/index\.ts/g, 'index.ts')
    .replace(/[A-Za-z0-9+/=_-]{120,}/g, 'index.ts')
    // Bun names the tool's default export after a slice of its base64 module URL.
    .replace(/\b[A-Za-z0-9+/=]{16,}_default\b/g, 'default')
    .split('\n')
  // Bun prints the failing source lines before the error itself: lead with what went wrong.
  const message = lines.findIndex((line) => /^(error|[A-Z]\w*Error): /.test(line.trim()))
  if (message < 0) return lines.slice(-8).join('\n')
  const frame = lines.slice(Math.max(0, message - 6), message).filter((line) => line.trim())
  return [lines[message]!.trim(), ...lines.slice(message + 1, message + 3), ...frame].join('\n').trim()
}
