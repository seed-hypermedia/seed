import {describe, expect, test} from 'bun:test'
import {mnemonicToSeedSync} from '@scure/bip39'
import {CID} from 'multiformats/cid'
import * as originalDag from '@ipld/dag-cbor'
import {gzipSync, gunzipSync} from 'fflate'
import vectors from './fixtures/rn-client.json'
import * as crypto from '../index'
import {encode, decode, strictEncode} from '../vendor/codecs.js'
import {cryptoSelfTest} from '../sources'

const bytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g) ?? [], (x) => parseInt(x, 16))
const hex = (data: Uint8Array): string => Array.from(data, (b) => b.toString(16).padStart(2, '0')).join('')
const fill = (n: number, length = 32) => new Uint8Array(length).fill(n)
const utf8 = (text: string) => new TextEncoder().encode(text)
const signer = crypto.signerFromKeyPair(fill(42))
const accountId = crypto.accountIdFromSeed(fill(42))
const timestampMs = vectors.timestampMs
const genesisVector = vectors.keys.find((k) => k.privateKeyHex === hex(fill(42)))!.genesis
function expectBlob(data: Uint8Array, vector: {hex: string; cid: string; signatureHex: string}) {
  expect(hex(data)).toBe(vector.hex)
  expect(crypto.cidFromBytes(data).toString()).toBe(vector.cid)
  expect(hex((decode(data) as {sig: Uint8Array}).sig)).toBe(vector.signatureHex)
  expect(crypto.verifyBlob(data)).toBe(true)
}

describe('RN BIP39 / SLIP-10 / Go account parity', () => {
  test('zero entropy produces the RN English phrase and validates its checksum', () => {
    expect(crypto.generateMnemonic(fill(0, 16))).toBe(vectors.mnemonicFromZeroEntropy)
    expect(crypto.validateMnemonic(vectors.mnemonicFromZeroEntropy)).toBe(true)
    expect(crypto.validateMnemonic('abandon '.repeat(12).trim())).toBe(false)
    expect(crypto.validateMnemonic('invalid phrase')).toBe(false)
    expect(() => crypto.generateMnemonic(fill(0, 15))).toThrow()
  })
  for (const [i, v] of vectors.mnemonics.entries())
    test(`RN mnemonic ${i}, passphrase ${JSON.stringify(v.passphrase)}`, () => {
      expect(hex(mnemonicToSeedSync(v.mnemonic, v.passphrase))).toBe(v.bip39SeedHex)
      const pair = crypto.keyPairFromMnemonic(v.mnemonic, v.passphrase)
      expect(pair.accountId).toBe(v.accountId)
      expect(hex(pair.privateKey)).toBe(v.privateKeyHex)
      expect(hex(pair.publicKey)).toBe(v.publicKeyHex)
      const sig = crypto.sign(pair.privateKey, utf8('hello'))
      expect(hex(sig)).toBe(v.signatureHex)
      expect(crypto.verify(pair.publicKey, utf8('hello'), sig)).toBe(true)
      expect(crypto.verify(pair.publicKey, utf8('tampered'), sig)).toBe(false)
      expect(crypto.verify(pair.publicKey, utf8('hello'), new Uint8Array(1))).toBe(false)
    })
  test('literal Go parity account is unchanged', () => {
    expect(vectors.mnemonics[0]!.accountId).toBe('z6Mkm3c7LJn7vJ7XZQZHKNufnG6v9mCsVwLoG6v8ngY7aXq8')
  })
  for (const [i, v] of vectors.keys.entries())
    test(`client seed/principal/signature and genesis ${i}`, async () => {
      const pair = crypto.keyPairFromPrivateKey(bytes(v.privateKeyHex))
      expect(pair.accountId).toBe(v.accountId)
      expect(hex(pair.publicKey)).toBe(v.publicKeyHex)
      expect(hex(crypto.sign(pair.privateKey, utf8('hello')))).toBe(v.signatureHex)
      expectBlob((await crypto.createHomeGenesisChange(crypto.signerFromKeyPair(pair))).bytes, v.genesis)
      expect(crypto.principalFromString(v.accountId)).toEqual(crypto.principalFromEd25519(pair.publicKey))
    })
  test('rejects malformed seeds, public keys and principals', () => {
    expect(() => crypto.keyPairFromPrivateKey(fill(0, 31))).toThrow()
    expect(() => crypto.accountIdFromPublicKey(fill(0, 31))).toThrow()
    expect(() => crypto.principalFromString('z1111')).toThrow()
  })
})

