import {describe, expect, it, vi} from 'vitest'
import {HMResourceSchema} from '@seed-hypermedia/client/hm-types'
import {Resource} from '../api-resource'
import {Contact, Resource as ProtoResource} from '../client'
import type {GRPCClient} from '../grpc-client'
import {hmId} from '../utils/entity-id-url'

const issuer = 'z6MkContactIssuer'
const record = `${issuer}/z6KrContact`
const historical = 'bafyreiev2btctyg6gplh2x24t65omwkdaq3lxqcptlngrvmv4ivm4qk7vm'
const current = 'bafyreihboxhr6uwjxoo6rlnvyosh5vx5cn4zif7fjdkryxbp5pxhwrc6pu'

function response(version: string, name: string, id = record, account = issuer) {
  return new ProtoResource({
    version,
    kind: {case: 'contact', value: new Contact({id, account, signer: issuer, subject: 'z6MkSubject', name})},
  })
}

describe('Resource contact response', () => {
  it.each([
    [historical, historical, 'Archived name'],
    [current, current, 'Current name'],
    [null, current, 'Current name'],
  ])('returns the selected record and daemon revision for %s', async (pin, selected, name) => {
    const iri = `hm://${record}`
    const replies = new Map([
      [`${iri}?v=${historical}`, response(historical, 'Archived name')],
      [`${iri}?v=${current}`, response(current, 'Current name')],
      [iri, response(current, 'Current name')],
    ])
    const getResource = vi.fn(async ({iri}: {iri: string}) => replies.get(iri))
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

  it('honors explicit latest with a version hint without echoing the hint', async () => {
    const getResource = vi.fn().mockResolvedValue(response(current, 'Current name'))
    const id = hmId(record, {version: historical, latest: true})
    const result = await Resource.getData({resources: {getResource}} as unknown as GRPCClient, id, vi.fn())
    expect(getResource).toHaveBeenCalledWith({iri: `hm://${record}?v=${historical}&l`})
    expect(result).toMatchObject({type: 'contact', version: current, contact: {name: 'Current name'}})
  })
})
