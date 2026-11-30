import {randomBytes, DEK_SIZE, encrypt, decrypt} from './primitives'
import {serializeState, deserializeState, type State} from './state-codec'
import type {VaultEnvelope} from './envelope'

/** Seal a state and wrap its 64-byte DEK with the local KEK or remote secret. */
export async function sealVaultState(
  state: State,
  wrappingKey: Uint8Array,
  options: {dek?: Uint8Array; dataNonce?: Uint8Array; wrappingNonce?: Uint8Array} = {},
): Promise<{envelope: VaultEnvelope; dek: Uint8Array}> {
  const dek = options.dek ?? randomBytes(DEK_SIZE)
  if (dek.length !== DEK_SIZE) throw new Error('Vault DEK must contain 64 bytes')
  if (wrappingKey.length !== 32) throw new Error('Vault wrapping key must contain 32 bytes')
  return {
    dek,
    envelope: {
      encryptedData: await encrypt(await serializeState(state), dek, options.dataNonce),
      wrappedDEK: await encrypt(dek, wrappingKey, options.wrappingNonce),
      credentials: [],
      remote: null,
    },
  }
}

/** Unwrap and validate the vault data key. */
export async function unwrapDEK(envelope: VaultEnvelope, wrappingKey: Uint8Array): Promise<Uint8Array> {
  const dek = await decrypt(envelope.wrappedDEK, wrappingKey)
  if (dek.length !== DEK_SIZE) throw new Error('Vault DEK must contain 64 bytes')
  return dek
}

/** Open Go-parity state without deduplicating identities by name. */
export async function openVaultState(envelope: VaultEnvelope, wrappingKey: Uint8Array): Promise<State> {
  return deserializeState(await decrypt(envelope.encryptedData, await unwrapDEK(envelope, wrappingKey)))
}
