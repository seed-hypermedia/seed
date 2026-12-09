import type {JsonObject} from '@bufbuild/protobuf'
import {describe, expect, it, vi} from 'vitest'
import {encode as cborEncode, decode as cborDecode} from '@ipld/dag-cbor'
import {deserialize} from 'superjson'
import {Code, ConnectError} from '@connectrpc/connect'
import {Block, DocumentChange} from '../client/.generated/documents/v3alpha/documents_pb'
import {documentChangesToPlain} from '../utils/document-changes'
import {HMPrepareDocumentChangeInputSchema} from '@seed-hypermedia/client/hm-types'
import {handleApiAction, handleApiRequest} from '../api-server'

describe('handleApiAction', () => {
  it('returns 200 for valid PublishBlobs payload', async () => {
    const storeBlobs = vi.fn().mockResolvedValue({cids: ['bafynew']})
    const grpcClient = {
      daemon: {
        storeBlobs,
      },
    } as any
    const queryDaemon = vi.fn()
    const payload = {
      space: 'z6MkSpace',
      area: 'default',
      blobs: [{cid: 'bafyold', data: new Uint8Array([1, 2, 3])}],
    }

    const result = await handleApiAction('PublishBlobs', cborEncode(payload), grpcClient, queryDaemon)

    expect(result.status).toBe(200)
    expect(deserialize(JSON.parse(result.body))).toEqual({cids: ['bafynew']})
    expect(storeBlobs).toHaveBeenCalledWith({
      space: 'z6MkSpace',
      area: 'default',
      blobs: [{cid: 'bafyold', data: new Uint8Array([1, 2, 3])}],
    })
  })

  it('refuses PublishBlobs of files that name no area', async () => {
    const storeBlobs = vi.fn().mockResolvedValue({cids: ['bafynew']})
    const grpcClient = {daemon: {storeBlobs}} as any
    const payload = {blobs: [{cid: 'bafyold', data: new Uint8Array([1, 2, 3])}]}

    const result = await handleApiAction('PublishBlobs', cborEncode(payload), grpcClient, vi.fn())

    expect(result.status).not.toBe(200)
    expect(storeBlobs).not.toHaveBeenCalled()
  })

  it('publishes new documents only via StoreNewDocument with the PublishBlobs wire shape', async () => {
    const storeNewDocument = vi.fn().mockResolvedValue({cids: ['bafynew']})
    const storeBlobs = vi.fn()
    const grpcClient = {daemon: {storeNewDocument, storeBlobs}} as any
    const payload = {blobs: [{cid: 'bafyold', data: new Uint8Array([1, 2, 3])}]}

    const result = await handleApiAction('PublishNewDocument', cborEncode(payload), grpcClient, vi.fn())

    expect(result.status).toBe(200)
    expect(deserialize(JSON.parse(result.body))).toEqual({cids: ['bafynew']})
    expect(storeNewDocument).toHaveBeenCalledExactlyOnceWith(payload)
    expect(storeBlobs).not.toHaveBeenCalled()
  })

  it('rejects malformed create-only bytes before calling either store RPC', async () => {
    const storeNewDocument = vi.fn()
    const storeBlobs = vi.fn()
    const result = await handleApiAction(
      'PublishNewDocument',
      cborEncode({blobs: [{cid: 'bad', data: 'not-bytes'}]}),
      {daemon: {storeNewDocument, storeBlobs}} as any,
      vi.fn(),
    )
    expect(result.status).toBe(400)
    expect(storeNewDocument).not.toHaveBeenCalled()
    expect(storeBlobs).not.toHaveBeenCalled()
  })

  it.each([
    [Code.AlreadyExists, 409],
    [Code.Unimplemented, 501],
  ])('maps create-only gRPC code %s to HTTP %s without fallback', async (code, status) => {
    const storeNewDocument = vi.fn().mockRejectedValue(new ConnectError('address occupied or unsupported', code))
    const storeBlobs = vi.fn()
    const result = await handleApiAction(
      'PublishNewDocument',
      cborEncode({blobs: [{data: new Uint8Array([1])}]}),
      {daemon: {storeNewDocument, storeBlobs}} as any,
      vi.fn(),
    )
    expect(result.status).toBe(status)
    expect(JSON.parse(result.body).error).toContain('address occupied or unsupported')
    expect(storeBlobs).not.toHaveBeenCalled()
  })

  it('reports an absent StoreNewDocument RPC as unsupported, never storing blobs', async () => {
    const storeBlobs = vi.fn()
    const result = await handleApiAction(
      'PublishNewDocument',
      cborEncode({blobs: [{data: new Uint8Array([1])}]}),
      {daemon: {storeBlobs}} as any,
      vi.fn(),
    )
    expect(result.status).toBe(501)
    expect(storeBlobs).not.toHaveBeenCalled()
  })

  it('returns 400 for invalid PublishBlobs input payload', async () => {
    const storeBlobs = vi.fn().mockResolvedValue({cids: ['ignored']})
    const grpcClient = {
      daemon: {
        storeBlobs,
      },
    } as any
    const queryDaemon = vi.fn()
    const invalidPayload = {
      blobs: [{cid: 'bad', data: 'not-bytes'}],
    }

    const result = await handleApiAction('PublishBlobs', cborEncode(invalidPayload), grpcClient, queryDaemon)

    expect(result.status).toBe(400)
    expect(JSON.parse(result.body)).toEqual(expect.objectContaining({error: expect.any(String)}))
    expect(storeBlobs).not.toHaveBeenCalled()
  })

  it('returns 404 for unknown API key', async () => {
    const grpcClient = {
      daemon: {
        storeBlobs: vi.fn(),
      },
    } as any
    const queryDaemon = vi.fn()

    const result = await handleApiAction('UnknownKey', cborEncode({}), grpcClient, queryDaemon)

    expect(result.status).toBe(404)
    expect(JSON.parse(result.body)).toEqual(
      expect.objectContaining({
        error: 'Unknown action key: UnknownKey',
      }),
    )
  })

  it('returns 200 for valid PrepareDocumentChange payload', async () => {
    const unsignedChange = new Uint8Array([4, 5, 6])
    const prepareChange = vi.fn().mockResolvedValue({unsignedChange})
    const grpcClient = {documents: {prepareChange}} as any
    const queryDaemon = vi.fn()
    const payload = {account: 'test-uid', changes: []}

    const result = await handleApiAction('PrepareDocumentChange', cborEncode(payload), grpcClient, queryDaemon)

    expect(result.status).toBe(200)
    expect(prepareChange).toHaveBeenCalledWith(expect.objectContaining({account: 'test-uid', changes: []}))
    const deserialized = deserialize(JSON.parse(result.body)) as any
    expect(deserialized.unsignedChange).toBeInstanceOf(Uint8Array)
    expect(Array.from(deserialized.unsignedChange)).toEqual([4, 5, 6])
  })

  it('converts change plain objects to DocumentChange instances for prepareChange', async () => {
    const prepareChange = vi.fn().mockResolvedValue({unsignedChange: new Uint8Array([1])})
    const grpcClient = {documents: {prepareChange}} as any
    const queryDaemon = vi.fn()
    const payload = {
      account: 'test-uid',
      changes: [{op: {case: 'setMetadata', value: {key: 'name', value: 'Test'}}}],
    }

    await handleApiAction('PrepareDocumentChange', cborEncode(payload), grpcClient, queryDaemon)

    const calledChanges = prepareChange.mock.calls[0]![0].changes
    expect(calledChanges).toHaveLength(1)
    expect(calledChanges[0].op.case).toBe('setMetadata')
    expect(calledChanges[0].op.value).toEqual(expect.objectContaining({key: 'name', value: 'Test'}))
  })

  it.each<JsonObject>([{}, {textAlignment: 'center', query: {includes: [{space: 'alice', path: '/'}]}}])(
    'preserves block and annotation attributes through API and protobuf serialization: %j',
    async (attributes) => {
      const block = {
        id: 'new-paragraph',
        type: 'Paragraph',
        text: 'New text',
        attributes,
        annotations: [{type: 'Bold', starts: [0], ends: [8], attributes: {enabled: true}}],
      }
      const changes = [new DocumentChange({op: {case: 'replaceBlock', value: Block.fromJson(block)}})]
      const payload = HMPrepareDocumentChangeInputSchema.parse({
        account: 'test-uid',
        baseVersion: 'empty-version',
        changes: documentChangesToPlain(changes),
      })
      const prepareChange = vi.fn(async (request) => {
        const restored = DocumentChange.fromBinary(request.changes[0].toBinary())
        expect(restored.op.case).toBe('replaceBlock')
        if (restored.op.case !== 'replaceBlock') throw new Error('Expected replaceBlock')
        expect(restored.op.value.toJson({emitDefaultValues: true})).toMatchObject(block)
        return {unsignedChange: new Uint8Array([1])}
      })
      const result = await handleApiAction(
        'PrepareDocumentChange',
        cborEncode(payload),
        {documents: {prepareChange}} as any,
        vi.fn(),
      )
      expect(result.status).toBe(200)
      expect(prepareChange).toHaveBeenCalledOnce()
    },
  )

  it('accepts PublishBlobs with Buffer-like byte data from CBOR decode', async () => {
    // Simulate what happens in Electron's bundled main process where
    // @ipld/dag-cbor may decode bytes as a Uint8Array subclass (Buffer)
    // that fails z.instanceof(Uint8Array) due to cross-realm constructor mismatch.
    const storeBlobs = vi.fn().mockResolvedValue({cids: ['bafynew']})
    const grpcClient = {daemon: {storeBlobs}} as any
    const queryDaemon = vi.fn()

    // Create a Uint8Array subclass to simulate Buffer or cross-realm Uint8Array
    class FakeBuffer extends Uint8Array {}
    const blobData = new FakeBuffer([1, 2, 3])
    const payload = {space: 'z6MkSpace', area: 'default', blobs: [{cid: 'bafyold', data: blobData}]}
    const encoded = cborEncode(payload)

    // Manually decode and re-encode with the subclass to bypass normal CBOR round-trip
    const decoded = cborDecode(encoded) as any
    // Replace the data with our FakeBuffer to simulate the cross-realm issue
    decoded.blobs[0].data = new FakeBuffer(decoded.blobs[0].data)

    const result = await handleApiAction('PublishBlobs', cborEncode(decoded), grpcClient, queryDaemon)

    expect(result.status).toBe(200)
    expect(storeBlobs).toHaveBeenCalled()
  })

  it('returns 400 for PrepareDocumentChange missing required account', async () => {
    const grpcClient = {documents: {prepareChange: vi.fn()}} as any
    const queryDaemon = vi.fn()
    const invalidPayload = {changes: []} // missing 'account'

    const result = await handleApiAction('PrepareDocumentChange', cborEncode(invalidPayload), grpcClient, queryDaemon)

    expect(result.status).toBe(400)
    expect(JSON.parse(result.body)).toEqual(expect.objectContaining({error: expect.any(String)}))
  })
})

