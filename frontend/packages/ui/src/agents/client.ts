import type * as AgentsProtocol from '@seed-hypermedia/apps-protocol'
import {
  AGENTS_PROTOCOL_HEADER,
  AGENTS_PROTOCOL_VERSION,
  declaredProtocolVersion,
  isMountableAgentServerUrl,
} from '@seed-hypermedia/apps-protocol'
import * as blobs from '@shm/shared/blobs'
import * as cbor from '@shm/shared/cbor'
import {getAgentsPlatform, type AgentsSignerDelegation} from './platform'

/** Definition used when creating a server-hosted Seed agent. */
export type AgentDefinition = AgentsProtocol.AgentDefinition
/** One saved quick-switch choice: a model on a specific configured provider. */
export type AgentModelRef = AgentsProtocol.AgentModelRef
/** Rich block tree preserved for displaying user-authored session messages. */
export type AgentMessageBlock = AgentsProtocol.AgentMessageBlock
/** Message content part submitted to a session. */
export type MessageSessionContentPart = AgentsProtocol.MessageSessionContentPart
/** Public metadata returned by the agents service. */
export type AgentInfo = AgentsProtocol.AgentInfo
/** A read or write role granted to an agent collaborator. */
export type AgentCollaboratorRole = AgentsProtocol.AgentCollaboratorRole
/** One owner, collaborator, or pending invitation on an agent. */
export type AgentCollaboratorInfo = AgentsProtocol.AgentCollaboratorInfo
/** A pending agent invitation shown to its recipient. */
export type AgentInviteInfo = AgentsProtocol.AgentInviteInfo
/** Public metadata returned for a session. */
export type SessionInfo = AgentsProtocol.SessionInfo
/** Opaque continuation for paging `ListSessions`; pass a response's `nextCursor` back verbatim. */
export type SessionListCursor = AgentsProtocol.SessionListCursor
/** Per-session model configuration overriding the agent definition's model. */
export type SessionModelOverride = AgentsProtocol.SessionModelOverride

export type SessionContinuationLink = AgentsProtocol.SessionContinuationLink

