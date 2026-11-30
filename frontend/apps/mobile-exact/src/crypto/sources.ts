import type {Sources} from '../../app.contract.d.ts'
import {
  keyPairFromMnemonicAsync,
  yieldCryptoTurn,
  sign,
  signerFromKeyPair,
  createComment,
  cidFromBytes,
  serializeState,
  deserializeState,
  encrypt,
  decrypt,
  randomBytes,
  deriveSecretCredentialAuthKey,
  b64url,
} from './index'

/** Fixed public test key, used only for runtime parity checks; never used for network writes. */
export async function cryptoSelfTest() {
  if (randomBytes(32).length !== 32) throw new Error('Secure randomness unavailable')
  if (
    b64url.encode(deriveSecretCredentialAuthKey(new Uint8Array(32).fill(1))) !==
    'rjdmCYEBRMgAP50au0Gn_CCP3D0U7JpNLqmMkEgMPSA'
  )
    throw new Error('HKDF runtime parity failed')
  await yieldCryptoTurn()
  const pair = await keyPairFromMnemonicAsync(
    'parrot midnight lion defense ski senior trouble slice chase spot history awkward',
  )
  await yieldCryptoTurn()
  const signer = signerFromKeyPair(pair)
  const comment = await createComment(
    {
      docId: {uid: pair.accountId, path: ['doc']},
      docVersion: 'bafyreigdr56o6vhyt6wveb4bdnadzbfcs7hjymr4gsgbk6dpodkn7xk5ku',
      content: [{block: {id: 'abc', type: 'Paragraph', text: 'hi'}}],
      timestampMs: 1700000000000,
    },
    signer,
  )
  await yieldCryptoTurn()
  // Exercise AEAD and gzip in Hermes too, without expanding the public debug shape.
  const key = new Uint8Array(64).fill(42)
  const state = {
    version: 2 as const,
    accounts: [{name: 'main', seed: pair.privateKey, createTime: 123, delegations: []}],
  }
  const serialized = await serializeState(state)
  await yieldCryptoTurn()
  const sealed = await encrypt(serialized, key, new Uint8Array(24).fill(1))
  await yieldCryptoTurn()
  const opened = await deserializeState(await decrypt(sealed, key))
  await yieldCryptoTurn()
  if (opened.accounts[0]?.name !== 'main') throw new Error('Vault runtime parity failed')
  const signature = sign(pair.privateKey, new TextEncoder().encode('hello'))
  await yieldCryptoTurn()
  return {
    accountId: pair.accountId,
    signatureHex: Array.from(signature)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(''),
    commentCid: cidFromBytes(comment.blobs[0]!.data).toString(),
  }
}

/** Hidden runtime parity resource. */
export const sources: Partial<Sources> = {cryptoSelfTest: () => cryptoSelfTest()}