describe('signed CBOR and CID vectors from the real client', () => {
  test('Change unsigned null fields, signed bytes, CID and signature', async () => {
    const genesisCid = CID.parse(genesisVector.cid)
    const unsigned = crypto.createChangeOps({
      ops: [{type: 'SetAttributes', attrs: [{key: ['name'], value: 'Alice'}]}],
      genesisCid,
      deps: [genesisCid],
      depth: 1,
      timestampMs,
    })
    expect(hex(unsigned.unsignedBytes)).toBe(vectors.change.unsignedHex)
    expectBlob((await crypto.createChange(unsigned.unsignedBytes, signer)).bytes, vectors.change)
  })
  test('home Ref omits space/path and preserves generation 1', async () => {
    const result = await crypto.createVersionRef(
      {space: accountId, path: '', genesis: genesisVector.cid, version: vectors.change.cid, generation: 1, timestampMs},
      signer,
    )
    expectBlob(result.blobs[0]!.data, vectors.ref)
    expect(result.blobs[0]!.cid).toBeUndefined()
  })
  test('fresh profile produces all three client publish blobs', async () => {
    const result = await crypto.createProfilePublishBlobs(
      {account: accountId, metadata: {name: 'Alice'}, timestampMs},
      signer,
    )
    expect(result.generation).toBe(1)
    expectBlob(result.blobs[0]!.data, genesisVector)
    expectBlob(result.blobs[1]!.data, vectors.change)
    expectBlob(result.blobs[2]!.data, vectors.ref)
  })
  test('existing profile keeps genesis/generation and increments depth', async () => {
    const result = await crypto.createProfilePublishBlobs(
      {
        account: accountId,
        metadata: {name: 'Bob'},
        timestampMs: timestampMs + 1,
        previous: {genesis: genesisVector.cid, version: vectors.change.cid, depth: 1, generation: 7},
      },
      signer,
    )
    expect(result.blobs).toHaveLength(2)
    expect(result.generation).toBe(7)
    const change = decode<any>(result.blobs[0]!.data)
    expect(change.depth).toBe(2)
    expect(change.genesis.toString()).toBe(genesisVector.cid)
    expect(change.deps[0].toString()).toBe(vectors.change.cid)
    expect(crypto.verifyBlob(result.blobs[0]!.data)).toBe(true)
  })
  for (const [i, v] of vectors.comments.entries())
    test(`comment ${i}: exact body, signature, CID and timestamp record ID`, async () => {
      const result = await crypto.createComment(
        {...structuredClone(v.input), timestampMs, quoteBlockId: 'AAAAAAAA'} as crypto.CreateCommentInput,
        signer,
      )
      expectBlob(result.blobs[0]!.data, v)
      expect(result.blobs[0]!.cid).toBeUndefined()
      expect(await crypto.commentRecordIdFromBlob(result.blobs[0]!.data)).toBe(v.recordId)
    })
  test('rejects overlapping exclusive annotations and unsupported blocks', async () => {
    const input = {
      docId: {uid: accountId},
      docVersion: vectors.change.cid,
      timestampMs,
      content: [
        {
          block: {
            id: 'x',
            type: 'Paragraph',
            text: 'hi',
            annotations: [
              {type: 'TextColor', starts: [0], ends: [2], attributes: {value: 'red'}},
              {type: 'TextColor', starts: [1], ends: [2], attributes: {value: 'blue'}},
            ],
          },
        },
      ],
    }
    await expect(crypto.createComment(input, signer)).rejects.toThrow('overlapping ranges')
    await expect(
      crypto.createComment({...input, content: [{block: {id: 'x', type: 'Unsupported'}}]}, signer),
    ).rejects.toThrow('Unsupported block')
  })
  test('attaches binary blobs and verifies tampering fails', async () => {
    const result = await crypto.createComment(
      {
        ...vectors.comments[0]!.input,
        timestampMs,
        blobs: [{cid: 'raw-cid', data: new Uint8Array([1, 2])}],
      } as crypto.CreateCommentInput,
      signer,
    )
    expect(result.blobs[1]).toEqual({cid: 'raw-cid', data: new Uint8Array([1, 2])})
    const tampered = result.blobs[0]!.data.slice()
    tampered[tampered.length - 1]! ^= 1
    expect(crypto.verifyBlob(tampered)).toBe(false)
  })
})