export type SessionContinuationReason = AgentsProtocol.SessionContinuationReason
/** Compact trigger attribution attached to sessions created by triggers. */
export type AgentSessionTriggerSummary = AgentsProtocol.AgentSessionTriggerSummary
/** Full trigger context passed into a trigger-created session. */
export type AgentSessionTriggerContext = AgentsProtocol.AgentSessionTriggerContext
/** Public metadata returned for an agent trigger. */
export type AgentTriggerInfo = AgentsProtocol.AgentTriggerInfo
export type TriggerContinuation = AgentsProtocol.TriggerContinuation
export type TriggerFailurePolicy = AgentsProtocol.TriggerFailurePolicy
export type TriggerFiringInfo = AgentsProtocol.TriggerFiringInfo
/** Input used to create an agent trigger. */
export type AgentTriggerInput = AgentsProtocol.AgentTriggerInput
/** Patch used to edit an agent trigger. */
export type AgentTriggerPatch = AgentsProtocol.AgentTriggerPatch
/** Activity source/filter that decides when an agent trigger fires. */
export type AgentTriggerSource = AgentsProtocol.AgentTriggerSource
/** Durable session event returned by the agents service. */
export type SessionEvent = AgentsProtocol.SessionEvent
/** Durable event payload returned by the agents service. */
export type SessionEventPayload = AgentsProtocol.SessionEventPayload
/** Who performed a logged action: the log is shared, so every entry says who acted. */
export type SessionActor = AgentsProtocol.SessionActor
/** User origin or runtime model/provider/usage/timing stamped on a durable event. */
export type SessionEventMeta = AgentsProtocol.SessionEventMeta
/** Server-sent WebSocket event after a signed subscription. */
export type AgentWSEvent = AgentsProtocol.AgentWSEvent
/** Cumulative token usage for the current agent run. */
export type AgentRunUsage = AgentsProtocol.AgentRunUsage
/** What the agent is actively doing right now. */
export type AgentRunActivity = AgentsProtocol.AgentRunActivity
/** Redacted provider metadata returned by the agents service. */
export type ModelProviderInfo = AgentsProtocol.RedactedModelProvider
/** Stored provider configuration (type, optional base URL, secret references). */
export type ModelProviderConfig = AgentsProtocol.ModelProviderConfig
/** Public model metadata returned by the agents service. */
export type ProviderModelInfo = AgentsProtocol.ProviderModelInfo
/** How a provider authenticates: stored API key or OAuth subscription sign-in. */
export type ModelProviderAuthMode = NonNullable<AgentsProtocol.ModelProviderConfig['authMode']>
/** Snapshot of a pending or finished provider OAuth sign-in. */
export type ProviderOAuthStatus = AgentsProtocol.ProviderOAuthStatusResponse
/** One tool document from an agent's ~/tools: a builtin binding, an authored lambda, or an MCP projection. */
export type AgentToolInfo = AgentsProtocol.AgentToolInfo
/** Redacted MCP server record: config minus secrets, plus its last discovered tools and status. */
export type McpServerInfo = AgentsProtocol.RedactedMcpServer
/** Configuration submitted for a remote MCP server. */
export type McpServerConfig = AgentsProtocol.McpServerConfig
/** Transport used to reach a remote MCP server. */
export type McpServerTransport = AgentsProtocol.McpServerTransport
/** One tool an MCP server advertises. */
export type McpToolInfo = AgentsProtocol.McpToolInfo
/** What the last discovery of an MCP server found. */
export type McpServerStatus = AgentsProtocol.McpServerStatus
/** Every editable field submitted when creating or updating an authored tool. */
export type AgentToolInput = AgentsProtocol.AgentToolInput
/** One file or directory inside an agent's memory filesystem. */
export type AgentMemoryEntry = AgentsProtocol.AgentMemoryEntry
/** Contents of one agent memory file. */
export type AgentMemoryFile = AgentsProtocol.AgentMemoryFile
/** Metadata for one session-private file attached to a session message. */
export type SessionAttachmentInfo = AgentsProtocol.SessionAttachmentInfo
/** Destination of a chunked file upload: agent memory or a session attachment. */
export type FileUploadTarget = AgentsProtocol.FileUploadTarget
/** Public metadata for a server-side Seed account key secret. */
export type SigningIdentity = AgentsProtocol.SigningIdentity
/** Avatar image payload for updating an agent account profile. */
export type SigningIdentityIcon = AgentsProtocol.SigningIdentityIcon
/** Public metadata returned for a durable run. */
export type RunInfo = AgentsProtocol.RunInfo
/** Lifecycle status of a durable run. */
export type RunStatus = AgentsProtocol.RunStatus
/** Step list snapshot shared by session todo lists and run progress. */
export type RunPlan = AgentsProtocol.RunPlan
/** One durable entry in a run's journal. */
export type RunJournalEntryInfo = AgentsProtocol.RunJournalEntryInfo
/**
 * Provider types exposed in the desktop provider-management UI. Most are
 * OpenAI-compatible and differ only by base URL; `custom` lets the user point at
 * any OpenAI-compatible endpoint (self-hosted vLLM/LM Studio/LocalAI, etc.).
 */
export type ModelProviderType =
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'openrouter'
  | 'deepseek'
  | 'groq'
  | 'xai'
  | 'ollama'
  | 'custom'

type AgentAction = AgentsProtocol.UnsignedAgentAction
type AgentsResponse = AgentsProtocol.AgentResponse

