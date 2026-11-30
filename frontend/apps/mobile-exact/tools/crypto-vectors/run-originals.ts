// Executed ONLY in the scratch workspace assembled by generate.ts.
import {deriveKeyPairFromMnemonic} from './mobile/key-derivation'
import * as mobile from './mobile/crypto'
import {buildSeedKeyExport} from './mobile/seedkey'
import {serializeEnvelope, createRemoteSyncState} from './mobile/envelope'
import * as blobs from '@seed-hypermedia/client/blobs'
import {createHomeGenesisChange, createChangeOps, createChange} from '@seed-hypermedia/client/change'
import {createVersionRef} from '@seed-hypermedia/client/ref'
import {createComment, commentRecordIdFromBlob} from '@seed-hypermedia/client/comment'
import {unpackHmId} from '@seed-hypermedia/client/hm-types'
const hmId = (uid: string, path: string[]) => unpackHmId(`hm://${uid}/${path.join('/')}`)!
import {serializeState, setUnknownFields} from '@seed-hypermedia/client/vault'
import {encode as clientEncode} from '@seed-hypermedia/client/cbor'
import {getNotificationState, applyNotificationActions} from './shared/models/notification-service'
import {signAgentActionWith} from './agents'
import {encode, decode} from '@ipld/dag-cbor'
import * as bip39 from 'bip39'
import {gunzipSync} from 'node:zlib'
import {readFile, writeFile} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {CID} from 'multiformats/cid'
import * as Digest from 'multiformats/hashes/digest'
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const timestampMs = 1700000000000
Date.now = () => timestampMs
// Deterministic quote IDs in the ORIGINAL comment.ts only (never in the app).
Math.random = () => 0
const fill = (v: number, n = 32) => new Uint8Array(n).fill(v)
const utf8 = (s: string) => new TextEncoder().encode(s)
const cid = (bytes: Uint8Array) =>
  CID.createV1(0x71, Digest.create(0x12, createHash('sha256').update(bytes).digest())).toString()
const vector = (bytes: Uint8Array) => ({
  hex: hex(bytes),
  cid: cid(bytes),
  signatureHex: hex((decode(bytes) as any).sig),
})
const mnemonicInputs = [
  ['parrot midnight lion defense ski senior trouble slice chase spot history awkward', ''],
  ['abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', ''],
  ['abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', 'password123'],
  ['abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', 'é'],
]
const mnemonics = mnemonicInputs.map(([mnemonic, passphrase]) => {
  const kp = deriveKeyPairFromMnemonic(mnemonic!, passphrase!)
  const signer = blobs.nobleKeyPairFromSeed(kp.privateKey)
  return {
    mnemonic,
    passphrase,
    bip39SeedHex: hex(bip39.mnemonicToSeedSync(mnemonic!, passphrase!)),
    privateKeyHex: hex(kp.privateKey),
    publicKeyHex: hex(kp.publicKey),
    accountId: kp.accountId,
    signatureHex: '',
  }
})
for (const m of mnemonics)
  m.signatureHex = hex(await blobs.nobleKeyPairFromSeed(Buffer.from(m.privateKeyHex, 'hex')).sign(utf8('hello')))