describe('distinct agents and notify signing conventions', () => {
  for (const [i, v] of vectors.agents.entries())
    test(`original agents v3 envelope ${i}`, async () => {
      const result = await crypto.createAgentEnvelope({
        signer: crypto.signerFromKeyPair(bytes(v.seedHex)),
        accountUid: v.accountId,
        action: {_: 'ListAgents', omitted: undefined},
        timestampMs,
        delegation: v.delegation
          ? {capabilityCid: v.delegation.capabilityCid, capabilityBlob: bytes(v.delegation.capabilityBlobHex)}
          : null,
      })
      expectBlob(result.bytes, v)
    })
  test('delegated agents request requires proof', async () => {
    await expect(
      crypto.createAgentEnvelope({
        signer,
        accountUid: vectors.agents[0]!.accountId,
        action: {_: 'ListAgents'},
        timestampMs,
      }),
    ).rejects.toThrow('no delegation')
  })
  test('notify state and actions match original fetch bodies', async () => {
    const first = await crypto.createNotifyEnvelope({action: 'get-notification-state', limit: 400}, signer, timestampMs)
    const second = await crypto.createNotifyEnvelope(
      {
        action: 'apply-notification-actions',
        actions: [{type: 'mark-all-read', markAllReadAtMs: timestampMs}],
        beforeMs: timestampMs,
        siteUid: accountId,
        limit: 400,
      },
      signer,
      timestampMs,
      accountId,
    )
    for (const [i, result] of [first, second].entries()) {
      expect(hex(result.bytes)).toBe(vectors.notify[i]!.hex)
      expect(crypto.cidFromBytes(result.bytes).toString()).toBe(vectors.notify[i]!.cid)
      expect(hex(result.signature)).toBe(vectors.notify[i]!.signatureHex)
      expect(crypto.verify(fillPublicKey(), result.unsignedBytes, result.signature)).toBe(true)
      expect(crypto.verifyBlob(result.bytes)).toBe(false)
      expect(decode<any>(result.unsignedBytes).sig).toBeUndefined()
    }
  })
})
function fillPublicKey() {
  return crypto.keyPairFromPrivateKey(fill(42)).publicKey
}

describe('seedkey desktop JSON', () => {
  test('export byte-for-byte matches RN; import derives and validates principal', () => {
    expect(crypto.buildSeedKeyExport({seed: fill(3), createTime: timestampMs})).toBe(vectors.seedkey)
    expect(crypto.parseSeedKeyImport(vectors.seedkey)).toEqual({
      seed: fill(3),
      publicKey: crypto.accountIdFromSeed(fill(3)),
    })
    expect(crypto.parseSeedKeyImport(JSON.stringify({keyB64: crypto.b64url.encode(fill(3))})).seed).toEqual(fill(3))
  })
  test('rejects malformed, encrypted, wrong-size and mismatched files', () => {
    for (const [input, error] of [
      ['not json', 'not valid JSON'],
      ['[]', 'expected a JSON object'],
      ['{}', 'missing keyB64'],
      ['{"keyB64":"!!"}', 'not valid base64url'],
      [JSON.stringify({keyB64: crypto.b64url.encode(fill(0, 16))}), 'expected a 32-byte key'],
      [JSON.stringify({...JSON.parse(vectors.seedkey), publicKey: accountId}), 'publicKey does not match'],
      [JSON.stringify({...JSON.parse(vectors.seedkey), encryption: {kdf: 'argon2id'}}), 'not supported yet'],
    ]) {
      expect(() => crypto.parseSeedKeyImport(input!)).toThrow(error!)
    }
    expect(() => crypto.buildSeedKeyExport({seed: fill(0, 31), createTime: timestampMs})).toThrow('Invalid seed length')
  })
})