/** Health payload returned by the app environment status route. */
export type AgentServerHealth = {
  status: string
  uptime: number
  /** The Seed HM API server the agent publishes to; desktop connects its local node to this for discovery. */
  hmServerUrl?: string
  /** Direct IPFS gateway for reads. Usually the same origin; local desktop topology splits it. */
  ipfsServerUrl?: string
  /** Optional capability flags for tools that need server-side backends. Absent on older servers. */
  webTools?: {search: boolean; readBrowser: boolean}
  /** Whether the server offers subscription (OAuth) provider sign-in. Absent on older servers. */
  subscriptionAuth?: boolean
  /** The document a new agent's system prompt embeds (the Agent Guide). Absent on older servers. */
  defaultPromptUrl?: string
  /** Whether the server offers sandboxed code execution (execute_code). */
  codeExec?: boolean
  /** Human-readable explanation when codeExec is false. */
  codeExecReason?: string
  /** Machine-readable cause when codeExec is false (e.g. 'whp-disabled'), for targeted help UI. */
  codeExecReasonCode?: string
  /**
   * The one-time start of the server's first sandbox, on a server that does it at startup (the
   * desktop app's own): while `warming`, a first tool run is slow. Absent on other servers.
   */
  sandboxWarmUp?: {state: 'off' | 'warming' | 'ready' | 'failed'; durationMs?: number}
  /** The URL the server says clients reach it at (`SEED_APPS_PUBLIC_URL`), when it was told one. */
  publicUrl?: string | null
  /** Stable id of this server's database: the same at every URL the server answers at. */
  serverId?: string
  /**
   * What the server runs: tools on their own, apps, agents. Absent on servers from before the
   * list existed, which run all three.
   */
  features?: AgentsProtocol.AppEnvironmentFeature[]
  /** Wire protocol the server speaks; absent on servers from before protocol 2 (see apps/protocol/PROTOCOL.md). */
  protocol?: number
  /** Oldest client protocol the server still answers. Absent on servers from before protocol 2. */
  minClientProtocol?: number
}

/** Canonical path of the app environment's API, on a standalone host or on a site's own origin. */
export const APPS_API_PREFIX = '/hm/api/apps'

/** The app environment's path for the same API; every environment still answers it, and published bindings still name it. */
export const AGENTS_API_PREFIX = '/hm/api/agents'

/**
 * Normalizes an app environment URL for storage and fetch calls. A canonical base (path ending in
 * `/hm/api/apps` or `/hm/api/agents`) is kept as is; a bare `/agents` suffix (the old way of naming the legacy
 * mount) is stripped back to the origin.
 */
export function normalizeAgentServerUrl(input: string): string {
  const value = input.trim().replace(/\/+$/, '')
  if (!value) throw new Error('App environment URL is required')
  const url = new URL(value)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('App environment URL must start with http:// or https://')
  }
  if (url.pathname === '/agents' || url.pathname === '/agents/') {
    url.pathname = '/'
  }
  url.search = ''
  url.hash = ''
  return url.toString().replace(/\/+$/, '')
}

/** True when the server URL names the canonical API path (`…/hm/api/apps` or `…/hm/api/agents`) rather than a legacy origin. */
export function isCanonicalAgentServerUrl(serverUrl: string): boolean {
  const {pathname} = new URL(normalizeAgentServerUrl(serverUrl))
  return pathname.endsWith(APPS_API_PREFIX) || pathname.endsWith(AGENTS_API_PREFIX)
}

/** The agents service endpoints a client calls. `webhooks`, `perf/sessions` take a trailing path. */
export type AgentServerEndpoint = 'message' | 'ws' | 'health' | 'version' | 'perf' | 'perf/sessions' | 'webhooks'

const LEGACY_AGENT_ENDPOINT_PATHS: Record<AgentServerEndpoint, string> = {
  message: '/api/message',
  ws: '/agents/ws',
  health: '/agents/api/health',
  version: '/agents/api/version',
  perf: '/agents/api/perf',
  'perf/sessions': '/agents/api/perf/sessions',
  webhooks: '/agents/api/webhooks',
}

/**
 * The http(s) URL of one agents service endpoint. A canonical base (`https://site/hm/api/agents`)
 * gets `/<endpoint>` appended; any other base is a legacy server, whose endpoints sit at fixed
 * paths under whatever path prefix the base carries (`/api/message`, `/agents/ws`, `/agents/api/*`).
 * `rest` segments are URL-encoded and appended (a webhook's trigger id and secret, a session id).
 */
