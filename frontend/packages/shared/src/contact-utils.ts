import {toPlainMessage} from '@bufbuild/protobuf'
import type {HMContactRecord, HMContactSubscribe} from '@seed-hypermedia/client/hm-types'
import type {Contact} from './client'

export function prepareHMContact(c: Contact): HMContactRecord {
  const plain = toPlainMessage(c)
  // Extract subscribe from metadata - use toJson() on the Struct to get plain JS object
  const metadata = c.metadata?.toJson() as Record<string, unknown> | undefined
  const subscribe = metadata?.subscribe as HMContactSubscribe | undefined
  return {
    id: plain.id,
    subject: plain.subject,
    name: plain.name,
    account: plain.account,
    signer: plain.signer,
    createTime: plain.createTime
      ? {
          seconds: Number(plain.createTime.seconds),
          nanos: plain.createTime.nanos,
        }
      : undefined,
    updateTime: plain.updateTime
      ? {
          seconds: Number(plain.updateTime.seconds),
          nanos: plain.updateTime.nanos,
        }
      : undefined,
    subscribe,
  }
}
