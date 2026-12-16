import {areaOfBlobs, type HMArea} from './areas'
import {z} from 'zod'
import {
  type HMAction,
  type HMPrepareDocumentChangeInput,
  type HMRequest,
  HMActionSchema,
  HMRequestSchema,
  packHmId,
} from './hm-types'
import {encode as cborEncode} from '@ipld/dag-cbor'
import {blake2b} from '@noble/hashes/blake2.js'
import {CID} from 'multiformats/cid'
import * as Digest from 'multiformats/hashes/digest'
import {deserialize} from 'superjson'
import {SeedClientError, SeedNetworkError, SeedValidationError} from './errors'
import type {AnySigner} from './signer'
import {createDocumentChange, createHomeGenesisChange, signDocumentChange} from './change'
import {createVersionRef} from './ref'

// ─── Query string serialization ─────────────────────────────────────────────

/**
 * Reserved query param key for non-object inputs (string, number, boolean).
 */
const PRIMITIVE_VALUE_KEY = '__value'
/**
 * Serializes data to a URL query string with proper type handling.
 * Non-object inputs (string, number, boolean) are stored under a __value key.
 */
function serializeQueryString<T>(data: T, _schema?: z.ZodType<T>): string {
  const params = new URLSearchParams()

  // Handle non-object inputs (string, number, boolean)
  if (typeof data !== 'object' || data === null) {
    if (data !== undefined && data !== null) {
      params.append(PRIMITIVE_VALUE_KEY, String(data))
    }
    const queryString = params.toString()
    return queryString ? `?${queryString}` : ''
  }

  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (value === undefined || value === null) {
      continue
    }

    // Handle primitives directly
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      params.append(key, String(value))
    } else {
      // Handle complex objects/arrays as JSON
      params.append(key, JSON.stringify(value))
    }
  }

  const queryString = params.toString()
  return queryString ? `?${queryString}` : ''
}

/**
 * Deserializes a URL query string using a Zod schema.
 * If the query contains only a __value key, returns the primitive value directly.
 */
export function deserializeQueryString<T>(queryString: string, schema: z.ZodType<T>): T {
  // Remove leading '?' if present
  const cleanQuery = queryString.startsWith('?') ? queryString.slice(1) : queryString

  if (!cleanQuery) {
    return schema.parse({})
  }

  const params = new URLSearchParams(cleanQuery)

  // Handle primitive value inputs
  if (params.has(PRIMITIVE_VALUE_KEY) && Array.from(params.keys()).length === 1) {
    return schema.parse(params.get(PRIMITIVE_VALUE_KEY))
  }

  const result: Record<string, unknown> = {}

  for (const [key, value] of Array.from(params.entries())) {
    // Try to parse as JSON first (for complex objects/arrays)
    try {
      result[key] = JSON.parse(value)
    } catch {
      // If JSON parsing fails, keep as string
      result[key] = value
    }
  }

  // Use Zod schema to parse and coerce to correct types
  return schema.parse(result)
}

/** Identifiers of the signed publication, available before the document index catches up. */
export type PublishDocumentResult = {version: string; genesis: string; generation: number}

export type PublishDocumentInput = {
  account: string
  changes: HMPrepareDocumentChangeInput['changes']
  path?: string
  baseVersion?: string
  genesis?: string
  generation?: number | bigint
  capability?: string
  visibility?: number
  /** Optional human-readable description of the change, like a commit message. */
  message?: string
}

export type SeedClientOptions = {
  fetch?: typeof globalThis.fetch
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>)
  /**
   * How the client retries a request the server refused as overloaded (HTTP 429 or 503). Only
   * requests that are safe to repeat are retried: GET queries, the actions in
   * `IDEMPOTENT_ACTIONS`, and `putBlob`. Pass `false` to surface every refusal at once.
   */
  retry?: SeedClientRetryOptions | false
}