export function agentServerEndpoint(serverUrl: string, endpoint: AgentServerEndpoint, ...rest: string[]): string {
  const base = normalizeAgentServerUrl(serverUrl)
  const path = isCanonicalAgentServerUrl(base) ? `/${endpoint}` : LEGACY_AGENT_ENDPOINT_PATHS[endpoint]
  const tail = rest.map((segment) => `/${encodeURIComponent(segment)}`).join('')
  return `${base}${path}${tail}`
}

/** Returns the public delivery endpoint for an inbound webhook trigger. */
export function getAgentWebhookUrl(serverUrl: string, triggerId: string, secret?: string): string {
  return secret
    ? agentServerEndpoint(serverUrl, 'webhooks', triggerId, secret)
    : agentServerEndpoint(serverUrl, 'webhooks', triggerId)
}

/** Returns true when a URL can safely receive secrets over the current transport. */
export function isSafeAgentServerSecretTarget(serverUrl: string): boolean {
  const url = new URL(normalizeAgentServerUrl(serverUrl))
  if (url.protocol === 'https:') return true
  if (url.protocol !== 'http:') return false
  return ['localhost', '127.0.0.1', '::1'].includes(url.hostname)
}

/** Fetches app environment health from the built-in status endpoint. */
export async function getAgentServerHealth(serverUrl: string): Promise<AgentServerHealth> {
  const res = await fetch(agentServerEndpoint(serverUrl, 'health'))
  if (!res.ok) throw new Error(`App environment health failed: HTTP ${res.status}`)
  return res.json()
}

/**
 * The one URL to keep for an app environment that answers at several.
 *
 * A hosted server is reached on its gateway path, on its own host name, and sometimes on an older
 * host name still; remembering more than one of them makes the app ask the same server for the
 * same agents and chats once per URL. The server names the URL clients should use as `publicUrl`
 * in its health. That URL is taken only when the server answering there reports the same
 * `serverId`, so a server cannot point a client at somebody else's. Anything short of that (no
 * `publicUrl`, a server that is down, a different server at that address, https giving way to
 * http) leaves the URL as it was.
 */
export async function resolveCanonicalAgentServerUrl(serverUrl: string, timeoutMs = 5_000): Promise<string> {
  const given = normalizeAgentServerUrl(serverUrl)
  try {
    const health = await fetchAgentServerIdentity(given, timeoutMs)
    if (!health?.serverId || typeof health.publicUrl !== 'string' || !health.publicUrl) return given
    if (!isMountableAgentServerUrl(health.publicUrl)) return given
    const named = normalizeAgentServerUrl(health.publicUrl)
    if (named === given) return given
    if (new URL(given).protocol === 'https:' && new URL(named).protocol !== 'https:') return given
    const there = await fetchAgentServerIdentity(named, timeoutMs)
    return there?.serverId === health.serverId ? named : given
  } catch {
    return given
  }
}

async function fetchAgentServerIdentity(
  serverUrl: string,
  timeoutMs: number,
): Promise<Pick<AgentServerHealth, 'publicUrl' | 'serverId'> | null> {
  const res = await fetch(agentServerEndpoint(serverUrl, 'health'), {signal: AbortSignal.timeout(timeoutMs)})
  // A site without an app environment answers every path with its web page, so 200 is not enough.
  if (!res.ok || !/json/i.test(res.headers.get('content-type') ?? '')) return null
  const health = (await res.json()) as {publicUrl?: unknown; serverId?: unknown}
  return {
    publicUrl: typeof health?.publicUrl === 'string' ? health.publicUrl : null,
    serverId: typeof health?.serverId === 'string' && health.serverId ? health.serverId : undefined,
  }
}

/** True when `serverUrl` answers as an app environment: its health endpoint returns the JSON status. */
async function answersAsAppServer(serverUrl: string): Promise<boolean> {
  try {
    const res = await fetch(agentServerEndpoint(serverUrl, 'health'), {signal: AbortSignal.timeout(8_000)})
    // A site without an app environment answers every path with its web page, so 200 is not enough.
    if (!res.ok || !/json/i.test(res.headers.get('content-type') ?? '')) return false
    const health = (await res.json()) as {status?: unknown}
    return typeof health?.status === 'string'
  } catch {
    return false
  }
}

