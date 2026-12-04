import * as dag from '@ipld/dag-cbor'
import {encode as cborgEncode} from 'cborg'
export {gzipSync, gunzipSync} from 'fflate'
export const encode = (value: unknown): Uint8Array =>
  cborgEncode(value, {...dag.encodeOptions, typeEncoders: {...dag.encodeOptions.typeEncoders, undefined: () => null}})
export const strictEncode = dag.encode
export const decode = dag.decode
