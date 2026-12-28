/**
 * Hypermedia Auth Protocol.
 *
 * Protocol types, validation, URL building, and constants for the
 * Seed Hypermedia delegation flow. Used by both the Vault (server-side)
 * and client applications.
 *
 * Client-side auth session management (startAuth, handleCallback, etc.)
 * lives in the web app's auth-session module.
 */

import {CID} from 'multiformats/cid'
import * as base64 from './base64'
import * as blobs from './blobs'
import * as cbor from './cbor'
import {validateSiteUrl} from './profile'

/** Configuration for the Hypermedia auth client. */
export interface HypermediaAuthConfig {
  /** The URL of the Vault application. e.g. "https://example.com/vault" */
  vaultUrl: string
  /** The client ID (origin of this site). Usually `window.location.origin`. */
  clientId?: string
  /** The redirect URI. Defaults to current page URL (without search params). */
  redirectUri?: string
  /** Optional email to pre-fill in the vault's login/registration form. */
  email?: string
  /** Optional display name of this site, shown in the vault's consent UI. */
  siteName?: string
  /** Ask Vault to share verified email proof after consent. Disabled by default. */
  requestEmailPrevalidation?: boolean
  /**
   * An invitation code for an invite-only vault. The vault creates the
   * account for `email` from it and then completes this same delegation, so
   * an invited person lands on the site signed in without a second sign-in.
   */
  invite?: string
}

/** Stored session key with metadata. */
export interface StoredSession {
  /** The CryptoKeyPair (publicKey + unextractable privateKey). */
  keyPair: CryptoKeyPair
  /** The raw public key bytes (32 bytes). */
  publicKeyRaw: Uint8Array
  /** The base58btc-encoded principal string. */
  principal: string
  /** The vault URL this session is for. */
  vaultUrl: string
  /** When this session was created. */
  createdAt: number
}

/** Profile metadata returned from the Vault about the delegating account. */
export interface AccountProfile {
  /** Display name of the account. */
  name?: string
  /** Short text description. */
  description?: string
  /** Avatar URI. */
  avatar?: string
}

export interface AuthResult {
  /** The account principal (base58btc) that authorized this session. */
  accountPrincipal: string
  /** The signed capability blob with raw CBOR bytes and CID. */
  capability: blobs.Encoded<blobs.Capability>
  /** The signed profile blob for the account with raw CBOR bytes and CID, when provided by the vault. */
  profile?: blobs.Encoded<blobs.Profile>
  /** The stored session with the unextractable signing key. */
  session: StoredSession
  /** Notification server URL configured by the vault (optional). */
  notifyServerUrl?: string
  /** Optional Vault email proof, delivered separately from public callback data. */
  emailPrevalidation?: EmailPrevalidation
}

/** Vault-signed email proof; the receiving service still verifies its signature and trusted issuer. */
export interface EmailPrevalidation {
  email: string
  signer: string
  host: string
  sig: string
}

/** Validate optional transported email proof without turning malformed metadata into a failed sign-in. */
export function parseEmailPrevalidation(value: unknown, vaultUrl: string): EmailPrevalidation | undefined {
  if (!value || typeof value !== 'object') return undefined
  const proof = value as Record<string, unknown>
  if (
    typeof proof.email !== 'string' ||
    !proof.email ||
    typeof proof.host !== 'string' ||
    typeof proof.signer !== 'string' ||
    typeof proof.sig !== 'string'
  )
    return undefined
  try {
    if (proof.host !== new URL(vaultUrl).origin) return undefined
    const signer = base64.decode(proof.signer)
    const signature = base64.decode(proof.sig)
    if (
      signer.length !== blobs.ED25519_VARINT_PREFIX.length + 32 ||
      !blobs.ED25519_VARINT_PREFIX.every((byte, index) => signer[index] === byte) ||
      signature.length !== 64
    )
      return undefined
    return {email: proof.email, host: proof.host, signer: proof.signer, sig: proof.sig}
  } catch {
    return undefined
  }
}

/** Signed request opt-in and callback fragment key for private email proof transport. */
export const PARAM_EMAIL_PREVALIDATION = 'email_prevalidation'

