import {CID} from 'multiformats/cid'
import {createHomeGenesisChange, createChangeOps, createChange} from './change'
import {createVersionRef} from './ref'
import type {AnySigner} from './signer'

/** Build metadata blobs for a home document. Upload icons separately and pass ipfs://CID. */
export async function createProfilePublishBlobs(
  input: {
    account: string
    metadata: Record<string, string | number | boolean | null>
    timestampMs: number
    previous?: {genesis: string; version: string; depth: number; generation: number}
    capability?: string
  },
  signer: AnySigner,
) {
  const genesis = input.previous ? null : await createHomeGenesisChange(signer)
  const genesisCid = genesis?.cid ?? CID.parse(input.previous!.genesis)
  const {unsignedBytes} = createChangeOps({
    ops: Object.entries(input.metadata).map(([key, value]) => ({type: 'SetAttributes', attrs: [{key: [key], value}]})),
    genesisCid,
    deps: input.previous ? input.previous.version.split('.').map((v) => CID.parse(v)) : [genesisCid],
    depth: input.previous ? input.previous.depth + 1 : 1,
    timestampMs: input.timestampMs,
  })
  const change = await createChange(unsignedBytes, signer)
  const generation = input.previous?.generation ?? 1
  const ref = await createVersionRef(
    {
      space: input.account,
      path: '',
      genesis: genesisCid.toString(),
      version: change.cid.toString(),
      generation,
      timestampMs: input.timestampMs,
      capability: input.capability,
    },
    signer,
  )
  return {
    changeCid: change.cid,
    genesis: genesisCid,
    generation,
    blobs: [
      ...(genesis ? [{data: genesis.bytes, cid: genesis.cid.toString()}] : []),
      {data: change.bytes, cid: change.cid.toString()},
      ...ref.blobs,
    ],
  }
}
