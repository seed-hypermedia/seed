// Adapted from client/src/ref.ts: explicit time.
/**
 * Ref SDK — create signed document version refs.
 */

import {strictEncode as cborEncode} from './vendor/codecs.js'
import {wireTimestamp} from './primitives'
import type {HMPublishBlobsInput} from './types'
import {CID} from 'multiformats'
import {base58btc} from 'multiformats/bases/base58'
import {signObject, signerPublicKey, toPublishInput} from './signing'
import type {AnySigner} from './signer'

/** Document version pointer and explicit clock value. */
export type CreateVersionRefInput = {
  /** Account UID (base58btc-encoded principal) */
  space: string
  /** Document path (API format, e.g., "/my-doc") */
  path: string
  /** Genesis CID string */
  genesis: string
  /** Version string (dot-separated CID strings) */
  version: string
  /** Generation number */
  generation: number
  /** Optional capability CID string */
  capability?: string
  /** Optional CBOR visibility value (e.g., "Private"). Omit or leave empty for public. */
  visibility?: string
  /** Caller-provided timestamp in Unix milliseconds. */
  timestampMs: number
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Build the base unsigned ref object with common fields.
 * Optional fields are only set when they have meaningful values.
 */
function buildUnsignedRef({
  signerKey,
  space,
  path,
  genesis,
  generation,
  capability,
  visibility,
  timestampMs,
}: {
  signerKey: Uint8Array
  space: string
  path: string
  genesis: string
  generation: number
  capability?: string
  visibility?: string
  timestampMs: number
}): Record<string, unknown> {
  const signerBytes = new Uint8Array(signerKey)
  const spaceBytes = new Uint8Array(base58btc.decode(space))

  const unsigned: Record<string, unknown> = {
    type: 'Ref',
    signer: signerBytes,
    ts: BigInt(wireTimestamp(timestampMs)),
    sig: new Uint8Array(64),
    genesisBlob: CID.parse(genesis),
  }

  if (generation !== 0) {
    unsigned.generation = generation
  }

  // Only include space if different from signer
  if (!bytesEqual(spaceBytes, signerBytes)) {
    unsigned.space = spaceBytes
  }

  if (path) {
    unsigned.path = path
  }

  if (capability) {
    unsigned.capability = CID.parse(capability)
  }

  if (visibility) {
    unsigned.visibility = visibility
  }

  return unsigned
}

/**
 * Create a signed version ref blob ready for publishing.
 * Points to a specific document version (genesis + heads).
 * Used for fork/branch operations and normal document refs.
 */
export async function createVersionRef(input: CreateVersionRefInput, signer: AnySigner): Promise<HMPublishBlobsInput> {
  const signerKey = await signerPublicKey(signer)

  const unsigned = buildUnsignedRef({
    signerKey,
    space: input.space,
    path: input.path,
    genesis: input.genesis,
    generation: input.generation,
    capability: input.capability,
    visibility: input.visibility,
    timestampMs: input.timestampMs,
  })

  // Parse version string into CID array
  unsigned.heads = input.version.split('.').map((v) => CID.parse(v))

  unsigned.sig = await signObject(signer, unsigned)

  return toPublishInput(cborEncode(unsigned))
}
