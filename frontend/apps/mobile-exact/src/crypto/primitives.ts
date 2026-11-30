import {ed25519} from '@noble/curves/ed25519.js'
import {sha256, sha512} from '@noble/hashes/sha2.js'
import {hmac} from '@noble/hashes/hmac.js'
import {hkdf} from '@noble/hashes/hkdf.js'
import {xchacha20poly1305} from '@noble/ciphers/chacha.js'
import {entropyToMnemonic, mnemonicToSeedSync, validateMnemonic as validMnemonic} from '@scure/bip39'
import {wordlist} from '@scure/bip39/wordlists/english.js'
import {base58btc} from 'multiformats/bases/base58'
import {base64pad, base64url} from 'multiformats/bases/base64'

/** Raw Ed25519 seed/public key and multibase account identity. */
export type KeyPair = {privateKey: Uint8Array; publicKey: Uint8Array; accountId: string}

/** 12 English BIP39 words from exactly 128 bits of caller-provided entropy. */
export function generateMnemonic(entropy: Uint8Array): string {
  if (entropy.length !== 16) throw new Error('Expected 16 bytes of mnemonic entropy')
  return entropyToMnemonic(entropy, wordlist)
}

/** Validate the English BIP39 word list and checksum. */
export function validateMnemonic(mnemonic: string): boolean {
  return validMnemonic(mnemonic, wordlist)
}

/** BIP39 → hardened SLIP-10 m/44'/104109'/0' → Ed25519, matching RN and Go. */
export function keyPairFromMnemonic(mnemonic: string, passphrase = ''): KeyPair {
  return keyPairFromBip39Seed(mnemonicToSeedSync(mnemonic, passphrase))
}

function keyPairFromBip39Seed(seed: Uint8Array): KeyPair {
  let derived = hmac(sha512, new TextEncoder().encode('ed25519 seed'), seed)
  for (const index of [44, 104109, 0]) {
    const data = new Uint8Array(37)
    data.set(derived.subarray(0, 32), 1)
    new DataView(data.buffer).setUint32(33, index + 0x80000000, false)
    derived = hmac(sha512, derived.subarray(32), data)
  }
  return keyPairFromPrivateKey(derived.slice(0, 32))
}

/**
 * Same identity as keyPairFromMnemonic, yielding every 64 PBKDF2 rounds for Exact's
 * 100 ms Hermes turn budget. Sources importing recovery phrases should await this.
 * The PBKDF2 parameters are fixed by BIP39: SHA-512, 2048 rounds, one 64-byte block.
 */
export async function keyPairFromMnemonicAsync(mnemonic: string, passphrase = ''): Promise<KeyPair> {
  const encoder = new TextEncoder()
  const password = encoder.encode(mnemonic.normalize('NFKD'))
  const salt = encoder.encode(('mnemonic' + passphrase).normalize('NFKD'))
  const firstInput = new Uint8Array(salt.length + 4)
  firstInput.set(salt)
  firstInput[firstInput.length - 1] = 1 // PBKDF2 block index, big endian.
  const template = hmac.create(sha512, password)
  let u = template.clone().update(firstInput).digest()
  const seed = u.slice()
  try {
    for (let round = 1; round < 2048; round++) {
      const next = template.clone().update(u).digest()
      u.fill(0)
      u = next
      for (let i = 0; i < seed.length; i++) seed[i] = seed[i]! ^ u[i]!
      if (round % 64 === 0) await yieldCryptoTurn()
    }
    await yieldCryptoTurn()
    return keyPairFromBip39Seed(seed)
  } finally {
    template.destroy()
    password.fill(0)
    u.fill(0)
    seed.fill(0)
  }
}

/** Cooperatively start a fresh Exact CPU turn; Bun callers simply continue. */
export async function yieldCryptoTurn(): Promise<void> {
  await (globalThis as typeof globalThis & {scheduler?: {yield(): Promise<void>}}).scheduler?.yield()
}

/** Construct an account from a 32-byte private seed, copying the caller's bytes. */
export function keyPairFromPrivateKey(privateKey: Uint8Array): KeyPair {
  const publicKey = ed25519.getPublicKey(privateKey)
  return {privateKey: privateKey.slice(), publicKey, accountId: accountIdFromPublicKey(publicKey)}
}

/** RFC 8032 Ed25519 signature over the supplied bytes (no prehash). */
export function sign(privateKey: Uint8Array, message: Uint8Array): Uint8Array {
  return ed25519.sign(message, privateKey)
}

/** Verify a signature using a raw 32-byte public key; malformed inputs return false. */
export function verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    return ed25519.verify(signature, message, publicKey)
  } catch {
    return false
  }
}

