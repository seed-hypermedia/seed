import {decode as cborDecode, encode as cborEncode} from '@ipld/dag-cbor'
import {base58btc} from 'multiformats/bases/base58'
import {CID} from 'multiformats/cid'
import {describe, expect, it, vi} from 'vitest'
import {
  autoLinkChildToParent,
  createAutoLinkOps,
  documentHasSelfQuery,
  parentPlacementBlobs,
  parentPlacementStatus,
  planParentPlacement,
  shouldAutoLinkParent,
} from './auto-link'
import {SeedClientError} from './errors'
import {unpackHmId} from './hm-types'

const documentId = unpackHmId('hm://alice/notes')!

function documentWithIncludes(includes?: unknown[]) {
  return {
    content: [
      {
        block: {
          id: 'query',
          type: 'Query',
          attributes: includes === undefined ? {} : {query: {includes}},
        },
        children: [],
      },
    ],
  } as any
}

describe('documentHasSelfQuery', () => {
  it('recognizes the implicit empty target used by new collections', () => {
    expect(documentHasSelfQuery(documentWithIncludes([{}]), documentId)).toBe(true)
    expect(documentHasSelfQuery(documentWithIncludes([]), documentId)).toBe(true)
    expect(documentHasSelfQuery(documentWithIncludes(), documentId)).toBe(true)
  })
})

describe('shouldAutoLinkParent', () => {
  it('adds a Card to a schema-only parent without a child listing', () => {
    const child = unpackHmId('hm://alice/notes/n1')!
    const plain = {content: [], metadata: {}} as any
    const typed = {content: [], metadata: {childAttributesSchema: 'hm://alice/types/note'}} as any
    expect(shouldAutoLinkParent(false, plain, child, documentId)).toBe(true)
    expect(shouldAutoLinkParent(false, typed, child, documentId)).toBe(true)
  })
})

describe('parentPlacementStatus', () => {
  const child = unpackHmId('hm://alice/notes/n1')!
  const card = {block: {id: 'e', type: 'Embed', link: 'hm://alice/notes/n1?v=abc', attributes: {view: 'Card'}}}

  it('says why a path parent needs no Card, and asks for one otherwise', () => {
    const status = (document: unknown) => parentPlacementStatus(document as any, documentId, child)
    expect(status({content: [], metadata: {}})).toBe('place')
    expect(status({content: [card], metadata: {}})).toBe('listed')
    expect(status(documentWithIncludes([{}]))).toBe('collection')
    expect(status({content: [], metadata: {childAttributesSchema: 'hm://alice/types/note'}})).toBe('place')
    expect(status({content: [], metadata: {type: 'hm://hyper.media/app'}})).toBe('host')
    expect(status({content: [], metadata: {type: 'hm://hyper.media/agent'}})).toBe('host')
  })
})