describe('handleApiRequest schema introspection', () => {
  it('handles Search GET query options including zero enum values', async () => {
    const searchEntities = vi.fn().mockResolvedValue({entities: [], nextPageToken: 'next-token'})
    const grpcClient = {
      entities: {
        searchEntities,
      },
    } as any
    const queryDaemon = vi.fn()

    const result = await handleApiRequest(
      new URL(
        'http://localhost/api/Search?query=slow&includeBody=true&contextSize=44&searchType=0&pageSize=20&pageToken=page-token&iriFilter=hm%3A%2F%2Fsite*&contentTypeFilter=%5B0%5D&entityKindFilter=%5B1%5D',
      ),
      grpcClient,
      queryDaemon,
    )

    expect(result.status).toBe(200)
    expect(deserialize(JSON.parse(result.body))).toEqual({
      entities: [],
      searchQuery: 'slow',
      nextPageToken: 'next-token',
    })
    expect(searchEntities).toHaveBeenCalledWith({
      query: 'slow',
      includeBody: true,
      contextSize: 44,
      accountUid: undefined,
      loggedAccountUid: undefined,
      searchType: 0,
      pageSize: 20,
      pageToken: 'page-token',
      iriFilter: 'hm://site*',
      contentTypeFilter: [0],
      entityKindFilter: [1],
    })
  })

  it('accepts JSON-encoded targetId for ListDocumentCollaborators GET requests', async () => {
    const targetId = {
      id: 'hm://z6Mksite',
      uid: 'z6Mksite',
      path: [],
      version: null,
      blockRef: null,
      blockRange: null,
      hostname: null,
      scheme: null,
    }
    const listCapabilities = vi.fn().mockResolvedValue({
      capabilities: [
        {
          toJson: () => ({
            id: 'cap-1',
            delegate: 'z6Mkcollab',
            account: 'z6Mksite',
            path: '',
            role: 'WRITER',
            label: 'Writer',
            createTime: '2024-01-01T00:00:00.000Z',
          }),
        },
      ],
    })
    const listContacts = vi.fn().mockResolvedValue({contacts: []})
    const getAccount = vi.fn(async ({id}: {id: string}) => ({
      aliasAccount: '',
      profile: {name: id === 'z6Mksite' ? 'Site Owner' : 'Collaborator'},
      homeDocumentInfo: {version: 'v1'},
    }))
    const grpcClient = {
      accessControl: {listCapabilities},
      documents: {listContacts, getAccount},
    } as any
    const queryDaemon = vi.fn()
    const result = await handleApiRequest(
      new URL(
        `http://localhost/api/ListDocumentCollaborators?targetId=${encodeURIComponent(JSON.stringify(targetId))}`,
      ),
      grpcClient,
      queryDaemon,
    )

    expect(result.status).toBe(200)
    const body = deserialize(JSON.parse(result.body)) as any
    expect(body.publisherUid).toBe('z6Mksite')
    expect(body.grantedCapabilities).toHaveLength(1)
    expect(body.accounts.z6Mkcollab.metadata.name).toBe('Collaborator')
    expect(listCapabilities).toHaveBeenCalledWith({account: 'z6Mksite', path: '', pageSize: expect.any(Number)})
  })

  it('lists available query and action schemas', async () => {
    const grpcClient = {} as any
    const queryDaemon = vi.fn()

    const result = await handleApiRequest(new URL('http://localhost/api/schema'), grpcClient, queryDaemon)

    expect(result.status).toBe(200)
    const body = JSON.parse(result.body)
    expect(body.endpoint).toBe('/api/schema')
    expect(body.routes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'Resource',
          kind: 'query',
          method: 'GET',
          path: '/api/Resource',
          schemaUrl: '/api/schema?key=Resource',
        }),
        expect.objectContaining({
          key: 'PublishBlobs',
          kind: 'action',
          method: 'POST',
          path: '/api/PublishBlobs',
          schemaUrl: '/api/schema?key=PublishBlobs',
        }),
        expect.objectContaining({
          key: 'PublishNewDocument',
          kind: 'action',
          method: 'POST',
          path: '/api/PublishNewDocument',
          schemaUrl: '/api/schema?key=PublishNewDocument',
        }),
      ]),
    )
  })

  it('returns a detailed schema for a single API key', async () => {
    const grpcClient = {} as any
    const queryDaemon = vi.fn()

    const result = await handleApiRequest(
      new URL('http://localhost/api/schema?key=PrepareDocumentChange'),
      grpcClient,
      queryDaemon,
    )

    expect(result.status).toBe(200)
    const body = JSON.parse(result.body)
    expect(body.key).toBe('PrepareDocumentChange')
    expect(body.kind).toBe('action')
    expect(body.method).toBe('POST')
    expect(body.inputEncoding).toBe('application/cbor')
    expect(body.outputSerialization).toBe('superjson')
    expect(body.inputSchema.$ref).toBe('#/definitions/PrepareDocumentChangeInput')
    expect(body.outputSchema.$ref).toBe('#/definitions/PrepareDocumentChangeOutput')
    expect(body.outputSchema.definitions.PrepareDocumentChangeOutput.properties.unsignedChange['x-js-type']).toBe(
      'Uint8Array',
    )
  })

  it('overrides binary payload schemas for introspection', async () => {
    const grpcClient = {} as any
    const queryDaemon = vi.fn()

    const result = await handleApiRequest(
      new URL('http://localhost/api/schema?key=PublishNewDocument'),
      grpcClient,
      queryDaemon,
    )

    expect(result.status).toBe(200)
    const body = JSON.parse(result.body)
    const dataSchema = body.inputSchema.definitions.PublishNewDocumentInput.properties.blobs.items.properties.data

    expect(dataSchema['x-js-type']).toBe('Uint8Array')
    expect(dataSchema.oneOf).toEqual(
      expect.arrayContaining([
        expect.objectContaining({type: 'string', contentEncoding: 'base64'}),
        expect.objectContaining({type: 'array'}),
      ]),
    )
  })

  it('keeps recursive schema references local and resolvable', async () => {
    const result = await handleApiRequest(new URL('http://localhost/api/schema?key=Resource'), {} as any, vi.fn())
    expect(result.status).toBe(200)
    const {outputSchema} = JSON.parse(result.body)
    const references: string[] = []
    function visit(value: unknown) {
      if (!value || typeof value !== 'object') return
      for (const [key, child] of Object.entries(value)) {
        if (key === '$ref') references.push(child as string)
        else visit(child)
      }
    }
    visit(outputSchema)
    expect(references.length).toBeGreaterThan(1)
    for (const reference of references) {
      expect(reference.startsWith('#/')).toBe(true)
      const target = reference
        .slice(2)
        .split('/')
        .reduce((value, segment) => value?.[segment.replace(/~1/g, '/').replace(/~0/g, '~')], outputSchema)
      expect(target, reference).toBeDefined()
    }
  })

  it('returns 404 for unknown introspection keys', async () => {
    const grpcClient = {} as any
    const queryDaemon = vi.fn()

    const result = await handleApiRequest(
      new URL('http://localhost/api/schema?key=DoesNotExist'),
      grpcClient,
      queryDaemon,
    )

    expect(result.status).toBe(404)
    expect(JSON.parse(result.body)).toEqual({
      error: 'Unknown API schema key: DoesNotExist',
    })
  })
})