/** URL parameter name for the client ID (origin of the requesting site). */
export const PARAM_CLIENT_ID = 'client_id'

/** URL parameter name for the redirect URI. */
export const PARAM_REDIRECT_URI = 'redirect_uri'

/** URL parameter name for the session key principal. */
export const PARAM_SESSION_KEY = 'session_key'

/** URL parameter name for callback correlation state. */
export const PARAM_STATE = 'state'

/** URL parameter name for request timestamp (unix ms). */
export const PARAM_TS = 'ts'

/** URL parameter name for request proof signature. */
export const PARAM_PROOF = 'proof'

/** URL parameter name for delegation callback data. */
export const PARAM_DATA = 'data'

/** URL parameter name for callback errors. */
export const PARAM_ERROR = 'error'

/** Optional URL parameter for pre-filling the user's email in the vault. */
export const PARAM_EMAIL = 'email'

/** Optional URL parameter with the requesting site's display name, for vault UI copy. Claimed by the client — display only. */
export const PARAM_SITE_NAME = 'site_name'

/** Invitation code for an invite-only vault; the vault registers the account before delegating. */
export const PARAM_INVITE = 'invite'

/** Vault route path for handling delegation requests. */
export const DELEGATION_PATH = '/delegate'

const AUTH_STATE_BYTES = 16
const REQUEST_PROOF_MAX_AGE_MS = 24 * 60 * 60 * 1000
const REQUEST_PROOF_FUTURE_SKEW_MS = 60 * 1000

/** Encode a 32-byte Ed25519 public key as a base58btc multibase principal string. */
export function principalEncode(rawPublicKey: Uint8Array): string {
  return blobs.principalToString(blobs.principalFromEd25519(rawPublicKey))
}

/** Decode a base58btc multibase principal string to the raw 32-byte Ed25519 public key. */
export function principalDecode(principal: string): Uint8Array {
  const packedPrincipal = blobs.principalFromString(principal)
  return new Uint8Array(packedPrincipal.slice(blobs.ED25519_VARINT_PREFIX.length))
}

async function collectStream(readable: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  const reader = readable.getReader()
  for (;;) {
    const {done, value} = await reader.read()
    if (done) break
    chunks.push(value)
  }
  const total = chunks.reduce((sum, c) => sum + c.length, 0)
  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.length
  }
  return result
}

async function compress(data: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('gzip')
  const writer = cs.writable.getWriter()
  writer.write(data as Uint8Array<ArrayBuffer>)
  writer.close()
  return collectStream(cs.readable)
}

function hasProofParam(url: string): boolean {
  return url.includes(`?${PARAM_PROOF}=`) || url.includes(`&${PARAM_PROOF}=`)
}

function stripTrailingProofParam(url: string): string {
  const escapedParam = PARAM_PROOF.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const trailingProofPattern = new RegExp(`[?&]${escapedParam}=[^&#]*$`)
  return url.replace(trailingProofPattern, '')
}

function ensureProofIsTrailing(url: string): void {
  const signedUrl = stripTrailingProofParam(url)
  if (hasProofParam(url) && signedUrl === url) {
    throw new Error('Invalid delegation request URL: proof must be the final query parameter')
  }
}

function isLocalhost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1'
}