/** Bounds for retrying requests refused with HTTP 429 or 503. */
export type SeedClientRetryOptions = {
  /** Retries after the first attempt. Default 3. */
  retries?: number
  /** First backoff ceiling; it doubles on each retry and the wait is jittered below it. Default 250 ms. */
  baseDelayMs?: number
  /** Largest backoff wait when the server gives no `Retry-After`. Default 4000 ms. */
  maxDelayMs?: number
  /**
   * Longest `Retry-After` the client will wait. A server asking for longer gets the error back
   * at once, so a caller is not held for minutes. Default 30000 ms.
   */
  maxRetryAfterMs?: number
}

const DEFAULT_RETRY: Required<SeedClientRetryOptions> = {
  retries: 3,
  baseDelayMs: 250,
  maxDelayMs: 4_000,
  maxRetryAfterMs: 30_000,
}

/** Statuses that mean the server did not handle the request and asks the client to come back. */
const RETRYABLE_STATUSES = new Set([429, 503])

/**
 * Actions (POST) that may be sent again without changing the result. The document queries only
 * read, `PrepareDocumentChange` returns an unsigned change without storing anything, and
 * `PublishBlobs` stores content-addressed blobs, so storing one twice is a no-op. An action not
 * listed here is never retried.
 */
const IDEMPOTENT_ACTIONS: ReadonlySet<string> = new Set<HMAction['key']>([
  'PublishBlobs',
  'PrepareDocumentChange',
  'QueryDocuments',
  'ListDocumentAttributeNames',
  'ListDocumentAttributeValues',
])

/** Options that control an individual Seed API request. */
export type SeedClientRequestOptions = {
  signal?: AbortSignal
}

type PublishBlobsRequest = Extract<HMRequest, {key: 'PublishBlobs'}>

const DAG_CBOR_CODEC = 0x71
const BLAKE2B_256_CODE = 0xb220

const QUERY_PARAM_SERIALIZERS = {
  Account: (input: Extract<HMRequest, {key: 'Account'}>['input']) => ({
    id: input,
  }),
  Resource: (input: Extract<HMRequest, {key: 'Resource'}>['input']) => ({
    id: packHmId(input),
  }),
  ResourceMetadata: (input: Extract<HMRequest, {key: 'ResourceMetadata'}>['input']) => ({
    id: packHmId(input),
  }),
  ListCitations: (input: Extract<HMRequest, {key: 'ListCitations'}>['input']) => ({
    targetId: packHmId(input.targetId),
  }),
  ListChanges: (input: Extract<HMRequest, {key: 'ListChanges'}>['input']) => ({
    targetId: packHmId(input.targetId),
  }),
  ListCapabilities: (input: Extract<HMRequest, {key: 'ListCapabilities'}>['input']) => ({
    targetId: packHmId(input.targetId),
  }),
  ListRefs: (input: Extract<HMRequest, {key: 'ListRefs'}>['input']) => ({
    targetId: packHmId(input.targetId),
  }),
  DiscoveryStatus: (input: Extract<HMRequest, {key: 'DiscoveryStatus'}>['input']) => ({
    uid: input.uid,
    path: input.path.join('/'),
    ...(input.version ? {v: input.version} : {}),
    ...(input.latest ? {l: ''} : {}),
  }),
} as const satisfies Partial<{
  [K in HMRequest['key']]: (input: Extract<HMRequest, {key: K}>['input']) => Record<string, string>
}>

export type SeedClient = {
  request<K extends HMRequest['key']>(
    key: K,
    input: Extract<HMRequest, {key: K}>['input'],
    options?: SeedClientRequestOptions,
  ): Promise<Extract<HMRequest, {key: K}>['output']>
  /**
   * Store blobs. Goes through the site's `PublishBlobs` API; when the site refuses the request
   * body as too large (413 — a site may cap its API bodies at a few KB) and every blob names its
   * CID, the blobs are stored one per request through `putBlob` instead, and the result is the same.
   */
  publish(input: PublishBlobsRequest['input']): Promise<PublishBlobsRequest['output']>
  publishBlobs(input: PublishBlobsRequest['input']): Promise<PublishBlobsRequest['output']>
  /**
   * Store one blob through the daemon's raw blob endpoint, `POST /ipfs/<cid>`, which every Seed
   * site routes to its daemon with a file-sized body limit. The daemon recomputes the hash and
   * refuses bytes that do not match the CID; a stored blob is indexed like one from `PublishBlobs`.
   */
  putBlob(blob: {cid: string; data: Uint8Array}, area: HMArea, options?: SeedClientRequestOptions): Promise<void>
  /** The CID the daemon assigns a DAG-CBOR blob published without one (blake2b-256). */
  daemonBlobCid(data: Uint8Array): string
  publishDocument(input: PublishDocumentInput, signer: AnySigner): Promise<PublishDocumentResult>
  baseUrl: string
}