/** A typed server as a URL: `hyper.media` means `https://hyper.media`, a local host means http. */
function typedServerUrl(input: string): URL {
  const text = input.trim()
  if (!text) throw new Error('Type a server, such as hyper.media')
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(text)
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `${local ? 'http' : 'https'}://${text}`)
  } catch {
    throw new Error(`“${text}” is not a server name`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`“${text}” is not a server name`)
  return url
}

/**
 * Finds the app environment behind what someone typed: a host name (`hyper.media`), a site address,
 * or a full server URL. Nobody has to know the API path: a typed URL that carries a path is tried
 * as written, then the site's own `/hm/api/config` says where its app environment is (believed once that
 * server answers), then the site's `/hm/api/apps`, then the bare origin (a server on its own host). Throws, in words, when
 * nothing there answers as an app environment.
 */
export async function findAppServer(input: string): Promise<string> {
  const typed = typedServerUrl(input)
  const origin = typed.origin
  if (typed.pathname.replace(/\/+$/, '')) {
    const asTyped = normalizeAgentServerUrl(typed.toString())
    if (await answersAsAppServer(asTyped)) return asTyped
  }
  let misnamed = ''
  try {
    const res = await fetch(`${origin}/hm/api/config`, {signal: AbortSignal.timeout(8_000)})
    if (res.ok && /json/i.test(res.headers.get('content-type') ?? '')) {
      const config = (await res.json()) as {appEnvironmentUrl?: unknown; agentServerUrl?: unknown}
      const advertised = config.appEnvironmentUrl || config.agentServerUrl
      if (typeof advertised === 'string' && advertised) {
        // A site can name a server that is not there (a default left in its config): believe it
        // only once that server answers, and otherwise keep looking at the site itself.
        const named = normalizeAgentServerUrl(advertised)
        if (await answersAsAppServer(named)) return named
        misnamed = new URL(named).host
      }
    }
  } catch {}
  for (const candidate of [`${origin}${APPS_API_PREFIX}`, origin]) {
    if (await answersAsAppServer(candidate)) return normalizeAgentServerUrl(candidate)
  }
  throw new Error(
    misnamed && misnamed !== typed.host
      ? `${typed.host} names ${misnamed} as its app server, which does not answer as one`
      : `No app server answers at ${typed.host}`,
  )
}

/** The agents service's live-update WebSocket URL. Keeps a path prefix (a server behind a reverse proxy). */
export function getAgentWebSocketUrl(serverUrl: string): string {
  const url = new URL(agentServerEndpoint(serverUrl, 'ws'))
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

export async function signAgentAction(input: {accountUid: string; action: AgentAction}) {
  const platform = getAgentsPlatform()
  const signer = await platform.getSigner(input.accountUid)
  // The account is who the action is for; the signer is who holds the key. They differ on web,
  // where a delegated device key acts as the vault account: the envelope then names the account's
  // Capability so the server can verify the delegation itself (see the platform's getDelegation).
  const delegated = blobs.principalToString(signer.principal) !== input.accountUid
  const delegation = delegated ? await platform.getDelegation?.(input.accountUid) : null
  return signAgentActionWith({signer, delegation: delegation ?? null, ...input})
}

/**
 * Signs an agent action with an explicit signer, outside any registered platform (hosts that
 * call the agents service directly). `delegation` is required when the signer is not the account.
 */
export async function signAgentActionWith(input: {
  signer: blobs.Signer
  delegation: AgentsSignerDelegation | null
  accountUid: string
  action: AgentAction
}) {
  const {signer, delegation} = input
  if (blobs.principalToString(signer.principal) !== input.accountUid && !delegation) {
    throw new Error('The local key holds no delegation for this account')
  }
  return blobs.sign(signer, {
    type: 'AgentsAction',
    signer: signer.principal,
    sig: new Uint8Array(blobs.ED25519_SIGNATURE_SIZE),
    account: blobs.principalFromString(input.accountUid),
    ...(delegation
      ? {
          capability: delegation.capabilityCid,
          ...(delegation.capabilityBlob ? {capabilityBlob: delegation.capabilityBlob} : {}),
        }
      : {}),
    // Signed with the rest: the server answers in this protocol's shape, or refuses if it no
    // longer serves it (see `apps/protocol/PROTOCOL.md`).
    protocol: AGENTS_PROTOCOL_VERSION,
    action: {...omitUndefined(input.action), ts: Date.now()},
  } as unknown as blobs.Blob)
}

function omitUndefined<T>(value: T): T {
  if (value === undefined) return undefined as T
  if (value === null) return value
  if (value instanceof Uint8Array) return value
  if (Array.isArray(value)) return value.map((item) => omitUndefined(item)) as T
  if (typeof value !== 'object') return value

  const output: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) output[key] = omitUndefined(item)
  }
  return output as T
}