/** Pack the ed25519-pub multicodec prefix and raw public key. */
export function principalFromEd25519(publicKey: Uint8Array): Uint8Array {
  if (publicKey.length !== 32) throw new Error('Invalid Ed25519 public key length')
  return new Uint8Array([0xed, 0x01, ...publicKey])
}

/** Encode principal bytes as the account's multibase string. */
export const principalToString = (principal: Uint8Array): string => base58btc.encode(principal)

/** Decode and validate an Ed25519 account principal. */
export function principalFromString(accountId: string): Uint8Array {
  const bytes = base58btc.decode(accountId)
  if (bytes.length !== 34 || bytes[0] !== 0xed || bytes[1] !== 1) throw new Error('Invalid principal')
  return bytes
}

/** Account ID from a raw 32-byte Ed25519 public key. */
export const accountIdFromPublicKey = (publicKey: Uint8Array): string =>
  principalToString(principalFromEd25519(publicKey))

/** Cryptographically secure bytes; the caller supplies time separately. */
export const randomBytes = (length: number): Uint8Array => crypto.getRandomValues(new Uint8Array(length))
/** SHA-256 for content addressing and vault connect tokens. */
export {sha256}

function decodeBase64(value: string, url: boolean): Uint8Array {
  const text = value.trim()
  const pattern = url ? /^[A-Za-z0-9_-]*={0,2}$/ : /^[A-Za-z0-9+/]*={0,2}$/
  if (
    !pattern.test(text) ||
    text.replace(/=+$/, '').length % 4 === 1 ||
    (text.includes('=') && text.length % 4 !== 0)
  ) {
    throw new Error('Invalid base64')
  }
  return (url ? base64url : base64pad).baseDecode(text)
}

/** Go RawURLEncoding: URL-safe base64 without padding. */
export const b64url = {
  encode: (data: Uint8Array): string => base64url.baseEncode(data),
  decode: (data: string): Uint8Array => decodeBase64(data, true),
}
/** Go JSON []byte encoding: standard base64 with padding. */
export const b64std = {
  encode: (data: Uint8Array): string => base64pad.baseEncode(data),
  decode: (data: string): Uint8Array => decodeBase64(data, false),
}
/** URL-safe base64 encoder. */
export const base64urlEncode = b64url.encode
/** URL-safe base64 decoder. */
export const base64urlDecode = b64url.decode
/** The vault's HKDF domain separator. */
export const SECRET_AUTH_KEY_INFO = 'seed-hypermedia-vault-secret-authentication'
/** Remote secrets and local wrapping keys contain 32 bytes. */
export const VAULT_SECRET_SIZE = 32
/** The vault data encryption key contains 64 bytes (AEAD uses the first 32). */
export const DEK_SIZE = 64

/** Derive the remote vault credential's authentication key with HKDF-SHA256. */
export function deriveSecretCredentialAuthKey(secret: Uint8Array): Uint8Array {
  if (secret.length !== VAULT_SECRET_SIZE) throw new Error(`Invalid vault secret length: got ${secret.length} bytes`)
  return hkdf(sha256, secret, undefined, new TextEncoder().encode(SECRET_AUTH_KEY_INFO), 32)
}

/** Construct the remote vault's Authorization header at the HTTP boundary. */
export const vaultAuthorization = (credentialId: string, secret: Uint8Array): string =>
  `Bearer ${credentialId.trim()}:${b64url.encode(deriveSecretCredentialAuthKey(secret))}`

/** Encrypt with XChaCha20-Poly1305; output is nonce(24) || ciphertext || tag(16). */
export async function encrypt(plaintext: Uint8Array, key: Uint8Array, nonce = randomBytes(24)): Promise<Uint8Array> {
  const encrypted = xchacha20poly1305(key.subarray(0, 32), nonce).encrypt(plaintext)
  const result = new Uint8Array(nonce.length + encrypted.length)
  result.set(nonce)
  result.set(encrypted, nonce.length)
  return result
}

/** Authenticate and decrypt a nonce-prefixed vault payload. */
export async function decrypt(data: Uint8Array, key: Uint8Array): Promise<Uint8Array> {
  return xchacha20poly1305(key.subarray(0, 32), data.subarray(0, 24)).decrypt(data.subarray(24))
}

/** RFC 4122 v4 UUID from secure randomness, or explicit entropy for reproducible vectors. */
export function randomUUID(entropy = randomBytes(16)): string {
  if (entropy.length !== 16) throw new Error('UUID entropy must contain 16 bytes')
  const bytes = entropy.slice()
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * Whole milliseconds for a signed wire timestamp. Exact clocks (`epochAtZero + performanceNow()`)
 * are fractional, while RN signs Date.now() integers and BigInt() throws on fractions.
 */
export function wireTimestamp(ms: number): number {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) throw new Error(`Invalid timestamp: ${ms}`)
  return Math.floor(ms)
}
