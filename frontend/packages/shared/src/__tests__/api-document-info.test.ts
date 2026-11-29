import {describe, expect, it, vi} from 'vitest'
import {ConnectError, Code} from '@connectrpc/connect'
import {hmId} from '../utils/entity-id-url'

// prepareHMDocumentInfo parses a strict proto message; the fallback logic under
// test is independent of that parsing, so mock it to return a recognizable stub.
// Keep the rest of models/entity (error classes used by resource-loader) intact.
const preparedInfo = {type: 'document', id: hmId('z6MkTestAccount', {path: ['test-doc']}), metadata: {name: 'Test'}}
vi.mock('../models/entity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../models/entity')>()),
  prepareHMDocumentInfo: () => preparedInfo,
}))

const {DocumentInfo} = await import('../api-document-info')

const targetDocId = hmId('z6MkTestAccount', {path: ['test-doc']})

function makeGrpcClient({getDocumentInfo = vi.fn(), getResource = vi.fn()} = {}) {
  return {
    documents: {getDocumentInfo},
    resources: {getResource},
  } as any
}

const dummyQueryDaemon = (() => Promise.resolve(null)) as any

describe('DocumentInfo.getData', () => {
  it('returns the prepared document info when getDocumentInfo resolves', async () => {
    const getDocumentInfo = vi.fn().mockResolvedValue({account: 'z6MkTestAccount', path: 'test-doc'})
    const getResource = vi.fn()
    const grpcClient = makeGrpcClient({getDocumentInfo, getResource})
    const result = await DocumentInfo.getData(grpcClient, targetDocId, dummyQueryDaemon)
    expect(result).toBe(preparedInfo)
    expect(getResource).not.toHaveBeenCalled()
  })

  it('returns a tombstone when getDocumentInfo is NotFound and the address is marked deleted', async () => {
    const getDocumentInfo = vi.fn().mockRejectedValue(new ConnectError('not found', Code.NotFound))
    const getResource = vi
      .fn()
      .mockRejectedValue(
        new ConnectError("document 'hm://z6MkTestAccount/test-doc' is marked as deleted", Code.FailedPrecondition),
      )
    const grpcClient = makeGrpcClient({getDocumentInfo, getResource})
    const result = await DocumentInfo.getData(grpcClient, targetDocId, dummyQueryDaemon)
    expect(result).toEqual({type: 'tombstone', id: targetDocId})
  })

  it('returns a redirect when getDocumentInfo is NotFound and the address has a move redirect', async () => {
    const oldId = hmId('z6Mka', {path: ['old']})
    const getDocumentInfo = vi.fn().mockRejectedValue(new ConnectError('not found', Code.NotFound))
    const getResource = vi
      .fn()
      .mockRejectedValue(
        new ConnectError(
          "document 'hm://z6Mka/old' has a redirect to hm://z6Mka/new (republish = false)",
          Code.FailedPrecondition,
        ),
      )
    const grpcClient = makeGrpcClient({getDocumentInfo, getResource})
    const result = await DocumentInfo.getData(grpcClient, oldId, dummyQueryDaemon)
    expect(result).toEqual({
      type: 'redirect',
      id: oldId,
      redirectTarget: hmId('z6Mka', {path: ['new']}),
      republish: false,
    })
  })

  it('returns null when getDocumentInfo is NotFound and the resource is also NotFound', async () => {
    const getDocumentInfo = vi.fn().mockRejectedValue(new ConnectError('not found', Code.NotFound))
    const getResource = vi.fn().mockRejectedValue(new ConnectError('not found', Code.NotFound))
    const grpcClient = makeGrpcClient({getDocumentInfo, getResource})
    const result = await DocumentInfo.getData(grpcClient, targetDocId, dummyQueryDaemon)
    expect(result).toBeNull()
  })

  it('returns null for a non-NotFound getDocumentInfo error and does not call getResource', async () => {
    const getDocumentInfo = vi.fn().mockRejectedValue(new ConnectError('internal', Code.Internal))
    const getResource = vi.fn()
    const grpcClient = makeGrpcClient({getDocumentInfo, getResource})
    const result = await DocumentInfo.getData(grpcClient, targetDocId, dummyQueryDaemon)
    expect(result).toBeNull()
    expect(getResource).not.toHaveBeenCalled()
  })
})
