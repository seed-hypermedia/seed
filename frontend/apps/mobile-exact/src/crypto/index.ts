// pkg:crypto public surface. No ambient clock or Node dependencies.
export * from './primitives'
export * from './seedkey'
export * from './envelope'
export {
  VAULT_VERSION,
  accountIdFromSeed,
  createEmpty,
  serializeState,
  deserializeState,
  getAccountName,
  getUnknownFields,
  setUnknownFields,
  warmAccountIds,
} from './state-codec'
export type {State, Account, DelegatedSession, CapabilityMeta} from './state-codec'
export * from './vault'
export * from './blob'
export * from './change'
export * from './ref'
export * from './comment'
export * from './profile'
export * from './envelopes'
export * from './signer'
export type {HMBlockNode, HMAnnotation, HMPublishBlobsInput} from './types'

import {keyPairFromPrivateKey, principalFromEd25519, sign, type KeyPair} from './primitives'
import type {HMSigner, PrincipalSigner} from './signer'

/** Adapt a private seed or key pair to both client signer interfaces. */
export function signerFromKeyPair(key: KeyPair | Uint8Array): HMSigner & PrincipalSigner {
  const pair = key instanceof Uint8Array ? keyPairFromPrivateKey(key) : key
  const principal = principalFromEd25519(pair.publicKey)
  return {principal, getPublicKey: async () => principal, sign: async (bytes) => sign(pair.privateKey, bytes)}
}
