import {strictEncode} from './vendor/codecs.js'
import {encode} from './cbor'
import {encodeBlob} from './blob'
import {principalFromString, principalToString, wireTimestamp} from './primitives'
import {signerPublicKey} from './signing'
import type {AnySigner} from './signer'

/** Authorization proof for a device signing on behalf of an account. */
export type AgentsSignerDelegation = {capabilityCid: string; capabilityBlob?: Uint8Array}

function omitUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitUndefined)
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, omitUndefined(v)]),
    )
  }
  return value
}

/** Sign an agents protocol v3 request; ts is nested in action and capability remains a string. */
export async function signAgentActionWith(input: {
  signer: AnySigner
  accountUid: string
  action: Record<string, unknown>
  timestampMs: number
  delegation?: AgentsSignerDelegation | null
}) {
  const principal = await signerPublicKey(input.signer)
  if (principalToString(principal) !== input.accountUid && !input.delegation)
    throw new Error('The local key holds no delegation for this account')
  const unsigned = {
    type: 'AgentsAction',
    signer: principal,
    sig: new Uint8Array(64),
    account: principalFromString(input.accountUid),
    ...(input.delegation
      ? {
          capability: input.delegation.capabilityCid,
          ...(input.delegation.capabilityBlob ? {capabilityBlob: input.delegation.capabilityBlob} : {}),
        }
      : {}),
    protocol: 3,
    action: {...(omitUndefined(input.action) as Record<string, unknown>), ts: wireTimestamp(input.timestampMs)},
  }
  return {...unsigned, sig: await input.signer.sign(encode(unsigned))}
}

/** Encode a signed agents action for POST application/cbor, including its CID. */
export async function createAgentEnvelope(input: Parameters<typeof signAgentActionWith>[0]) {
  return encodeBlob(await signAgentActionWith(input))
}

/** Notification service actions. Only known wire fields are accepted. */
export type NotificationPayload =
  | {action: 'get-notification-state'; limit: number; beforeMs?: number; siteUid?: string}
  | {
      action: 'apply-notification-actions'
      actions: Record<string, unknown>[]
      limit: number
      beforeMs?: number
      siteUid?: string
    }
  | {action: 'get-email-subscribers'}

/** Notify signs strict DAG-CBOR WITHOUT sig, then adds sig to the transmitted body. */
export async function createNotifyEnvelope(
  payload: NotificationPayload,
  signer: AnySigner,
  timestampMs: number,
  accountUid?: string,
) {
  const unsigned = {
    ...payload,
    signer: await signerPublicKey(signer),
    time: wireTimestamp(timestampMs),
    ...(accountUid ? {accountUid} : {}),
  }
  const unsignedBytes = strictEncode(unsigned)
  const signature = await signer.sign(unsignedBytes)
  return {bytes: strictEncode({...unsigned, sig: signature}), unsignedBytes, signature}
}
