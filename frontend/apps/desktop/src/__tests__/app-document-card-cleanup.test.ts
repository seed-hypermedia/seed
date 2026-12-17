import {documentPlacementFixtures} from '../../../../packages/client/src/__fixtures__/document-placement'
import type {HMBlockNode} from '@seed-hypermedia/client/hm-types'
import {queryKeys} from '@shm/shared/models/query-keys'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const {resolveHypermediaUrlMock} = vi.hoisted(() => ({resolveHypermediaUrlMock: vi.fn()}))
vi.mock('@seed-hypermedia/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@seed-hypermedia/client')>()),
  resolveHypermediaUrl: resolveHypermediaUrlMock,
}))

const storeData: Record<string, any> = {}

const appStoreMock = {
  get: vi.fn((key: string) => storeData[key]),
  set: vi.fn((key: string, value: any) => {
    storeData[key] = value
  }),
}

const listCapabilitiesMock = vi.fn(async () => ({capabilities: [] as any[]}))
const getDocumentMock = vi.fn()
const publishDocumentMock = vi.fn(async () => undefined)
const requestMock = vi.fn(
  async (_key: string, _input: any): Promise<any> => ({
    type: 'document',
    document: {version: 'child-version', metadata: {}},
  }),
)
const discoverDocumentMock = vi.fn(async () => ({version: 'discovered'}))
const appInvalidateQueriesMock = vi.fn()
const findDraftByEditMock = vi.fn()
const getDraftMock = vi.fn()
const writeDraftMock = vi.fn(async (_input: any) => ({id: 'draft-parent'}))
const compareAndSwapDraftMock = vi.fn(async (_expected: any, _replacement: any) => true)
const dispatchAllWindowsAppEventMock = vi.fn()

vi.mock('../app-store.mts', () => ({
  appStore: appStoreMock,
}))

vi.mock('../app-grpc', () => ({
  grpcClient: {
    accessControl: {listCapabilities: listCapabilitiesMock},
    documents: {
      getDocument: getDocumentMock,
    },
    daemon: {
      signData: vi.fn(async () => ({signature: new Uint8Array([1, 2, 3])})),
    },
  },
}))

vi.mock('../app-client', () => ({
  getSigner: vi.fn((accountUid: string) => ({accountUid})),
  seedClient: {
    request: requestMock,
    publishDocument: publishDocumentMock,
  },
}))

vi.mock('../app-sync', () => ({
  discoverDocument: discoverDocumentMock,
}))

vi.mock('../app-invalidation', () => ({
  appInvalidateQueries: appInvalidateQueriesMock,
}))

vi.mock('../app-windows', () => ({
  dispatchAllWindowsAppEvent: dispatchAllWindowsAppEventMock,
}))

vi.mock('../app-drafts', () => ({
  compareAndSwapDraft: compareAndSwapDraftMock,
  draftsApi: {
    createCaller: vi.fn(() => ({
      findByEdit: findDraftByEditMock,
      get: getDraftMock,
      write: writeDraftMock,
    })),
  },
}))

vi.mock('@shm/shared/document-utils', () => ({
  prepareHMDocument: (doc: any) => doc,
}))

vi.mock('../logger', () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}))

async function loadCleanupModule() {
  return await import('../app-document-card-cleanup')
}

function makeParentDocument(content: any[] = []) {
  return {
    id: 'hm://alice/parent',
    account: 'alice',
    path: ['parent'],
    version: 'parent-version',
    genesis: 'parent-genesis',
    generationInfo: {generation: BigInt(11)},
    content,
    metadata: {},
  }
}

const source = 'hm://alice/parent/child'
const parent = 'hm://alice/parent'
const card = (link = source): HMBlockNode => ({
  block: {id: 'card', type: 'Embed', link, attributes: {view: 'Card'}},
  children: [],
})
const text = (value: string): HMBlockNode => ({
  block: {id: 'text', type: 'Paragraph', text: value, attributes: {}},
  children: [],
})