const keys = []
for (const seed of [
  fill(3),
  fill(7),
  fill(9),
  fill(11),
  fill(42),
  Buffer.from('563463435d9a4595f604d677ebca9d9f2dbfd067e1ad39371681a18cf9875a63', 'hex'),
]) {
  const signer = blobs.nobleKeyPairFromSeed(seed)
  keys.push({
    privateKeyHex: hex(seed),
    publicKeyHex: hex(signer.principal.subarray(2)),
    accountId: blobs.principalToString(signer.principal),
    signatureHex: hex(await signer.sign(utf8('hello'))),
    genesis: vector((await createHomeGenesisChange(signer)).bytes),
  })
}
const signer = blobs.nobleKeyPairFromSeed(fill(42))
const accountId = blobs.principalToString(signer.principal)
const genesis = await createHomeGenesisChange(signer)
const ops = [{type: 'SetAttributes', attrs: [{key: ['name'], value: 'Alice'}]}]
const unsigned = createChangeOps({ops, genesisCid: genesis.cid, deps: [genesis.cid], depth: 1, ts: BigInt(timestampMs)})
const change = await createChange(unsigned.unsignedBytes, signer)
const refInput = {
  space: accountId,
  path: '',
  genesis: genesis.cid.toString(),
  version: change.cid.toString(),
  generation: 1,
  ts: timestampMs,
}
const ref = await createVersionRef(refInput, signer)
const comments = []
const paragraph = {block: {id: 'abc', type: 'Paragraph', text: 'hi', annotations: [], attributes: {}}, children: []}
const base = {docId: hmId(accountId, ['doc']), docVersion: change.cid.toString(), content: [paragraph]}
const commentInputs = [
  base,
  {
    ...base,
    replyCommentVersion: genesis.cid.toString(),
    rootReplyCommentVersion: change.cid.toString(),
    visibility: 'Private',
  },
  {...base, content: [paragraph, {block: {id: 'empty', type: 'Heading', text: '   '}}]},
  {...base, quoting: {blockId: 'quoted', range: {start: 1, end: 3}}},
  {
    ...base,
    content: [{block: {id: 'list', type: 'Paragraph', attributes: {childrenType: 'Ordered'}}, children: [paragraph]}],
  },
  {
    ...base,
    content: [
      {
        block: {
          id: 'marks',
          type: 'Paragraph',
          text: 'hi😀',
          annotations: [
            {type: 'Bold', starts: [0], ends: [2]},
            {type: 'Link', starts: [2], ends: [3], link: 'hm://' + accountId},
          ],
          attributes: {alignment: 'center'},
        },
      },
    ],
  },
]
for (const input of commentInputs) {
  const published = await createComment(input as any, signer)
  comments.push({
    input,
    ...vector(published.blobs[0]!.data),
    recordId: await commentRecordIdFromBlob(published.blobs[0]!.data),
  })
}
const runtimePair = deriveKeyPairFromMnemonic(mnemonics[0]!.mnemonic!)
const runtimeSigner = blobs.nobleKeyPairFromSeed(runtimePair.privateKey)
const runtimeComment = await createComment({...base, docId: hmId(runtimePair.accountId, ['doc'])}, runtimeSigner)
const states = []
const simple = {version: 2, accounts: [{name: 'main', seed: fill(3), createTime: 123, delegations: []}]}
const advanced = {
  version: 2,
  notificationServerUrl: 'https://notify.example',
  deletedAccounts: {[accountId]: 99},
  accounts: [
    {
      name: 'same',
      seed: fill(3),
      createTime: 123,
      delegations: [
        {
          clientId: 'https://device.example',
          deviceType: 'mobile',
          createTime: 456,
          capability: {cid: genesis.cid, delegate: signer.principal},
        },
      ],
    },
    {name: 'same', seed: fill(9), createTime: 456, delegations: []},
    {seed: fill(7), createTime: 0, delegations: []},
  ],
}
setUnknownFields(advanced as any, {future: {enabled: true}})
setUnknownFields(advanced.accounts[0] as any, {futureAccount: 42})
setUnknownFields(advanced.accounts[0]!.delegations[0] as any, {futureDelegation: 'yes'})
setUnknownFields(advanced.accounts[0]!.delegations[0]!.capability as any, {futureCapability: [1, 2]})
for (const state of [simple, advanced]) {
  const gzip = await serializeState(state as any)
  states.push({cborHex: hex(gunzipSync(gzip)), gzipHex: hex(gzip)})
}
const agents = []
for (const delegated of [false, true]) {
  const s = blobs.nobleKeyPairFromSeed(fill(delegated ? 11 : 7))
  const input = {
    signer: s,
    accountUid: blobs.principalToString(blobs.nobleKeyPairFromSeed(fill(7)).principal),
    action: {_: 'ListAgents', omitted: undefined},
    delegation: delegated ? {capabilityCid: genesis.cid.toString(), capabilityBlob: genesis.bytes} : null,
  }
  agents.push({
    seedHex: hex(fill(delegated ? 11 : 7)),
    accountId: input.accountUid,
    delegation: delegated ? {capabilityCid: genesis.cid.toString(), capabilityBlobHex: hex(genesis.bytes)} : null,
    ...vector(clientEncode(await signAgentActionWith(input))),
  })
}
const notify = []
// Intercept original client's fetch: no network traffic or server writes occur.
globalThis.fetch = (async (_url, init) => {
  notify.push(vector(init!.body as Uint8Array))
  return new Response('{}', {status: 200})
}) as any
await getNotificationState('https://unused.example', {publicKey: signer.principal, sign: signer.sign.bind(signer)})
await applyNotificationActions(
  'https://unused.example',
  {publicKey: signer.principal, sign: signer.sign.bind(signer), accountUid: accountId},
  {actions: [{type: 'mark-all-read', markAllReadAtMs: timestampMs}], beforeMs: timestampMs, siteUid: accountId},
)
const localEnvelope = {
  encryptedData: new Uint8Array([1, 2, 3, 4]),
  wrappedDEK: new Uint8Array([9, 8, 7]),
  credentials: [],
  remote: null,
}
const remoteEnvelope = {
  ...localEnvelope,
  credentials: [{kind: 'secret', credentialId: 'cred-1', wrappedDEK: 'AbC_d-9'}],
  remote: createRemoteSyncState({
    vaultUrl: 'https://hyper.media/vault',
    userId: 'user-1',
    credentialId: 'cred-1',
    localVersion: 3,
    remoteVersion: 7,
    syncedLocalVersion: 3,
    lastSyncTime: 1755800000,
  }),
}
const result = {
  provenance: JSON.parse(await readFile('provenance.json', 'utf8')),
  timestampMs,
  mnemonicFromZeroEntropy: bip39.entropyToMnemonic(fill(0, 16)),
  mnemonics,
  keys,
  change: {...vector(change.bytes), unsignedHex: hex(unsigned.unsignedBytes)},
  ref: vector(ref.blobs[0]!.data),
  comments,
  runtime: {
    accountId: runtimePair.accountId,
    signatureHex: mnemonics[0]!.signatureHex,
    commentCid: cid(runtimeComment.blobs[0]!.data),
  },
  seedkey: buildSeedKeyExport({seed: fill(3), createTime: timestampMs}),
  vault: {
    states,
    encryptionHex: hex(await mobile.encrypt(utf8('Hello, World!'), fill(42), fill(1, 24))),
    dekEncryptionHex: hex(await mobile.encrypt(utf8('vault state bytes'), fill(42, 64), fill(1, 24))),
    hkdf: mobile.b64url.encode(mobile.deriveSecretCredentialAuthKey(fill(1))),
    sha256Abc: mobile.b64url.encode(mobile.sha256(utf8('abc'))),
    connectId: mobile.b64url.encode(mobile.sha256(fill(2))),
    base64: mobile.b64std.encode(new Uint8Array([251, 239, 190, 1])),
    base64url: mobile.b64url.encode(new Uint8Array([251, 239, 190, 1])),
    localEnvelope: serializeEnvelope(localEnvelope),
    remoteEnvelope: serializeEnvelope(remoteEnvelope),
  },
  clientUndefinedHex: hex(clientEncode({missing: undefined})),
  agents,
  notify,
}
await writeFile('vectors.json', JSON.stringify(result, null, 2) + '\n')