/**
 * An error the app environment answered with (as opposed to a failed connection).
 *
 * Callers that hold onto a remembered resource across transient outages use the distinction: a
 * server that replied "not found" or "forbidden" has settled the question, while a fetch that never
 * reached it has not.
 */
export class AgentServerError extends Error {
  readonly status: number
  /** The server's machine-readable cause, when it sent one. */
  readonly code?: AgentsProtocol.ErrorResponse['code']
  constructor(message: string, status: number, code?: AgentsProtocol.ErrorResponse['code']) {
    super(message)
    this.name = 'AgentServerError'
    this.status = status
    if (code) this.code = code
  }
}

/**
 * The server has retired the protocol version this app speaks (HTTP 426, `protocol_too_old`).
 * Nothing about the request was wrong and the server is up: the fix is updating the app, and the
 * message says so. It is not a "refusal" of the resource asked for, so call sites that give up a
 * remembered resource on a refusal must not do so on this.
 */
export class AgentProtocolError extends AgentServerError {
  constructor(message: string, status: number) {
    super(message, status, 'protocol_too_old')
    this.name = 'AgentProtocolError'
  }
}

/**
 * The protocol version a server advertised on a response, read from its header. Servers from
 * before protocol 2 send no header, which counts as protocol 1. For display and diagnostics: the
 * client does not refuse older servers (see `apps/protocol/src/version.ts`).
 */
export function serverProtocolOf(headers: Headers): number {
  return declaredProtocolVersion(Number(headers.get(AGENTS_PROTOCOL_HEADER)))
}

export async function sendAgentAction(input: {
  serverUrl: string
  accountUid: string
  action: AgentAction
  /** Cancels a window-scoped request, such as a browser long-poll when its panel closes. */
  signal?: AbortSignal
}): Promise<AgentsResponse> {
  const envelope = await signAgentAction({accountUid: input.accountUid, action: input.action})
  return postSignedAgentAction(input.serverUrl, envelope, input.signal)
}

/** Posts an already signed action envelope and decodes the reply, throwing on server errors. */
export async function postSignedAgentAction(
  serverUrl: string,
  envelope: unknown,
  signal?: AbortSignal,
): Promise<AgentsResponse> {
  const res = await fetch(agentServerEndpoint(serverUrl, 'message'), {
    method: 'POST',
    headers: {'Content-Type': 'application/cbor', Accept: 'application/cbor'},
    body: cbor.encode(envelope) as BodyInit,
    signal,
  })
  const decoded = cbor.decode<AgentsResponse>(new Uint8Array(await res.arrayBuffer()))
  if (!res.ok || decoded._ === 'Error') {
    if (decoded._ === 'Error' && decoded.code === 'protocol_too_old') {
      throw new AgentProtocolError(decoded.message, res.status)
    }
    throw new AgentServerError(
      decoded._ === 'Error' ? decoded.message : `App environment request failed: HTTP ${res.status}`,
      res.status,
      decoded._ === 'Error' ? decoded.code : undefined,
    )
  }
  return decoded
}