describe('vault crypto and Go envelope/state parity', () => {
  test('base64 alphabets, SHA-256, HKDF and connect ID literals', () => {
    const input = new Uint8Array([251, 239, 190, 1])
    expect(crypto.b64std.encode(input)).toBe(vectors.vault.base64)
    expect(crypto.b64url.encode(input)).toBe(vectors.vault.base64url)
    expect(crypto.b64std.decode('  ' + vectors.vault.base64 + ' ')).toEqual(input)
    expect(crypto.b64url.decode(vectors.vault.base64url)).toEqual(input)
    expect(crypto.b64url.encode(crypto.sha256(utf8('abc')))).toBe(vectors.vault.sha256Abc)
    expect(crypto.b64url.encode(crypto.deriveSecretCredentialAuthKey(fill(1)))).toBe(vectors.vault.hkdf)
    expect(crypto.b64url.encode(crypto.sha256(fill(2)))).toBe(vectors.vault.connectId)
    expect(crypto.vaultAuthorization(' cred-1 ', fill(1))).toBe('Bearer cred-1:' + vectors.vault.hkdf)
    expect(() => crypto.deriveSecretCredentialAuthKey(fill(0, 16))).toThrow('Invalid vault secret length')
  })
  test('HKDF independently matches WebCrypto', async () => {
    const key = await globalThis.crypto.subtle.importKey('raw', fill(1), 'HKDF', false, ['deriveBits'])
    const expected = await globalThis.crypto.subtle.deriveBits(
      {name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: utf8(crypto.SECRET_AUTH_KEY_INFO)},
      key,
      256,
    )
    expect(crypto.deriveSecretCredentialAuthKey(fill(1))).toEqual(new Uint8Array(expected))
  })
  test('AEAD ciphertext is exact; 64-byte DEKs use the first 32 bytes', async () => {
    expect(hex(await crypto.encrypt(utf8('Hello, World!'), fill(42), fill(1, 24)))).toBe(vectors.vault.encryptionHex)
    const sealed = await crypto.encrypt(utf8('vault state bytes'), fill(42, 64), fill(1, 24))
    expect(hex(sealed)).toBe(vectors.vault.dekEncryptionHex)
    expect(sealed).toHaveLength(57)
    expect(await crypto.decrypt(sealed, fill(42))).toEqual(utf8('vault state bytes'))
    await expect(crypto.decrypt(sealed, fill(41))).rejects.toThrow()
    const modified = sealed.slice()
    modified[30]! ^= 1
    await expect(crypto.decrypt(modified, fill(42))).rejects.toThrow()
  })
  test('local and remote envelope JSON are exact and preserve Unix seconds', () => {
    for (const json of [vectors.vault.localEnvelope, vectors.vault.remoteEnvelope])
      expect(crypto.serializeEnvelope(crypto.parseEnvelope(json))).toBe(json)
    expect(crypto.parseEnvelope(vectors.vault.remoteEnvelope).remote!.lastSyncTime).toBe(1755800000)
    const e = crypto.parseEnvelope(vectors.vault.localEnvelope)
    e.remote = crypto.createRemoteSyncState({vaultUrl: 'https://v.example', userId: 'u', credentialId: 'c'})
    expect(Object.keys(JSON.parse(crypto.serializeEnvelope(e)).remote)).toEqual(['vaultUrl', 'userId', 'credentialId'])
  })
  test('Go fixture and invalid envelope cases', () => {
    const fixture =
      '{"encryptedData":"AQIDBA==","wrappedDEK":"CQgH","credentials":[{"kind":"secret","credentialId":"nanoid123","wrappedDEK":"X29fLQ"}],"remote":{"vaultUrl":"http://localhost:3000/vault","userId":"u-1","credentialId":"nanoid123","localVersion":2,"remoteVersion":5,"syncedLocalVersion":2,"lastSyncTime":1723600000}}'
    expect(crypto.parseEnvelope(fixture).remote!.lastSyncTime).toBe(1723600000)
    expect(crypto.parseEnvelope(fixture).remote!.lastSyncError).toBe('')
    for (const [input, error] of [
      ['not json', 'not valid JSON'],
      ['[]', 'expected a JSON object'],
      ['{}', 'encrypted data must not be empty'],
      ['{"encryptedData":"AQ=="}', 'wrapped DEK must not be empty'],
      ['{"encryptedData":42,"wrappedDEK":"AQ=="}', 'must be a base64 string'],
      ['{"encryptedData":"?","wrappedDEK":"AQ=="}', 'not valid base64'],
      ['{"encryptedData":"AQ==","wrappedDEK":"AQ==","remote":{"userId":"u"}}', 'Remote vault URL'],
      ['{"encryptedData":"AQ==","wrappedDEK":"AQ==","remote":{"vaultUrl":"https://x"}}', 'Remote vault user ID'],
    ])
      expect(() => crypto.parseEnvelope(input!)).toThrow(error!)
  })
  for (const [i, v] of vectors.vault.states.entries())
    test(`original gzipped CBOR state ${i} preserves all fields and identities`, async () => {
      const state = await crypto.deserializeState(bytes(v.gzipHex))
      const encoded = await crypto.serializeState(state)
      expect(hex(gunzipSync(encoded))).toBe(v.cborHex)
      expect(await crypto.deserializeState(encoded)).toEqual(state)
      if (i === 1) {
        expect(state.accounts).toHaveLength(3)
        expect(state.accounts[0]!.name).toBe(state.accounts[1]!.name)
        expect(crypto.getUnknownFields(state)).toEqual({future: {enabled: true}})
        expect(crypto.getUnknownFields(state.accounts[0]!)).toEqual({futureAccount: 42})
        expect(crypto.getUnknownFields(state.accounts[0]!.delegations[0]!)).toEqual({futureDelegation: 'yes'})
        expect(crypto.getUnknownFields(state.accounts[0]!.delegations[0]!.capability)).toEqual({
          futureCapability: [1, 2],
        })
      }
    })
  test('state schema mismatch rejects and empty names derive principal', async () => {
    await expect(crypto.deserializeState(gzipSync(encode({version: 1, accounts: []})))).rejects.toThrow(
      'Vault schema version mismatch',
    )
    const state: crypto.State = {version: 2, accounts: [{name: ' ', seed: fill(3), createTime: 0, delegations: []}]}
    const decoded = await crypto.deserializeState(await crypto.serializeState(state))
    expect(decoded.accounts[0]!.name).toBe(crypto.accountIdFromSeed(fill(3)))
  })
  test('full DEK/KEK seal and open; rewrapping preserves state', async () => {
    const state = await crypto.deserializeState(bytes(vectors.vault.states[1]!.gzipHex))
    const {envelope, dek} = await crypto.sealVaultState(state, fill(1), {
      dek: fill(42, 64),
      dataNonce: fill(2, 24),
      wrappingNonce: fill(3, 24),
    })
    expect(await crypto.unwrapDEK(envelope, fill(1))).toEqual(dek)
    expect(await crypto.openVaultState(envelope, fill(1))).toEqual(state)
    await expect(crypto.openVaultState(envelope, fill(9))).rejects.toThrow()
    envelope.wrappedDEK = await crypto.encrypt(dek, fill(4), fill(5, 24))
    expect(await crypto.openVaultState(envelope, fill(4))).toEqual(state)
  })
})

