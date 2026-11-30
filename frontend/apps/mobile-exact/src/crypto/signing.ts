// Adapted from frontend/packages/client/src/signing.ts.
/**
 * Internal signing utilities shared across blob creation modules.
 * Not exported from the package index.
 */

import {strictEncode as cborEncode} from './vendor/codecs.js'
import type {HMPublishBlobsInput} from './types'
import {type AnySigner, toHMSigner} from './signer'

/** Strict DAG-CBOR codec identifier used for Seed blobs. */
export const cborCodec = {
  code: 0x71 as const,
  encode: (input: unknown) => cborEncode(input),
  name: 'DAG-CBOR' as const,
}

/** Copy bytes into an owned, exact-length array. */
export function normalizeBytes(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const normalized = new Uint8Array(data.byteLength)
  normalized.set(data)
  return normalized
}

/** Sign a strict DAG-CBOR object without altering its signature field. */
export async function signObject(signer: AnySigner, data: unknown): Promise<Uint8Array> {
  return await signer.sign(cborEncode(data))
}

/**
 * Read a signer's principal, accepting either signer shape.
 *
 * Lets the blob builders take an `AnySigner` without each one having to
 * normalize first.
 */
export async function signerPublicKey(signer: AnySigner): Promise<Uint8Array> {
  return toHMSigner(signer).getPublicKey()
}

/** Package the primary signed blob and optional attachment blobs for publishing. */
export function toPublishInput(
  blobData: Uint8Array,
  extraBlobs?: Array<{cid?: string; data: Uint8Array}>,
): HMPublishBlobsInput {
  return {
    blobs: [
      {data: normalizeBytes(blobData)},
      ...(extraBlobs || []).map((b) => ({
        ...(b.cid ? {cid: b.cid} : {}),
        data: normalizeBytes(b.data),
      })),
    ],
  }
}