function decodeProofSignature(proof: string): Uint8Array {
  let signature: Uint8Array
  try {
    signature = base64.decode(proof)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Invalid proof signature encoding: ${message}`)
  }
  if (signature.length !== 64) {
    throw new Error(`Invalid proof signature length: expected 64 bytes, got ${signature.length}`)
  }
  return signature
}

/** Parsed and validated delegation request from URL parameters. */
export interface DelegationRequest {
  /** Original delegation request URL as received by the vault, including `proof`. */
  originalUrl: string
  /** Client can consume email proof from the callback fragment without leaking it to HTTP requests. */
  emailPrevalidation?: boolean
  /** The origin of the requesting site (must be HTTPS). e.g. "https://example.com". */
  clientId: string
  /** Where to redirect after delegation. Must be a strict extension of clientId. */
  redirectUri: string
  /** Base58btc-encoded principal of the session key to delegate to. */
  sessionKeyPrincipal: string
  /** Opaque callback correlation state from the requesting site. */
  state: string
  /** Request timestamp (unix ms) signed by the session key. */
  requestTs: number
  /** Base64url-encoded Ed25519 signature over the request URL bytes without trailing `proof`. */
  proof: string
  /** Inferred vault origin where this request was received. */
  vaultOrigin: string
  /** Optional pre-filled email from the requesting site. */
  email?: string
  /** Optional display name of the requesting site. Claimed by the client — display only. */
  siteName?: string
}

/**
 * Validate a client ID string.
 * Must be a valid HTTPS origin (HTTP allowed for localhost) with no path, query, or fragment.
 */
export function validateClientId(clientId: string): void {
  let parsed: URL
  try {
    parsed = new URL(clientId)
  } catch {
    throw new Error(`Invalid client_id: not a valid URL: ${clientId}`)
  }

  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost(parsed.hostname))) {
    throw new Error(`Invalid client_id: must use HTTPS (HTTP allowed only for localhost): ${clientId}`)
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error(`Invalid client_id: must not have a path: ${clientId}`)
  }
  if (parsed.search) {
    throw new Error(`Invalid client_id: must not have a query string: ${clientId}`)
  }
  if (parsed.hash) {
    throw new Error(`Invalid client_id: must not have a fragment: ${clientId}`)
  }
}

/**
 * Validate a redirect URI against a client ID.
 * Must be a valid HTTPS URL (HTTP allowed for localhost) whose origin matches the client ID.
 */
export function validateRedirectUri(redirectUri: string, clientId: string): void {
  let parsed: URL
  try {
    parsed = new URL(redirectUri)
  } catch {
    throw new Error(`Invalid redirect_uri: not a valid URL: ${redirectUri}`)
  }

  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost(parsed.hostname))) {
    throw new Error(`Invalid redirect_uri: must use HTTPS (HTTP allowed only for localhost): ${redirectUri}`)
  }

  const redirectOrigin = parsed.origin
  const clientOrigin = new URL(clientId).origin
  if (redirectOrigin !== clientOrigin) {
    throw new Error(`Invalid redirect_uri: origin "${redirectOrigin}" does not match client_id "${clientOrigin}"`)
  }
}

/**
 * Validate a session key principal format.
 * Must be a base58btc multibase Ed25519 principal.
 */
export function validateSessionKeyPrincipal(sessionKeyPrincipal: string): void {
  try {
    blobs.principalFromString(sessionKeyPrincipal)
  } catch {
    throw new Error(`Invalid session_key principal: ${sessionKeyPrincipal}`)
  }
}

/**
 * Validate callback correlation state format.
 * Must be base64url and at least 16 bytes of entropy.
 */
export function validateState(state: string): void {
  const valid = /^[A-Za-z0-9_-]+$/.test(state)
  if (!valid) {
    throw new Error('Invalid state: must be base64url')
  }
  const decoded = base64.decode(state)
  if (decoded.length < AUTH_STATE_BYTES) {
    throw new Error('Invalid state: must be at least 128 bits')
  }
}

/**
 * Validate and parse request timestamp.
 * Must be a finite positive integer.
 */
export function validateRequestTimestamp(ts: string): number {
  const parsed = Number(ts)
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ts: ${ts}`)
  }
  return parsed
}

/**
 * Parse delegation params from the URL's search params.
 * Returns null if not a delegation request (no params present).
 * Throws descriptive errors if params are present but invalid.
 */