export function createSeedClient(baseUrl: string, options?: SeedClientOptions): SeedClient {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '')
  const fetchFn = options?.fetch ?? globalThis.fetch
  const getDefaultHeaders = async () =>
    typeof options?.headers === 'function' ? await options.headers() : options?.headers ?? {}
  const retry = options?.retry === false ? null : {...DEFAULT_RETRY, ...options?.retry}

  /**
   * Sends one request, and when `repeatable` sends it again after a 429 or 503 within the retry
   * bounds. Returns the last response, which may still be an error for the caller to report.
   */
  async function send(label: string, url: string, init: RequestInit, repeatable: boolean): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      let response: Response
      try {
        response = await fetchFn(url, init)
      } catch (err) {
        if (isAbortError(err)) throw err
        throw new SeedNetworkError(
          `Network error fetching ${label}: ${err instanceof Error ? err.message : String(err)}`,
          {cause: err},
        )
      }
      if (!retry || !repeatable || attempt >= retry.retries || !RETRYABLE_STATUSES.has(response.status)) {
        return response
      }
      const delay = retryDelayMs(response.headers.get('retry-after'), attempt, retry)
      if (delay === null) return response
      // Release the refused response's connection before waiting.
      await response.body?.cancel().catch(() => {})
      await abortableSleep(delay, init.signal ?? undefined)
    }
  }

  async function request<Req extends HMRequest>(
    key: Req['key'],
    input: Req['input'],
    options?: SeedClientRequestOptions,
  ): Promise<Req['output']> {
    // Find matching schema from discriminated union
    const requestSchema = HMRequestSchema.options.find((schema) => schema.shape.key.value === key)
    if (!requestSchema) {
      throw new SeedValidationError(`Unknown request key: ${key}`)
    }

    let validatedInput: Req['input']
    try {
      validatedInput = requestSchema.shape.input.parse(input) as Req['input']
    } catch (err) {
      throw new SeedValidationError(`Invalid input for ${key}: ${err instanceof Error ? err.message : String(err)}`)
    }

    let response: Response
    const defaultHeaders = await getDefaultHeaders()

    const isAction = HMActionSchema.options.some((s) => s.shape.key.value === key)
    if (isAction) {
      const url = `${normalizedBaseUrl}/api/${key}`
      response = await send(
        key,
        url,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/cbor',
            ...defaultHeaders,
          },
          body: new Uint8Array(cborEncode(stripUndefined(validatedInput))) as unknown as BodyInit,
          signal: options?.signal,
        },
        IDEMPOTENT_ACTIONS.has(key),
      )
    } else {
      // Serialize input to query string (same logic as create-web-universal-client)
      const inputToParams = QUERY_PARAM_SERIALIZERS[key as keyof typeof QUERY_PARAM_SERIALIZERS]
      let queryString: string
      if (inputToParams) {
        const params = inputToParams(validatedInput as never)
        const searchParams = new URLSearchParams(params)
        queryString = searchParams.toString() ? `?${searchParams.toString()}` : ''
      } else if (!validatedInput) {
        queryString = ''
      } else {
        queryString = serializeQueryString(validatedInput, requestSchema.shape.input as any)
      }

      // Fetch
      const url = `${normalizedBaseUrl}/api/${key}${queryString}`
      response = await send(
        key,
        url,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            ...defaultHeaders,
          },
          signal: options?.signal,
        },
        true,
      )
    }

    if (!response.ok) {
      let errorBody: string | undefined
      try {
        errorBody = await response.text()
      } catch {
        // ignore
      }
      throw new SeedClientError(
        formatHTTPErrorMessage(key, response.status, response.statusText, errorBody),
        response.status,
        errorBody,
      )
    }

    // Deserialize the superjson-wrapped response. The document RPC passthroughs (QueryDocuments and
    // the attribute listings) answer with the daemon's plain protobuf JSON instead, unwrapped.
    const rawJson = await response.json()
    const deserialized =
      rawJson && typeof rawJson === 'object' && !Array.isArray(rawJson) && 'json' in rawJson
        ? deserialize(rawJson)
        : rawJson

    // Validate output with zod schema
    return requestSchema.shape.output.parse(deserialized) as Req['output']
  }

  /**
   * The CID the daemon gives a blob published without one: DAG-CBOR named by blake2b-256, the
   * hash Hypermedia uses for the blobs it creates (a `bafy2bzace…` version string is one).
   */
  function daemonBlobCid(data: Uint8Array): string {
    return CID.createV1(DAG_CBOR_CODEC, Digest.create(BLAKE2B_256_CODE, blake2b(data, {dkLen: 32}))).toString()
  }

  async function putBlob(
    blob: {cid: string; data: Uint8Array},
    area: HMArea,
    options?: SeedClientRequestOptions,
  ): Promise<void> {
    const params = new URLSearchParams({space: area.space, area: area.area})
    const url = `${normalizedBaseUrl}/ipfs/${blob.cid}?${params}`
    const defaultHeaders = await getDefaultHeaders()
    // The daemon checks the bytes against the CID, so storing the same blob again is harmless.
    const response = await send(
      `blob ${blob.cid}`,
      url,
      {
        method: 'POST',
        headers: {'Content-Type': 'application/octet-stream', ...defaultHeaders},
        body: new Uint8Array(blob.data) as unknown as BodyInit,
        signal: options?.signal,
      },
      true,
    )
    if (!response.ok) {
      let errorBody: string | undefined
      try {
        errorBody = await response.text()
      } catch {
        // ignore
      }
      throw new SeedClientError(
        formatHTTPErrorMessage(`PutBlob ${blob.cid}`, response.status, response.statusText, errorBody),
        response.status,
        errorBody,
      )
    }
  }

  async function publish(input: PublishBlobsRequest['input']) {
    try {
      return await request<PublishBlobsRequest>('PublishBlobs', input)
    } catch (err) {
      if (!(err instanceof SeedClientError && err.status === 413)) throw err
      // The site's API body limit is not the daemon's: deliver the blobs through its blob endpoint,
      // naming an unaddressed blob the way the daemon would have.
      const area = input.space && input.area ? {space: input.space, area: input.area} : areaOfBlobs(input.blobs)
      if (!area) throw err
      const cids: string[] = []
      for (const blob of input.blobs) {
        const cid = blob.cid || daemonBlobCid(blob.data)
        await putBlob({cid, data: blob.data}, area)
        cids.push(cid)
      }
      return {cids}
    }
  }

  async function publishDocument(input: PublishDocumentInput, signer: AnySigner): Promise<PublishDocumentResult> {
    // Brand-new home documents need their deterministic genesis change created and
    // signed client-side — the server's PrepareChange cannot bootstrap it (it has no
    // signing key, and requires the genesis to already exist).
    if (!input.genesis && !input.baseVersion && !input.path) {
      const genesisChange = await createHomeGenesisChange(signer)
      const generation = input.generation != null ? Number(input.generation) : 1

      // Client-side change construction only supports setMetadata ops. When the home
      // document's first publish contains only metadata (e.g. account creation: name,
      // icon), we can build the whole document client-side in a single publish.
      if (input.changes.every((change) => change.op?.case === 'setMetadata')) {
        const contentChange = await createDocumentChange(
          {
            changes: input.changes,
            genesisCid: genesisChange.cid,
            deps: [genesisChange.cid],
            depth: 1,
          },
          signer,
        )
        const ref = await createVersionRef(
          {
            space: input.account,
            path: '',
            genesis: genesisChange.cid.toString(),
            version: contentChange.cid.toString(),
            generation,
            capability: input.capability,
          },
          signer,
        )
        await publish({
          blobs: [
            {data: genesisChange.bytes, cid: genesisChange.cid.toString()},
            {data: contentChange.bytes, cid: contentChange.cid.toString()},
            ...ref.blobs,
          ],
        })
        return {version: contentChange.cid.toString(), genesis: genesisChange.cid.toString(), generation}
      }

      // The first publish carries content blocks (moveBlock/replaceBlock/...), which
      // require the server's CRDT to build correctly. Publish the genesis change (plus a
      // Ref so it becomes a resolvable document — StoreBlobs indexes synchronously), then
      // fall through to the normal PrepareChange path with the genesis as the base.
      const genesisRef = await createVersionRef(
        {
          space: input.account,
          path: '',
          genesis: genesisChange.cid.toString(),
          version: genesisChange.cid.toString(),
          generation,
          capability: input.capability,
        },
        signer,
      )
      await publish({
        blobs: [{data: genesisChange.bytes, cid: genesisChange.cid.toString()}, ...genesisRef.blobs],
      })
      input = {
        ...input,
        baseVersion: genesisChange.cid.toString(),
        genesis: genesisChange.cid.toString(),
        generation,
      }
    }

    // Use PrepareDocumentChange for both new and existing documents so the server
    // can prepare all supported ops.
    const prepareInput = {
      account: input.account,
      path: input.path,
      baseVersion: input.baseVersion,
      changes: input.changes,
      capability: input.capability,
      visibility: input.visibility,
      message: input.message,
    }
    const {unsignedChange} = (await request('PrepareDocumentChange', prepareInput)) as Extract<
      HMRequest,
      {key: 'PrepareDocumentChange'}
    >['output']
    const {publishInput, changeCid, genesis, generation} = await signDocumentChange(
      {
        account: input.account,
        path: input.path,
        unsignedChange,
        genesis: input.genesis,
        generation: input.generation,
        capability: input.capability,
        visibility: input.visibility,
      },
      signer,
    )
    await publish(publishInput)
    return {version: changeCid.toString(), genesis, generation}
  }

  return {
    baseUrl: normalizedBaseUrl,
    request: request as SeedClient['request'],
    publish,
    publishBlobs: publish,
    putBlob,
    daemonBlobCid,
    publishDocument,
  }
}

