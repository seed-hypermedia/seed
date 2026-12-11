import {base58btc} from 'multiformats/bases/base58'
import {CID} from 'multiformats/cid'
import {describe, expect, it, vi} from 'vitest'
import {HMResourceSchema} from '@seed-hypermedia/client/hm-types'
import {Resource} from '../api-resource'
import {Contact, Resource as ProtoResource} from '../client'
import type {GRPCClient} from '../grpc-client'
import {hmId} from '../utils/entity-id-url'

// The two signed revisions used in the mobile direct-contact regression.
const issuer = 'z6MkvFrq593SZ3QNsAgXdsHC2CJGrrwUdwxY2EdRGaT4UbYj'
const record = `${issuer}/z63DQXDJMDZojw`
const historical = 'bafy2bzacebwifnbf3trq65u7rayrrfhwel5hcqqwoeva3bwy47j4s7i5tfrgs'
const current = 'bafy2bzacec2mnkmrmxnxn5l6emiqvcc4xor6violqupowgaodkkkvl3aqcsa6'
const historicalBase58 = CID.parse(historical).toString(base58btc)

function response(version: string, name: string, id = record, account = issuer) {
  return new ProtoResource({
    version,
    kind: {case: 'contact', value: new Contact({id, account, signer: issuer, subject: 'z6MkSubject', name})},
  })
}

describe('Resource contact response', () => {
  it.each([
    [historical, historical, 'Archived name'],
    [historical.toUpperCase(), historical, 'Archived name'],
    [historicalBase58, historical, 'Archived name'],
    [historical, historicalBase58, 'Archived name'],
    [current, current, 'Current name'],
    [null, current, 'Current name'],
  ])('returns the selected record and daemon revision for %s', async (pin, selected, name) => {
    const iri = `hm://${record}`
    const getResource = vi.fn().mockResolvedValue(response(selected, name))
    const id = hmId(record, {version: pin})
    const result = await Resource.getData({resources: {getResource}} as unknown as GRPCClient, id, vi.fn())
    expect(getResource.mock.calls).toEqual([[{iri: pin ? `${iri}?v=${pin}` : iri}]])
    expect(HMResourceSchema.parse(JSON.parse(JSON.stringify(result)))).toMatchObject({
      type: 'contact',
      version: selected,
      contact: {id: record, name, account: issuer, subject: 'z6MkSubject'},
    })
  })

  it('preserves the unsupported-contact response for older daemons without a revision', async () => {
    const getResource = vi.fn().mockResolvedValue(response('', 'Archived name'))
    const id = hmId(record, {version: historical})
    const result = await Resource.getData({resources: {getResource}} as unknown as GRPCClient, id, vi.fn())
    expect(result).toEqual({type: 'error', id, message: 'Unable to get resource with kind: contact'})
  })

  it.each([
    ['wrong revision', response(current, 'Current name')],
    ['different record of the issuer', response(historical, 'Archived name', `${issuer}/other`)],
    ['wrong issuer', response(historical, 'Archived name', record, 'another-issuer')],
  ] as const)('does not label a %s as the pinned contact', async (_, reply) => {
    const getResource = vi.fn().mockResolvedValue(reply)
    const id = hmId(record, {version: historical})
    const result = await Resource.getData({resources: {getResource}} as unknown as GRPCClient, id, vi.fn())
    expect(result).toMatchObject({type: 'error', id})
    expect(getResource).toHaveBeenCalledTimes(1)
  })

  it.each(['not-a-cid', `${historical}=`, `${historical}.${current}`, `${historical}.${historicalBase58}`])(
    'refuses a malformed or multiple exact pin: %s',
    async (pin) => {
      const getResource = vi.fn().mockResolvedValue(response(historical, 'Archived name'))
      const id = hmId(record, {version: pin})
      const result = await Resource.getData({resources: {getResource}} as unknown as GRPCClient, id, vi.fn())
      expect(result).toEqual({type: 'error', id, message: 'Contact response did not identify the selected revision'})
    },
  )

  it.each(['not-a-cid', `${historical}.${current}`])(
    'refuses an invalid daemon revision even on latest: %s',
    async (version) => {
      const getResource = vi.fn().mockResolvedValue(response(version, 'Current name'))
      const id = hmId(record)
      const result = await Resource.getData({resources: {getResource}} as unknown as GRPCClient, id, vi.fn())
      expect(result).toEqual({type: 'error', id, message: 'Contact response did not identify the selected revision'})
    },
  )

  it('honors explicit latest with a version hint without echoing the hint', async () => {
    const getResource = vi.fn().mockResolvedValue(response(current, 'Current name'))
    const id = hmId(record, {version: historical, latest: true})
    const result = await Resource.getData({resources: {getResource}} as unknown as GRPCClient, id, vi.fn())
    expect(getResource).toHaveBeenCalledWith({iri: `hm://${record}?v=${historical}&l`})
    expect(result).toMatchObject({type: 'contact', version: current, contact: {name: 'Current name'}})
  })
})