export function parseDelegationRequest(url: URL | string): DelegationRequest | null {
  const originalUrl = typeof url === 'string' ? url : url.toString()
  ensureProofIsTrailing(originalUrl)

  const parsedUrl = new URL(originalUrl)
  const clientId = parsedUrl.searchParams.get(PARAM_CLIENT_ID)
  const redirectUri = parsedUrl.searchParams.get(PARAM_REDIRECT_URI)
  const sessionKey = parsedUrl.searchParams.get(PARAM_SESSION_KEY)
  const state = parsedUrl.searchParams.get(PARAM_STATE)
  const ts = parsedUrl.searchParams.get(PARAM_TS)
  const proof = parsedUrl.searchParams.get(PARAM_PROOF)

  if (!clientId && !redirectUri && !sessionKey) {
    return null
  }
  if (!clientId) {
    throw new Error(`Missing required parameter: ${PARAM_CLIENT_ID}`)
  }
  if (!redirectUri) {
    throw new Error(`Missing required parameter: ${PARAM_REDIRECT_URI}`)
  }
  if (!sessionKey) {
    throw new Error(`Missing required parameter: ${PARAM_SESSION_KEY}`)
  }
  if (!state) {
    throw new Error(`Missing required parameter: ${PARAM_STATE}`)
  }
  if (!ts) {
    throw new Error(`Missing required parameter: ${PARAM_TS}`)
  }
  if (!proof) {
    throw new Error(`Missing required parameter: ${PARAM_PROOF}`)
  }

  validateClientId(clientId)
  validateRedirectUri(redirectUri, clientId)
  validateSessionKeyPrincipal(sessionKey)
  validateState(state)
  const requestTs = validateRequestTimestamp(ts)

  const email = parsedUrl.searchParams.get(PARAM_EMAIL) || undefined
  const siteName = parsedUrl.searchParams.get(PARAM_SITE_NAME) || undefined

  return {
    originalUrl,
    emailPrevalidation: parsedUrl.searchParams.get(PARAM_EMAIL_PREVALIDATION) === '1',
    clientId,
    redirectUri,
    sessionKeyPrincipal: sessionKey,
    state,
    requestTs,
    proof,
    vaultOrigin: parsedUrl.origin,
    email,
    siteName,
  }
}

function buildSignedRequestPayload(request: DelegationRequest, vaultOrigin: string): Uint8Array {
  if (request.vaultOrigin !== vaultOrigin) {
    throw new Error('Delegation request vault origin mismatch')
  }
  ensureProofIsTrailing(request.originalUrl)
  const signedUrl = stripTrailingProofParam(request.originalUrl)
  return new TextEncoder().encode(signedUrl)
}

/**
 * Verify request proof-of-possession.
 * Checks freshness, vault origin binding, and Ed25519 signature with the delegated session key.
 */