function formatHTTPErrorMessage(key: string, status: number, statusText: string, body: string | undefined): string {
  const base = `HTTP ${status} from ${key}: ${statusText}`
  if (!body) return base

  try {
    const parsed = JSON.parse(body)
    if (parsed && typeof parsed === 'object' && typeof parsed.error === 'string' && parsed.error.trim()) {
      return `${base}: ${parsed.error}`
    }
  } catch {
    // If the response is not JSON, include a compact raw body below.
  }

  const trimmed = body.trim()
  return trimmed ? `${base}: ${trimmed}` : base
}

/**
 * How long to wait before retry number `attempt + 1`, or null to give up. A `Retry-After` header
 * (seconds or an HTTP date) is honoured up to `maxRetryAfterMs`; without one the wait is a random
 * share of an exponentially growing ceiling, so clients refused together do not return together.
 */
function retryDelayMs(
  retryAfter: string | null,
  attempt: number,
  bounds: Required<SeedClientRetryOptions>,
): number | null {
  if (retryAfter !== null) {
    const asked = parseRetryAfterMs(retryAfter)
    if (asked !== null) return asked > bounds.maxRetryAfterMs ? null : asked
  }
  const ceiling = Math.min(bounds.maxDelayMs, bounds.baseDelayMs * 2 ** attempt)
  return ceiling / 2 + Math.random() * (ceiling / 2)
}

function parseRetryAfterMs(value: string): number | null {
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000
  const date = Date.parse(trimmed)
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now())
}

function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, {once: true})
  })
}

function isAbortError(err: unknown): boolean {
  return typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError'
}

/** Remove undefined values from an object so CBOR encoding doesn't choke. */
function stripUndefined(obj: unknown): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') return obj
  if (ArrayBuffer.isView(obj) || obj instanceof ArrayBuffer) return obj
  if (Array.isArray(obj)) return obj.map(stripUndefined)
  const result: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (v !== undefined) result[k] = stripUndefined(v)
  }
  return result
}