describe('planParentPlacement', () => {
  const clientFor = (resources: Record<string, unknown>) => ({
    request: vi.fn(async (_key: string, id: any) => resources[id.id] ?? {type: 'not-found'}),
  })
  const plain = {type: 'document', document: {content: [], metadata: {}}}
  const collection = {type: 'document', document: documentWithIncludes([{}])}

  it('places a nested document in its path parent and a top-level one in the home', async () => {
    const client = clientFor({'hm://alice/notes': plain, 'hm://alice': plain})
    const nested = await planParentPlacement({client: client as any, childId: unpackHmId('hm://alice/notes/n1')!})
    expect(nested).toMatchObject({status: 'place', parentId: {id: 'hm://alice/notes'}})
    const top = await planParentPlacement({client: client as any, childId: unpackHmId('hm://alice/plan')!})
    expect(top).toMatchObject({status: 'place', parentId: {id: 'hm://alice'}})
  })

  it('has no parent for a home document, and reports a parent that is not published', async () => {
    const client = clientFor({})
    expect(await planParentPlacement({client: client as any, childId: unpackHmId('hm://alice')!})).toMatchObject({
      status: 'none',
    })
    expect(client.request).not.toHaveBeenCalled()
    expect(await planParentPlacement({client: client as any, childId: unpackHmId('hm://alice/plan')!})).toMatchObject({
      status: 'missing',
      parentId: {id: 'hm://alice'},
    })
  })

  it('reads no parent for an unplaced document when the caller is not creating it', async () => {
    const client = clientFor({})
    expect(
      await planParentPlacement({
        client: client as any,
        childId: unpackHmId('hm://alice/missing/child')!,
        unplaced: true,
      }),
    ).toMatchObject({status: 'none'})
    expect(client.request).not.toHaveBeenCalled()
  })

  it('refuses a new nested document whose path parent is not published, in every placement mode', async () => {
    const inbox = unpackHmId('hm://alice/inbox')!
    const refusal = 'No document is published at hm://alice/missing, the path parent of the new document'
    const orphan = unpackHmId('hm://alice/missing/child')!
    for (const mode of [{}, {parentId: inbox}, {unplaced: true}]) {
      const client = clientFor({'hm://alice': plain, 'hm://alice/inbox': plain})
      await expect(
        planParentPlacement({client: client as any, childId: orphan, requirePathParent: true, ...mode}),
      ).rejects.toThrow(refusal)
    }

    // With the path parent published, the alternate parent and the opt-out still work.
    const client = clientFor({'hm://alice/notes': plain, 'hm://alice/inbox': plain})
    const child = unpackHmId('hm://alice/notes/n1')!
    const plan = (mode: object) =>
      planParentPlacement({client: client as any, childId: child, requirePathParent: true, ...mode})
    expect(await plan({})).toMatchObject({status: 'place', parentId: {id: 'hm://alice/notes'}})
    expect(client.request).toHaveBeenCalledTimes(1)
    expect(await plan({parentId: inbox})).toMatchObject({status: 'place', parentId: {id: 'hm://alice/inbox'}})
    expect(await plan({unplaced: true})).toMatchObject({status: 'none'})
  })

  it('keeps the bootstrap exception: a top-level document does not need a published home', async () => {
    const client = clientFor({'hm://alice/inbox': plain})
    const top = unpackHmId('hm://alice/plan')!
    const plan = (mode: object) =>
      planParentPlacement({client: client as any, childId: top, requirePathParent: true, ...mode})
    expect(await plan({})).toMatchObject({status: 'missing', parentId: {id: 'hm://alice'}})
    expect(await plan({unplaced: true})).toMatchObject({status: 'none'})
    expect(await plan({parentId: unpackHmId('hm://alice/inbox')!})).toMatchObject({status: 'place'})
  })

  it('validates trigger location even when no placement was requested', async () => {
    for (const [id, resources] of [
      ['hm://alice', {}],
      ['hm://alice/missing/trigger', {}],
      ['hm://alice/notes/trigger', {'hm://alice/notes': plain}],
    ] as const) {
      await expect(
        planParentPlacement({
          client: clientFor(resources) as any,
          childId: unpackHmId(id)!,
          childType: 'hm://hyper.media/trigger',
          unplaced: true,
        }),
      ).rejects.toThrow('A trigger must live directly under an app or an agent')
    }
    for (const type of ['app', 'agent']) {
      const client = clientFor({
        'hm://alice/host': {type: 'document', document: {content: [], metadata: {type: `hm://hyper.media/${type}`}}},
      })
      expect(
        await planParentPlacement({
          client: client as any,
          childId: unpackHmId('hm://alice/host/trigger')!,
          childType: 'hm://hyper.media/trigger',
          unplaced: true,
        }),
      ).toMatchObject({status: 'none'})
    }
  })

  it('preserves an explicitly chosen own Collection and refuses an unrelated Collection', async () => {
    const child = unpackHmId('hm://alice/reports/q3')!
    const parentId = unpackHmId('hm://bob/projects/tb')!
    const client = clientFor({'hm://alice/reports': collection, 'hm://bob/projects/tb': collection})
    expect(await planParentPlacement({client: client as any, childId: child})).toMatchObject({status: 'collection'})
    expect(
      await planParentPlacement({client: client as any, childId: child, parentId: unpackHmId('hm://alice/reports')!}),
    ).toMatchObject({status: 'collection'})
    await expect(planParentPlacement({client: client as any, childId: child, parentId})).rejects.toThrow(
      'Choose its own Collection',
    )
    const linked = {
      type: 'document',
      document: {
        metadata: {},
        content: [{block: {id: 'p', type: 'Paragraph', text: 'x', annotations: [{type: 'Link', link: child.id}]}}],
      },
    }
    expect(
      await planParentPlacement({client: clientFor({'hm://bob/projects/tb': linked}) as any, childId: child, parentId}),
    ).toMatchObject({status: 'listed'})
  })
})