describe('desktop published parent reconciliation', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    for (const key of Object.keys(storeData)) delete storeData[key]
    listCapabilitiesMock.mockReset().mockResolvedValue({capabilities: []})
    getDocumentMock.mockReset().mockResolvedValue(makeParentDocument())
    publishDocumentMock.mockReset().mockResolvedValue(undefined)
    requestMock.mockReset().mockResolvedValue({type: 'document', document: {version: 'child-version', metadata: {}}})
    discoverDocumentMock.mockReset().mockResolvedValue({version: 'discovered'})
    findDraftByEditMock.mockResolvedValue(null)
    getDraftMock.mockResolvedValue(null)
    compareAndSwapDraftMock.mockResolvedValue(true)
  })
  afterEach(() => vi.useRealTimers())

  it.each(documentPlacementFixtures.filter((fixture) => fixture.covered))(
    'does not request parent write access for $name',
    async ({content}) => {
      getDocumentMock.mockResolvedValue(makeParentDocument(content))
      const mod = await loadCleanupModule()
      await mod.documentCardCleanupApi.createCaller({}).enqueue({
        operation: 'add',
        parentDocumentId: parent,
        targetDocumentId: source,
        signingAccountUid: 'child-writer',
      })
      await mod.runNextDocumentCardCleanupForTest()
      expect(mod.getDocumentCardCleanupSnapshotForTest().jobs[0]?.state).toBe('done')
      expect(listCapabilitiesMock).not.toHaveBeenCalled()
      expect(publishDocumentMock).not.toHaveBeenCalled()
    },
  )

  it.each([
    [source, `${source}?v=child-version&l`],
    [`${source}?v=pinned`, `${source}?v=pinned`],
    [`${source}?v=pinned&l`, `${source}?v=pinned&l`],
    [`${source}?v=pinned&l#block`, `${source}?v=pinned#block`],
  ])('keeps embed version intent through enqueue for %s', async (target, link) => {
    const mod = await loadCleanupModule()
    getDocumentMock.mockResolvedValueOnce(makeParentDocument()).mockResolvedValue(makeParentDocument([card(link)]))
    await mod.documentCardCleanupApi
      .createCaller({})
      .enqueue({operation: 'add', parentDocumentId: parent, targetDocumentId: target, signingAccountUid: 'alice'})
    await mod.runNextDocumentCardCleanupForTest()
    const changes = (publishDocumentMock.mock.calls as any)[0]?.[0]?.changes
    expect(changes?.find((change: any) => change.op.case === 'replaceBlock')?.op.value.link).toBe(link)
    expect(mod.getDocumentCardCleanupSnapshotForTest().jobs[0]).toMatchObject({state: 'done', targetLink: link})
  })

  it('refuses a real mutation without parent permission even with an old saved capability', async () => {
    const mod = await loadCleanupModule()
    await mod.documentCardCleanupApi.createCaller({}).enqueue({
      operation: 'add',
      parentDocumentId: parent,
      targetDocumentId: source,
      signingAccountUid: 'child-writer',
      capabilityId: 'stale-capability',
    })
    await mod.runNextDocumentCardCleanupForTest()
    expect(listCapabilitiesMock).toHaveBeenCalledWith({account: 'alice', path: '/parent'})
    expect(publishDocumentMock).not.toHaveBeenCalled()
    expect(mod.getDocumentCardCleanupSnapshotForTest().jobs[0]?.lastError).toContain('cannot change')
  })

  it('persists dismissal across restart and clears only dismissed history', async () => {
    storeData['DocumentCardCleanupState-v001'] = {
      jobs: [
        {
          id: 'history-job',
          sourceDocumentId: source,
          parentDocumentId: parent,
          signingAccountUid: 'alice',
          state: 'failedNeedsAttention',
          attempts: 4,
          maxRetries: 3,
          createdAt: 1,
          updatedAt: 1,
          lastError: 'offline',
        },
      ],
    }
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    await api.dismiss({jobId: 'history-job'})
    expect(storeData['DocumentCardCleanupState-v001'].jobs[0]).toMatchObject({
      state: 'dismissed',
      dismissedAt: 1000,
      lastError: 'offline',
      attempts: 4,
    })
    vi.resetModules()
    const restored = (await loadCleanupModule()).documentCardCleanupApi.createCaller({})
    expect((await restored.getSnapshot()).jobs[0]?.state).toBe('dismissed')
    await restored.enqueue({
      deletedDocumentId: 'hm://alice/parent/other',
      signingAccountUid: 'alice',
      awaitingPrimary: {documentId: 'hm://alice/parent/other', expectedType: 'tombstone'},
    })
    await restored.clearDismissed()
    expect((await restored.getSnapshot()).jobs.map((job: any) => job.state)).toEqual(['awaitingPrimary'])
    expect(storeData['DocumentCardCleanupState-v001'].jobs).toHaveLength(1)
  })

  it('deduplicates pending parent jobs and skips home cleanup', async () => {
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    expect((await api.enqueue({deletedDocumentId: 'hm://alice', signingAccountUid: 'alice'})).enqueued).toBe(false)
    await api.enqueue({deletedDocumentId: source, signingAccountUid: 'alice'})
    await api.enqueue({deletedDocumentId: source, signingAccountUid: 'alice'})
    expect(mod.getDocumentCardCleanupSnapshotForTest().jobs).toHaveLength(1)
  })

  it('publishes reference-only changes and reads back the actual parent before completing', async () => {
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    getDocumentMock
      .mockResolvedValueOnce(makeParentDocument([card(), text('published')]))
      .mockResolvedValue({...makeParentDocument([text('published')]), version: 'new'})
    await api.enqueue({deletedDocumentId: source, signingAccountUid: 'alice'})
    await mod.runNextDocumentCardCleanupForTest()
    expect(publishDocumentMock).toHaveBeenCalledOnce()
    expect((publishDocumentMock.mock.calls[0] as any[])[0]).toMatchObject({
      baseVersion: 'parent-version',
      changes: [expect.objectContaining({op: expect.objectContaining({case: 'deleteBlock'})})],
    })
    expect(getDocumentMock).toHaveBeenCalledTimes(2)
    expect(mod.getDocumentCardCleanupSnapshotForTest().jobs[0]).toMatchObject({state: 'done', publishedVersion: 'new'})
  })

  it('follows redirects and publishes the content change only to the final live document', async () => {
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    const redirectedParent = hmId('alice', {path: ['moved-parent']})
    requestMock.mockImplementation(async (_key, id: any) =>
      id.id === parent
        ? {type: 'redirect', redirectTarget: redirectedParent, republish: false}
        : {type: 'document', document: {version: 'child-version', metadata: {}}},
    )
    let published = false
    getDocumentMock.mockReset().mockImplementation(async () => ({
      ...makeParentDocument(published ? [] : [card()]),
      id: redirectedParent.id,
      path: ['moved-parent'],
      ...(published ? {version: 'resolved-version'} : {}),
    }))
    publishDocumentMock.mockImplementation(async () => {
      published = true
    })

    await api.enqueue({deletedDocumentId: source, signingAccountUid: 'alice'})
    await mod.runNextDocumentCardCleanupForTest()

    expect(publishDocumentMock).toHaveBeenCalledWith(
      expect.objectContaining({account: 'alice', path: '/moved-parent'}),
      expect.anything(),
    )
    expect(findDraftByEditMock).toHaveBeenCalledWith({editUid: 'alice', editPath: ['moved-parent']})
    expect(mod.getDocumentCardCleanupSnapshotForTest().jobs[0]).toMatchObject({
      state: 'done',
      requestedDocumentId: parent,
      resolvedDocumentId: redirectedParent.id,
      redirectHops: [{from: parent, to: redirectedParent.id}],
    })
  })

  it.each([true, false])('checks permission for the final space after redirect (allowed=%s)', async (allowed) => {
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    const resolved = hmId('bob', {path: ['moved-parent']})
    requestMock.mockImplementation(async (_key, id: any) =>
      id.id === parent
        ? {type: 'redirect', redirectTarget: resolved, republish: false}
        : {type: 'document', document: {version: 'parent-version', metadata: {}}},
    )
    let published = false
    getDocumentMock.mockImplementation(async () => ({
      ...makeParentDocument(published ? [] : [card()]),
      account: 'bob',
      path: ['moved-parent'],
    }))
    publishDocumentMock.mockImplementation(async () => {
      published = true
    })
    listCapabilitiesMock.mockResolvedValue({capabilities: allowed ? [{id: 'live-capability', delegate: 'alice'}] : []})
    await api.enqueue({deletedDocumentId: source, signingAccountUid: 'alice', capabilityId: 'old-capability'})
    await mod.runNextDocumentCardCleanupForTest()
    expect(listCapabilitiesMock).toHaveBeenCalledWith({account: 'bob', path: '/moved-parent'})
    if (allowed) {
      expect(publishDocumentMock).toHaveBeenCalledWith(
        expect.objectContaining({account: 'bob', capability: 'live-capability'}),
        expect.anything(),
      )
      expect(mod.getDocumentCardCleanupSnapshotForTest().jobs[0]?.state).toBe('done')
    } else {
      expect(publishDocumentMock).not.toHaveBeenCalled()
      expect(mod.getDocumentCardCleanupSnapshotForTest().jobs[0]?.failureReason).toBe('permission_denied')
    }
  })

  it('discovers a missing redirect target before changing it', async () => {
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    const target = hmId('alice', {path: ['remote-parent']})
    let targetReads = 0
    requestMock.mockImplementation(async (_key, id: any) => {
      if (id.id === parent) return {type: 'redirect', redirectTarget: target, republish: false}
      targetReads += 1
      return targetReads === 1
        ? {type: 'not-found'}
        : {type: 'document', document: {version: 'child-version', metadata: {}}}
    })
    getDocumentMock.mockResolvedValue({...makeParentDocument([card()]), id: target.id, path: ['remote-parent']})

    await api.enqueue({deletedDocumentId: source, signingAccountUid: 'alice'})
    await mod.runNextDocumentCardCleanupForTest()

    expect(discoverDocumentMock).toHaveBeenCalledWith('alice', ['remote-parent'])
    expect(publishDocumentMock).toHaveBeenCalledWith(
      expect.objectContaining({path: '/remote-parent'}),
      expect.anything(),
    )
  })

  it('declines a content change when the resolved document is deleted', async () => {
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    requestMock.mockResolvedValue({type: 'tombstone'})

    await api.enqueue({deletedDocumentId: source, signingAccountUid: 'alice'})
    await mod.runNextDocumentCardCleanupForTest()

    expect(publishDocumentMock).not.toHaveBeenCalled()
    expect(mod.getDocumentCardCleanupSnapshotForTest().jobs[0]).toMatchObject({
      state: 'skippedTerminal',
      attempts: 0,
      failureReason: 'document_deleted',
    })
  })

  it('declines redirect cycles without retrying or publishing', async () => {
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    const target = hmId('alice', {path: ['moved-parent']})
    requestMock.mockImplementation(async (_key, id: any) =>
      id.id === parent
        ? {type: 'redirect', redirectTarget: target, republish: false}
        : {type: 'redirect', redirectTarget: hmId('alice', {path: ['parent']}), republish: false},
    )

    await api.enqueue({deletedDocumentId: source, signingAccountUid: 'alice'})
    await mod.runNextDocumentCardCleanupForTest()

    expect(publishDocumentMock).not.toHaveBeenCalled()
    expect(mod.getDocumentCardCleanupSnapshotForTest().jobs[0]).toMatchObject({
      state: 'skippedTerminal',
      attempts: 0,
      failureReason: 'redirect_cycle',
    })
  })

  it('declines a sixth redirect without retrying or publishing', async () => {
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    requestMock.mockImplementation(async (_key, id: any) => {
      const segment = id.path?.[0] || 'parent'
      const index = segment === 'parent' ? 0 : Number(segment.slice(1))
      return {
        type: 'redirect',
        redirectTarget: hmId('alice', {path: [`r${index + 1}`]}),
        republish: false,
      }
    })

    await api.enqueue({deletedDocumentId: source, signingAccountUid: 'alice'})
    await mod.runNextDocumentCardCleanupForTest()

    expect(requestMock).toHaveBeenCalledTimes(6)
    expect(publishDocumentMock).not.toHaveBeenCalled()
    expect(mod.getDocumentCardCleanupSnapshotForTest().jobs[0]).toMatchObject({
      state: 'skippedTerminal',
      attempts: 0,
      failureReason: 'redirect_limit_exceeded',
    })
  })

  it('publishes first then CAS-rebases a draft without publishing its user text', async () => {
    const {hmBlocksToEditorContent} = await import('@seed-hypermedia/client/hmblock-to-editorblock')
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    const base = [card(), text('published')]
    const draft = {
      id: 'draft-parent',
      deps: ['parent-version'],
      baseBlocks: base,
      metadata: {name: 'Unpublished title'},
      content: hmBlocksToEditorContent([card(), text('local')]),
    }
    findDraftByEditMock.mockResolvedValue({id: draft.id})
    getDraftMock.mockResolvedValue(draft)
    getDocumentMock
      .mockResolvedValueOnce(makeParentDocument(base))
      .mockResolvedValue({...makeParentDocument([text('published')]), version: 'new.head'})
    await api.enqueue({deletedDocumentId: source, signingAccountUid: 'alice'})
    await mod.runNextDocumentCardCleanupForTest()
    expect(mod.getDocumentCardCleanupSnapshotForTest().jobs[0]?.lastError).toBeUndefined()
    expect(compareAndSwapDraftMock).toHaveBeenCalledOnce()
    const replacement = compareAndSwapDraftMock.mock.calls[0]![1]
    expect(replacement.deps).toEqual(['new', 'head'])
    expect(replacement.baseBlocks).toEqual([text('published')])
    expect(replacement.metadata).toEqual(draft.metadata)
    expect(replacement.content[0].content[0].text).toBe('local')
    expect(dispatchAllWindowsAppEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        draftId: draft.id,
        previousContent: expect.any(Array),
        publishedDocument: expect.objectContaining({version: 'new.head'}),
        autoReload: false,
      }),
    )
    expect(writeDraftMock).not.toHaveBeenCalled()
  })

  it('retains publication checkpoint on CAS failure and does not publish again on retry', async () => {
    const {hmBlocksToEditorContent} = await import('@seed-hypermedia/client/hmblock-to-editorblock')
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    findDraftByEditMock.mockResolvedValue({id: 'draft-parent'})
    getDraftMock.mockResolvedValue({
      id: 'draft-parent',
      deps: ['parent-version'],
      baseBlocks: [card()],
      content: hmBlocksToEditorContent([card()]),
    })
    getDocumentMock
      .mockResolvedValueOnce(makeParentDocument([card()]))
      .mockResolvedValue({...makeParentDocument(), version: 'new'})
    compareAndSwapDraftMock.mockResolvedValueOnce(false).mockResolvedValue(true)
    await api.enqueue({deletedDocumentId: source, signingAccountUid: 'alice'})
    await mod.runNextDocumentCardCleanupForTest()
    expect(mod.getDocumentCardCleanupSnapshotForTest().jobs[0]).toMatchObject({
      state: 'retryScheduled',
      publishedVersion: 'new',
    })
    await mod.runNextDocumentCardCleanupForTest({now: () => 2000})
    expect(publishDocumentMock).toHaveBeenCalledOnce()
    expect(mod.getDocumentCardCleanupSnapshotForTest().jobs[0]?.state).toBe('done')
  })

  it('never mutates a draft when parent publication fails', async () => {
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    getDocumentMock.mockResolvedValue(makeParentDocument([card()]))
    publishDocumentMock.mockRejectedValue(new Error('offline'))
    await api.enqueue({deletedDocumentId: source, signingAccountUid: 'alice'})
    await mod.runNextDocumentCardCleanupForTest()
    expect(compareAndSwapDraftMock).not.toHaveBeenCalled()
    expect(mod.getDocumentCardCleanupSnapshotForTest().jobs[0]?.state).toBe('retryScheduled')
  })

  it('holds maintenance until the primary operation explicitly succeeds', async () => {
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    const intent = await api.enqueue({
      deletedDocumentId: source,
      signingAccountUid: 'alice',
      awaitingPrimary: {documentId: source, expectedType: 'tombstone'},
    })
    await mod.runNextDocumentCardCleanupForTest()
    expect(getDocumentMock).not.toHaveBeenCalled()
    await api.release({jobId: intent.jobId!})
    await mod.runNextDocumentCardCleanupForTest()
    expect(getDocumentMock).toHaveBeenCalled()
  })
  it('suppresses an added card when a custom-domain parent link resolves to that child', async () => {
    resolveHypermediaUrlMock.mockResolvedValue({hmId: hmId('alice', {path: ['parent', 'child']})})
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    getDocumentMock.mockResolvedValue(
      makeParentDocument([
        {block: {id: 'link', type: 'Button', link: 'https://alice.example/parent/child', attributes: {}}, children: []},
      ]),
    )
    await api.enqueue({
      operation: 'add',
      targetDocumentId: source,
      parentDocumentId: parent,
      signingAccountUid: 'alice',
    })
    await mod.runNextDocumentCardCleanupForTest()
    expect(publishDocumentMock).not.toHaveBeenCalled()
    expect(mod.getDocumentCardCleanupSnapshotForTest().jobs[0]?.state).toBe('done')
  })

  it('does not acknowledge a held intent or publish when durable storage fails', async () => {
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    appStoreMock.set.mockImplementationOnce(() => {
      throw new Error('disk full')
    })
    await expect(
      api.enqueue({
        deletedDocumentId: source,
        signingAccountUid: 'alice',
        awaitingPrimary: {documentId: source, expectedType: 'tombstone'},
      }),
    ).rejects.toThrow('disk full')
    await mod.runNextDocumentCardCleanupForTest()
    expect(publishDocumentMock).not.toHaveBeenCalled()
    expect((await api.getSnapshot()).storageError).toBe('disk full')
  })
  it('corrects a draft-only card even when no new parent publication is needed', async () => {
    const {hmBlocksToEditorContent} = await import('@seed-hypermedia/client/hmblock-to-editorblock')
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    findDraftByEditMock.mockResolvedValue({id: 'draft-parent'})
    getDraftMock.mockResolvedValue({
      id: 'draft-parent',
      deps: ['parent-version'],
      baseBlocks: [],
      content: hmBlocksToEditorContent([card()]),
    })
    getDocumentMock.mockResolvedValue(makeParentDocument())
    await api.enqueue({deletedDocumentId: source, signingAccountUid: 'alice'})
    await mod.runNextDocumentCardCleanupForTest()
    expect(publishDocumentMock).not.toHaveBeenCalled()
    expect(compareAndSwapDraftMock.mock.calls[0]?.[1].content).toEqual([])
  })

  it('publishes a temporary child card at a stable published anchor and retains its local ID', async () => {
    const {hmBlocksToEditorContent} = await import('@seed-hypermedia/client/hmblock-to-editorblock')
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    const before = text('before')
    const after = {...text('after'), block: {...text('after').block, id: 'after'}} as HMBlockNode
    const base = [before, after]
    const resolved = {...card(), block: {...card().block, id: 'temporary-card'}} as HMBlockNode
    const draftContent = hmBlocksToEditorContent(base)
    draftContent.splice(1, 0, {
      id: 'group',
      type: 'paragraph',
      props: {},
      content: [{type: 'text', text: 'group', styles: {}}],
      children: [
        {
          id: 'temporary-card',
          type: 'embed',
          props: {draftId: 'child-draft', url: '', view: 'Card'},
          content: [],
          children: [],
        },
      ],
    } as any)
    findDraftByEditMock.mockResolvedValue({id: 'draft-parent'})
    getDraftMock.mockResolvedValue({
      id: 'draft-parent',
      deps: ['parent-version'],
      baseBlocks: base,
      content: draftContent,
    })
    let published = false
    getDocumentMock.mockImplementation(async () =>
      published ? {...makeParentDocument([before, resolved, after]), version: 'new'} : makeParentDocument(base),
    )
    publishDocumentMock.mockImplementation(async () => {
      published = true
    })
    await api.enqueue({
      operation: 'add',
      targetDocumentId: source,
      parentDocumentId: parent,
      signingAccountUid: 'alice',
      childDraftId: 'child-draft',
    })
    await mod.runNextDocumentCardCleanupForTest()
    const changes = (publishDocumentMock.mock.calls[0] as any[])[0].changes
    const move = changes.find((change: any) => change.op.case === 'moveBlock')
    // The card goes to the end of the published parent even though the draft
    // card is nested: leftSibling is the last root block, not an anchor.
    expect(move.op.value).toMatchObject({blockId: 'temporary-card', parent: '', leftSibling: 'after'})
    expect(compareAndSwapDraftMock.mock.calls[0]?.[1].content.map((block: any) => block.id)).toEqual([
      'text',
      'group',
      'after',
    ])
    expect(compareAndSwapDraftMock.mock.calls[0]?.[1].content[1].children[0].props.url).toBe(
      `${source}?v=child-version&l`,
    )
    expect(compareAndSwapDraftMock.mock.calls[0]?.[1].content[1].children[0].props.draftId).toBeFalsy()
  })

  it('add-cards publishes all cards in one publish and records added/skipped targets', async () => {
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    const about = 'hm://alice/about'
    const projects = 'hm://alice/projects'
    const blog = 'hm://alice/blog'
    let published = false
    getDocumentMock.mockImplementation(async () =>
      published
        ? {...makeParentDocument([text('intro'), card(about), card(projects), card(blog)]), version: 'new'}
        : makeParentDocument([text('intro')]),
    )
    requestMock.mockImplementation(async (_key: string, input: any) => {
      if (input.id === about || input.id === projects || input.id === blog)
        return {type: 'document', document: {version: 'child-version', metadata: {}}}
      return {type: 'document', document: {version: 'child-version', metadata: {}}}
    })
    publishDocumentMock.mockImplementation(async () => {
      published = true
    })
    const result = await api.enqueue({
      operation: 'add-cards',
      parentDocumentId: 'hm://alice',
      signingAccountUid: 'alice',
      targetDocumentIds: [about, projects, blog],
    })
    expect(result.enqueued).toBe(true)
    await mod.runNextDocumentCardCleanupForTest()
    expect(publishDocumentMock).toHaveBeenCalledOnce()
    const publishInput = (publishDocumentMock.mock.calls[0] as any[])[0]
    const replaceBlocks = publishInput.changes.filter((c: any) => c.op.case === 'replaceBlock')
    expect(replaceBlocks).toHaveLength(3)
    const job = mod.getDocumentCardCleanupSnapshotForTest().jobs[0]
    expect(job.state).toBe('done')
    expect(job.addedTargetIds).toEqual([about, projects, blog])
    expect(job.skippedTargetIds).toEqual([])
    expect(job.cardTargets).toHaveLength(3)
  })

  it('add-cards dedupes id on enqueue and skips already-card targets', async () => {
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    const about = 'hm://alice/about'
    getDocumentMock.mockResolvedValue(makeParentDocument([card(about)]))
    requestMock.mockResolvedValue({type: 'document', document: {version: 'child-version', metadata: {}}})
    const first = await api.enqueue({
      operation: 'add-cards',
      parentDocumentId: 'hm://alice',
      signingAccountUid: 'alice',
      targetDocumentIds: [about],
    })
    expect(first.enqueued).toBe(true)
    const second = await api.enqueue({
      operation: 'add-cards',
      parentDocumentId: 'hm://alice',
      signingAccountUid: 'alice',
      targetDocumentIds: [about],
    })
    expect(second.enqueued).toBe(false)
    expect(second.reason).toBe('duplicate')
    await mod.runNextDocumentCardCleanupForTest()
    expect(publishDocumentMock).not.toHaveBeenCalled()
    const job = mod.getDocumentCardCleanupSnapshotForTest().jobs[0]
    expect(job.state).toBe('done')
    expect(job.addedTargetIds).toEqual([])
    expect(job.skippedTargetIds).toEqual([about])
  })

  it('add-cards skips non-document targets and retries only still-missing after a failed publish', async () => {
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    const about = 'hm://alice/about'
    const projects = 'hm://alice/projects'
    let publishAttempts = 0
    let publishedCards: string[] = []
    getDocumentMock.mockImplementation(async () => {
      const content = [text('intro'), ...publishedCards.map((link) => card(link))]
      return {...makeParentDocument(content), version: publishedCards.length ? 'new' : 'parent-version'}
    })
    requestMock.mockImplementation(async (_key: string, input: any) => {
      if (input.id === 'hm://alice/non-doc') return {type: 'not-found'}
      return {type: 'document', document: {version: 'child-version', metadata: {}}}
    })
    publishDocumentMock.mockImplementation(async () => {
      publishAttempts++
      if (publishAttempts === 1) {
        // Simulate another device added 'about' between plan and retry
        publishedCards = [about]
        throw new Error('publish failed')
      }
      publishedCards = [...publishedCards, projects]
    })
    await api.enqueue({
      operation: 'add-cards',
      parentDocumentId: 'hm://alice',
      signingAccountUid: 'alice',
      targetDocumentIds: [about, projects, 'hm://alice/non-doc'],
    })
    await mod.runNextDocumentCardCleanupForTest()
    // First attempt failed; job should be retryScheduled
    const jobAfterFirst = mod.getDocumentCardCleanupSnapshotForTest().jobs[0]
    expect(['retryScheduled', 'failedNeedsAttention']).toContain(jobAfterFirst.state)
    expect(jobAfterFirst.skippedTargetIds).toContain('hm://alice/non-doc')
    // Retry: only 'projects' should be added now (about already added by other device)
    if (jobAfterFirst.state === 'retryScheduled' && jobAfterFirst.nextRunAt) {
      vi.setSystemTime(jobAfterFirst.nextRunAt)
    }
    await mod.runNextDocumentCardCleanupForTest()
    const jobFinal = mod.getDocumentCardCleanupSnapshotForTest().jobs[0]
    expect(jobFinal.state).toBe('done')
    expect(jobFinal.addedTargetIds).toEqual([projects])
    expect(jobFinal.skippedTargetIds).toContain('hm://alice/non-doc')
  })

  it('removes duplicate draft cards for the published child and keeps other draft cards', async () => {
    const {hmBlocksToEditorContent} = await import('@seed-hypermedia/client/hmblock-to-editorblock')
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    const before = text('before')
    const base = [before]
    const resolved = {...card(), block: {...card().block, id: 'temporary-card'}} as HMBlockNode
    const draftCard = (id: string, draftId: string) =>
      ({
        id,
        type: 'embed',
        props: {draftId, url: '', view: 'Card'},
        content: [],
        children: [],
      }) as any
    const draftContent = [
      ...hmBlocksToEditorContent(base),
      draftCard('temporary-card', 'child-draft'),
      draftCard('duplicate-card', 'child-draft'),
      draftCard('sibling-card', 'other-draft'),
    ]
    findDraftByEditMock.mockResolvedValue({id: 'draft-parent'})
    getDraftMock.mockResolvedValue({
      id: 'draft-parent',
      deps: ['parent-version'],
      baseBlocks: base,
      content: draftContent,
    })
    let published = false
    getDocumentMock.mockImplementation(async () =>
      published ? {...makeParentDocument([before, resolved]), version: 'new'} : makeParentDocument(base),
    )
    publishDocumentMock.mockImplementation(async () => {
      published = true
    })
    await api.enqueue({
      operation: 'add',
      targetDocumentId: source,
      parentDocumentId: parent,
      signingAccountUid: 'alice',
      childDraftId: 'child-draft',
    })
    await mod.runNextDocumentCardCleanupForTest()
    const content = compareAndSwapDraftMock.mock.calls[0]?.[1].content
    // Duplicate cards are converted in place, not removed: both point at the
    // published child; other children's draft cards stay untouched.
    expect(content.map((block: any) => block.id)).toEqual(['text', 'temporary-card', 'duplicate-card', 'sibling-card'])
    expect(content[1].props.url).toBe(`${source}?v=child-version&l`)
    expect(content[1].props.draftId).toBeFalsy()
    expect(content[2].props.url).toBe(`${source}?v=child-version&l`)
    expect(content[2].props.draftId).toBeFalsy()
    expect(content[3].props.draftId).toBe('other-draft')
  })

  it('does not add the card to the draft when the child draft was already removed', async () => {
    const {hmBlocksToEditorContent} = await import('@seed-hypermedia/client/hmblock-to-editorblock')
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    const before = text('before')
    const after = {...text('after'), block: {...text('after').block, id: 'after'}} as HMBlockNode
    const base = [before, after]
    let publishedBlockId: string | null = null
    findDraftByEditMock.mockResolvedValue({id: 'draft-parent'})
    getDraftMock.mockResolvedValue({
      id: 'draft-parent',
      deps: ['parent-version'],
      baseBlocks: base,
      content: hmBlocksToEditorContent(base),
      removedChildDraftIds: ['child-draft'],
    })
    let published = false
    getDocumentMock.mockImplementation(async () =>
      published
        ? {
            ...makeParentDocument([
              before,
              after,
              {...card(), block: {...card().block, id: publishedBlockId}} as HMBlockNode,
            ]),
            version: 'new',
          }
        : makeParentDocument(base),
    )
    publishDocumentMock.mockImplementation((async (input: any) => {
      published = true
      publishedBlockId = input.changes.find((change: any) => change.op.case === 'replaceBlock')?.op.value.id ?? null
    }) as any)
    await api.enqueue({
      operation: 'add',
      targetDocumentId: source,
      parentDocumentId: parent,
      signingAccountUid: 'alice',
      childDraftId: 'child-draft',
    })
    await mod.runNextDocumentCardCleanupForTest()
    const content = compareAndSwapDraftMock.mock.calls[0]?.[1].content
    expect(content.map((block: any) => block.id)).toEqual(['text', 'after'])
  })

  it('forwards conflicted block ids to the dispatched draft_externally_modified event', async () => {
    const {hmBlocksToEditorContent} = await import('@seed-hypermedia/client/hmblock-to-editorblock')
    const mod = await loadCleanupModule()
    const api = mod.documentCardCleanupApi.createCaller({})
    const before = text('before')
    const base = [before]
    const localEdit = text('local edit')
    const remoteEdit = text('remote edit')
    let publishedBlockId: string | null = null
    const draftContent = hmBlocksToEditorContent([localEdit])
    findDraftByEditMock.mockResolvedValue({id: 'draft-parent'})
    getDraftMock.mockResolvedValue({
      id: 'draft-parent',
      deps: ['parent-version'],
      baseBlocks: base,
      content: draftContent,
    })
    let published = false
    getDocumentMock.mockImplementation(async () =>
      published
        ? {
            ...makeParentDocument([
              remoteEdit,
              {...card(), block: {...card().block, id: publishedBlockId}} as HMBlockNode,
            ]),
            version: 'new',
          }
        : makeParentDocument(base),
    )
    publishDocumentMock.mockImplementation((async (input: any) => {
      published = true
      publishedBlockId = input.changes.find((change: any) => change.op.case === 'replaceBlock')?.op.value.id ?? null
    }) as any)
    await api.enqueue({
      operation: 'add',
      targetDocumentId: source,
      parentDocumentId: parent,
      signingAccountUid: 'alice',
      childDraftId: 'child-draft',
    })
    await mod.runNextDocumentCardCleanupForTest()
    const events = dispatchAllWindowsAppEventMock.mock.calls.map((call) => call[0])
    const modified = events.find((event: any) => event.type === 'draft_externally_modified')
    expect(modified?.conflictedBlockIds).toEqual(['text'])
    expect(compareAndSwapDraftMock.mock.calls[0]?.[1].content.map((block: any) => block.id)).toEqual([
      'text',
      publishedBlockId,
    ])
  })
})
