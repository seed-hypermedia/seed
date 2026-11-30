import {CID} from 'multiformats/cid'
import * as digest from 'multiformats/hashes/digest'
import {encode, decode} from './cbor'
import {sha256, verify} from './primitives'

/** SHA2-256 CIDv1 for canonical DAG-CBOR bytes. */
export function cidFromBytes(bytes: Uint8Array): CID {
  return CID.createV1(0x71, digest.create(0x12, sha256(bytes)))
}

/** Encode with the client's CBOR convention (undefined token, decoded as null). */
export function encodeBlob<T>(value: T): {bytes: Uint8Array; cid: CID; value: T} {
  const bytes = encode(value)
  return {bytes, cid: cidFromBytes(bytes), value}
}

/** Verify the zero-signature convention shared by Seed blobs and agents. */
export function verifyBlob(bytes: Uint8Array): boolean {
  try {
    const value = decode<Record<string, unknown>>(bytes)
    const signer = value.signer as Uint8Array
    if (signer.length !== 34 || signer[0] !== 0xed || signer[1] !== 1) return false
    return verify(signer.subarray(2), encode({...value, sig: new Uint8Array(64)}), value.sig as Uint8Array)
  } catch {
    return false
  }
}