export async function verifyDelegationRequestProof(
  request: DelegationRequest,
  vaultOrigin: string,
  now = Date.now(),
): Promise<void> {
  if (request.requestTs < now - REQUEST_PROOF_MAX_AGE_MS) {
    throw new Error('Delegation request proof expired')
  }
  if (request.requestTs > now + REQUEST_PROOF_FUTURE_SKEW_MS) {
    throw new Error('Delegation request proof timestamp is in the future')
  }

  const signature = decodeProofSignature(request.proof)
  const rawPubKey = principalDecode(request.sessionKeyPrincipal)
  const payload = buildSignedRequestPayload(request, vaultOrigin)

  const publicKey = await crypto.subtle.importKey(
    'raw',
    rawPubKey as ArrayBufferView<ArrayBuffer>,
    'Ed25519' as unknown as AlgorithmIdentifier,
    false,
    ['verify'],
  )

  let valid: boolean
  try {
    valid = await crypto.subtle.verify(
      'Ed25519' as unknown as AlgorithmIdentifier,
      publicKey,
      signature as ArrayBufferView<ArrayBuffer>,
      payload as ArrayBufferView<ArrayBuffer>,
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to verify request proof signature: ${message}`)
  }
  if (!valid) {
    throw new Error('Request proof signature does not match session key')
  }
}

/** Callback data passed back to the requesting site after authorization. */
export interface CallbackData {
  /** Account principal (the issuer of the capability). */
  account: blobs.Principal
  /** Signed capability blob (decoded object). */
  capability: blobs.Capability
  /** Content-addressed CID of the capability blob. */
  capabilityCid: CID
  /** Signed profile blob (decoded object) for the delegating account, when provided by the vault. */
  profile?: blobs.Profile
  /** Content-addressed CID of the profile blob, when provided by the vault. */
  profileCid?: CID
  /** Notification server URL configured by the vault (optional). */
  notifyServerUrl?: string
}

/**
 * Build the callback URL to redirect the user back with the signed capability.
 * Encodes callback data as CBOR, compresses with gzip, then base64url-encodes.
 */
export async function buildCallbackUrl(
  redirectUri: string,
  state: string,
  accountPrincipal: blobs.Principal,
  capability: blobs.Encoded<blobs.Capability>,
  profile: blobs.Encoded<blobs.Profile>,
  notifyServerUrl?: string,
): Promise<string> {
  const url = new URL(redirectUri)
  const callbackData: CallbackData = {
    account: accountPrincipal,
    capability: capability.decoded,
    capabilityCid: capability.cid,
    profile: profile.decoded,
    profileCid: profile.cid,
    ...(notifyServerUrl ? {notifyServerUrl} : {}),
  }
  const encodedCbor = cbor.encode(callbackData)
  const compressed = await compress(new Uint8Array(encodedCbor))
  url.searchParams.set(PARAM_DATA, base64.encode(compressed))
  url.searchParams.set(PARAM_STATE, state)
  return url.toString()
}

/** Vault route path for asking the account's own key to name the site of its space. */
export const SITE_PATH = '/site'

/** URL parameter name for the account whose space the site request is about. */
export const PARAM_ACCOUNT = 'account'

/** URL parameter name for the requested site URL. */
export const PARAM_SITE_URL = 'site_url'

/** URL parameter name for the CID of the signed blob returned in `data`. */
export const PARAM_CID = 'cid'

/**
 * A request for the vault to sign a Profile that names the site serving the account's space.
 * Only the account's own key can sign its Profile, so a site signed in with a delegated session key
 * sends the person to the vault with this request, and gets the signed Profile back.
 */
export interface SiteRequest {
  /** Account principal (base58btc) whose Profile names the site. */
  account: string
  /** The site URL, such as `https://example.com`. */
  siteUrl: string
  /** Where the vault sends the result. Its origin is the requesting site. */
  redirectUri: string
  /** Opaque correlation state from the requesting site, returned unchanged. */
  state: string
}

/** The vault's answer to a site request: the signed Profile, or why there is none. */
export type SiteCallback =
  | {state: string; profile: blobs.Encoded<blobs.Profile>; error?: undefined}
  | {state: string; error: string; profile?: undefined}

function validateSiteRedirectUri(redirectUri: string): void {
  let parsed: URL
  try {
    parsed = new URL(redirectUri)
  } catch {
    throw new Error(`Invalid ${PARAM_REDIRECT_URI}: not a valid URL: ${redirectUri}`)
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error(`Invalid ${PARAM_REDIRECT_URI}: must be an http(s) URL without credentials: ${redirectUri}`)
  }
}

function validateSiteRequest(request: SiteRequest): void {
  try {
    blobs.principalFromString(request.account)
  } catch {
    throw new Error(`Invalid ${PARAM_ACCOUNT}: ${request.account}`)
  }
  validateSiteUrl(request.siteUrl)
  validateSiteRedirectUri(request.redirectUri)
  validateState(request.state)
}

/** Build the vault URL that asks the account's own key to name `siteUrl` as the site of its space. */
export function buildSiteRequestUrl(vaultUrl: string, request: SiteRequest): string {
  validateSiteRequest(request)
  const url = new URL(vaultUrl)
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${SITE_PATH}`
  url.search = ''
  url.hash = ''
  url.searchParams.set(PARAM_ACCOUNT, request.account)
  url.searchParams.set(PARAM_SITE_URL, request.siteUrl)
  url.searchParams.set(PARAM_REDIRECT_URI, request.redirectUri)
  url.searchParams.set(PARAM_STATE, request.state)
  return url.toString()
}

/**
 * Parse a site request from the vault URL's search params.
 * Returns null when the URL has none of its params; throws when they are present but invalid.
 */
export function parseSiteRequest(url: URL | string): SiteRequest | null {
  const params = new URL(url).searchParams
  if (!params.has(PARAM_ACCOUNT) && !params.has(PARAM_SITE_URL)) return null
  for (const name of [PARAM_ACCOUNT, PARAM_SITE_URL, PARAM_REDIRECT_URI, PARAM_STATE]) {
    if (!params.has(name)) throw new Error(`Missing required parameter: ${name}`)
  }
  const request: SiteRequest = {
    account: params.get(PARAM_ACCOUNT)!,
    siteUrl: params.get(PARAM_SITE_URL)!,
    redirectUri: params.get(PARAM_REDIRECT_URI)!,
    state: params.get(PARAM_STATE)!,
  }
  validateSiteRequest(request)
  return request
}

/** Build the URL that returns the signed Profile to the requesting site: its bytes in `data` and its CID in `cid`. */
export function buildSiteCallbackUrl(request: SiteRequest, profile: blobs.Encoded<blobs.Profile>): string {
  const url = new URL(request.redirectUri)
  url.searchParams.set(PARAM_DATA, base64.encode(profile.data))
  url.searchParams.set(PARAM_CID, profile.cid.toString())
  url.searchParams.set(PARAM_STATE, request.state)
  return url.toString()
}

/** Build the URL that tells the requesting site the person declined, or the request failed. */
export function buildSiteErrorUrl(request: SiteRequest, error = 'access_denied'): string {
  const url = new URL(request.redirectUri)
  url.searchParams.set(PARAM_ERROR, error)
  url.searchParams.set(PARAM_STATE, request.state)
  return url.toString()
}

/**
 * Parse the vault's answer to a site request. Returns null when the URL has no answer.
 * Throws when the answer is malformed or its blob doesn't match its CID. The caller still checks
 * the Profile with `verifySiteProfile` and matches `state` to its request.
 */
export function parseSiteCallback(url: URL | string): SiteCallback | null {
  const params = new URL(url).searchParams
  const data = params.get(PARAM_DATA)
  const error = params.get(PARAM_ERROR)
  if (!data && !error) return null
  const state = params.get(PARAM_STATE)
  if (!state) throw new Error('Missing callback state')
  if (error) return {state, error}
  const cid = params.get(PARAM_CID)
  if (!cid) throw new Error(`Missing required parameter: ${PARAM_CID}`)
  let parsedCid: CID
  try {
    parsedCid = CID.parse(cid)
  } catch {
    throw new Error(`Invalid ${PARAM_CID}: ${cid}`)
  }
  const profile = blobs.decodeBlob<blobs.Profile>(base64.decode(data!), parsedCid)
  return {state, profile}
}

/**
 * Throws unless `profile` is a Profile signed by the account's own key that names `siteUrl`,
 * which is what a site request asked the vault for.
 */
export function verifySiteProfile(profile: blobs.Profile, account: string, siteUrl: string): void {
  if (profile.type !== 'Profile') throw new Error('The vault returned a blob that is not a Profile')
  if (!blobs.principalEqual(profile.signer, blobs.principalFromString(account))) {
    throw new Error('The returned Profile is not signed by this account')
  }
  if (profile.account !== undefined || profile.alias !== undefined) {
    throw new Error('The returned Profile is not the account’s own Profile')
  }
  validateSiteUrl(siteUrl)
  if (profile.siteUrl !== siteUrl) {
    throw new Error('The returned Profile names a different site')
  }
  if (!blobs.verify(profile)) throw new Error('The returned Profile has an invalid signature')
}

/**
 * Create a signed delegation capability for a session key.
 * Returns an encoded Capability blob with role "AGENT" and a label identifying the client.
 */
export async function createDelegation(
  issuer: blobs.Signer,
  sessionKeyPrincipal: blobs.Principal,
  clientId: string,
): Promise<blobs.Encoded<blobs.Capability>> {
  return await blobs.createCapability(issuer, sessionKeyPrincipal, 'AGENT', Date.now() as blobs.Timestamp, {
    label: `Session key for ${clientId}`,
  })
}
