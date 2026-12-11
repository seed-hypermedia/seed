// This file contains auth-related utilities that are decoupled
// from any presentation and framework logic.
import type {HMSigner} from '@seed-hypermedia/client/hm-types'
import * as blobs from '@shm/shared/blobs'

/** Signs data with an Ed25519 identity key. */
export async function signWithKeyPair(keyPair: CryptoKeyPair, data: Uint8Array): Promise<Uint8Array> {
  if (keyPair.privateKey.algorithm.name !== 'Ed25519') {
    throw new Error(`Unsupported signing key algorithm: ${keyPair.privateKey.algorithm.name}`)
  }
  const signature = await crypto.subtle.sign('Ed25519' as unknown as AlgorithmIdentifier, keyPair.privateKey, data)
  return new Uint8Array(signature)
}

/** Bind a signer to one local identity, including its delegated account, without re-reading global auth state. */
export function createWebIdentitySigner(
  identity: CryptoKeyPair & {id: string; delegatedAccountUid?: string},
  accountUid: string,
): HMSigner {
  if (identity.id !== accountUid && identity.delegatedAccountUid !== accountUid) {
    throw new Error('This account is not available to the local web identity')
  }
  const {publicKey, privateKey} = identity
  return {
    getPublicKey: () => preparePublicKey(publicKey),
    sign: (data) => signWithKeyPair({publicKey, privateKey}, new Uint8Array(data)),
  }
}

/** Converts a browser CryptoKey public key into the canonical multicodec-prefixed form. */
export async function preparePublicKey(publicKey: CryptoKey): Promise<Uint8Array> {
  if (publicKey.type !== 'public') {
    throw new Error('Can only stringify public keys')
  }

  // Export raw key first
  const raw = await crypto.subtle.exportKey('raw', publicKey)
  const bytes = new Uint8Array(raw)

  if (publicKey.algorithm.name !== 'Ed25519') {
    throw new Error(`Unsupported public key algorithm: ${publicKey.algorithm.name}`)
  }

  return blobs.principalFromEd25519(bytes)
}
