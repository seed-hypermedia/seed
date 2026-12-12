import {Code, ConnectError} from '@connectrpc/connect'
import {createSeedClient} from '@seed-hypermedia/client/client'
import {HMListCitationsInputSchema, unpackHmId} from '@seed-hypermedia/client/hm-types'
import {describe, expect, it, vi} from 'vitest'
import {handleApiRequest} from '../api-server'
import type {GRPCClient} from '../grpc-client'
import {queryCitations} from '../models/queries'
import type {UniversalClient} from '../universal-client'

const document = 'hm://owner/paper'
const token = 'opaque+/=%&?'

function setup() {
  const listCitations = vi.fn()
  const daemon = {resources: {listCitations}} as unknown as GRPCClient
  const url = new URL('http://localhost/api/ListCitations')
  const client = createSeedClient(url.origin, {
    fetch: Object.assign(
      async (uri: Parameters<typeof fetch>[0]) => {
        const result = await handleApiRequest(new URL(String(uri)), daemon, vi.fn())
        return new Response(result.body, {status: result.status, headers: result.headers})
      },
      {preconnect: vi.fn()},
    ),
  })
  return {listCitations, client, url, daemon}
}

describe('ListCitations HTTP API', () => {
  it('caches citations by document and normalized block, not revision or range', () => {
    const key = (iri: string) => queryCitations({} as UniversalClient, unpackHmId(iri)).queryKey
    expect(key(document)).not.toEqual(key(`${document}#p1`))
    expect(key(`${document}#p1`)).not.toEqual(key(`${document}#p2`))
    expect(key(`${document}?v=old#p1[2:7]`)).toEqual(key(`${document}#p1+`))
  })

  it.each(['#block', '#block[2:7]', '#block+'])(
    'continues one page at a time for %s across versions',
    async (fragment) => {
      const {client, listCitations} = setup()
      const row = {source: 'hm://author/comment', sourceDocument: document, sourceContext: 'p2', sourceVersion: 'rev2'}
      listCitations.mockResolvedValueOnce({citations: [{toJson: () => row}], nextPageToken: token})
      listCitations.mockResolvedValueOnce({citations: [], nextPageToken: ''})
      const targetId = unpackHmId(`${document}?v=old&l${fragment}`)!
      const first = await client.request('ListCitations', {targetId})
      expect(first).toEqual({citations: [row], nextPageToken: token})
      expect(listCitations).toHaveBeenCalledTimes(1)
      expect(listCitations).toHaveBeenNthCalledWith(1, {iri: document + fragment, pageSize: 500, pageToken: ''})
      expect(await client.request('ListCitations', {targetId, pageSize: 2, pageToken: first.nextPageToken})).toEqual({
        citations: [],
      })
      expect(listCitations).toHaveBeenCalledTimes(2)
      expect(listCitations).toHaveBeenNthCalledWith(2, {iri: document + fragment, pageSize: 2, pageToken: token})
    },
  )

  it.each(['0', '-1', '501', '1.5', '1e2', '2x', '', 'Infinity'])('rejects pageSize %j before RPC', async (value) => {
    const {url, daemon, listCitations} = setup()
    url.searchParams.set('targetId', document)
    url.searchParams.set('pageSize', value)
    expect((await handleApiRequest(url, daemon, vi.fn())).status).toBe(400)
    expect(listCitations).not.toHaveBeenCalled()
  })

  it('returns 400 when the daemon rejects a continuation token', async () => {
    const {url, daemon, listCitations} = setup()
    url.searchParams.set('targetId', document)
    url.searchParams.set('pageToken', 'bad-token')
    listCitations.mockRejectedValue(new ConnectError('invalid citations page token', Code.InvalidArgument))
    const result = await handleApiRequest(url, daemon, vi.fn())
    expect(result.status).toBe(400)
    expect(JSON.parse(result.body)).toEqual({error: 'invalid citations page token'})
  })

  it('rejects an invalid target or non-string token', async () => {
    const {url, daemon, listCitations} = setup()
    url.searchParams.set('targetId', 'not-an-id')
    expect((await handleApiRequest(url, daemon, vi.fn())).status).toBe(400)
    expect(listCitations).not.toHaveBeenCalled()
    expect(HMListCitationsInputSchema.safeParse({targetId: unpackHmId(document), pageToken: 7}).success).toBe(false)
  })
})
