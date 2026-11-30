// Adapted from client/src/change.ts: explicit time, pure-JS CID hashing.
/**
 * Document Change SDK — create and sign change blobs for documents.
 *
 * Two-step API:
 *   1. createChangeOps() — build unsigned CBOR bytes from native ops (sync, no signer needed)
 *   2. createChange() — sign any unsigned change bytes (from createChangeOps or daemon PrepareChange)
 *
 * Convenience wrappers combine both steps for common use cases.
 */

import {decode as cborDecode, strictEncode as cborEncode} from './vendor/codecs.js'
import {wireTimestamp} from './primitives'
import {CID} from 'multiformats'
import {encodeBlob} from './blob'
import {signerPublicKey} from './signing'
import type {AnySigner} from './signer'

/** Native document operations encoded in a Change body. */
export type DocumentOperation =
  | {type: 'SetAttributes'; attrs: Array<{key: string[]; value: string | number | boolean | null}>}
  | {type: 'MoveBlocks'; blocks: string[]; parent: string}
  | {type: 'ReplaceBlock'; block: unknown}
  | {type: 'DeleteBlocks'; blocks: string[]}

/** Input for deterministic, unsigned Change construction. */
export type CreateChangeOpsInput = {
  /** Native CBOR ops */
  ops: DocumentOperation[]
  /** CID of the genesis change blob. Omit when creating the first content change for a document. */
  genesisCid?: CID
  /** CIDs of dependency changes. Omit when creating the first content change for a document. */
  deps?: CID[]
  /** Depth of the change (max depth of deps + 1). Omit when creating the first content change for a document. */
  depth?: number
  /** Caller-provided Unix milliseconds. */
  timestampMs: number
}

/**
 * Build unsigned change CBOR bytes from native ops.
 * The returned bytes have null signer and sig — pass to createChange() to sign.
 */
export function createChangeOps(input: CreateChangeOpsInput): {unsignedBytes: Uint8Array; ts: bigint} {
  const ts = BigInt(wireTimestamp(input.timestampMs))
  const unsigned: Record<string, unknown> = {
    type: 'Change',
    body: {
      ops: input.ops,
      opCount: input.ops.length,
    },
    signer: null,
    ts,
    sig: null,
  }
  if (input.genesisCid) {
    unsigned.genesis = input.genesisCid
    unsigned.deps = input.deps ?? []
    unsigned.depth = input.depth ?? 1
  }
  return {unsignedBytes: cborEncode(unsigned), ts}
}

/**
 * Sign unsigned change CBOR bytes (from createChangeOps or daemon PrepareChange RPC).
 *
 * 1. Decode unsigned CBOR
 * 2. Fill signer with client's public key
 * 3. Fill sig with 64 zero bytes (Ed25519 signature placeholder)
 * 4. Sign the CBOR-encoded blob (with zeroed sig)
 * 5. Encode final blob and compute SHA256 CID
 */
export async function createChange(
  unsignedBytes: Uint8Array,
  signer: AnySigner,
): Promise<{bytes: Uint8Array; cid: CID; genesis: CID | null; ts: number | undefined}> {
  const change = cborDecode(unsignedBytes) as Record<string, unknown>

  // Extract genesis CID from the change before signing
  const genesis = change.genesis instanceof CID ? change.genesis : null
  const ts = timestampToNumber(change.ts)

  change.signer = new Uint8Array(await signerPublicKey(signer))
  change.sig = new Uint8Array(64)

  change.sig = await signer.sign(cborEncode(change))

  const block = encodeBlob(change)

  return {bytes: block.bytes, cid: block.cid, genesis, ts}
}

/**
 * Create a signed genesis Change blob (empty, ts=0).
 * This deterministic sentinel is only intended for home documents.
 */
/**
 * The genesis Change of an account's HOME document (path ''), and of nothing else.
 *
 * It is deterministic on purpose: signer key plus a zero timestamp, and Ed25519 signatures
 * are deterministic, so every device of an account derives the same home genesis and the
 * daemon (`ensureProfileGenesis`) agrees with it. A document's identity is its genesis, so
 * any OTHER document created on this genesis becomes the home document as far as the daemon
 * is concerned: comments, activity and moves all merge. That is what happened to sixty
 * papers created through document.create on 2026-09-15.
 *
 * A non-home document needs no genesis blob of its own: its first content Change IS its
 * genesis. Build it with {@link createChangeOps} without `genesisCid`, and point the Version
 * Ref's `genesis` and `version` at that Change's CID (what the CLI's `document create` does).
 */
export async function createHomeGenesisChange(signer: AnySigner): Promise<{bytes: Uint8Array; cid: CID}> {
  const pubKey = await signerPublicKey(signer)
  const unsigned: Record<string, unknown> = {
    type: 'Change',
    signer: new Uint8Array(pubKey),
    sig: new Uint8Array(64),
    ts: BigInt(0),
  }
  unsigned.sig = await signer.sign(cborEncode(unsigned))
  const block = encodeBlob(unsigned)
  return {bytes: block.bytes, cid: block.cid}
}

function timestampToNumber(ts: unknown): number | undefined {
  return typeof ts === 'number' || typeof ts === 'bigint' ? Number(ts) : undefined
}
