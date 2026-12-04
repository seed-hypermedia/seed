/** Regenerate the envelope vector by executing the RN client's real signing functions. */
import {readFileSync, writeFileSync} from 'node:fs'
import * as dagCbor from '@ipld/dag-cbor'
import {encode} from 'cborg'
import {ed25519} from '@noble/curves/ed25519.js'
import {base58btc} from 'multiformats/bases/base58'
import {sha256} from '@noble/hashes/sha2.js'

const client = readFileSync('../../packages/ui/src/agents/client.ts', 'utf8')
const blobSource = readFileSync('../../packages/client/src/blobs.ts', 'utf8')
const signAction = client.slice(
  client.indexOf('export async function signAgentActionWith'),
  client.indexOf('\nfunction omitUndefined'),
)
const omit = client.slice(
  client.indexOf('function omitUndefined'),
  client.indexOf('\nexport ', client.indexOf('function omitUndefined')),
)
const signBlob = blobSource.slice(
  blobSource.indexOf('export async function sign<T'),
  blobSource.indexOf('\n/** Encode a signed blob', blobSource.indexOf('export async function sign<T')),
)
const transpiler = new Bun.Transpiler({loader: 'ts'})
const load = (text: string, args: string[], values: unknown[], name: string) =>
  new Function(...args, `${transpiler.transformSync(text.replaceAll('export ', ''))}\nreturn ${name};`)(...values)
const cbor = {
  encode: (value: unknown) => encode(value, {...dagCbor.encodeOptions, typeEncoders: {undefined: () => null}}),
}
const sign = load(
  signBlob,
  ['cbor', 'ED25519_SIGNATURE_SIZE', 'toPrincipalSigner'],
  [cbor, 64, async (s: unknown) => s],
  'sign',
)
const signAgentActionWith = load(
  signAction + '\n' + omit,
  ['blobs', 'AGENTS_PROTOCOL_VERSION', 'Date'],
  [
    {
      sign,
      principalToString: (p: Uint8Array) => base58btc.encode(p),
      principalFromString: (s: string) => base58btc.decode(s),
      ED25519_SIGNATURE_SIZE: 64,
    },
    3,
    {now: () => 1794260000123},
  ],
  'signAgentActionWith',
)
const seed = Uint8Array.from({length: 32}, (_, i) => i)
const principal = new Uint8Array([0xed, 0x01, ...ed25519.getPublicKey(seed)])
const action = {
  _: 'MessageSession',
  sessionId: 'parity-session',
  content: [{type: 'text', text: 'Hello **Seed**', clientMessageId: 'parity-message'}],
  clientMessageId: 'parity-message',
}
const envelope = await signAgentActionWith({
  signer: {principal, sign: async (bytes: Uint8Array) => ed25519.sign(bytes, seed)},
  delegation: null,
  accountUid: base58btc.encode(principal),
  action,
})
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
writeFileSync(
  'src/agents/__tests__/envelope-vector.json',
  JSON.stringify(
    {
      provenance:
        'Executed signAgentActionWith from frontend/packages/ui/src/agents/client.ts and sign from frontend/packages/client/src/blobs.ts; fixed Date.now; direct Ed25519 signer.',
      sourceSha256: hex(sha256(new TextEncoder().encode(signAction + omit + signBlob))),
      seed: hex(seed),
      now: 1794260000123,
      accountId: base58btc.encode(principal),
      action,
      signature: hex(envelope.sig),
      bytes: hex(cbor.encode(envelope)),
    },
    null,
    2,
  ) + '\n',
)
