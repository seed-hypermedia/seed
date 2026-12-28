import {Code, ConnectError} from '@connectrpc/connect'
import {createSeedClient} from '@seed-hypermedia/client'
import {describe, expect, it, vi} from 'vitest'
import {BatchDocumentInfo} from '../api-document-info'
import {handleApiAction} from '../api-server'
import {DocumentInfo} from '../client'
import type {GRPCClient} from '../grpc-client'
import {hmId} from '../utils/entity-id-url'

function document(account: string, path: string) {
  const time = {seconds: 1n, nanos: 0}
  return new DocumentInfo({
    account,
    path,
    createTime: time,
    updateTime: time,
    generationInfo: {},
    activitySummary: {latestChangeTime: time},
  })
}

function grpcWith(
  batchGetDocumentInfo: GRPCClient['documents']['batchGetDocumentInfo'],
  getResource = vi.fn().mockRejectedValue(new ConnectError('not found', Code.NotFound)),
) {
  return {
    documents: {batchGetDocumentInfo},
    resources: {getResource},
  } as unknown as GRPCClient
}

describe('BatchDocumentInfo', () => {
  it('round-trips long batches via authenticated POST, preserving positions for duplicates and omissions', async () => {
    const missing = Array.from({length: 46}, (_, i) => hmId(`alice/${'x'.repeat(180)}${i}`))
    const first = hmId('alice/child')
    const other = hmId('bob/child')
    const root = hmId('alice')
    const ids = [
      missing[0]!,
      first,
      ...missing,
      other,
      {...first, path: ['', 'child'], version: 'v0', blockRef: 'block'},
      root,
      {...root, path: null},
    ]
    const batch = vi.fn().mockResolvedValue({
      tombstones: [],
      documents: [document('alice', '/child'), document('bob', '/child'), document('alice', '')],
    })
    const {signal} = new AbortController()
    // Exercise the SDK and the same shared POST dispatcher used by Remix and desktop loopback.
    const client = createSeedClient('https://site.test', {
      headers: async () => ({Authorization: 'Bearer test-token'}),
      fetch: (async (url, init) => {
        expect(String(url)).toBe('https://site.test/api/BatchDocumentInfo')
        expect(init?.method).toBe('POST')
        expect(init?.signal).toBe(signal)
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-token')
        const request = new Request(url, init)
        expect(request.headers.get('Content-Type')).toBe('application/cbor')
        const response = await handleApiAction(
          'BatchDocumentInfo',
          new Uint8Array(await request.arrayBuffer()),
          grpcWith(batch),
          vi.fn(),
          {signal: request.signal},
        )
        expect(response.headers['Cache-Control']).toBe('private, no-store')
        return new Response(response.body, {status: response.status, headers: response.headers})
      }) as typeof fetch,
    })

    const results = await client.request('BatchDocumentInfo', {ids}, {signal})
    expect(batch).toHaveBeenCalledOnce()
    expect(batch).toHaveBeenCalledWith(
      {
        skipUnavailable: true,
        requests: [
          {account: 'alice', path: `/${missing[0]!.path![0]}`},
          {account: 'alice', path: '/child'},
          ...missing.slice(1).map(({path}) => ({account: 'alice', path: `/${path![0]}`})),
          {account: 'bob', path: '/child'},
          {account: 'alice', path: ''},
        ],
      },
      {signal: expect.any(AbortSignal)},
    )
    expect(results.map((info) => info?.id.id ?? null)).toEqual([
      null,
      first.id,
      ...missing.map(() => null),
      other.id,
      first.id,
      root.id,
      root.id,
    ])
    expect(results[1]?.type === 'document' ? results[1].sortTime : null).toEqual(new Date(1000))
  })

  it('keeps a deleted target hidden without losing a readable sibling or retrying duplicates', async () => {
    const deleted = hmId('alice/deleted')
    const live = hmId('alice/live')
    const batch = vi.fn().mockResolvedValue({tombstones: [], documents: [document('alice', '/live')]})
    const getResource = vi.fn()
    batch.mockResolvedValue({
      documents: [document('alice', '/live')],
      tombstones: [{account: 'alice', path: '/deleted'}],
    })
    const grpc = grpcWith(batch, getResource)
    const result = await BatchDocumentInfo.getData(grpc, {ids: [deleted, live, deleted]}, vi.fn())
    expect(result).toEqual([
      {type: 'tombstone', id: deleted},
      expect.objectContaining({type: 'document'}),
      {type: 'tombstone', id: deleted},
    ])
    expect(batch).toHaveBeenCalledOnce()
    expect(getResource).not.toHaveBeenCalled()
  })

  it('makes one request for 46 distinct missing targets without per-missing resource fetches', async () => {
    const ids = Array.from({length: 46}, (_, i) => hmId(`alice/missing-${i}`))
    const batch = vi.fn().mockResolvedValue({documents: [], tombstones: []})
    const getResource = vi.fn()
    expect(await BatchDocumentInfo.getData(grpcWith(batch, getResource), {ids}, vi.fn())).toEqual(ids.map(() => null))
    expect(batch).toHaveBeenCalledOnce()
    expect(batch.mock.calls[0]![0].requests).toHaveLength(46)
    expect(getResource).not.toHaveBeenCalled()
  })

  it('skips gRPC for empty input', async () => {
    const batch = vi.fn()
    expect(await BatchDocumentInfo.getData(grpcWith(batch), {ids: []}, vi.fn())).toEqual([])
    expect(batch).not.toHaveBeenCalled()
  })

  it.each([Code.InvalidArgument, Code.Internal])(
    'propagates gRPC failure %s instead of synthesizing nulls',
    async (code) => {
      const error = new ConnectError('batch failed', code)
      const grpc = grpcWith(vi.fn().mockRejectedValue(error))
      await expect(BatchDocumentInfo.getData(grpc, {ids: [hmId('alice')]}, vi.fn())).rejects.toBe(error)
    },
  )
})
