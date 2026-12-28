import {documentPlacementFixtures} from '../../../../packages/client/src/__fixtures__/document-placement'
import 'fake-indexeddb/auto'
import type {HMBlockNode, HMDocument, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {QueryClient} from '@tanstack/react-query'
import {queryKeys} from '@shm/shared/models/query-keys'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {_resetWebDocDraftDBForTesting, getWebDocDraft, putWebDocDraft} from './web-draft-db'

function makeId(uid: string, path: string[]): UnpackedHypermediaId {
  return {
    uid,
    path,
    id: `hm://${uid}${path.length ? '/' + path.join('/') : ''}`,
    version: null,
    blockRef: null,
    blockRange: null,
    hostname: null,
    scheme: 'hm',
    latest: false,
  } as UnpackedHypermediaId
}

function paragraph(id: string): HMBlockNode {
  return {
    block: {id, type: 'Paragraph', text: '', attributes: {}} as any,
    children: [],
  }
}

function embed(id: string, link: string, children: HMBlockNode[] = []): HMBlockNode {
  return {
    block: {id, type: 'Embed', link, attributes: {view: 'Card'}} as any,
    children,
  }
}

function makeDocument(id: UnpackedHypermediaId, content: HMBlockNode[] = []): HMDocument {
  return {
    id: id.id,
    account: id.uid,
    path: `/${(id.path || []).join('/')}`,
    version: 'parent-version',
    genesis: 'parent-genesis',
    generationInfo: {generation: 7n},
    metadata: {},
    content,
  } as unknown as HMDocument
}

describe('web document card cleanup', () => {
  beforeEach(async () => {
    vi.resetModules()
    _resetWebDocDraftDBForTesting()
  })

  afterEach(async () => {
    const mod = await import('./web-document-card-cleanup')
    mod.resetWebDocumentCardCleanupForTest()
    _resetWebDocDraftDBForTesting()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it.each([true, false])('recovers interrupted durable jobs or legacy snapshot jobs (%s)', async (durable) => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']})
    const job = {
      id: 'recover',
      deletedDocumentId: 'hm://alice/parent/child',
      parentDocumentId: 'hm://alice/parent',
      signingAccountUid: 'alice',
      state: 'publishing',
      attempts: 1,
      maxRetries: 3,
      createdAt: 1000,
      updatedAt: 1000,
    }
    const storage = new Map<string, string>()
    storage.set(
      'WebDocumentCardCleanupMachineSnapshot-v001',
      JSON.stringify({status: 'active', value: 'running', context: {jobs: [job], activeJobId: job.id}, children: {}}),
    )
    if (durable)
      storage.set('WebDocumentCardCleanupState-v001', JSON.stringify({coordinatorState: 'running', jobs: [job]}))
    const setItem = vi.fn((key: string, value: string) => storage.set(key, value))
    vi.stubGlobal('localStorage', {getItem: (key: string) => storage.get(key), setItem})
    const mod = await import('./web-document-card-cleanup')
    mod.startWebDocumentCardCleanupCoordinator({client: {request: vi.fn(async () => ({type: 'not-found'}))}} as any)
    await mod.runNextWebDocumentCardCleanupForTest()
    expect(mod.getWebDocumentCardCleanupSnapshot().jobs[0]?.state).toBe('skippedTerminal')
    expect(setItem.mock.calls.every(([key]) => key !== 'WebDocumentCardCleanupMachineSnapshot-v001')).toBe(true)
  })

  it.each(documentPlacementFixtures.filter((fixture) => fixture.covered))(
    'does not request parent write access for $name',
    async ({content}) => {
      const mod = await import('./web-document-card-cleanup')
      const parentId = makeId('alice', ['parent'])
      const childId = makeId('alice', ['parent', 'child'])
      const client = {
        request: vi.fn(async (key, id) => {
          if (key !== 'Resource') throw new Error('No parent write permission')
          return {type: 'document', document: makeDocument(id, id.id === parentId.id ? content : [])}
        }),
        publishDocument: vi.fn(),
      }
      await mod.enqueueWebDocumentCardCleanup(
        {
          operation: 'add',
          parentDocumentId: parentId.id,
          targetDocumentId: childId.id,
          signingAccountUid: 'child-writer',
        },
        {client} as any,
      )
      await mod.runNextWebDocumentCardCleanupForTest()
      expect(mod.getWebDocumentCardCleanupSnapshotForTest().jobs[0]?.state).toBe('done')
      expect(client.request.mock.calls.every(([key]) => key === 'Resource')).toBe(true)
      expect(client.publishDocument).not.toHaveBeenCalled()
    },
  )

  it.each([true, false])(
    'resolves permission for a redirected parent and ignores its old capability (allowed=%s)',
    async (allowed) => {
      const mod = await import('./web-document-card-cleanup')
      const requested = makeId('alice', ['parent'])
      const resolved = makeId('bob', ['moved-parent'])
      const child = makeId('alice', ['parent', 'child'])
      let published = false
      const client = {
        request: vi.fn(async (key, input) => {
          if (key === 'ListCapabilities')
            return {capabilities: allowed ? [{id: 'live-capability', delegate: 'alice'}] : []}
          if (input.id === requested.id) return {type: 'redirect', redirectTarget: resolved, republish: false}
          return {type: 'document', document: makeDocument(resolved, published ? [] : [embed('card', child.id)])}
        }),
        publishDocument: vi.fn(async () => {
          published = true
        }),
      }
      await mod.enqueueWebDocumentCardCleanup(
        {
          deletedDocumentId: child.id,
          parentDocumentId: requested.id,
          signingAccountUid: 'alice',
          capabilityId: 'old-capability',
        },
        {client} as any,
      )
      await mod.runNextWebDocumentCardCleanupForTest()
      expect(client.request).toHaveBeenCalledWith('ListCapabilities', {
        targetId: expect.objectContaining({id: resolved.id}),
      })
      if (allowed) {
        expect(client.publishDocument).toHaveBeenCalledWith(
          expect.objectContaining({account: 'bob', path: '/moved-parent', capability: 'live-capability'}),
        )
        expect(mod.getWebDocumentCardCleanupSnapshotForTest().jobs[0]?.state).toBe('done')
      } else {
        expect(client.publishDocument).not.toHaveBeenCalled()
        expect(mod.getWebDocumentCardCleanupSnapshotForTest().jobs[0]?.failureReason).toBe('permission_denied')
      }
    },
  )

  it('acknowledges enqueue before parent execution and exposes retry and dismiss', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']})
    const mod = await import('./web-document-card-cleanup')
    const client = {
      request: vi.fn(async () => {
        throw new Error('offline')
      }),
    }
    const result = await mod.enqueueWebDocumentCardCleanup(
      {deletedDocumentId: 'hm://alice/parent/child', signingAccountUid: 'alice'},
      {client} as any,
    )
    expect(result.enqueued).toBe(true)
    expect(mod.getWebDocumentCardCleanupSnapshot().jobs[0]?.state).not.toBe('retryScheduled')
    await mod.runNextWebDocumentCardCleanupForTest()
    expect(mod.getWebDocumentCardCleanupSnapshot().jobs[0]?.state).toBe('retryScheduled')

    for (let attempt = 0; attempt < 3; attempt++) {
      const nextRunAt = mod.getWebDocumentCardCleanupSnapshot().jobs[0]!.nextRunAt!
      await mod.runNextWebDocumentCardCleanupForTest({now: () => nextRunAt})
    }
    expect(mod.getWebDocumentCardCleanupSnapshot().jobs[0]?.state).toBe('failedNeedsAttention')
    await mod.retryWebDocumentCardCleanup(result.jobId!)
    expect(mod.getWebDocumentCardCleanupSnapshot().jobs[0]).toMatchObject({attempts: 0})
    for (let attempt = 0; attempt < 4; attempt++) {
      const nextRunAt = mod.getWebDocumentCardCleanupSnapshot().jobs[0]!.nextRunAt || Date.now()
      await mod.runNextWebDocumentCardCleanupForTest({now: () => nextRunAt})
    }
    await mod.dismissWebDocumentCardCleanup(result.jobId!)
    expect(mod.getWebDocumentCardCleanupSnapshot().jobs).toHaveLength(1)
    expect(mod.getWebDocumentCardCleanupSnapshot().jobs[0]).toMatchObject({
      state: 'dismissed',
      dismissedAt: Date.now(),
      lastError: 'offline',
      attempts: 4,
    })
    await mod.clearDismissedWebDocumentCardCleanup()
    expect(mod.getWebDocumentCardCleanupSnapshot().jobs).toEqual([])
  })
  it('publishes the parent baseline then rebases its web draft', async () => {
    const parentId = makeId('alice', ['parent'])
    const deletedId = makeId('alice', ['parent', 'child'])
    await putWebDocDraft({
      draftId: 'parent-draft',
      docId: parentId.id,
      signingAccountId: 'alice',
      content: [paragraph('before'), embed('card', deletedId.id, [paragraph('nested')]), paragraph('after')],
      metadata: {name: 'Parent'},
      deps: ['parent-version'],
      baseBlocks: [paragraph('before'), embed('card', deletedId.id, [paragraph('nested')]), paragraph('after')],
      navigation: null,
      locationUid: null,
      locationPath: null,
      editUid: 'alice',
      editPath: ['parent'],
      cursorPosition: 5,
    })

    const base = makeDocument(parentId, [
      paragraph('before'),
      embed('card', deletedId.id, [paragraph('nested')]),
      paragraph('after'),
    ])
    const published = {
      ...makeDocument(parentId, [paragraph('before'), paragraph('nested'), paragraph('after')]),
      version: 'new-version',
    }
    const client = {
      request: vi
        .fn()
        .mockResolvedValueOnce({type: 'document', document: base})
        .mockResolvedValue({type: 'document', document: published}),
      publishDocument: vi.fn(),
    }
    const mod = await import('./web-document-card-cleanup')

    await mod.enqueueWebDocumentCardCleanup({deletedDocumentId: deletedId.id, signingAccountUid: 'alice'}, {
      client,
    } as any)
    await mod.runNextWebDocumentCardCleanupForTest({now: () => 1_000})

    expect(mod.getWebDocumentCardCleanupSnapshot().jobs[0]?.lastError).toBeUndefined()
    const draft = await getWebDocDraft('parent-draft')
    expect(draft?.content.map((node) => node.block.id)).toEqual(['before', 'nested', 'after'])
    expect(client.request).toHaveBeenCalledTimes(3)
    expect(client.publishDocument).toHaveBeenCalledOnce()
    expect(draft?.deps).toEqual(['new-version'])
    expect(draft?.baseBlocks).toEqual(published.content)
    expect(mod.getWebDocumentCardCleanupSnapshotForTest().jobs[0]).toMatchObject({
      state: 'done',
      publishedVersion: 'new-version',
    })
  })

  it('publishes an add against the published parent before reapplying it to an existing draft', async () => {
    const parentId = makeId('alice', ['add-parent'])
    const childId = makeId('alice', ['add-parent', 'child'])
    await putWebDocDraft({
      draftId: 'parent-draft-add',
      docId: parentId.id,
      signingAccountId: 'alice',
      content: [paragraph('published'), paragraph('unpublished-text')],
      baseBlocks: [paragraph('published')],
      mineTouchedIds: ['unpublished-text'],
      metadata: {name: 'Parent draft'},
      deps: ['parent-version'],
      navigation: null,
      locationUid: null,
      locationPath: null,
      editUid: 'alice',
      editPath: ['add-parent'],
      cursorPosition: 5,
    })
    let publishedCard: HMBlockNode | null = null
    const client = {
      request: vi.fn(async () => ({
        type: 'document',
        document: {
          ...makeDocument(parentId, [paragraph('published'), ...(publishedCard ? [publishedCard] : [])]),
          version: publishedCard ? 'included-version' : 'parent-version',
        },
      })),
      publishDocument: vi.fn(async (input: any) => {
        const block = input.changes.find((change: any) => change.op.case === 'replaceBlock')?.op.value
        publishedCard = block ? ({block, children: []} as any) : null
      }),
    }
    const mod = await import('./web-document-card-cleanup')

    await mod.enqueueWebDocumentCardCleanup(
      {operation: 'add', parentDocumentId: parentId.id, targetDocumentId: childId.id, signingAccountUid: 'alice'},
      {client} as any,
    )
    await mod.runNextWebDocumentCardCleanupForTest({now: () => 1_000})

    expect(client.publishDocument).toHaveBeenCalledTimes(1)
    const publishedBlockId = (client.publishDocument.mock.calls[0] as any)[0].changes[0].op.value.blockId
    const draft = await getWebDocDraft('parent-draft-add')
    expect(draft?.content.map((node) => node.block.id)).toEqual(['published', publishedBlockId, 'unpublished-text'])
    expect(draft?.content[1]?.block).toMatchObject({type: 'Embed', link: `${childId.id}?v=parent-version&l`})
    expect(draft?.deps).toEqual(['included-version'])
    expect(draft?.baseBlocks?.map((node) => node.block.id)).toEqual(['published', publishedBlockId])
    expect(mod.getWebDocumentCardCleanupSnapshotForTest().jobs[0]).toMatchObject({
      state: 'done',
      publishedVersion: 'included-version',
      cardBlockId: publishedBlockId,
    })
  })

  it('converts stored draft cards to real cards in place and keeps other draft cards', async () => {
    const parentId = makeId('alice', ['conv-parent'])
    const childId = makeId('alice', ['conv-parent', 'child'])
    const draftCard = (id: string, draftId: string): HMBlockNode => ({
      block: {id, type: 'Embed', link: '', attributes: {view: 'Card', draftId}} as any,
      children: [],
    })
    await putWebDocDraft({
      draftId: 'parent-draft-conv',
      docId: parentId.id,
      signingAccountId: 'alice',
      content: [
        paragraph('published'),
        draftCard('temp-card', 'child-draft'),
        draftCard('dup-card', 'child-draft'),
        draftCard('other-card', 'other-draft'),
      ],
      baseBlocks: [paragraph('published')],
      mineTouchedIds: [],
      metadata: {name: 'Parent draft'},
      deps: ['parent-version'],
      navigation: null,
      locationUid: null,
      locationPath: null,
      editUid: 'alice',
      editPath: ['conv-parent'],
      cursorPosition: 5,
    })
    let publishedCard: HMBlockNode | null = null
    const client = {
      request: vi.fn(async () => ({
        type: 'document',
        document: {
          ...makeDocument(parentId, [paragraph('published'), ...(publishedCard ? [publishedCard] : [])]),
          version: publishedCard ? 'included-version' : 'parent-version',
        },
      })),
      publishDocument: vi.fn(async () => {
        publishedCard = {
          block: {id: 'temp-card', type: 'Embed', link: childId.id, attributes: {view: 'Card'}},
          children: [],
        } as any
      }),
    }
    const mod = await import('./web-document-card-cleanup')

    await mod.enqueueWebDocumentCardCleanup(
      {
        operation: 'add',
        parentDocumentId: parentId.id,
        targetDocumentId: childId.id,
        childDraftId: 'child-draft',
        signingAccountUid: 'alice',
      },
      {client} as any,
    )
    await mod.runNextWebDocumentCardCleanupForTest({now: () => 1_000})

    expect(client.publishDocument).toHaveBeenCalledTimes(1)
    const move = (client.publishDocument.mock.calls[0] as any)[0].changes.find(
      (change: any) => change.op.case === 'moveBlock',
    )
    expect(move.op.value).toMatchObject({blockId: 'temp-card', parent: '', leftSibling: 'published'})
    const draft = await getWebDocDraft('parent-draft-conv')
    // Both copies of the child card are converted in place, not deduplicated.
    expect(draft?.content.map((node) => node.block.id)).toEqual(['published', 'temp-card', 'dup-card', 'other-card'])
    expect(draft?.content[1]?.block).toMatchObject({type: 'Embed', link: `${childId.id}?v=parent-version&l`})
    expect((draft?.content[1]?.block as any).attributes?.draftId).toBeUndefined()
    expect((draft?.content[2]?.block as any).attributes?.draftId).toBeUndefined()
    expect(draft?.content[2]?.block).toMatchObject({type: 'Embed', link: `${childId.id}?v=parent-version&l`})
    expect((draft?.content[3]?.block as any).attributes?.draftId).toBe('other-draft')
  })

  it('appends the published card at the root end even when the draft card is nested', async () => {
    const parentId = makeId('alice', ['nested-parent'])
    const childId = makeId('alice', ['nested-parent', 'child'])
    const draftCard = (id: string, draftId: string): HMBlockNode => ({
      block: {id, type: 'Embed', link: '', attributes: {view: 'Card', draftId}} as any,
      children: [],
    })
    await putWebDocDraft({
      draftId: 'parent-draft-nested',
      docId: parentId.id,
      signingAccountId: 'alice',
      content: [
        paragraph('published'),
        paragraph('tail'),
        {...paragraph('group'), children: [draftCard('temp-card', 'child-draft')]},
      ],
      baseBlocks: [paragraph('published'), paragraph('tail')],
      metadata: {name: 'Parent draft'},
      deps: ['parent-version'],
      navigation: null,
      locationUid: null,
      locationPath: null,
      editUid: 'alice',
      editPath: ['nested-parent'],
      cursorPosition: 5,
    })
    let publishedCard: HMBlockNode | null = null
    const client = {
      request: vi.fn(async () => ({
        type: 'document',
        document: {
          ...makeDocument(parentId, [
            paragraph('published'),
            paragraph('tail'),
            ...(publishedCard ? [publishedCard] : []),
          ]),
          version: publishedCard ? 'included-version' : 'parent-version',
        },
      })),
      publishDocument: vi.fn(async () => {
        publishedCard = {
          block: {id: 'temp-card', type: 'Embed', link: childId.id, attributes: {view: 'Card'}},
          children: [],
        } as any
      }),
    }
    const mod = await import('./web-document-card-cleanup')
    await mod.enqueueWebDocumentCardCleanup(
      {
        operation: 'add',
        parentDocumentId: parentId.id,
        targetDocumentId: childId.id,
        childDraftId: 'child-draft',
        signingAccountUid: 'alice',
      },
      {client} as any,
    )
    await mod.runNextWebDocumentCardCleanupForTest({now: () => 1_000})

    const move = (client.publishDocument.mock.calls[0] as any)[0].changes.find(
      (change: any) => change.op.case === 'moveBlock',
    )
    expect(move.op.value).toMatchObject({blockId: 'temp-card', parent: '', leftSibling: 'tail'})
    const draft = await getWebDocDraft('parent-draft-nested')
    expect(draft?.content.map((node) => node.block.id)).toEqual(['published', 'tail', 'group'])
    expect(draft?.content[2]?.children?.map((node) => node.block.id)).toEqual(['temp-card'])
    expect((draft?.content[2]?.children?.[0]?.block as any).attributes?.draftId).toBeUndefined()
    expect(draft?.content[2]?.children?.[0]?.block).toMatchObject({
      type: 'Embed',
      link: `${childId.id}?v=parent-version&l`,
    })
  })

  it('does not add the card to the draft when the child draft was already removed', async () => {
    const parentId = makeId('alice', ['removed-parent'])
    const childId = makeId('alice', ['removed-parent', 'child'])
    await putWebDocDraft({
      draftId: 'parent-draft-removed',
      docId: parentId.id,
      signingAccountId: 'alice',
      content: [paragraph('published'), paragraph('tail')],
      baseBlocks: [paragraph('published'), paragraph('tail')],
      removedChildDraftIds: ['child-draft'],
      metadata: {name: 'Parent draft'},
      deps: ['parent-version'],
      navigation: null,
      locationUid: null,
      locationPath: null,
      editUid: 'alice',
      editPath: ['removed-parent'],
      cursorPosition: 5,
    })
    let publishedCard: HMBlockNode | null = null
    const client = {
      request: vi.fn(async () => ({
        type: 'document',
        document: {
          ...makeDocument(parentId, [
            paragraph('published'),
            paragraph('tail'),
            ...(publishedCard ? [publishedCard] : []),
          ]),
          version: publishedCard ? 'included-version' : 'parent-version',
        },
      })),
      publishDocument: vi.fn(async (input: any) => {
        const block = input.changes.find((change: any) => change.op.case === 'replaceBlock')?.op.value
        publishedCard = block ? ({block, children: []} as any) : null
      }),
    }
    const mod = await import('./web-document-card-cleanup')
    await mod.enqueueWebDocumentCardCleanup(
      {
        operation: 'add',
        parentDocumentId: parentId.id,
        targetDocumentId: childId.id,
        childDraftId: 'child-draft',
        signingAccountUid: 'alice',
      },
      {client} as any,
    )
    await mod.runNextWebDocumentCardCleanupForTest({now: () => 1_000})

    const draft = await getWebDocDraft('parent-draft-removed')
    expect(draft?.content.map((node) => node.block.id)).toEqual(['published', 'tail'])
  })

  it('forwards conflicted block ids to the dispatched draft_externally_modified event', async () => {
    const parentId = makeId('alice', ['conflict-parent'])
    const childId = makeId('alice', ['conflict-parent', 'child'])
    const localEdit: HMBlockNode = {
      block: {id: 'published', type: 'Paragraph', text: 'local edit', attributes: {}} as any,
      children: [],
    }
    const remoteEdit: HMBlockNode = {
      block: {id: 'published', type: 'Paragraph', text: 'remote edit', attributes: {}} as any,
      children: [],
    }
    await putWebDocDraft({
      draftId: 'parent-draft-conflict',
      docId: parentId.id,
      signingAccountId: 'alice',
      content: [localEdit],
      baseBlocks: [paragraph('published')],
      metadata: {name: 'Parent draft'},
      deps: ['parent-version'],
      navigation: null,
      locationUid: null,
      locationPath: null,
      editUid: 'alice',
      editPath: ['conflict-parent'],
      cursorPosition: 5,
    })
    let publishedCard: HMBlockNode | null = null
    const client = {
      request: vi.fn(async () => ({
        type: 'document',
        document: {
          ...makeDocument(parentId, [remoteEdit, ...(publishedCard ? [publishedCard] : [])]),
          version: publishedCard ? 'included-version' : 'parent-version',
        },
      })),
      publishDocument: vi.fn(async (input: any) => {
        const block = input.changes.find((change: any) => change.op.case === 'replaceBlock')?.op.value
        publishedCard = block ? ({block, children: []} as any) : null
      }),
    }
    const mod = await import('./web-document-card-cleanup')
    const events: any[] = []
    const unsubscribe = mod.subscribeWebDraftExternallyModified((event) => events.push(event))
    try {
      await mod.enqueueWebDocumentCardCleanup(
        {
          operation: 'add',
          parentDocumentId: parentId.id,
          targetDocumentId: childId.id,
          childDraftId: 'child-draft',
          signingAccountUid: 'alice',
        },
        {client} as any,
      )
      await mod.runNextWebDocumentCardCleanupForTest({now: () => 1_000})
      // BroadcastChannel delivery is a macrotask; let it flush before asserting.
      await new Promise((resolve) => setTimeout(resolve, 10))
    } finally {
      unsubscribe()
    }
    const modified = events.find((event) => event.type === 'web_draft_externally_modified')
    expect(modified?.conflictedBlockIds).toEqual(['published'])
    const draft = await getWebDocDraft('parent-draft-conflict')
    expect(draft?.content.map((node) => node.block.id)).toEqual([
      'published',
      (publishedCard as HMBlockNode | null)?.block.id,
    ])
    expect((draft?.content[0]?.block as {text?: string}).text).toBe('local edit')
  })

  it('includes a child even when an unrelated web link cannot be resolved', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new Error('offline'))),
    )
    const parentId = makeId('alice', ['external-link-parent'])
    const childId = makeId('alice', ['external-link-parent', 'child'])
    let publishedCard: HMBlockNode | null = null
    const externalLink = embed('external', 'https://example.invalid/document')
    const client = {
      request: vi.fn(async () => ({
        type: 'document',
        document: {
          ...makeDocument(parentId, [externalLink, ...(publishedCard ? [publishedCard] : [])]),
          version: publishedCard ? 'included-version' : 'parent-version',
        },
      })),
      publishDocument: vi.fn(async (input: any) => {
        const block = input.changes.find((change: any) => change.op.case === 'replaceBlock')?.op.value
        publishedCard = block ? ({block, children: []} as HMBlockNode) : null
      }),
    }
    const mod = await import('./web-document-card-cleanup')

    await mod.enqueueWebDocumentCardCleanup(
      {operation: 'add', parentDocumentId: parentId.id, targetDocumentId: childId.id, signingAccountUid: 'alice'},
      {client} as any,
    )
    await mod.runNextWebDocumentCardCleanupForTest({now: () => 1_000})

    expect(client.publishDocument).toHaveBeenCalledOnce()
    expect(mod.getWebDocumentCardCleanupSnapshotForTest().jobs[0]).toMatchObject({state: 'done'})
  })

  it('publishes planned changes when the parent has no web draft', async () => {
    const parentId = makeId('bob', ['parent'])
    const deletedId = makeId('bob', ['parent', 'child'])
    const client = {
      request: vi.fn(async () => ({
        type: 'document',
        document: makeDocument(parentId, [
          paragraph('before'),
          embed('card', `${deletedId.id}#block`, [paragraph('nested')]),
          paragraph('after'),
        ]),
      })),
      publishDocument: vi.fn(async () => {
        client.request.mockResolvedValue({
          type: 'document',
          document: {
            ...makeDocument(parentId, [paragraph('before'), paragraph('nested'), paragraph('after')]),
            version: 'new-version',
          },
        })
      }),
    }
    const mod = await import('./web-document-card-cleanup')

    await mod.enqueueWebDocumentCardCleanup({deletedDocumentId: deletedId.id, signingAccountUid: 'bob'}, {
      client,
    } as any)
    await mod.runNextWebDocumentCardCleanupForTest({now: () => 1_000})

    expect(client.publishDocument).toHaveBeenCalledTimes(1)
    const publishInput = (client.publishDocument.mock.calls[0] as any[] | undefined)?.[0]
    expect(publishInput).toMatchObject({
      account: 'bob',
      signerAccountUid: 'bob',
      path: '/parent',
      baseVersion: 'parent-version',
      genesis: 'parent-genesis',
      capability: undefined,
    })
    const changes = publishInput.changes
    expect(changes.map((change: any) => change.op.case)).toEqual(['moveBlock', 'deleteBlock'])
    expect(mod.getWebDocumentCardCleanupSnapshotForTest().jobs[0]?.state).toBe('done')
  })

  it('refreshes inactive parent and draft queries before returning from a child', async () => {
    const queryClient = new QueryClient({defaultOptions: {queries: {refetchOnMount: false, staleTime: Infinity}}})
    const {registerQueryClient} = await import('@shm/shared/models/query-client')
    registerQueryClient(queryClient)
    const parentId = makeId('alice', ['inactive-parent'])
    const childId = makeId('alice', ['inactive-parent', 'child'])
    const base = makeDocument(parentId, [paragraph('text')])
    const published = {...base, version: 'new-version', content: [...base.content!, embed('card', childId.id)]}
    await putWebDocDraft({
      draftId: 'inactive-parent-draft',
      docId: parentId.id,
      signingAccountId: 'alice',
      content: base.content!,
      metadata: {},
      deps: [base.version],
      baseBlocks: base.content,
      navigation: null,
      locationUid: null,
      locationPath: null,
      editUid: 'alice',
      editPath: ['inactive-parent'],
      cursorPosition: null,
    })
    let current = base
    const entityKey = [queryKeys.ENTITY, parentId.id, undefined, false]
    const draftKey = ['web-doc-draft', parentId.id, 'alice', null]
    await queryClient.fetchQuery({queryKey: entityKey, queryFn: async () => current})
    await queryClient.fetchQuery({queryKey: draftKey, queryFn: () => getWebDocDraft('inactive-parent-draft')})
    const mod = await import('./web-document-card-cleanup')
    await mod.enqueueWebDocumentCardCleanup(
      {
        operation: 'add',
        parentDocumentId: parentId.id,
        targetDocumentId: childId.id,
        signingAccountUid: 'alice',
      },
      {
        client: {
          request: vi.fn(async () => ({type: 'document', document: current})),
          publishDocument: vi.fn(async () => {
            current = published
          }),
        },
      } as any,
    )
    await mod.runNextWebDocumentCardCleanupForTest()
    expect(mod.getWebDocumentCardCleanupSnapshot().jobs[0]?.state).toBe('done')
    await vi.waitFor(() => {
      expect(queryClient.getQueryData(entityKey)).toEqual(published)
      const restoredDraft = queryClient.getQueryData<any>(draftKey)
      expect(restoredDraft?.deps).toEqual(['new-version'])
      expect(restoredDraft?.baseBlocks).toEqual(published.content)
      expect(restoredDraft?.content).toEqual(published.content)
    })
    queryClient.clear()
  })

  it('invalidates published cache instead of inventing an unverified version', async () => {
    const queryClient = new QueryClient()
    const {registerQueryClient} = await import('@shm/shared/models/query-client')
    registerQueryClient(queryClient)
    const parentId = makeId('bob', ['parent'])
    const deletedId = makeId('bob', ['parent', 'child'])
    const parentDocument = makeDocument(parentId, [
      paragraph('before'),
      embed('card', deletedId.id, [paragraph('nested')]),
      paragraph('after'),
    ])
    queryClient.setQueryData([queryKeys.ENTITY, parentId.id, undefined, false], {
      type: 'document',
      id: parentId,
      document: parentDocument,
    })
    const client = {
      request: vi.fn(async () => ({
        type: 'document',
        id: parentId,
        document: parentDocument,
      })),
      publishDocument: vi.fn(async () => undefined),
    }
    const mod = await import('./web-document-card-cleanup')

    await mod.enqueueWebDocumentCardCleanup({deletedDocumentId: deletedId.id, signingAccountUid: 'bob'}, {
      client,
    } as any)
    await mod.runNextWebDocumentCardCleanupForTest({now: () => 1_000})

    const cached = queryClient.getQueryData<any>([queryKeys.ENTITY, parentId.id, undefined, false])
    expect(cached.document).toEqual(parentDocument)
    expect(queryClient.getQueryState([queryKeys.ENTITY, parentId.id, undefined, false])?.isInvalidated).toBe(true)
    expect(mod.getWebDocumentCardCleanupSnapshot().jobs[0]?.state).toBe('retryScheduled')
  })

  it('add-cards publishes all cards in one publish and records added/skipped targets', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']})
    const parentId = makeId('alice', [])
    const about = makeId('alice', ['about'])
    const projects = makeId('alice', ['projects'])
    let published = false
    const client = {
      request: vi.fn(async (key: string, input: any) => {
        if (key === 'Resource' && (input.id === about.id || input.id === projects.id))
          return {type: 'document', document: {version: 'child-version', metadata: {}}}
        if (key === 'Resource' && input.id === parentId.id) {
          return {
            type: 'document',
            document: {
              ...makeDocument(parentId, [
                paragraph('intro'),
                ...(published ? [embed('card-about', about.id), embed('card-projects', projects.id)] : []),
              ]),
              version: published ? 'new-version' : 'parent-version',
            },
          }
        }
        return {type: 'document', document: {version: 'child-version', metadata: {}}}
      }),
      publishDocument: vi.fn(async () => {
        published = true
      }),
    }
    const mod = await import('./web-document-card-cleanup')
    await mod.enqueueWebDocumentCardCleanup(
      {
        operation: 'add-cards',
        parentDocumentId: parentId.id,
        signingAccountUid: 'alice',
        targetDocumentIds: [about.id, projects.id],
      },
      {client} as any,
    )
    await mod.runNextWebDocumentCardCleanupForTest({now: () => 1_000})
    expect(client.publishDocument).toHaveBeenCalledTimes(1)
    const job = mod.getWebDocumentCardCleanupSnapshotForTest().jobs[0]!
    expect(job.state).toBe('done')
    expect(job.addedTargetIds).toEqual([about.id, projects.id])
    expect(job.skippedTargetIds).toEqual([])
    expect(job.cardTargets).toHaveLength(2)
  })

  it('add-cards skips non-document targets without throwing', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']})
    const parentId = makeId('alice', [])
    const about = makeId('alice', ['about'])
    const nonDoc = makeId('alice', ['missing'])
    let published = false
    const client = {
      request: vi.fn(async (key: string, input: any) => {
        if (key === 'Resource' && input.id === nonDoc.id) return {type: 'not-found'}
        if (key === 'Resource' && input.id === about.id)
          return {type: 'document', document: {version: 'child-version', metadata: {}}}
        if (key === 'Resource' && input.id === parentId.id) {
          return {
            type: 'document',
            document: {
              ...makeDocument(parentId, [paragraph('intro'), ...(published ? [embed('card-about', about.id)] : [])]),
              version: published ? 'new-version' : 'parent-version',
            },
          }
        }
        return {type: 'document', document: {version: 'child-version', metadata: {}}}
      }),
      publishDocument: vi.fn(async () => {
        published = true
      }),
    }
    const mod = await import('./web-document-card-cleanup')
    await mod.enqueueWebDocumentCardCleanup(
      {
        operation: 'add-cards',
        parentDocumentId: parentId.id,
        signingAccountUid: 'alice',
        targetDocumentIds: [about.id, nonDoc.id],
      },
      {client} as any,
    )
    await mod.runNextWebDocumentCardCleanupForTest({now: () => 1_000})
    const job = mod.getWebDocumentCardCleanupSnapshotForTest().jobs[0]!
    expect(job.state).toBe('done')
    expect(job.addedTargetIds).toEqual([about.id])
    expect(job.skippedTargetIds).toEqual([nonDoc.id])
  })
})