function paragraph(id: string) {
  return {block: {id, type: 'Paragraph', text: id, annotations: [], attributes: {}}, children: []}
}

describe('createAutoLinkOps', () => {
  it('adds the card and lists every root block with it, so the level reads in order however it is stored', () => {
    const parent = {content: [paragraph('a'), {...paragraph('b'), children: [paragraph('b1')]}, paragraph('c')]} as any
    expect(createAutoLinkOps(parent, 'hm://alice/notes/n1', 'new')).toEqual([
      {
        type: 'ReplaceBlock',
        block: {id: 'new', type: 'Embed', link: 'hm://alice/notes/n1', attributes: {view: 'Card'}},
      },
      {type: 'MoveBlocks', blocks: ['a', 'b', 'c', 'new'], parent: ''},
    ])
  })

  it('places the card alone in an empty parent', () => {
    const ops = createAutoLinkOps({content: []} as any, 'hm://alice/notes/n1', 'new')
    expect(ops[1]).toEqual({type: 'MoveBlocks', blocks: ['new'], parent: ''})
  })
})

describe('autoLinkChildToParent', () => {
  const account = 'z6MksV3sM8YJxFqv8kV4m4wQdD4sP2wJvB8c2kHh9Qx7LmNo'
  const genesis = 'bafyreia3vk25z2f7st52fqteo2lrj4wari4x3pvd4baglayl22fftvrxse'
  const head = 'bafyreihlnsrncs74ilkjhpl5zbhiyix5rip2kntvkca72gsxr2pspms3sm'
  const signer = {
    getPublicKey: async () => new Uint8Array(base58btc.decode(account)),
    sign: async () => new Uint8Array(64).fill(7),
  }

  function client(parent: unknown, ops: unknown[], prepareError?: Error) {
    const request = vi.fn(async (key: string, _input: any) => {
      if (key === 'Resource') return parent
      if (key === 'ListChanges') {
        return {
          changes: [
            {id: genesis, deps: [], createTime: '2026-01-01T00:00:00Z'},
            {id: head, deps: [genesis], createTime: '2026-01-01T00:00:01.5Z'},
          ],
        }
      }
      if (key === 'PrepareDocumentChange') {
        if (prepareError) throw prepareError
        return {
          unsignedChange: cborEncode({
            type: 'Change',
            body: ops.length ? {ops, opCount: ops.length} : {},
            genesis: CID.parse(genesis),
            deps: [CID.parse(head)],
            depth: 2,
            signer: null,
            ts: 1234,
            sig: null,
          }),
        }
      }
      throw new Error(`unexpected request ${key}`)
    })
    const publish = vi.fn(async (_input: {blobs: {cid?: string; data: Uint8Array}[]}) => ({cids: []}))
    return {request, publish} as any
  }

  const parentDocument = {
    type: 'document',
    document: {
      version: head,
      genesis,
      generationInfo: {genesis, generation: 10n},
      metadata: {},
      content: [paragraph('a'), paragraph('b')],
    },
  }
  const options = {account, path: '/notes/n1', childHmUrl: `hm://${account}/notes/n1`, signer}

  it('asks the daemon for the change on the version it read, then publishes the Change and Ref', async () => {
    const seedClient = client(parentDocument, [{type: 'MoveBlocks', blocks: ['x']}])
    expect(await autoLinkChildToParent({client: seedClient, ...options})).toBe(true)

    const keys = seedClient.request.mock.calls.map((call: unknown[]) => call[0])
    // The parent, the published child version, the parent's heads, and the change.
    expect(keys).toEqual(['Resource', 'Resource', 'ListChanges', 'PrepareDocumentChange'])
    const prepare = seedClient.request.mock.calls[3][1]
    expect(prepare).toMatchObject({account, path: '/notes', baseVersion: head})
    expect(prepare.changes).toHaveLength(2)
    expect(prepare.changes[0].op.value).toMatchObject({type: 'Embed', link: `${options.childHmUrl}?v=${head}&l`})
    const newBlockId = prepare.changes[0].op.value.id
    expect(prepare.changes[1]).toEqual({
      op: {case: 'moveBlock', value: {blockId: newBlockId, parent: '', leftSibling: 'b'}},
    })

    expect(seedClient.publish).toHaveBeenCalledTimes(1)
    const blobs = seedClient.publish.mock.calls[0][0].blobs
    expect(blobs).toHaveLength(2)
    const ref = cborDecode(blobs[1].data) as Record<string, any>
    expect(ref.path).toBe('/notes')
    expect(String(ref.heads[0])).toBe(blobs[0].cid)
    expect(String(ref.genesisBlob)).toBe(genesis)
  })

  it('returns the Card blobs unpublished, for the home too, so they go out with the child', async () => {
    const seedClient = client(parentDocument, [{type: 'MoveBlocks', blocks: ['x']}])
    const blobs = await parentPlacementBlobs({
      client: seedClient,
      signer,
      parentId: unpackHmId(`hm://${account}`)!,
      parentDocument: parentDocument.document as any,
      childId: unpackHmId(`hm://${account}/plan`)!,
      childVersion: genesis,
    })
    expect(blobs).toHaveLength(2)
    expect(seedClient.publish).not.toHaveBeenCalled()
    const prepare = seedClient.request.mock.calls.find((call: unknown[]) => call[0] === 'PrepareDocumentChange')[1]
    expect(prepare).toMatchObject({account, path: ''})
    expect(prepare.changes[0].op.value).toMatchObject({type: 'Embed', link: `hm://${account}/plan?v=${genesis}&l`})
    expect((cborDecode(blobs![1]!.data) as Record<string, any>).path ?? '').toBe('')
  })

  it('builds the card here, on the heads and later than them, when the daemon refuses the request', async () => {
    const refusal = new SeedClientError('HTTP 500 from PrepareDocumentChange', 500, '{"error":"[unknown] boom"}')
    const seedClient = client(parentDocument, [], refusal)
    expect(await autoLinkChildToParent({client: seedClient, ...options})).toBe(true)
    const blobs = seedClient.publish.mock.calls[0][0].blobs
    const change = cborDecode(blobs[0].data) as Record<string, any>
    expect(change.body.ops[1]).toMatchObject({type: 'MoveBlocks', blocks: ['a', 'b', expect.any(String)]})
    expect(change.deps.map(String)).toEqual([head])
    expect(Number(change.ts)).toBeGreaterThan(Date.parse('2026-01-01T00:00:01.5Z'))
  })

  it('publishes nothing when the daemon finds nothing to change', async () => {
    const seedClient = client(parentDocument, [])
    expect(await autoLinkChildToParent({client: seedClient, ...options})).toBe(false)
    expect(seedClient.publish).not.toHaveBeenCalled()
  })

  it('does nothing when the parent already links the child or is not a document', async () => {
    const linked = {
      ...parentDocument,
      document: {
        ...parentDocument.document,
        content: [
          {block: {id: 'e', type: 'Embed', link: options.childHmUrl, attributes: {view: 'Card'}}, children: []},
        ],
      },
    }
    for (const parent of [linked, {type: 'not-found'}]) {
      const seedClient = client(parent, [{type: 'x'}])
      expect(await autoLinkChildToParent({client: seedClient, ...options})).toBe(false)
      expect(seedClient.request).toHaveBeenCalledTimes(1)
      expect(seedClient.publish).not.toHaveBeenCalled()
    }
  })
})
