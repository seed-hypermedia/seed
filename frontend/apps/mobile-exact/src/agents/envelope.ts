// The server verifies by re-encoding with the shared client codec (cborg + dag-cbor options),
// which is exactly crypto's vendored `encode`; no separately patched cborg is needed here.
import {encode} from '../crypto/cbor'
import {
  keyPairFromPrivateKey,
  principalFromEd25519,
  principalFromString,
  principalToString,
  sign,
} from '../crypto/primitives'

/** The agents protocol signs principal bytes, including the Ed25519 multicodec prefix. */
export type AgentSigner = {accountId: string; publicKey: Uint8Array; sign(bytes: Uint8Array): Uint8Array}

/** A signer from an explicitly supplied seed; used only with throwaway keys in tests. */
export function agentSignerFromSeed(seed: Uint8Array): AgentSigner {
  const pair = keyPairFromPrivateKey(seed)
  return {
    publicKey: principalFromEd25519(pair.publicKey),
    accountId: pair.accountId,
    sign: (bytes) => sign(pair.privateKey, bytes),
  }
}

function omitUndefined(value: unknown): any {
  if (value instanceof Uint8Array || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : omitUndefined(item)))
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, omitUndefined(v)]),
  )
}

/** Encode protocol v3, signing the canonical envelope WITH a zero-filled 64-byte sig field. */
export function encodeAgentEnvelope(signer: AgentSigner, action: Record<string, unknown>, now: number): Uint8Array {
  let account: Uint8Array
  try {
    account = principalFromString(signer.accountId)
  } catch {
    throw new Error('Invalid account principal')
  }
  const principal = signer.publicKey.length === 32 ? principalFromEd25519(signer.publicKey) : signer.publicKey
  if (principalToString(principal) !== signer.accountId)
    throw new Error('The local key holds no delegation for this account')
  const envelope = {
    type: 'AgentsAction',
    signer: principal,
    sig: new Uint8Array(64),
    account,
    protocol: 3,
    action: {...omitUndefined(action), ts: Math.floor(now)},
  }
  return encode({...envelope, sig: signer.sign(encode(envelope))})
}

/** Normalize a user-entered server URL once, at the setting boundary. */
export function normalizeAgentServerUrl(input: string): string {
  if (!input.trim()) throw new Error('Agent server URL is required.')
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    throw new Error('Use an http:// or https:// server URL.')
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Use an http:// or https:// server URL without credentials.')
  url.search = ''
  url.hash = ''
  if (url.pathname.replace(/\/+$/, '') === '/agents') url.pathname = '/'
  return url.toString().replace(/\/+$/, '')
}

/** Canonical and legacy services expose different action, health, and socket paths. */
export function agentEndpoint(base: string, leaf: 'message' | 'health' | 'ws'): string {
  const url = new URL(base)
  const path = url.pathname.replace(/\/+$/, '')
  url.pathname = path.endsWith('/hm/api/agents')
    ? `${path}/${leaf}`
    : path + {message: '/api/message', health: '/agents/api/health', ws: '/agents/ws'}[leaf]
  if (leaf === 'ws') url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

/** Provider secrets can be sent only over HTTPS or to a loopback development server. */
export function safeAgentSecretTarget(base: string): boolean {
  const url = new URL(base)
  return (
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  )
}