test('browser-only codec keeps strict DAG-CBOR semantics and client null encoding', () => {
  for (const value of [
    {z: 1, a: 2, longer: '😀', data: new Uint8Array([0, 255])},
    {cid: CID.parse(genesisVector.cid), float: 1.25, negative: -4, big: 9007199254740992n},
    [true, false, null, 'é'],
  ]) {
    expect(strictEncode(value)).toEqual(originalDag.encode(value))
  }
  expect(hex(encode({missing: undefined}))).toBe(vectors.clientUndefinedHex)
  expect(decode(encode({missing: undefined}))).toEqual({missing: null})
  expect(() => strictEncode({missing: undefined})).toThrow()
  expect(() => strictEncode({number: Infinity})).toThrow()
  expect(() => decode(bytes('a2616101616102'))).toThrow()
})

test('Exact debug source matches independently generated RN vectors', async () => {
  expect(await cryptoSelfTest()).toEqual(vectors.runtime)
})

test('RFC 4122 UUID vectors and secure random generation', () => {
  expect(crypto.randomUUID(fill(0, 16))).toBe('00000000-0000-4000-8000-000000000000')
  expect(crypto.randomUUID(fill(255, 16))).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff')
  expect(crypto.randomUUID(fill(1, 16))).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  )
  expect(new Set(Array.from({length: 500}, () => crypto.randomUUID())).size).toBe(500)
  expect(crypto.randomBytes(32)).toHaveLength(32)
  expect(crypto.randomBytes(32)).not.toEqual(crypto.randomBytes(32))
})

for (const [i, v] of vectors.mnemonics.entries())
  test(`cooperative mnemonic derivation ${i} matches RN`, async () => {
    const pair = await crypto.keyPairFromMnemonicAsync(v.mnemonic, v.passphrase)
    expect(hex(pair.privateKey)).toBe(v.privateKeyHex)
    expect(hex(pair.publicKey)).toBe(v.publicKeyHex)
    expect(pair.accountId).toBe(v.accountId)
  })
