import {describe, expect, it, vi} from 'vitest'
import {createActor, fromPromise, waitFor} from 'xstate'
import {editorBlocksToHMBlockNodes} from '@seed-hypermedia/client/editorblock-to-hmblock'
import {
  createDefaultCollectionQueryBlock,
  deriveDocumentType,
  documentMachine,
  DocumentMachineInput,
  PushDocumentInput,
  retargetQueryBlockIncludesForPublish,
  WriteDraftInput,
  WriteDraftOutput,
} from '../document-machine'
import {
  selectCanEditCurrentRoute,
  selectCanToggleDraftHidden,
  selectDraftBlocks,
  selectIsCollection,
  selectIsUnpublishedDraft,
  selectPendingRemoteVersion,
  selectRenderableBlocks,
  selectShouldFocusDraftTitle,
  selectShouldUseDraftOverlay,
  selectSaveStatus,
  selectSaveIndicatorStatus,
} from '../use-document-machine'
import {HMBlockNode, HMDocument} from '@seed-hypermedia/client/hm-types'
import type {EditorBlock} from '@seed-hypermedia/client/editor-types'
import type {ConfirmChildDeletionInput, ConfirmedChildDeletion} from '../../utils/confirmed-child-deletion'

const mockDocumentId = {
  id: 'hm://z6Mktest/doc',
  uid: 'z6Mktest',
  path: ['doc'],
  version: null,
  blockRef: null,
  blockRange: null,
  hostname: null,
  scheme: 'hm',
} as DocumentMachineInput['documentId']

const mockDocument = {
  content: [],
  version: 'bafyabc.bafydef',
  account: 'z6Mktest',
  authors: ['z6Mktest'],
  path: '/doc',
  createTime: '2025-01-01T00:00:00Z',
  updateTime: '2025-01-01T00:00:00Z',
  metadata: {name: 'Test Doc'},
  genesis: 'bafygenesis',
  visibility: 'DEFAULT',
} as unknown as HMDocument

describe('document collection helpers', () => {
  function queryWithIncludes(includes: unknown): EditorBlock {
    const query = createDefaultCollectionQueryBlock('query')
    return {...query, props: {...query.props, queryIncludes: JSON.stringify(includes)}} as EditorBlock
  }

  it('recognizes a sole query with implicit, empty, or explicit self includes', () => {
    const implicit = createDefaultCollectionQueryBlock('implicit')
    delete implicit.props.queryIncludes

    expect(deriveDocumentType([implicit], mockDocumentId)).toBe('collection')
    expect(deriveDocumentType([queryWithIncludes([])], mockDocumentId)).toBe('collection')
    expect(deriveDocumentType([queryWithIncludes([{space: '', path: '', mode: 'Children'}])], mockDocumentId)).toBe(
      'collection',
    )
    expect(
      deriveDocumentType(
        [queryWithIncludes([{space: mockDocumentId.uid, path: '/doc/', mode: 'Children'}])],
        mockDocumentId,
      ),
    ).toBe('collection')
  })

  it('ignores query view and children when deriving a collection', () => {
    const query = queryWithIncludes([])
    ;(query.props as {style: string}).style = 'Card'
    query.children = [{id: 'child', type: 'paragraph', props: {}, content: [], children: []} as EditorBlock]

    expect(deriveDocumentType([query], mockDocumentId)).toBe('collection')
  })

  it('rejects non-canonical top-level content and query targets', () => {
    const paragraph = {id: 'p', type: 'paragraph', props: {}, content: [], children: []} as EditorBlock
    const malformed = createDefaultCollectionQueryBlock('malformed')
    malformed.props.queryIncludes = '{broken'

    expect(deriveDocumentType([], mockDocumentId)).toBe('document')
    expect(deriveDocumentType([paragraph], mockDocumentId)).toBe('document')
    expect(deriveDocumentType([queryWithIncludes([]), paragraph], mockDocumentId)).toBe('document')
    expect(deriveDocumentType([queryWithIncludes([{space: '', path: 'doc'}])], mockDocumentId)).toBe('collection')
    expect(deriveDocumentType([queryWithIncludes([{space: mockDocumentId.uid, path: ''}])], mockDocumentId)).toBe(
      'document',
    )
    expect(deriveDocumentType([queryWithIncludes([{space: 'other', path: 'doc'}])], mockDocumentId)).toBe('document')
    expect(
      deriveDocumentType(
        [
          queryWithIncludes([
            {space: '', path: ''},
            {space: mockDocumentId.uid, path: 'doc'},
          ]),
        ],
        mockDocumentId,
      ),
    ).toBe('document')
    expect(deriveDocumentType([malformed], mockDocumentId)).toBe('document')
  })

  it('stores the derived type and converts in machine-owned draft content', async () => {
    const actor = createTestActor().start()
    loadDocument(actor)
    await vi.waitFor(() => expect(actor.getSnapshot().matches('loaded')).toBe(true))
    expect(actor.getSnapshot().context.documentType).toBe('document')

    actor.send({type: 'collection.convertToCollection'})
    expect(actor.getSnapshot().context.documentType).toBe('collection')
    expect(actor.getSnapshot().context.draftContent).toHaveLength(1)

    actor.send({type: 'collection.convertToDocument'})
    expect(actor.getSnapshot().context.documentType).toBe('document')
    expect(actor.getSnapshot().context.draftContent).toEqual([])
  })

  describe.each(['document', 'collection'] as const)('discard conversion from %s', (originalType) => {
    it('keeps the converted type after publishing', async () => {
      const collectionContent = editorBlocksToHMBlockNodes([createDefaultCollectionQueryBlock('query')])
      const publishedDocument = {
        ...mockDocument,
        content: originalType === 'document' ? collectionContent : [],
        version: 'converted-version',
      }
      const machine = documentMachine.provide({
        actors: {
          writeDraft: fromPromise(async () => ({id: 'conversion-draft'})),
          inspectChildDeletions: fromPromise<ConfirmedChildDeletion[], ConfirmChildDeletionInput>(async () => []),
          publishDocument: fromPromise(async () => publishedDocument),
        },
      })
      const actor = createActor(machine, {input: {documentId: mockDocumentId, canEdit: true}}).start()
      try {
        loadDocument(actor, {...mockDocument, content: originalType === 'collection' ? collectionContent : []})
        actor.send({
          type: originalType === 'document' ? 'collection.convertToCollection' : 'collection.convertToDocument',
        })
        await vi.waitFor(() => expect(actor.getSnapshot().context.draftCreated).toBe(true))
        actor.send({type: 'publish.start'})
        await vi.waitFor(() => expect(actor.getSnapshot().matches('loaded')).toBe(true))
        expect(selectIsCollection(actor.getSnapshot())).toBe(originalType === 'document')
        expect(selectRenderableBlocks(actor.getSnapshot())).toEqual(publishedDocument.content)
      } finally {
        actor.stop()
      }
    })

    it.each(['unsaved', 'saved', 'outside editing'] as const)(
      'restores published content for a %s draft',
      async (draftState) => {
        const content = editorBlocksToHMBlockNodes(
          originalType === 'collection'
            ? [createDefaultCollectionQueryBlock('published-query')]
            : [
                {
                  id: 'paragraph',
                  type: 'paragraph',
                  props: {},
                  content: [{type: 'text', text: 'Original content', styles: {}}],
                  children: [],
                } as EditorBlock,
              ],
        )
        const publishedDocument = {...mockDocument, content}
        const actor = createTestActor().start()
        try {
          loadDocument(actor, publishedDocument)
          actor.send({
            type: originalType === 'document' ? 'collection.convertToCollection' : 'collection.convertToDocument',
          })
          actor.send({type: 'change', metadata: {name: 'Unpublished title'}})
          expect(selectIsCollection(actor.getSnapshot())).toBe(originalType !== 'collection')
          if (draftState !== 'unsaved') {
            await vi.waitFor(() => expect(actor.getSnapshot().context.draftCreated).toBe(true))
          }
          if (draftState === 'outside editing') actor.send({type: 'edit.cancel'})

          actor.send({type: 'edit.discard'})
          await vi.waitFor(() => expect(actor.getSnapshot().matches('loaded')).toBe(true))

          const snapshot = actor.getSnapshot()
          expect(selectIsCollection(snapshot)).toBe(originalType === 'collection')
          expect(selectRenderableBlocks(snapshot)).toEqual(content)
          expect(snapshot.context.document).toEqual(publishedDocument)
          expect(snapshot.context.draftContent).toBeNull()
          expect(snapshot.context.metadata).toEqual({})
          expect(snapshot.context.draftId).toBeNull()
        } finally {
          actor.stop()
        }
      },
    )
  })

  it('writes the canonical collection query block when conversion autosaves', async () => {
    const writeInputs: any[] = []
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<WriteDraftOutput, any>(async ({input}) => {
          writeInputs.push(input)
          return {id: 'collection-draft', content: input.contentOverride}
        }),
        publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
      delays: {autosaveTimeout: 10, saveIndicatorDismiss: 10},
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true},
    }).start()
    loadDocument(actor)
    await vi.waitFor(() => expect(actor.getSnapshot().matches('loaded')).toBe(true))

    actor.send({type: 'collection.convertToCollection'})
    const tableConfig = JSON.stringify({
      columns: [{id: 'title', visible: true}],
    })
    actor.send({type: 'collection.query.change', props: {tableConfig}})

    await vi.waitFor(() => expect(writeInputs).toHaveLength(1))
    expect(writeInputs[0].contentOverride).toEqual([
      expect.objectContaining({
        type: 'query',
        props: expect.objectContaining({
          style: 'Table',
          queryIncludes: JSON.stringify([{space: '', path: '', mode: 'Children'}]),
          querySort: JSON.stringify([{term: 'updated', reverse: true}]),
          tableConfig,
        }),
      }),
    ])
    actor.stop()
  })

  it('writes an explicit empty content override when converting a collection to a document', async () => {
    const writeInputs: any[] = []
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<WriteDraftOutput, any>(async ({input}) => {
          writeInputs.push(input)
          return {id: 'document-draft', content: input.contentOverride}
        }),
        publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
      delays: {autosaveTimeout: 10, saveIndicatorDismiss: 10},
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true},
    }).start()
    loadDocument(actor, {
      ...mockDocument,
      content: [createDefaultCollectionQueryBlock('published-collection-query')],
    } as unknown as HMDocument)
    await vi.waitFor(() => expect(actor.getSnapshot().matches('loaded')).toBe(true))

    actor.send({type: 'collection.convertToDocument'})

    await vi.waitFor(() => expect(writeInputs).toHaveLength(1))
    expect(writeInputs[0].contentOverride).toEqual([])
    actor.stop()
  })

  it('keeps the published collection query when the first draft edit is attributes-only', async () => {
    const writeInputs: any[] = []
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<WriteDraftOutput, any>(async ({input}) => {
          writeInputs.push(input)
          return {id: 'collection-draft', content: input.contentOverride}
        }),
        publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
      delays: {autosaveTimeout: 10, saveIndicatorDismiss: 10},
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true},
    }).start()
    const publishedQuery = {
      block: {
        id: 'published-query',
        type: 'Query',
        attributes: {
          style: 'Table',
          query: {
            includes: [{space: mockDocumentId.uid, path: (mockDocumentId.path || []).join('/'), mode: 'Children'}],
          },
        },
      },
      children: [],
    }
    loadDocument(actor, {...mockDocument, content: [publishedQuery]} as unknown as HMDocument)
    await vi.waitFor(() => expect(actor.getSnapshot().matches('loaded')).toBe(true))
    expect(actor.getSnapshot().context.documentType).toBe('collection')

    actor.send({type: 'edit.start'})
    actor.send({type: 'change', bindingSchemaDrafts: {childAttributesSchema: {type: 'hm://hyper.media/struct'}}})

    await vi.waitFor(() => expect(writeInputs).toHaveLength(1))
    expect(writeInputs[0].contentOverride).toEqual([expect.objectContaining({id: 'published-query', type: 'query'})])
    actor.stop()
  })

  it('keeps an app’s published card embeds when its settings change, so publishing deletes no children', async () => {
    const writeInputs: any[] = []
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<WriteDraftOutput, any>(async ({input}) => {
          writeInputs.push(input)
          return {id: 'app-draft', content: input.contentOverride}
        }),
        publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
      delays: {autosaveTimeout: 10, saveIndicatorDismiss: 10},
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true},
    }).start()
    const toolCard = {
      block: {id: 'tool-card', type: 'Embed', link: `${mockDocumentId.id}/forecast`, attributes: {view: 'Card'}},
      children: [],
    }
    loadDocument(actor, {
      ...mockDocument,
      metadata: {...mockDocument.metadata, type: 'hm://hyper.media/app'},
      content: [toolCard],
    } as unknown as HMDocument)
    await vi.waitFor(() => expect(actor.getSnapshot().matches('loaded')).toBe(true))

    actor.send({type: 'edit.start'})
    actor.send({type: 'change', metadata: {appEnvironmentUrl: 'http://localhost:3051'}})

    await vi.waitFor(() => expect(writeInputs).toHaveLength(1))
    expect(writeInputs[0].contentOverride).toEqual([expect.objectContaining({id: 'tool-card', type: 'embed'})])
    actor.stop()
  })

  it('leaves a tool’s body to the editor when its settings change, so its documentation is not replaced', async () => {
    const writeInputs: any[] = []
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<WriteDraftOutput, any>(async ({input}) => {
          writeInputs.push(input)
          return {id: 'tool-draft', content: []}
        }),
        publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
      delays: {autosaveTimeout: 10, saveIndicatorDismiss: 10},
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true},
    }).start()
    // The published tool has no documentation yet; the draft on screen has some, in the editor.
    loadDocument(actor, {
      ...mockDocument,
      metadata: {...mockDocument.metadata, type: 'hm://hyper.media/tool'},
      content: [],
    } as unknown as HMDocument)
    await vi.waitFor(() => expect(actor.getSnapshot().matches('loaded')).toBe(true))

    actor.send({type: 'edit.start'})
    actor.send({type: 'change', metadata: {summary: 'Converts a document'}})

    await vi.waitFor(() => expect(writeInputs).toHaveLength(1))
    // No body is forced on the save: whoever writes the draft reads the editor.
    expect(writeInputs[0].contentOverride).toBeUndefined()
    actor.stop()
  })

  it('derives a loaded collection without creating a style repair draft', async () => {
    const actor = createTestActor().start()
    const query = createDefaultCollectionQueryBlock('query')
    query.props.style = 'Card'
    loadDocument(actor, {...mockDocument, content: [query]} as unknown as HMDocument)

    await vi.waitFor(() => expect(actor.getSnapshot().matches('loaded')).toBe(true))
    expect(actor.getSnapshot().context.documentType).toBe('collection')
    expect(actor.getSnapshot().context.draftId).toBeNull()
  })
})

/** Create an actor with test-friendly provided actors. */
function createTestActor(inputOverrides: Partial<DocumentMachineInput> = {}) {
  const machine = documentMachine.provide({
    actors: {
      writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-123'})),
      publishDocument: fromPromise<HMDocument, any>(async () => ({
        ...mockDocument,
        version: 'bafynew',
      })),
      discardDraft: fromPromise<void, any>(async () => {}),
      renameDocument: fromPromise<{to: any}, any>(async () => ({
        to: {...mockDocumentId, id: 'hm://z6Mktest/doc/renamed', path: ['doc', 'renamed']},
      })),
      renameDraft: fromPromise<{path: string[]}, any>(async ({input}) => ({path: input.path})),
    },
    delays: {
      saveIndicatorDismiss: 50, // Fast dismiss for tests
    },
  })

  return createActor(machine, {
    input: {
      documentId: mockDocumentId,
      canEdit: true,
      ...inputOverrides,
    },
  })
}

/** Helper: send both events to transition loading → loaded (no draft). */
function loadDocument(actor: ReturnType<typeof createTestActor>, doc = mockDocument) {
  actor.send({type: 'document.loaded', document: doc})
  actor.send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null})
}

describe('serialized draft writes', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason: Error) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return {promise, resolve, reject}
  }

  it.each([undefined, 'existing-draft'])(
    'does not publish a failed save (%s), and retries before publishing',
    async (existingDraftId) => {
      const firstWrite = deferred<WriteDraftOutput>()
      const write = vi
        .fn()
        .mockImplementationOnce(() => firstWrite.promise)
        .mockResolvedValue({id: existingDraftId ?? 'new-draft'})
      const publish = vi.fn().mockResolvedValue({...mockDocument, version: 'published'})
      const actor = createActor(
        documentMachine.provide({
          actors: {
            writeDraft: fromPromise<WriteDraftOutput, WriteDraftInput>(({input}) => write(input)),
            publishDocument: fromPromise(publish),
          },
        }),
        {input: {documentId: mockDocumentId, canEdit: true, existingDraftId}},
      ).start()
      try {
        loadDocument(actor)
        actor.send({type: 'edit.start'})
        actor.send({type: 'change', metadata: {name: 'Unsaved title'}})
        actor.send({type: 'publish.start', pathOverride: ['first-attempt']})
        firstWrite.reject(new Error('Disk unavailable'))
        await waitFor(actor, (snapshot) => snapshot.matches({editing: {draft: 'failed'}}))

        expect(publish).not.toHaveBeenCalled()
        expect(selectSaveStatus(actor.getSnapshot())).toBe('changed')
        expect(selectSaveIndicatorStatus(actor.getSnapshot())).toBe('hidden')
        expect(actor.getSnapshot().context.pendingPublish).toBe(false)
        expect(actor.getSnapshot().context.pendingPathOverride).toBeNull()

        actor.send({type: 'publish.start', pathOverride: ['retry']})
        await waitFor(actor, (snapshot) => snapshot.matches('loaded'))
        expect(write).toHaveBeenCalledTimes(2)
        expect(write.mock.calls[1]![0].metadata.name).toBe('Unsaved title')
        expect(publish).toHaveBeenCalledTimes(1)
        expect(publish.mock.calls[0]![0].input.pathOverride).toEqual(['retry'])
      } finally {
        actor.stop()
      }
    },
  )

  it('serializes navigation edits behind the first write and publishes the final snapshot', async () => {
    const firstWrite = deferred<WriteDraftOutput>()
    const secondWrite = deferred<WriteDraftOutput>()
    const write = vi
      .fn()
      .mockImplementationOnce(() => firstWrite.promise)
      .mockImplementationOnce(() => secondWrite.promise)
    const publish = vi.fn().mockResolvedValue({...mockDocument, version: 'published'})
    const actor = createActor(
      documentMachine.provide({
        actors: {
          writeDraft: fromPromise<WriteDraftOutput, WriteDraftInput>(({input}) => write(input)),
          publishDocument: fromPromise(publish),
        },
      }),
      {input: {documentId: mockDocumentId, canEdit: true}},
    ).start()
    try {
      loadDocument(actor)
      actor.send({type: 'edit.start'})
      actor.send({type: 'change', metadata: {name: 'First title'}})
      actor.send({type: 'publish.start'})
      actor.send({type: 'change.navigation', navigation: []})
      actor.send({type: 'change', metadata: {name: 'Final title'}})
      expect(write).toHaveBeenCalledTimes(1)

      firstWrite.resolve({id: 'only-draft'})
      await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2))
      expect(write.mock.calls[1]![0]).toMatchObject({
        draftId: 'only-draft',
        navigation: [],
        metadata: {name: 'Final title'},
      })
      expect(publish).not.toHaveBeenCalled()
      secondWrite.resolve({id: 'only-draft'})
      await waitFor(actor, (snapshot) => snapshot.matches('loaded'))
      expect(publish).toHaveBeenCalledTimes(1)
      expect(publish.mock.calls[0]![0].input.draftId).toBe('only-draft')
    } finally {
      actor.stop()
    }
  })

  it.each([undefined, 'existing-draft'])(
    'drains an in-flight write before hiding the draft (%s)',
    async (existingDraftId) => {
      const firstWrite = deferred<WriteDraftOutput>()
      const secondWrite = deferred<WriteDraftOutput>()
      const write = vi
        .fn()
        .mockImplementationOnce(() => firstWrite.promise)
        .mockImplementationOnce(() => secondWrite.promise)
      const publish = vi.fn().mockResolvedValue(mockDocument)
      const pushExitContentToEditor = vi.fn()
      const actor = createActor(
        documentMachine.provide({
          actions: {pushExitContentToEditor},
          actors: {
            writeDraft: fromPromise<WriteDraftOutput, WriteDraftInput>(({input}) => write(input)),
            publishDocument: fromPromise(publish),
          },
        }),
        {input: {documentId: mockDocumentId, canEdit: true, existingDraftId}},
      ).start()
      try {
        loadDocument(actor)
        actor.send({type: 'edit.start'})
        actor.send({type: 'change', metadata: {name: 'First title'}})
        actor.send({type: 'publish.start'})
        actor.send({type: 'change', metadata: {name: 'Final title'}})
        actor.send({type: 'draftHidden.set', hidden: true})
        expect(write).toHaveBeenCalledTimes(1)
        expect(actor.getSnapshot().matches({editing: {draft: 'saving'}})).toBe(true)

        const draftId = existingDraftId ?? 'new-draft'
        firstWrite.resolve({id: draftId})
        await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2))
        expect(write.mock.calls[1]![0]).toMatchObject({draftId, metadata: {name: 'Final title'}})
        expect(pushExitContentToEditor).not.toHaveBeenCalled()
        secondWrite.resolve({id: draftId})
        await waitFor(actor, (snapshot) => snapshot.matches('loaded'))
        expect(actor.getSnapshot().context.draftHidden).toBe(true)
        expect(pushExitContentToEditor).toHaveBeenCalledTimes(1)
        expect(publish).not.toHaveBeenCalled()
      } finally {
        actor.stop()
      }
    },
  )

  it('does not flush a queued publish when a rebase conflict arrives during the save', async () => {
    const saved = deferred<WriteDraftOutput>()
    const publish = vi.fn().mockResolvedValue(mockDocument)
    const actor = createActor(
      documentMachine.provide({
        actors: {
          writeDraft: fromPromise<WriteDraftOutput, WriteDraftInput>(() => saved.promise),
          publishDocument: fromPromise(publish),
        },
      }),
      {input: {documentId: mockDocumentId, canEdit: true}},
    ).start()
    try {
      loadDocument(actor)
      actor.send({type: 'edit.start'})
      actor.send({type: 'change', metadata: {name: 'Local edit'}})
      actor.send({type: 'publish.start', pathOverride: ['blocked']})
      actor.send({type: 'rebase.detectConflict', conflictedBlockIds: ['block'], author: null})
      saved.resolve({id: 'conflicted-draft'})
      await waitFor(actor, (snapshot) => snapshot.matches({editing: {draft: 'idle'}}))
      expect(publish).not.toHaveBeenCalled()
      expect(actor.getSnapshot().matches({editing: {rebase: 'conflict'}})).toBe(true)
      expect(actor.getSnapshot().context.pendingPublish).toBe(false)
      expect(actor.getSnapshot().context.pendingPathOverride).toBeNull()
    } finally {
      actor.stop()
    }
  })
})

describe('retargetQueryBlockIncludesForPublish', () => {
  const draftId = {...mockDocumentId, path: ['parent', '-draft-123']}
  const publishedId = {...mockDocumentId, path: ['parent', 'published-title']}

  it('retargets only draft self-collections, including nested blocks', () => {
    const self = 'hm://z6Mktest/parent/-draft-123'
    const embed = (url: string, view: 'Card' | 'Collection' = 'Collection'): EditorBlock => ({
      id: 'embed',
      type: 'embed',
      content: [],
      children: [],
      props: {view, url, collection: JSON.stringify({mode: 'Children', style: 'Card', banner: false, columnCount: 3})},
    })
    const other = embed('hm://other/parent/-draft-123')
    const card = embed(self, 'Card')
    const blocks: EditorBlock[] = [
      {id: 'p', type: 'paragraph', props: {}, content: [], children: [embed(self), other, card]},
    ]
    const result = retargetQueryBlockIncludesForPublish(blocks, draftId, publishedId)
    expect(result[0]!.children).toEqual([embed('hm://z6Mktest/parent/published-title'), other, card])
  })

  it('rewrites query includes that target the current draft placeholder', () => {
    const blocks: EditorBlock[] = [
      {
        id: 'q1',
        type: 'query',
        props: {
          style: 'Card',
          queryIncludes: JSON.stringify([{space: mockDocumentId.uid, path: 'parent/-draft-123', mode: 'Children'}]),
        },
        content: [],
        children: [],
      },
    ]

    const result = retargetQueryBlockIncludesForPublish(blocks, draftId, publishedId)
    const includes = JSON.parse((result[0] as any).props.queryIncludes)

    expect(includes).toEqual([{space: mockDocumentId.uid, path: 'parent/published-title', mode: 'Children'}])
  })

  it('leaves query includes that do not target the current draft placeholder unchanged', () => {
    const blocks: EditorBlock[] = [
      {
        id: 'q1',
        type: 'query',
        props: {
          style: 'Card',
          queryIncludes: JSON.stringify([{space: mockDocumentId.uid, path: 'other/doc', mode: 'Children'}]),
        },
        content: [],
        children: [],
      },
    ]

    const result = retargetQueryBlockIncludesForPublish(blocks, draftId, publishedId)

    expect(result).toBe(blocks)
  })

  it('rewrites matching query includes in nested blocks', () => {
    const blocks: EditorBlock[] = [
      {
        id: 'p1',
        type: 'paragraph',
        props: {},
        content: [],
        children: [
          {
            id: 'q1',
            type: 'query',
            props: {
              style: 'List',
              queryIncludes: JSON.stringify([
                {space: mockDocumentId.uid, path: '/parent/-draft-123', mode: 'Children'},
              ]),
            },
            content: [],
            children: [],
          },
        ],
      },
    ]

    const result = retargetQueryBlockIncludesForPublish(blocks, draftId, publishedId)
    const includes = JSON.parse((result[0]!.children[0] as any).props.queryIncludes)

    expect(includes[0].path).toBe('parent/published-title')
  })

  it('leaves malformed query includes unchanged', () => {
    const blocks: EditorBlock[] = [
      {
        id: 'q1',
        type: 'query',
        props: {
          style: 'Card',
          queryIncludes: 'not-json',
        },
        content: [],
        children: [],
      },
    ]

    const result = retargetQueryBlockIncludesForPublish(blocks, draftId, publishedId)

    expect(result).toBe(blocks)
  })

  it('rewrites every matching include', () => {
    const blocks: EditorBlock[] = [
      {
        id: 'q1',
        type: 'query',
        props: {
          style: 'Card',
          queryIncludes: JSON.stringify([
            {space: mockDocumentId.uid, path: 'parent/-draft-123', mode: 'Children'},
            {space: 'someone-else', path: 'parent/-draft-123', mode: 'Children'},
            {space: mockDocumentId.uid, path: '/parent/-draft-123', mode: 'AllDescendants'},
          ]),
        },
        content: [],
        children: [],
      },
    ]

    const result = retargetQueryBlockIncludesForPublish(blocks, draftId, publishedId)
    const includes = JSON.parse((result[0] as any).props.queryIncludes)

    expect(includes.map((include: any) => include.path)).toEqual([
      'parent/published-title',
      'parent/-draft-123',
      'parent/published-title',
    ])
  })
})

describe('DocumentLifecycle machine', () => {
  it('starts in loading state', () => {
    const actor = createTestActor()
    actor.start()
    expect(actor.getSnapshot().value).toBe('loading')
    actor.stop()
  })

  it('loading → document.loaded alone → stays in loading (waits for draft.resolved)', () => {
    const actor = createTestActor()
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    expect(actor.getSnapshot().value).toBe('loading')
    expect(actor.getSnapshot().context.documentReady).toBe(true)
    expect(actor.getSnapshot().context.draftReady).toBe(false)
    expect(actor.getSnapshot().context.document).toBe(mockDocument)
    actor.stop()
  })

  it('replaces a draft placeholder with the published document that loads before edit permission', () => {
    const actor = createTestActor({canEdit: false, existingDraftId: 'draft-1'})
    actor.start()
    const placeholder = {...mockDocument, version: '', metadata: {}} as HMDocument
    actor.send({type: 'document.loaded', document: placeholder})
    actor.send({type: 'draft.resolved', draftId: 'draft-1', content: [], cursorPosition: null})
    expect(actor.getSnapshot().matches('loaded')).toBe(true)

    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'capability.changed', canEdit: true})

    expect(actor.getSnapshot().matches('editing')).toBe(true)
    expect(selectIsUnpublishedDraft(actor.getSnapshot())).toBe(false)
    expect(actor.getSnapshot().context.document?.metadata.name).toBe('Test Doc')
    expect(actor.getSnapshot().context.publishedVersion).toBe(mockDocument.version)
    actor.stop()
  })

  it.each([false, true])('keeps a refetched parent while waiting for draft hydration (draft: %s)', (hasDraft) => {
    const actor = createTestActor()
    actor.start()
    const card = {
      block: {id: 'child-card', type: 'Embed', link: 'hm://z6Mktest/doc/child', attributes: {view: 'Card'}},
      children: [],
    } as HMBlockNode
    const fresh = {...mockDocument, version: 'maintenance-version', content: [card]}
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'document.remoteUpdate', document: fresh})
    actor.send({
      type: 'draft.resolved',
      draftId: hasDraft ? 'parent-draft' : null,
      content: hasDraft ? [card] : null,
      cursorPosition: null,
      deps: hasDraft ? ['maintenance-version'] : null,
      baseBlocks: hasDraft ? [card] : null,
    })
    expect(actor.getSnapshot().context.document).toEqual(fresh)
    expect(actor.getSnapshot().context.publishedVersion).toBe('maintenance-version')
    if (hasDraft) {
      expect(actor.getSnapshot().context.deps).toEqual(['maintenance-version'])
      expect(actor.getSnapshot().context.baseBlocks).toEqual([card])
      expect(actor.getSnapshot().context.draftContent).toEqual([card])
    }
    actor.stop()
  })

  it('loading → document.loaded + draft.resolved → loaded', () => {
    const actor = createTestActor()
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null})
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    expect(actor.getSnapshot().context.publishedVersion).toBe('bafyabc.bafydef')
    expect(actor.getSnapshot().context.document).toBe(mockDocument)
    actor.stop()
  })

  it('loading → draft.resolved first, then document.loaded → loaded', () => {
    const actor = createTestActor()
    actor.start()
    actor.send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null})
    expect(actor.getSnapshot().value).toBe('loading')
    expect(actor.getSnapshot().context.draftReady).toBe(true)
    actor.send({type: 'document.loaded', document: mockDocument})
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    actor.stop()
  })

  it('loading → draft.resolved with draftId + document.loaded → loaded → auto-editing', () => {
    const actor = createTestActor()
    actor.start()
    actor.send({
      type: 'draft.resolved',
      draftId: 'my-draft',
      content: [{block: {id: 'b1', type: 'Paragraph', text: 'draft text', attributes: {}}, children: []}],
      cursorPosition: null,
    })
    actor.send({type: 'document.loaded', document: mockDocument})
    // Should auto-transition to editing via shouldAutoEdit
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    expect(actor.getSnapshot().context.draftId).toBe('my-draft')
    expect(actor.getSnapshot().context.shouldAutoEdit).toBe(false) // cleared
    expect(actor.getSnapshot().context.draftContent).toEqual([
      {block: {id: 'b1', type: 'Paragraph', text: 'draft text', attributes: {}}, children: []},
    ])
    actor.stop()
  })

  it('clears staged metadata and draft/editing state after publishing an attribute edit', async () => {
    // Reproduces the "publish button stays green/visible after publishing on the
    // :metadata view" report. The button is green when the unpublished change
    // count > 0 (Object.keys(context.metadata).length is one input) and it shows
    // while editing / a draft exists. So after publishing an attribute edit the
    // machine must clear context.metadata, draftId, and leave the editing state.
    const actor = createTestActor()
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null})

    // Edit an attribute (Attributes view sends edit.start then change{metadata}).
    actor.send({type: 'edit.start'})
    actor.send({type: 'change', metadata: {name: 'New Title'}})
    expect(actor.getSnapshot().context.metadata).toEqual({name: 'New Title'})
    expect(actor.getSnapshot().matches('editing')).toBe(true)

    // Publish.
    actor.send({type: 'publish.start'})
    await new Promise((r) => setTimeout(r, 60))

    const snap = actor.getSnapshot()
    expect(snap.value).toEqual({loaded: {rename: 'idle'}})
    // These three drive the publish button visibility/greying — all must reset.
    expect(snap.context.metadata).toEqual({}) // no staged metadata → change count 0
    expect(snap.context.draftId).toBeNull() // no draft
    expect(snap.matches('editing')).toBe(false) // not editing
    actor.stop()
  })

  it('draftContent is cleared on publish', async () => {
    const actor = createTestActor({existingDraftId: 'my-draft'})
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'publish.start'})
    await new Promise((r) => setTimeout(r, 50))
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    expect(actor.getSnapshot().context.draftContent).toBeNull()
    actor.stop()
  })

  it('renders published document content after publish even if stale draft props still exist', async () => {
    const staleDraftContent: HMBlockNode[] = [
      {block: {id: 'stale-draft', type: 'Paragraph', text: 'old draft', attributes: {}}, children: []},
    ]
    const publishedContent: HMBlockNode[] = [
      {block: {id: 'published-block', type: 'Paragraph', text: 'published text', attributes: {}}, children: []},
    ]
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<WriteDraftOutput, any>(async () => ({
          id: 'my-draft',
          content: staleDraftContent,
        })),
        publishDocument: fromPromise<HMDocument, any>(async () => ({
          ...mockDocument,
          version: 'bafy-published',
          content: publishedContent,
        })),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, existingDraftId: 'my-draft'},
    })

    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'publish.start'})
    await new Promise((r) => setTimeout(r, 0))

    const snapshot = actor.getSnapshot()
    expect(snapshot.value).toEqual({loaded: {rename: 'idle'}})
    expect(snapshot.context.draftId).toBeNull()
    expect(selectRenderableBlocks(snapshot)).toBe(publishedContent)
    actor.stop()
  })

  it('draftContent is cleared on discard', async () => {
    const actor = createTestActor()
    actor.start()
    actor.send({
      type: 'draft.resolved',
      draftId: 'my-draft',
      content: [{block: {id: 'b1', type: 'Paragraph', text: 'draft', attributes: {}}, children: []}],
      cursorPosition: null,
    })
    actor.send({type: 'document.loaded', document: mockDocument})
    expect(actor.getSnapshot().context.draftContent).not.toBeNull()
    actor.send({type: 'edit.discard'})
    await new Promise((r) => setTimeout(r, 0))
    expect(actor.getSnapshot().context.draftContent).toBeNull()
    actor.stop()
  })

  it('draftCursorPosition is stored on draft.resolved and cleared on discard', async () => {
    const actor = createTestActor()
    actor.start()
    actor.send({
      type: 'draft.resolved',
      draftId: 'my-draft',
      content: [{block: {id: 'b1', type: 'Paragraph', text: 'draft', attributes: {}}, children: []}],
      cursorPosition: 42,
    })
    actor.send({type: 'document.loaded', document: mockDocument})
    expect(actor.getSnapshot().context.draftCursorPosition).toBe(42)
    actor.send({type: 'edit.discard'})
    await new Promise((r) => setTimeout(r, 0))
    expect(actor.getSnapshot().context.draftCursorPosition).toBeNull()
    actor.stop()
  })

  it('draftContent is preserved on edit.cancel', () => {
    const actor = createTestActor()
    actor.start()
    actor.send({
      type: 'draft.resolved',
      draftId: 'my-draft',
      content: [{block: {id: 'b1', type: 'Paragraph', text: 'draft', attributes: {}}, children: []}],
      cursorPosition: null,
    })
    actor.send({type: 'document.loaded', document: mockDocument})
    expect(actor.getSnapshot().context.draftContent).not.toBeNull()
    actor.send({type: 'edit.cancel'})
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    // draftContent preserved so re-entering editing still has it
    expect(actor.getSnapshot().context.draftContent).not.toBeNull()
    actor.stop()
  })

  it('updates the active draft content from a cleanup-originated external draft write', () => {
    const actor = createTestActor()
    actor.start()
    actor.send({
      type: 'draft.resolved',
      draftId: 'my-draft',
      content: [{block: {id: 'stale-card', type: 'Embed', link: 'hm://deleted', attributes: {}}, children: []}],
      cursorPosition: null,
      deps: ['old-dep'],
    })
    actor.send({type: 'document.loaded', document: mockDocument})

    const cleanedContent = [{id: 'kept-paragraph', type: 'paragraph', props: {}, content: [], children: []}]
    actor.send({
      type: 'draft.externallyModified',
      draftId: 'my-draft',
      source: 'document-card-cleanup',
      content: cleanedContent,
      deps: ['old-dep'],
      mineTouchedIds: ['kept-paragraph'],
      baseBlocks: mockDocument.content,
    } as any)

    const ctx = actor.getSnapshot().context
    expect(ctx.draftContent).toBe(cleanedContent)
    expect(ctx.mineTouchedIds).toEqual(['kept-paragraph'])
    expect(ctx.baseBlocks).toBe(mockDocument.content)
    actor.stop()
  })

  it('late initial published document resolution while editing updates document data without entering rebase', () => {
    const placeholderDocument = {
      ...mockDocument,
      version: '',
      content: [],
    } as unknown as HMDocument
    const actor = createTestActor()
    actor.start()
    actor.send({
      type: 'draft.resolved',
      draftId: 'my-draft',
      content: [{block: {id: 'draft-block', type: 'Paragraph', text: 'draft text', attributes: {}}, children: []}],
      cursorPosition: null,
    })
    actor.send({type: 'document.loaded', document: placeholderDocument})
    expect(actor.getSnapshot().matches('editing')).toBe(true)

    actor.send({type: 'document.loaded', document: mockDocument})

    const ctx = actor.getSnapshot().context
    expect(ctx.document).toBe(mockDocument)
    expect(ctx.publishedVersion).toBe(mockDocument.version)
    expect(ctx.pendingRemoteDocument).toBeNull()
    expect(selectPendingRemoteVersion(actor.getSnapshot())).toBeNull()
    expect(actor.getSnapshot().matches({editing: {rebase: 'idle', rename: 'idle'}})).toBe(true)
    actor.stop()
  })

  it('updates draftContent after an autosave returns the saved content', async () => {
    const savedContent: HMBlockNode[] = [
      {block: {id: 'saved', type: 'Paragraph', text: 'latest draft', attributes: {}}, children: []},
    ]
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<WriteDraftOutput, any>(async () => ({
          id: 'draft-123',
          content: savedContent,
          cursorPosition: 7,
        })),
        publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
      delays: {autosaveTimeout: 10, saveIndicatorDismiss: 10},
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true},
    })
    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    actor.send({type: 'change'})
    await new Promise((r) => setTimeout(r, 30))

    expect(actor.getSnapshot().context.draftContent).toEqual(savedContent)
    expect(actor.getSnapshot().context.draftCursorPosition).toBe(7)
    actor.stop()
  })

  it('loading → document.error → stays in loading (stores error)', () => {
    const actor = createTestActor()
    actor.start()
    actor.send({type: 'document.error', error: 'network failure'})
    expect(actor.getSnapshot().value).toBe('loading')
    expect(actor.getSnapshot().context.error).toBe('network failure')
    actor.stop()
  })

  it('loading → document.error → document.loaded + draft.resolved → loaded (retry succeeds)', () => {
    const actor = createTestActor()
    actor.start()
    actor.send({type: 'document.error', error: 'fail'})
    expect(actor.getSnapshot().value).toBe('loading')
    loadDocument(actor)
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    expect(actor.getSnapshot().context.error).toBe('fail')
    actor.stop()
  })

  it('loading → 10s timeout → error (no document loaded)', async () => {
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-123'})),
        publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
      delays: {
        loadingTimeout: 50, // Short timeout for test
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true},
    })
    actor.start()
    await new Promise((r) => setTimeout(r, 100))
    expect(actor.getSnapshot().value).toBe('error')
    actor.stop()
  })

  it('error → document.retry → loading (clears error)', async () => {
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-123'})),
        publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
      delays: {
        loadingTimeout: 50,
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true},
    })
    actor.start()
    await new Promise((r) => setTimeout(r, 100))
    expect(actor.getSnapshot().value).toBe('error')
    actor.send({type: 'document.retry'})
    expect(actor.getSnapshot().value).toBe('loading')
    expect(actor.getSnapshot().context.error).toBeNull()
    // Can now succeed
    loadDocument(actor)
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    actor.stop()
  })

  it('loading → both sources before timeout → no error', async () => {
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-123'})),
        publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
      delays: {
        loadingTimeout: 200,
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true},
    })
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null})
    await new Promise((r) => setTimeout(r, 300))
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    actor.stop()
  })

  it('loaded → edit.start (canEdit=true) → editing.idle', () => {
    const actor = createTestActor()
    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    // deps should be set from publishedVersion
    expect(actor.getSnapshot().context.deps).toEqual(['bafyabc.bafydef'])
    actor.stop()
  })

  it('loaded → edit.start (canEdit=false) → stays loaded', () => {
    const actor = createTestActor({canEdit: false})
    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    actor.stop()
  })

  it('loaded → capability.changed(false) → edit.start → stays loaded', () => {
    const actor = createTestActor({canEdit: true})
    actor.start()
    loadDocument(actor)
    actor.send({type: 'capability.changed', canEdit: false})
    actor.send({type: 'edit.start'})
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    expect(actor.getSnapshot().context.canEdit).toBe(false)
    expect(actor.getSnapshot().context.pendingEditCursorPosition).toBeNull()
    actor.stop()
  })

  it('loaded → draft.existing (canEdit=false) → stores draft and stays loaded', () => {
    const actor = createTestActor({canEdit: false})
    actor.start()
    loadDocument(actor)
    actor.send({type: 'draft.existing', draftId: 'draft-123'})
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    expect(actor.getSnapshot().context.draftId).toBe('draft-123')
    actor.stop()
  })

  it('loaded → draft.existing (canEdit=true) → editing', () => {
    const actor = createTestActor({canEdit: true})
    actor.start()
    loadDocument(actor)
    actor.send({type: 'draft.existing', draftId: 'draft-123'})
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    expect(actor.getSnapshot().context.draftId).toBe('draft-123')
    actor.stop()
  })

  it('loaded → edit.start (isLatest=false) → stays loaded', () => {
    const actor = createTestActor({isLatest: false})
    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    actor.stop()
  })

  it('draft.resolved preserves stored draft deps when auto-entering editing', () => {
    const actor = createTestActor()
    actor.start()
    actor.send({
      type: 'draft.resolved',
      draftId: 'my-draft',
      content: [{block: {id: 'b1', type: 'Paragraph', text: 'draft text', attributes: {}}, children: []}],
      cursorPosition: null,
      deps: ['older-base'],
    })
    actor.send({type: 'document.loaded', document: mockDocument})
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    expect(actor.getSnapshot().context.deps).toEqual(['older-base'])
    actor.stop()
  })

  it('editing.idle → change → editing.changed', () => {
    const actor = createTestActor()
    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    actor.send({type: 'change'})
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'changed', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    actor.stop()
  })

  it('editing.changed → autosave timeout → editing.saving (no draftId)', async () => {
    const actor = createTestActor()
    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    actor.send({type: 'change'})

    // Wait for autosave timeout (500ms) + buffer
    await new Promise((r) => setTimeout(r, 600))
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    // After the first save completes, it goes to idle with draftId set
    expect(actor.getSnapshot().context.draftId).toBe('draft-123')
    expect(actor.getSnapshot().context.draftCreated).toBe(true)
    actor.stop()
  })

  it('editing.changed → autosave timeout → editing.saving (has draftId)', async () => {
    const actor = createTestActor({existingDraftId: 'existing-draft'})
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    // existingDraft triggers auto-transition to editing
    actor.send({type: 'change'})

    await new Promise((r) => setTimeout(r, 600))
    // After saving completes, goes to idle
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    actor.stop()
  })

  it('editing → edit.cancel → loaded', () => {
    const actor = createTestActor()
    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    actor.send({type: 'edit.cancel'})
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    expect(actor.getSnapshot().context.draftCreated).toBe(false)
    actor.stop()
  })

  it('editing.idle → publish.start (has draftId) → publishing.inProgress', () => {
    const actor = createTestActor({existingDraftId: 'my-draft'})
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    // auto-transitions to editing because of existingDraftId
    actor.send({type: 'publish.start'})
    expect(actor.getSnapshot().value).toEqual({publishing: 'inProgress'})
    actor.stop()
  })

  it('publishing.inProgress → done → cleaningUp → loaded', async () => {
    const actor = createTestActor({existingDraftId: 'my-draft'})
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'publish.start'})

    await new Promise((r) => setTimeout(r, 50))
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    expect(actor.getSnapshot().context.draftId).toBeNull()
    expect(actor.getSnapshot().context.draftCreated).toBe(false)
    actor.stop()
  })

  it('publishing with keptDraftContent keeps the draft rebased onto the published version', async () => {
    const publishedNode: HMBlockNode = {
      block: {id: 'published', type: 'Paragraph', text: 'published text', attributes: {}},
      children: [],
    }
    const cardNode: HMBlockNode = {
      block: {
        id: 'card',
        type: 'Embed',
        link: 'hm://z6Mktest/child',
        attributes: {view: 'Card', draftId: 'child-draft'},
      },
      children: [{block: {id: 'nested', type: 'Paragraph', text: 'in card', attributes: {}}, children: []}],
    }
    const publishedDocument = {
      ...mockDocument,
      content: [publishedNode],
      version: 'bafynew',
    }
    const keptDraftContent = [publishedNode, cardNode]
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'my-draft'})),
        publishDocument: fromPromise<HMDocument & {keptDraftContent?: HMBlockNode[]}, any>(async () => ({
          ...publishedDocument,
          keptDraftContent,
        })),
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, existingDraftId: 'my-draft', maintenanceRevision: 3},
    })
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'childDraftRefs.changed', draftIds: ['child-draft']})
    actor.send({type: 'publish.start'})

    await new Promise((r) => setTimeout(r, 50))
    const snapshot = actor.getSnapshot()
    expect(snapshot.value).toEqual({loaded: {rename: 'idle'}})
    // The draft survives: its content is the kept draft (cards included),
    // rebased onto the version just published.
    expect(snapshot.context.draftId).toBe('my-draft')
    expect(snapshot.context.draftContent).toEqual(keptDraftContent)
    expect(snapshot.context.deps).toEqual(['bafynew'])
    expect(snapshot.context.baseBlocks).toEqual(publishedDocument.content)
    expect(snapshot.context.document).toMatchObject(publishedDocument)
    expect(snapshot.context.publishedVersion).toBe('bafynew')
    expect(snapshot.context.mineTouchedIds).toEqual([])
    expect(snapshot.context.pendingDeletedChildDraftIds).toEqual([])
    expect(snapshot.context.removedChildDocumentIds).toEqual([])
    // The maintenance epoch and the still-referenced child drafts survive: the
    // cards stay in the draft, so autosaves and removals must keep tracking them.
    expect(snapshot.context.maintenanceRevision).toBe(3)
    expect(snapshot.context.referencedChildDraftIds).toEqual(['child-draft'])
    actor.stop()
  })

  it('publishing without keptDraftContent clears draft state as before', async () => {
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'my-draft'})),
        publishDocument: fromPromise<HMDocument, any>(async () => ({...mockDocument, version: 'bafynew'})),
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, existingDraftId: 'my-draft'},
    })
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'publish.start'})

    await new Promise((r) => setTimeout(r, 50))
    const snapshot = actor.getSnapshot()
    expect(snapshot.value).toEqual({loaded: {rename: 'idle'}})
    expect(snapshot.context.draftId).toBeNull()
    expect(snapshot.context.draftContent).toBeNull()
    expect(snapshot.context.baseBlocks).toBeNull()
    actor.stop()
  })

  it('publish.start with pathOverride forwards the array verbatim into the actor input', async () => {
    let receivedInput: any = null
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-123'})),
        publishDocument: fromPromise<HMDocument, any>(async ({input}) => {
          receivedInput = input
          return {...mockDocument, version: 'bafynew'}
        }),
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, existingDraftId: 'my-draft'},
    })
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    const override = ['parent', 'my-typed-slug']
    actor.send({type: 'publish.start', pathOverride: override})
    await new Promise((r) => setTimeout(r, 50))
    expect(receivedInput).not.toBeNull()
    expect(receivedInput.pathOverride).toEqual(override)
    actor.stop()
  })

  it('publish.start without pathOverride forwards undefined to the actor input', async () => {
    let receivedInput: any = null
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-123'})),
        publishDocument: fromPromise<HMDocument, any>(async ({input}) => {
          receivedInput = input
          return {...mockDocument, version: 'bafynew'}
        }),
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, existingDraftId: 'my-draft'},
    })
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'publish.start'})
    await new Promise((r) => setTimeout(r, 50))
    expect(receivedInput).not.toBeNull()
    expect(receivedInput.pathOverride).toBeUndefined()
    actor.stop()
  })

  it('successful publish clears pendingPathOverride during cleanup', async () => {
    const actor = createTestActor({existingDraftId: 'my-draft'})
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'publish.start', pathOverride: ['custom', 'slug']})
    // While the publish is in flight the override is captured in context
    expect(actor.getSnapshot().context.pendingPathOverride).toEqual(['custom', 'slug'])
    await new Promise((r) => setTimeout(r, 50))
    // clearDraftState in cleaningUp wipes the override
    expect(actor.getSnapshot().context.pendingPathOverride).toBeNull()
    actor.stop()
  })

  it('failed publish resumes the edited content and allows retry without resetting it', async () => {
    let editorText = ''
    let attempts = 0
    const machine = documentMachine.provide({
      actions: {
        applyInitialContentToEditor: () => {
          editorText = ''
        },
      },
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-123'})),
        publishDocument: fromPromise<HMDocument, any>(async () => {
          attempts++
          if (attempts === 1) throw new Error('publish exploded')
          return {...mockDocument, version: 'bafynew'}
        }),
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, existingDraftId: 'my-draft'},
    })
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    editorText = 'Text added to the empty document'
    actor.send({type: 'publish.start', pathOverride: ['custom', 'slug']})
    expect(actor.getSnapshot().context.pendingPathOverride).toEqual(['custom', 'slug'])
    await waitFor(actor, (snapshot) => snapshot.matches('editing'))
    expect(actor.getSnapshot().context.pendingPathOverride).toBeNull()
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    expect(editorText).toBe('Text added to the empty document')
    expect(actor.getSnapshot().context.draftId).toBe('my-draft')
    actor.send({type: 'publish.start'})
    await waitFor(actor, (snapshot) => snapshot.matches('loaded'))
    expect(attempts).toBe(2)
    expect(editorText).toBe('Text added to the empty document')
    actor.stop()
  })

  it('publishing success spawns pushDocument actor with the published document', async () => {
    const pushCalls: PushDocumentInput[] = []
    const publishedDoc: HMDocument = {...mockDocument, version: 'bafynew'}
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-123'})),
        publishDocument: fromPromise<HMDocument, any>(async () => publishedDoc),
        pushDocument: fromPromise<void, PushDocumentInput>(async ({input}) => {
          pushCalls.push(input)
        }),
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, existingDraftId: 'my-draft'},
    })
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'publish.start'})
    await new Promise((r) => setTimeout(r, 50))
    expect(pushCalls).toHaveLength(1)
    const firstCall = pushCalls[0]!
    expect(firstCall.publishedDocument.version).toBe('bafynew')
    expect(firstCall.publishedDocument.account).toBe(publishedDoc.account)
    actor.stop()
  })

  // -- publish.start flush from non-idle editing sub-states (Phase 2) --

  it('publish.start in editing.changed flushes the autosave then publishes (no draftId yet)', async () => {
    const publishCalls: any[] = []
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => {
          await new Promise((r) => setTimeout(r, 30))
          return {id: 'draft-changed'}
        }),
        publishDocument: fromPromise<HMDocument, any>(async ({input}) => {
          publishCalls.push(input)
          return {...mockDocument, version: 'bafychanged'}
        }),
      },
      delays: {
        autosaveTimeout: 1000, // long, so publish.start must skip the timer
        saveIndicatorDismiss: 10,
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true},
    })
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null})
    actor.send({type: 'edit.start'})
    actor.send({type: 'change'})
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'changed', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })

    // Click publish during the 500ms autosave debounce window.
    actor.send({type: 'publish.start', pathOverride: ['my', 'slug']})
    expect(actor.getSnapshot().context.pendingPublish).toBe(true)
    // No draftId yet → flushed via saving.
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'saving', saveIndicator: 'saving', rebase: 'idle', rename: 'idle'},
    })

    // Wait for the successful write → publishing → cleaningUp → loaded.
    await new Promise((r) => setTimeout(r, 100))
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    expect(publishCalls).toHaveLength(1)
    expect(publishCalls[0].draftId).toBe('draft-changed')
    expect(publishCalls[0].pathOverride).toEqual(['my', 'slug'])
    expect(actor.getSnapshot().context.pendingPublish).toBe(false)
    expect(actor.getSnapshot().context.pendingPathOverride).toBeNull()
    actor.stop()
  })

  it('publish.start while editing.saving queues + publishes once the create resolves', async () => {
    const publishCalls: any[] = []
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => {
          await new Promise((r) => setTimeout(r, 60))
          return {id: 'draft-creating'}
        }),
        publishDocument: fromPromise<HMDocument, any>(async ({input}) => {
          publishCalls.push(input)
          return {...mockDocument, version: 'bafycreate'}
        }),
      },
      delays: {
        autosaveTimeout: 10,
        saveIndicatorDismiss: 10,
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true},
    })
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null})
    actor.send({type: 'edit.start'})
    actor.send({type: 'change'})
    // Wait for autosave to enter `saving`.
    await new Promise((r) => setTimeout(r, 25))
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'saving', saveIndicator: 'saving', rebase: 'idle', rename: 'idle'},
    })

    actor.send({type: 'publish.start'})
    // Stays in saving, just flips the flag.
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'saving', saveIndicator: 'saving', rebase: 'idle', rename: 'idle'},
    })
    expect(actor.getSnapshot().context.pendingPublish).toBe(true)

    await new Promise((r) => setTimeout(r, 80))
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    expect(publishCalls).toHaveLength(1)
    expect(publishCalls[0].draftId).toBe('draft-creating')
    actor.stop()
  })

  it('publish.start while editing.saving queues + publishes once the save resolves', async () => {
    const publishCalls: any[] = []
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => {
          await new Promise((r) => setTimeout(r, 60))
          return {id: 'existing-draft'}
        }),
        publishDocument: fromPromise<HMDocument, any>(async ({input}) => {
          publishCalls.push(input)
          return {...mockDocument, version: 'bafysave'}
        }),
      },
      delays: {
        autosaveTimeout: 10,
        saveIndicatorDismiss: 10,
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, existingDraftId: 'existing-draft'},
    })
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    // existingDraftId triggers auto-edit.
    actor.send({type: 'change'})
    await new Promise((r) => setTimeout(r, 25))
    // hasDraftId branch → enters saving.
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'saving', saveIndicator: 'saving', rebase: 'idle', rename: 'idle'},
    })

    actor.send({type: 'publish.start', pathOverride: ['queued', 'path']})
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'saving', saveIndicator: 'saving', rebase: 'idle', rename: 'idle'},
    })
    expect(actor.getSnapshot().context.pendingPublish).toBe(true)
    expect(actor.getSnapshot().context.pendingPathOverride).toEqual(['queued', 'path'])

    await new Promise((r) => setTimeout(r, 80))
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    expect(publishCalls).toHaveLength(1)
    expect(publishCalls[0].draftId).toBe('existing-draft')
    expect(publishCalls[0].pathOverride).toEqual(['queued', 'path'])
    actor.stop()
  })

  it('double-clicking publish during a save fires publishDocument exactly once', async () => {
    const publishCalls: any[] = []
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => {
          await new Promise((r) => setTimeout(r, 60))
          return {id: 'existing-draft'}
        }),
        publishDocument: fromPromise<HMDocument, any>(async ({input}) => {
          publishCalls.push(input)
          return {...mockDocument, version: 'bafydbl'}
        }),
      },
      delays: {
        autosaveTimeout: 10,
        saveIndicatorDismiss: 10,
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, existingDraftId: 'existing-draft'},
    })
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'change'})
    await new Promise((r) => setTimeout(r, 25))
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'saving', saveIndicator: 'saving', rebase: 'idle', rename: 'idle'},
    })

    // Two rapid clicks while the save is in flight.
    actor.send({type: 'publish.start', pathOverride: ['first', 'click']})
    actor.send({type: 'publish.start'})
    expect(actor.getSnapshot().context.pendingPublish).toBe(true)
    // First click's pathOverride wins (preserved when second click omits it).
    expect(actor.getSnapshot().context.pendingPathOverride).toEqual(['first', 'click'])

    await new Promise((r) => setTimeout(r, 80))
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    expect(publishCalls).toHaveLength(1)
    expect(publishCalls[0].pathOverride).toEqual(['first', 'click'])
    actor.stop()
  })

  it('publishing transitions to loaded without waiting for pushDocument (fire-and-forget)', async () => {
    let resolvePush: () => void = () => {}
    const pushStarted = new Promise<void>((resolve) => {
      resolvePush = resolve
    })
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-123'})),
        publishDocument: fromPromise<HMDocument, any>(async () => ({
          ...mockDocument,
          version: 'bafynew',
        })),
        pushDocument: fromPromise<void, PushDocumentInput>(async () => {
          resolvePush()
          // Hang for longer than the test so we can prove the machine doesn't wait.
          await new Promise((r) => setTimeout(r, 10_000))
        }),
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, existingDraftId: 'my-draft'},
    })
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'publish.start'})
    await pushStarted
    // Machine should be back in loaded even though pushDocument is still running.
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    actor.stop()
  })

  it('document.remoteUpdate in loaded → updates publishedVersion', () => {
    const updatedDoc = {...mockDocument, version: 'bafynewer'}
    const actor = createTestActor()
    actor.start()
    loadDocument(actor)
    actor.send({type: 'document.remoteUpdate', document: updatedDoc})
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    expect(actor.getSnapshot().context.publishedVersion).toBe('bafynewer')
    actor.stop()
  })

  it('document.remoteUpdate in editing → stashes pending remote document only', () => {
    const updatedDoc = {...mockDocument, version: 'bafynewer'}
    const actor = createTestActor()
    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    actor.send({type: 'document.remoteUpdate', document: updatedDoc})
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    expect(actor.getSnapshot().context.pendingRemoteDocument).toBe(updatedDoc)
    expect(selectPendingRemoteVersion(actor.getSnapshot())).toBe('bafynewer')
    // publishedVersion stays the same
    expect(actor.getSnapshot().context.publishedVersion).toBe('bafyabc.bafydef')
    actor.stop()
  })

  it('route version change to old version promotes a pending route document before leaving editing', () => {
    const previousDoc = {...mockDocument, version: 'latest-version'} as HMDocument
    const oldVersionDoc = {
      ...mockDocument,
      version: 'old-version',
      content: [{block: {id: 'old', type: 'Paragraph', text: 'old version', attributes: {}}, children: []}],
    } as HMDocument
    const actor = createTestActor()
    actor.start()
    loadDocument(actor, previousDoc)
    actor.send({type: 'edit.start'})

    // React effects can deliver the document update before the route-version update.
    actor.send({type: 'document.remoteUpdate', document: oldVersionDoc})
    actor.send({type: 'version.changed', isLatest: false, routeVersion: 'old-version'})

    const snapshot = actor.getSnapshot()
    expect(snapshot.value).toEqual({loaded: {rename: 'idle'}})
    expect(snapshot.context.document).toBe(oldVersionDoc)
    expect(snapshot.context.publishedVersion).toBe('old-version')
    expect(snapshot.context.pendingRemoteDocument).toBeNull()
    expect(selectRenderableBlocks(snapshot)).toBe(oldVersionDoc.content)
    actor.stop()
  })

  it('route version change does not promote an unrelated pending remote document', () => {
    const previousDoc = {...mockDocument, version: 'latest-version'} as HMDocument
    const unrelatedRemoteDoc = {...mockDocument, version: 'newer-remote-version'} as HMDocument
    const actor = createTestActor()
    actor.start()
    loadDocument(actor, previousDoc)
    actor.send({type: 'edit.start'})

    actor.send({type: 'document.remoteUpdate', document: unrelatedRemoteDoc})
    actor.send({type: 'version.changed', isLatest: false, routeVersion: 'old-version'})

    const snapshot = actor.getSnapshot()
    expect(snapshot.value).toEqual({loaded: {rename: 'idle'}})
    expect(snapshot.context.document).toBe(previousDoc)
    expect(snapshot.context.publishedVersion).toBe('latest-version')
    expect(snapshot.context.pendingRemoteDocument).toBeNull()
    actor.stop()
  })

  it('loaded with existingDraftId auto-transitions to editing', () => {
    const actor = createTestActor({existingDraftId: 'existing-draft'})
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    actor.stop()
  })

  it('publish.start without draftId stays in editing.idle', () => {
    const actor = createTestActor()
    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    actor.send({type: 'publish.start'})
    // No draftId, guard blocks transition
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    actor.stop()
  })

  it('change with metadata updates context.metadata', () => {
    const actor = createTestActor()
    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    actor.send({type: 'change', metadata: {name: 'New Title'}})
    expect(actor.getSnapshot().context.metadata).toEqual({name: 'New Title'})
    actor.stop()
  })

  it('rootChildrenType.change updates metadata and marks the draft changed', () => {
    const actor = createTestActor()
    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    actor.send({type: 'rootChildrenType.change', childrenType: 'Unordered'})
    expect(actor.getSnapshot().context.metadata).toEqual({childrenType: 'Unordered'})
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'changed', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    actor.stop()
  })

  // -- capability.changed tests --

  it('capability.changed in loaded → updates canEdit', () => {
    const actor = createTestActor({canEdit: true})
    actor.start()
    loadDocument(actor)
    expect(actor.getSnapshot().context.canEdit).toBe(true)
    actor.send({type: 'capability.changed', canEdit: false})
    expect(actor.getSnapshot().context.canEdit).toBe(false)
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    actor.stop()
  })

  it('capability.changed in editing (lost) → exits to loaded', () => {
    const actor = createTestActor({canEdit: true})
    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    actor.send({type: 'capability.changed', canEdit: false})
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    expect(actor.getSnapshot().context.canEdit).toBe(false)
    actor.stop()
  })

  it('capability.changed in editing (still can edit) → stays in editing', () => {
    const actor = createTestActor({canEdit: true})
    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    actor.send({type: 'capability.changed', canEdit: true})
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    actor.stop()
  })

  it('capability.changed in loading → updates canEdit', () => {
    const actor = createTestActor({canEdit: false})
    actor.start()
    expect(actor.getSnapshot().value).toBe('loading')
    actor.send({type: 'capability.changed', canEdit: true})
    expect(actor.getSnapshot().context.canEdit).toBe(true)
    actor.stop()
  })

  it('capability.changed to true + existing draft → auto-edit after loaded', () => {
    // existingDraftId sets draftReady: true, so only document.loaded is needed
    const actor = createTestActor({canEdit: false, existingDraftId: 'draft-1'})
    actor.start()
    actor.send({type: 'capability.changed', canEdit: true})
    actor.send({type: 'document.loaded', document: mockDocument})
    // shouldAutoEdit is true (from existingDraftId), draftReady is true,
    // documentReady is now true → transitions to loaded → always to editing
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    actor.stop()
  })

  it('edit.discard → loaded (clears draftId)', async () => {
    const actor = createTestActor({existingDraftId: 'draft-to-discard'})
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    // auto-transitions to editing because of existingDraftId
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    actor.send({type: 'edit.discard'})
    await new Promise((r) => setTimeout(r, 0))
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    expect(actor.getSnapshot().context.draftId).toBeNull()
    expect(actor.getSnapshot().context.draftCreated).toBe(false)
    actor.stop()
  })

  it('tracks removed child draft refs and restores them on undo', () => {
    const actor = createTestActor({existingDraftId: 'parent-draft'})
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'childDraftRefs.changed', draftIds: ['child-a', 'child-b']})
    expect(actor.getSnapshot().context.referencedChildDraftIds).toEqual(['child-a', 'child-b'])
    expect(actor.getSnapshot().context.pendingDeletedChildDraftIds).toEqual([])

    actor.send({type: 'childDraftRefs.changed', draftIds: ['child-b']})
    expect(actor.getSnapshot().context.pendingDeletedChildDraftIds).toEqual(['child-a'])

    actor.send({type: 'childDraftRefs.changed', draftIds: ['child-a', 'child-b']})
    expect(actor.getSnapshot().context.pendingDeletedChildDraftIds).toEqual([])
    actor.stop()
  })

  it('passes pending deleted child draft ids to publishDocument', async () => {
    let publishInput: any = null
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'parent-draft'})),
        publishDocument: fromPromise<HMDocument, any>(async ({input}) => {
          publishInput = input
          return {...mockDocument, version: 'published-with-cleanup'}
        }),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
      delays: {autosaveTimeout: 10, saveIndicatorDismiss: 10},
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, existingDraftId: 'parent-draft'},
    })
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'childDraftRefs.changed', draftIds: ['child-a', 'child-b']})
    actor.send({type: 'childDraftRefs.changed', draftIds: ['child-b']})
    actor.send({type: 'publish.start'})
    await new Promise((r) => setTimeout(r, 0))
    expect(publishInput.deletedChildDraftIds).toEqual(['child-a'])
    actor.stop()
  })

  it('passes pending deleted child draft ids to discardDraft', async () => {
    let discardInput: any = null
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'parent-draft'})),
        publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        discardDraft: fromPromise<void, any>(async ({input}) => {
          discardInput = input
        }),
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, existingDraftId: 'parent-draft'},
    })
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'childDraftRefs.changed', draftIds: ['child-a', 'child-b']})
    actor.send({type: 'childDraftRefs.changed', draftIds: ['child-b']})
    actor.send({type: 'edit.discard'})
    await new Promise((r) => setTimeout(r, 0))
    // Discarding deletes both the removed-card drafts and the still-referenced ones.
    expect(discardInput).toEqual({draftId: 'parent-draft', deletedChildDraftIds: ['child-a', 'child-b']})
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    actor.stop()
  })

  // -- draft.existing event tests (async draft discovery on reload) --

  it('draft.existing in loading → stores draftId, then document.loaded auto-transitions to editing', () => {
    const actor = createTestActor()
    actor.start()
    expect(actor.getSnapshot().value).toBe('loading')
    // Draft discovered while still loading
    actor.send({type: 'draft.existing', draftId: 'late-draft'})
    expect(actor.getSnapshot().context.draftId).toBe('late-draft')
    expect(actor.getSnapshot().context.shouldAutoEdit).toBe(true)
    expect(actor.getSnapshot().value).toBe('loading') // still loading
    // Document arrives
    actor.send({type: 'document.loaded', document: mockDocument})
    // Should auto-transition to editing via the always guard
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    expect(actor.getSnapshot().context.shouldAutoEdit).toBe(false) // cleared
    actor.stop()
  })

  it('draft.existing in loaded → transitions directly to editing', () => {
    const actor = createTestActor()
    actor.start()
    loadDocument(actor)
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    // Draft discovered after document loaded
    actor.send({type: 'draft.existing', draftId: 'late-draft'})
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    expect(actor.getSnapshot().context.draftId).toBe('late-draft')
    expect(actor.getSnapshot().context.draftCreated).toBe(true)
    actor.stop()
  })

  // -- saveIndicator parallel state tests --

  it('saveIndicator: hidden → saving → saved → hidden lifecycle', async () => {
    // Use a slow writeDraft so we can observe the 'saving' indicator state
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => {
          await new Promise((r) => setTimeout(r, 100))
          return {id: 'draft-456'}
        }),
        publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
      delays: {
        autosaveTimeout: 50,
        saveIndicatorDismiss: 100,
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true},
    })
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null})
    actor.send({type: 'edit.start'})
    actor.send({type: 'change'})

    // Initially: changed, indicator hidden
    expect(actor.getSnapshot().matches({editing: {saveIndicator: 'hidden'}})).toBe(true)

    // After autosave triggers (50ms) → saving entry raises _save.started → indicator: saving
    // Actor is still running (takes 100ms), so indicator stays in saving
    await new Promise((r) => setTimeout(r, 70))
    expect(actor.getSnapshot().matches({editing: {saveIndicator: 'saving'}})).toBe(true)

    // After actor resolves (~100ms from start) → _save.completed → indicator: saved
    await new Promise((r) => setTimeout(r, 100))
    expect(actor.getSnapshot().matches({editing: {saveIndicator: 'saved'}})).toBe(true)

    // After saveIndicatorDismiss (100ms) → indicator: hidden
    await new Promise((r) => setTimeout(r, 150))
    expect(actor.getSnapshot().matches({editing: {saveIndicator: 'hidden'}})).toBe(true)
    actor.stop()
  })

  // -- account.changed tests --

  it('account.changed updates context in any state', () => {
    const actor = createTestActor()
    actor.start()
    expect(actor.getSnapshot().context.signingAccountId).toBeNull()
    actor.send({type: 'account.changed', signingAccountId: 'acc-1', publishAccountUid: 'uid-1'})
    expect(actor.getSnapshot().context.signingAccountId).toBe('acc-1')
    expect(actor.getSnapshot().context.publishAccountUid).toBe('uid-1')
    actor.stop()
  })

  // -- old version edit guard tests --

  it('edit.start on latest version → straight to editing (no confirmation)', () => {
    const actor = createTestActor({isLatest: true})
    actor.start()
    loadDocument(actor)
    expect(actor.getSnapshot().context.isLatestVersion).toBe(true)
    actor.send({type: 'edit.start'})
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    actor.stop()
  })

  it('edit.start on old version → stays loaded', () => {
    const actor = createTestActor({isLatest: false})
    actor.start()
    loadDocument(actor)
    expect(actor.getSnapshot().context.isLatestVersion).toBe(false)
    actor.send({type: 'edit.start'})
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    actor.stop()
  })

  it('edit.start on explicit old-version route emits one blocked edit notice', () => {
    const actor = createTestActor({isLatest: false, routeVersion: 'old-version'})
    const blockedEvents: unknown[] = []
    const subscription = actor.on('oldVersionEditBlocked', (event) => blockedEvents.push(event))

    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    actor.send({type: 'edit.start'})

    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    expect(blockedEvents).toEqual([{type: 'oldVersionEditBlocked'}])
    subscription.unsubscribe()
    actor.stop()
  })

  it('edit.start on old version with canEdit=false → stays loaded', () => {
    const actor = createTestActor({canEdit: false, isLatest: false})
    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    actor.stop()
  })

  it('edit.start with draft on explicit old-version route → stays loaded', () => {
    const actor = createTestActor({isLatest: false, routeVersion: 'old-version'})
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({
      type: 'draft.resolved',
      draftId: 'existing-draft',
      content: [],
      cursorPosition: null,
    })
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    expect(actor.getSnapshot().context.draftId).toBe('existing-draft')
    actor.stop()
  })

  it('explicit old-version route preserves draft data but renders published blocks', () => {
    const publishedBlocks: HMBlockNode[] = [
      {block: {id: 'published', type: 'Paragraph', text: 'published text', attributes: {}}, children: []},
    ]
    const draftBlocks: HMBlockNode[] = [
      {block: {id: 'draft', type: 'Paragraph', text: 'draft text', attributes: {}}, children: []},
    ]
    const actor = createTestActor({isLatest: false, routeVersion: 'old-version'})
    actor.start()
    actor.send({type: 'document.loaded', document: {...mockDocument, content: publishedBlocks}})
    actor.send({
      type: 'draft.resolved',
      draftId: 'existing-draft',
      content: draftBlocks,
      cursorPosition: null,
    })
    const snapshot = actor.getSnapshot()
    expect(snapshot.value).toEqual({loaded: {rename: 'idle'}})
    expect(snapshot.context.draftContent).toBe(draftBlocks)
    expect(selectShouldUseDraftOverlay(snapshot)).toBe(false)
    expect(selectRenderableBlocks(snapshot)).toBe(publishedBlocks)
    actor.stop()
  })

  it('returning from old version to latest re-enables saved draft overlay and auto-edit', () => {
    const publishedBlocks: HMBlockNode[] = [
      {block: {id: 'published', type: 'Paragraph', text: 'published text', attributes: {}}, children: []},
    ]
    const draftBlocks: HMBlockNode[] = [
      {block: {id: 'draft', type: 'Paragraph', text: 'draft text', attributes: {}}, children: []},
    ]
    const actor = createTestActor({isLatest: false, routeVersion: 'old-version'})
    actor.start()
    actor.send({type: 'document.loaded', document: {...mockDocument, content: publishedBlocks}})
    actor.send({
      type: 'draft.resolved',
      draftId: 'existing-draft',
      content: draftBlocks,
      cursorPosition: null,
    })
    expect(selectRenderableBlocks(actor.getSnapshot())).toBe(publishedBlocks)
    actor.send({type: 'version.changed', isLatest: true, routeVersion: null})
    const snapshot = actor.getSnapshot()
    expect(snapshot.value).toEqual({editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'}})
    expect(selectShouldUseDraftOverlay(snapshot)).toBe(true)
    expect(selectRenderableBlocks(snapshot)).toBe(draftBlocks)
    actor.stop()
  })

  it('navigating to explicit old version while dirty saves before leaving editing', async () => {
    const writeInputs: any[] = []
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<WriteDraftOutput, any>(async ({input}) => {
          writeInputs.push(input)
          return {
            id: 'draft-safe',
            content: [{block: {id: 'saved', type: 'Paragraph', text: 'saved', attributes: {}}, children: []}],
          }
        }),
        publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
      delays: {autosaveTimeout: 10, saveIndicatorDismiss: 10},
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, isLatest: true, routeVersion: null},
    })
    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    actor.send({type: 'change', metadata: {name: 'Unsaved title'}})
    actor.send({type: 'version.changed', isLatest: false, routeVersion: 'old-version'})
    await new Promise((r) => setTimeout(r, 80))
    const snapshot = actor.getSnapshot()
    expect(writeInputs).toHaveLength(1)
    expect(writeInputs[0].metadata).toMatchObject({name: 'Unsaved title'})
    expect(snapshot.value).toEqual({loaded: {rename: 'idle'}})
    expect(snapshot.context.draftId).toBe('draft-safe')
    expect(snapshot.context.draftCreated).toBe(true)
    expect(selectShouldUseDraftOverlay(snapshot)).toBe(false)
    actor.stop()
  })

  it('old version route is not edit-capable even when the account can edit', () => {
    const actor = createTestActor({isLatest: false, routeVersion: 'old-version'})
    actor.start()
    loadDocument(actor)

    expect(selectCanEditCurrentRoute(actor.getSnapshot())).toBe(false)

    actor.stop()
  })

  it('old version cannot create a draft through edit.start/change', async () => {
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-disc'})),
        publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
      delays: {autosaveTimeout: 10, saveIndicatorDismiss: 10},
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, isLatest: false},
    })
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null})
    actor.send({type: 'edit.start'})
    actor.send({type: 'change'})
    await new Promise((r) => setTimeout(r, 80))
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
    expect(actor.getSnapshot().context.draftId).toBeNull()
    actor.stop()
  })

  it('version.changed updates isLatestVersion in loaded state', () => {
    const actor = createTestActor({isLatest: true})
    actor.start()
    loadDocument(actor)
    expect(actor.getSnapshot().context.isLatestVersion).toBe(true)
    actor.send({type: 'version.changed', isLatest: false})
    expect(actor.getSnapshot().context.isLatestVersion).toBe(false)
    actor.stop()
  })

  it('version.changed updates isLatestVersion in editing state', () => {
    const actor = createTestActor({isLatest: true})
    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    actor.send({type: 'version.changed', isLatest: false})
    expect(actor.getSnapshot().context.isLatestVersion).toBe(false)
    actor.stop()
  })

  it('auto-edit with stale draft on unpinned stale-latest route → enters editing', () => {
    const actor = createTestActor({isLatest: false, routeVersion: null})
    actor.start()
    actor.send({
      type: 'draft.resolved',
      draftId: 'my-draft',
      content: [{block: {id: 'b1', type: 'Paragraph', text: 'draft text', attributes: {}}, children: []}],
      cursorPosition: null,
    })
    actor.send({type: 'document.loaded', document: mockDocument})
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    expect(actor.getSnapshot().context.shouldAutoEdit).toBe(false)
    actor.stop()
  })

  it('auto-edit with draft on latest version → enters editing normally', () => {
    const actor = createTestActor({isLatest: true})
    actor.start()
    actor.send({
      type: 'draft.resolved',
      draftId: 'my-draft',
      content: [{block: {id: 'b1', type: 'Paragraph', text: 'draft text', attributes: {}}, children: []}],
      cursorPosition: null,
    })
    actor.send({type: 'document.loaded', document: mockDocument})
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    actor.stop()
  })

  it('account IDs flow through to writeDraft actor input', async () => {
    let capturedInput: any = null
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async ({input}) => {
          capturedInput = input
          return {id: 'draft-789'}
        }),
        publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
      delays: {
        autosaveTimeout: 10,
        saveIndicatorDismiss: 10,
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, signingAccountId: 'my-account'},
    })
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null})
    actor.send({type: 'edit.start'})
    actor.send({type: 'change'})
    await new Promise((r) => setTimeout(r, 100))
    expect(capturedInput).not.toBeNull()
    expect(capturedInput.signingAccountId).toBe('my-account')
    actor.stop()
  })

  describe('editor handler entry/exit actions', () => {
    function createActorWithEditorActions() {
      const calls: string[] = []
      const machine = documentMachine.provide({
        actors: {
          writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-ent'})),
          publishDocument: fromPromise<HMDocument, any>(async () => ({
            ...mockDocument,
            version: 'bafynew',
          })),
        },
        actions: {
          setEditorEditable: () => {
            calls.push('setEditorEditable')
          },
          setEditorReadOnly: () => {
            calls.push('setEditorReadOnly')
          },
          applyInitialContentToEditor: () => {
            calls.push('applyInitialContentToEditor')
          },
          placeCursorFromPendingOrDraft: () => {
            calls.push('placeCursorFromPendingOrDraft')
          },
        },
        delays: {
          saveIndicatorDismiss: 20,
        },
      })
      const actor = createActor(machine, {
        input: {documentId: mockDocumentId, canEdit: true},
      })
      return {actor, calls}
    }

    it('loaded → edit.start fires entry actions in editable/content/cursor order', () => {
      const {actor, calls} = createActorWithEditorActions()
      actor.start()
      loadDocument(actor)
      calls.length = 0 // discard anything that fired during load
      actor.send({type: 'edit.start'})
      expect(calls).toEqual(['setEditorEditable', 'applyInitialContentToEditor', 'placeCursorFromPendingOrDraft'])
      actor.stop()
    })

    it('editing → edit.cancel fires setEditorReadOnly on exit', () => {
      const {actor, calls} = createActorWithEditorActions()
      actor.start()
      loadDocument(actor)
      actor.send({type: 'edit.start'})
      calls.length = 0
      actor.send({type: 'edit.cancel'})
      expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
      expect(calls).toContain('setEditorReadOnly')
      actor.stop()
    })

    it('editing → publish.start fires setEditorReadOnly on exit into publishing', async () => {
      const {actor, calls} = createActorWithEditorActions()
      actor.start()
      loadDocument(actor)
      actor.send({type: 'edit.start'})
      // Need a draftId to satisfy hasDraftId guard on publish.start
      actor.send({type: 'change'})
      await new Promise((r) => setTimeout(r, 600)) // wait for autosave → draftId assigned
      calls.length = 0
      actor.send({type: 'publish.start'})
      expect(calls).toContain('setEditorReadOnly')
      actor.stop()
    })

    it('re-entering editing after cancel fires entry actions again', () => {
      const {actor, calls} = createActorWithEditorActions()
      actor.start()
      loadDocument(actor)
      actor.send({type: 'edit.start'})
      actor.send({type: 'edit.cancel'})
      calls.length = 0
      actor.send({type: 'edit.start'})
      expect(calls).toEqual(['setEditorEditable', 'applyInitialContentToEditor', 'placeCursorFromPendingOrDraft'])
      actor.stop()
    })

    it('editing → edit.start updates cursor position and refocuses editor', () => {
      const cursorPositions: Array<number | 'end' | null> = []
      const machine = documentMachine.provide({
        actors: {
          writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-ent'})),
          publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        },
        actions: {
          placeCursorFromPendingOrDraft: ({context}) => {
            cursorPositions.push(context.pendingEditCursorPosition)
          },
        },
      })
      const actor = createActor(machine, {input: {documentId: mockDocumentId, canEdit: true}})
      actor.start()
      loadDocument(actor)
      actor.send({type: 'edit.start', cursorPosition: 5})
      cursorPositions.length = 0

      actor.send({type: 'edit.start', cursorPosition: 42})

      expect(actor.getSnapshot().value).toEqual({
        editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
      })
      expect(actor.getSnapshot().context.pendingEditCursorPosition).toBe(42)
      expect(cursorPositions).toEqual([42])
      actor.stop()
    })

    it('loaded → edit.start with end cursor intent preserves end intent through entry actions', () => {
      const cursorPositions: Array<number | 'end' | null> = []
      const machine = documentMachine.provide({
        actors: {
          writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-ent'})),
          publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        },
        actions: {
          placeCursorFromPendingOrDraft: ({context}) => {
            cursorPositions.push(context.pendingEditCursorPosition)
          },
        },
      })
      const actor = createActor(machine, {input: {documentId: mockDocumentId, canEdit: true}})
      actor.start()
      loadDocument(actor)

      actor.send({type: 'edit.start', cursorPosition: 'end'})

      expect(actor.getSnapshot().context.pendingEditCursorPosition).toBe('end')
      expect(cursorPositions).toEqual(['end'])
      actor.stop()
    })

    it('entry actions route through a mutable handlers ref (DocumentMachineProvider wiring)', () => {
      // Mirrors what `DocumentMachineProvider` does: `.provide({actions})` where
      // each action reads the freshest handler from a ref at call time.
      const ref: {
        current: {
          setEditable: (v: boolean) => void
          applyInitialContent: () => void
          placeCursor: (position?: number | 'end' | null) => void
        } | null
      } = {
        current: null,
      }
      const machine = documentMachine.provide({
        actors: {
          writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-1'})),
          publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        },
        actions: {
          setEditorEditable: () => ref.current?.setEditable(true),
          setEditorReadOnly: () => ref.current?.setEditable(false),
          applyInitialContentToEditor: () => ref.current?.applyInitialContent(),
          placeCursorFromPendingOrDraft: ({context}) => ref.current?.placeCursor(context.pendingEditCursorPosition),
        },
      })
      const actor = createActor(machine, {input: {documentId: mockDocumentId, canEdit: true}})
      actor.start()
      loadDocument(actor)

      // Late registration: machine enters editing before handlers are populated → no-ops.
      actor.send({type: 'edit.start'})

      // Now populate the ref — any subsequent transition must use the fresh handlers.
      const flips: boolean[] = []
      const contentCalls: number[] = []
      const cursorCalls: number[] = []
      ref.current = {
        setEditable: (v) => flips.push(v),
        applyInitialContent: () => contentCalls.push(1),
        placeCursor: () => cursorCalls.push(1),
      }

      // Exit editing → setEditorReadOnly should flow through the freshly registered ref.
      actor.send({type: 'edit.cancel'})
      expect(flips).toContain(false)

      // Re-enter editing → all three entry actions should fire via the ref.
      flips.length = 0
      actor.send({type: 'edit.start'})
      expect(flips).toContain(true)
      expect(contentCalls.length).toBeGreaterThan(0)
      expect(cursorCalls.length).toBeGreaterThan(0)

      actor.stop()
    })
  })

  describe('lazy draft creation', () => {
    it('reserved draft id auto-enters editing but is not treated as persisted until first autosave', async () => {
      const writeCalls: any[] = []
      const machine = documentMachine.provide({
        actors: {
          writeDraft: fromPromise<{id: string}, any>(async ({input}) => {
            writeCalls.push(input)
            return {id: input.draftId}
          }),
          publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
          discardDraft: fromPromise<void, any>(async () => {}),
        },
        delays: {autosaveTimeout: 10, saveIndicatorDismiss: 10},
      })
      const actor = createActor(machine, {
        input: {documentId: mockDocumentId, canEdit: true, reservedDraftId: 'reserved-draft'},
      })

      actor.start()
      actor.send({type: 'document.loaded', document: mockDocument})

      expect(actor.getSnapshot().value).toEqual({
        editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
      })
      expect(actor.getSnapshot().context.draftId).toBe('reserved-draft')
      expect(actor.getSnapshot().context.draftCreated).toBe(false)
      expect(writeCalls).toHaveLength(0)

      actor.send({type: 'change'})
      await new Promise((r) => setTimeout(r, 30))

      expect(writeCalls).toHaveLength(1)
      expect(writeCalls[0].draftId).toBe('reserved-draft')
      expect(actor.getSnapshot().context.draftCreated).toBe(true)
      actor.stop()
    })

    it('asks the UI to focus the title for a brand-new reserved draft', () => {
      const actor = createTestActor({reservedDraftId: 'reserved-draft'})
      const placeholderDocument = {...mockDocument, version: '', metadata: {}} as HMDocument

      actor.start()
      actor.send({type: 'document.loaded', document: placeholderDocument})

      expect(actor.getSnapshot().value).toEqual({
        editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
      })
      expect(selectShouldFocusDraftTitle(actor.getSnapshot())).toBe(true)

      actor.send({type: 'change', metadata: {name: 'New title'}})

      expect(selectShouldFocusDraftTitle(actor.getSnapshot())).toBe(false)
      actor.stop()
    })

    it('asks the UI to focus the title for a draft written up front with no title or text', () => {
      const actor = createTestActor({existingDraftId: 'draft-1'})
      const placeholderDocument = {...mockDocument, version: '', metadata: {}} as HMDocument

      actor.start()
      actor.send({type: 'draft.resolved', draftId: 'draft-1', content: [], cursorPosition: null, metadata: {}})
      actor.send({type: 'document.loaded', document: placeholderDocument})

      expect(actor.getSnapshot().matches('editing')).toBe(true)
      expect(actor.getSnapshot().context.draftCreated).toBe(true)
      expect(selectShouldFocusDraftTitle(actor.getSnapshot())).toBe(true)
      actor.stop()
    })

    it('leaves the cursor alone for an untitled draft that already has body text', () => {
      const actor = createTestActor({existingDraftId: 'draft-1'})
      const placeholderDocument = {...mockDocument, version: '', metadata: {}} as HMDocument
      const paragraph = {block: {id: 'b1', type: 'Paragraph', text: 'Body first', annotations: []}, children: []}

      actor.start()
      actor.send({
        type: 'draft.resolved',
        draftId: 'draft-1',
        content: [paragraph as any],
        cursorPosition: null,
        metadata: {},
      })
      actor.send({type: 'document.loaded', document: placeholderDocument})

      expect(actor.getSnapshot().matches('editing')).toBe(true)
      expect(selectShouldFocusDraftTitle(actor.getSnapshot())).toBe(false)
      actor.stop()
    })

    it('reads desktop draft snapshots stored as editor blocks when deciding to focus the title', () => {
      const placeholderDocument = {...mockDocument, version: '', metadata: {}} as HMDocument
      const typed = {
        id: 'e1',
        type: 'paragraph',
        props: {},
        content: [{type: 'text', text: 'Typed', styles: {}}],
        children: [],
      }
      const empty = {id: 'e2', type: 'paragraph', props: {}, content: [], children: []}

      const withText = createTestActor({existingDraftId: 'draft-1'})
      withText.start()
      withText.send({
        type: 'draft.resolved',
        draftId: 'draft-1',
        content: [typed as any],
        cursorPosition: null,
        metadata: {},
      })
      withText.send({type: 'document.loaded', document: placeholderDocument})
      expect(selectShouldFocusDraftTitle(withText.getSnapshot())).toBe(false)
      withText.stop()

      const blank = createTestActor({existingDraftId: 'draft-2'})
      blank.start()
      blank.send({
        type: 'draft.resolved',
        draftId: 'draft-2',
        content: [empty as any],
        cursorPosition: null,
        metadata: {},
      })
      blank.send({type: 'document.loaded', document: placeholderDocument})
      expect(selectShouldFocusDraftTitle(blank.getSnapshot())).toBe(true)
      blank.stop()
    })

    it('discarding a reserved draft before the first save does not call delete', async () => {
      const discardCalls: any[] = []
      const machine = documentMachine.provide({
        actors: {
          writeDraft: fromPromise<{id: string}, any>(async ({input}) => ({id: input.draftId})),
          publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
          discardDraft: fromPromise<void, any>(async ({input}) => {
            discardCalls.push(input)
          }),
        },
      })
      const actor = createActor(machine, {
        input: {documentId: mockDocumentId, canEdit: true, reservedDraftId: 'reserved-draft'},
      })

      actor.start()
      actor.send({type: 'document.loaded', document: mockDocument})
      actor.send({type: 'edit.discard'})
      await new Promise((r) => setTimeout(r, 0))

      expect(discardCalls).toHaveLength(0)
      expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
      expect(actor.getSnapshot().context.draftId).toBeNull()
      actor.stop()
    })

    it('publish while changed with a reserved draft creates the draft before publishing it', async () => {
      const publishCalls: any[] = []
      const machine = documentMachine.provide({
        actors: {
          writeDraft: fromPromise<{id: string}, any>(async ({input}) => ({id: input.draftId})),
          publishDocument: fromPromise<HMDocument, any>(async ({input}) => {
            publishCalls.push(input)
            return {...mockDocument, version: 'bafylazy'}
          }),
          discardDraft: fromPromise<void, any>(async () => {}),
        },
        delays: {autosaveTimeout: 1000, saveIndicatorDismiss: 10},
      })
      const actor = createActor(machine, {
        input: {documentId: mockDocumentId, canEdit: true, reservedDraftId: 'reserved-draft'},
      })

      actor.start()
      actor.send({type: 'document.loaded', document: mockDocument})
      actor.send({type: 'change'})
      actor.send({type: 'publish.start'})

      await new Promise((r) => setTimeout(r, 50))

      expect(publishCalls).toHaveLength(1)
      expect(publishCalls[0].draftId).toBe('reserved-draft')
      expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
      actor.stop()
    })
  })

  describe('transient resource error', () => {
    it('resource.transientError on loaded keeps state in loaded and stores the error', () => {
      const actor = createTestActor()
      actor.start()
      loadDocument(actor)
      expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})

      actor.send({
        type: 'resource.transientError',
        error: {kind: 'refetch-error', message: 'peer unreachable'},
      })
      expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
      expect(actor.getSnapshot().context.transientResourceError).toEqual({
        kind: 'refetch-error',
        message: 'peer unreachable',
      })
      actor.stop()
    })

    it('resource.recovered clears the transient error without touching state', () => {
      const actor = createTestActor()
      actor.start()
      loadDocument(actor)
      actor.send({type: 'resource.transientError', error: {kind: 'discovering'}})
      expect(actor.getSnapshot().context.transientResourceError).toEqual({kind: 'discovering'})

      actor.send({type: 'resource.recovered'})
      expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})
      expect(actor.getSnapshot().context.transientResourceError).toBeNull()
      actor.stop()
    })

    it('stores accepted document state without duplicate last-good context fields', () => {
      const actor = createTestActor()
      actor.start()
      loadDocument(actor)
      const snap = actor.getSnapshot()
      expect(snap.context.document).toBe(mockDocument)
      expect(snap.context.publishedVersion).toBe('bafyabc.bafydef')
      expect(Object.prototype.hasOwnProperty.call(snap.context, 'lastGoodDocument')).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(snap.context, 'lastGoodVersion')).toBe(false)
      actor.stop()
    })

    it('derives pending remote version from the pending remote document', () => {
      const actor = createTestActor()
      actor.start()
      loadDocument(actor)
      actor.send({type: 'edit.start'})
      const updated = {...mockDocument, version: 'bafyabc.bafyupdated'} as HMDocument
      actor.send({type: 'document.remoteUpdate', document: updated})
      const snap = actor.getSnapshot()
      expect(snap.context.pendingRemoteDocument).toBe(updated)
      expect(selectPendingRemoteVersion(snap)).toBe('bafyabc.bafyupdated')
      expect(Object.prototype.hasOwnProperty.call(snap.context, 'pendingRemoteVersion')).toBe(false)
      actor.stop()
    })

    it('transient error fires during editing without changing the parallel state', () => {
      const actor = createTestActor()
      actor.start()
      loadDocument(actor)
      actor.send({type: 'edit.start'})
      const before = actor.getSnapshot().value
      actor.send({type: 'resource.transientError', error: {kind: 'not-found-transient'}})
      expect(actor.getSnapshot().value).toEqual(before)
      expect(actor.getSnapshot().context.transientResourceError).toEqual({kind: 'not-found-transient'})
      actor.stop()
    })
  })
})

describe('DocumentLifecycle machine > rename', () => {
  it('rename.start/cancel toggles the rename region without leaving the lifecycle', () => {
    const actor = createTestActor()
    actor.start()
    loadDocument(actor)
    actor.send({type: 'edit.start'})
    expect(actor.getSnapshot().matches({editing: {rename: 'idle'}})).toBe(true)

    actor.send({type: 'rename.start'})
    expect(actor.getSnapshot().matches({editing: {rename: 'renaming'}})).toBe(true)

    actor.send({type: 'rename.cancel'})
    expect(actor.getSnapshot().matches({editing: {rename: 'idle'}})).toBe(true)
    actor.stop()
  })

  it('rename.commit for a published doc invokes renameDocument and emits renamed', async () => {
    const actor = createTestActor()
    actor.start()
    loadDocument(actor)
    const renamed: any[] = []
    actor.on('renamed', (event) => renamed.push(event))
    actor.send({type: 'rename.start'})
    actor.send({type: 'rename.commit', path: ['doc', 'renamed']})

    await vi.waitFor(() => {
      expect(actor.getSnapshot().matches('loaded')).toBe(true)
    })
    expect(renamed).toHaveLength(1)
    expect(renamed[0].oldId).toBe(mockDocumentId.id)
    expect(renamed[0].newId).toBe('hm://z6Mktest/doc/renamed')
    actor.stop()
  })

  it('rename.commit for an unpublished draft persists publishPath without emitting renamed', async () => {
    const actor = createTestActor()
    actor.start()
    actor.send({type: 'document.loaded', document: {...mockDocument, version: ''}})
    actor.send({
      type: 'draft.resolved',
      draftId: 'draft-1',
      content: [],
      cursorPosition: null,
      metadata: {name: 'Untitled'},
    })
    const renamed: any[] = []
    actor.on('renamed', (event) => renamed.push(event))
    actor.send({type: 'rename.start'})
    actor.send({type: 'rename.commit', path: ['doc', 'my-slug']})

    await vi.waitFor(() => {
      expect(actor.getSnapshot().context.publishPath).toEqual(['doc', 'my-slug'])
    })
    expect(renamed).toHaveLength(0)
    actor.stop()
  })

  it('rename.commit failure enters error state and rename.retry recovers', async () => {
    let fail = true
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-123'})),
        publishDocument: fromPromise<HMDocument, any>(async () => ({...mockDocument, version: 'bafynew'})),
        discardDraft: fromPromise<void, any>(async () => {}),
        renameDocument: fromPromise<{to: any}, any>(async () => {
          if (fail) throw new Error('already exists')
          return {to: {...mockDocumentId, path: ['doc', 'renamed']}}
        }),
        renameDraft: fromPromise<{path: string[]}, any>(async ({input}) => ({path: input.path})),
      },
    })
    const actor = createActor(machine, {input: {documentId: mockDocumentId, canEdit: true}})
    actor.start()
    loadDocument(actor)
    actor.send({type: 'rename.start'})
    actor.send({type: 'rename.commit', path: ['doc', 'renamed']})

    await vi.waitFor(() => {
      expect(actor.getSnapshot().matches({loaded: {rename: 'error'}})).toBe(true)
    })
    expect(actor.getSnapshot().context.renameError).toBe('already exists')

    fail = false
    actor.send({type: 'rename.retry', path: ['doc', 'renamed']})
    await vi.waitFor(() => {
      expect(actor.getSnapshot().matches({loaded: {rename: 'idle'}})).toBe(true)
    })
    actor.stop()
  })
})

describe('working schema (schemaDraft) is draft state beside the metadata', () => {
  const SCHEMA = {type: 'hm://hyper.media/struct', properties: {}}

  function schemaActor(capture: (input: any) => void) {
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async ({input}) => {
          capture(input)
          return {id: 'draft-schema'}
        }),
        publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
      delays: {autosaveTimeout: 10, saveIndicatorDismiss: 10},
    })
    return createActor(machine, {input: {documentId: mockDocumentId, canEdit: true}})
  }

  it('a schema edit is saved as the draft’s schemaDraft, not as metadata', async () => {
    let saved: any = null
    const actor = schemaActor((input) => (saved = input))
    actor.start()
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null})
    actor.send({type: 'edit.start'})
    actor.send({type: 'change', schemaDraft: SCHEMA})
    actor.send({
      type: 'change',
      bindingSchemaDrafts: {childAttributesSchema: {...SCHEMA, properties: {height: {value: {type: 'x'}}}}},
    })
    await new Promise((r) => setTimeout(r, 100))
    expect(actor.getSnapshot().context.schemaDraft).toEqual(SCHEMA)
    expect(saved.schemaDraft).toEqual(SCHEMA)
    expect(saved.bindingSchemaDrafts).toEqual({
      childAttributesSchema: {...SCHEMA, properties: {height: {value: {type: 'x'}}}},
    })
    expect(saved.metadata).not.toHaveProperty('schemaDraft')
    expect(saved.metadata).not.toHaveProperty('bindingSchemaDrafts')
    // A null drops that key's draft; the last one gone leaves no map at all.
    actor.send({type: 'change', bindingSchemaDrafts: {childAttributesSchema: null}})
    expect(actor.getSnapshot().context.bindingSchemaDrafts).toBeNull()
    actor.send({type: 'change', schemaDraft: null})
    expect(actor.getSnapshot().context.schemaDraft).toBeNull()
    actor.stop()
  })

  it('hydrates from the draft, and lifts an older draft’s metadata copy out of the metadata', () => {
    const fresh = schemaActor(() => {})
    fresh.start()
    fresh.send({type: 'document.loaded', document: mockDocument})
    fresh.send({type: 'draft.resolved', draftId: 'd1', content: [], cursorPosition: null, schemaDraft: SCHEMA})
    expect(fresh.getSnapshot().context.schemaDraft).toEqual(SCHEMA)
    fresh.stop()

    const legacy = schemaActor(() => {})
    legacy.start()
    legacy.send({type: 'document.loaded', document: mockDocument})
    legacy.send({
      type: 'draft.resolved',
      draftId: 'd2',
      content: [],
      cursorPosition: null,
      metadata: {name: 'Old draft', schemaDraft: SCHEMA} as any,
    })
    expect(legacy.getSnapshot().context.schemaDraft).toEqual(SCHEMA)
    expect(legacy.getSnapshot().context.metadata).toEqual({name: 'Old draft'})
    legacy.stop()
  })
})

describe('draft hidden preview (draftHidden)', () => {
  const draftBlocks: HMBlockNode[] = [
    {block: {id: 'draft-b', type: 'Paragraph', text: 'draft text', attributes: {}}, children: []},
  ]
  const publishedBlocks: HMBlockNode[] = [
    {block: {id: 'pub-b', type: 'Paragraph', text: 'published text', attributes: {}}, children: []},
  ]
  const publishedDoc = {...mockDocument, content: publishedBlocks} as HMDocument

  /** Load a published doc plus an existing draft → machine auto-enters editing. */
  function startEditingWithDraft(actor: ReturnType<typeof createTestActor>) {
    actor.send({type: 'document.loaded', document: publishedDoc})
    actor.send({type: 'draft.resolved', draftId: 'draft-1', content: draftBlocks, cursorPosition: null})
  }

  it('hides the draft overlay while editing and returns to it on un-hide', () => {
    const actor = createTestActor()
    actor.start()
    startEditingWithDraft(actor)
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    expect(selectRenderableBlocks(actor.getSnapshot())).toBe(draftBlocks)

    actor.send({type: 'draftHidden.set', hidden: true})
    let snapshot = actor.getSnapshot()
    expect(snapshot.value).toEqual({loaded: {rename: 'idle'}})
    expect(snapshot.context.draftHidden).toBe(true)
    // The draft is untouched: same id, same content, just not overlaid.
    expect(snapshot.context.draftId).toBe('draft-1')
    expect(snapshot.context.draftContent).toBe(draftBlocks)
    expect(selectShouldUseDraftOverlay(snapshot)).toBe(false)
    expect(selectRenderableBlocks(snapshot)).toBe(publishedBlocks)
    expect(selectCanEditCurrentRoute(snapshot)).toBe(false)

    actor.send({type: 'draftHidden.set', hidden: false})
    snapshot = actor.getSnapshot()
    expect(snapshot.context.draftHidden).toBe(false)
    expect(snapshot.value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    expect(selectRenderableBlocks(snapshot)).toBe(draftBlocks)
    actor.stop()
  })

  it('saves unsaved changes before leaving editing to preview published', async () => {
    const writeInputs: any[] = []
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<WriteDraftOutput, any>(async ({input}) => {
          writeInputs.push(input)
          return {id: input.draftId ?? 'draft-safe'}
        }),
        publishDocument: fromPromise<HMDocument, any>(async () => mockDocument),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
      delays: {autosaveTimeout: 10, saveIndicatorDismiss: 10},
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, isLatest: true, routeVersion: null},
    })
    actor.start()
    startEditingWithDraft(actor)
    actor.send({type: 'change', metadata: {name: 'Unsaved title'}})
    actor.send({type: 'draftHidden.set', hidden: true})
    await new Promise((r) => setTimeout(r, 80))
    const snapshot = actor.getSnapshot()
    expect(writeInputs).toHaveLength(1)
    expect(writeInputs[0].metadata).toMatchObject({name: 'Unsaved title'})
    expect(snapshot.value).toEqual({loaded: {rename: 'idle'}})
    expect(snapshot.context.draftHidden).toBe(true)
    // Updating an existing draft returns the same id.
    expect(snapshot.context.draftId).toBe('draft-1')
    actor.stop()
  })

  it('does not hide when there is no published version to preview', () => {
    const unpublishedDoc = {...publishedDoc, version: ''} as HMDocument
    const actor = createTestActor()
    actor.start()
    actor.send({type: 'document.loaded', document: unpublishedDoc})
    actor.send({type: 'draft.resolved', draftId: 'draft-1', content: draftBlocks, cursorPosition: null})
    expect(actor.getSnapshot().matches('editing')).toBe(true)

    actor.send({type: 'draftHidden.set', hidden: true})
    const snapshot = actor.getSnapshot()
    expect(snapshot.context.draftHidden).toBe(false)
    expect(snapshot.matches('editing')).toBe(true)
    expect(selectShouldUseDraftOverlay(snapshot)).toBe(true)
    actor.stop()
  })

  it('ignores stray edit.start while hidden instead of warning about old versions', () => {
    const emitted: string[] = []
    const actor = createTestActor()
    actor.on('oldVersionEditBlocked', () => emitted.push('oldVersionEditBlocked'))
    actor.start()
    startEditingWithDraft(actor)
    actor.send({type: 'draftHidden.set', hidden: true})
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})

    actor.send({type: 'edit.start'})
    const snapshot = actor.getSnapshot()
    expect(snapshot.value).toEqual({loaded: {rename: 'idle'}})
    expect(emitted).toHaveLength(0)
    actor.stop()
  })

  it('clears the hidden flag when the draft is discarded', async () => {
    const actor = createTestActor()
    actor.start()
    startEditingWithDraft(actor)
    actor.send({type: 'draftHidden.set', hidden: true})
    expect(actor.getSnapshot().context.draftHidden).toBe(true)

    actor.send({type: 'edit.discard'})
    await vi.waitFor(() => expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}}))
    const snapshot = actor.getSnapshot()
    expect(snapshot.context.draftHidden).toBe(false)
    expect(snapshot.context.draftId).toBeNull()
    actor.stop()
  })

  it('keeps the flag when navigating to a pinned old version and back to latest', () => {
    const actor = createTestActor()
    actor.start()
    startEditingWithDraft(actor)
    actor.send({type: 'draftHidden.set', hidden: true})
    expect(actor.getSnapshot().context.draftHidden).toBe(true)

    // Side trip to an old published version: still hidden on return.
    actor.send({type: 'version.changed', isLatest: false, routeVersion: 'old-version'})
    actor.send({type: 'version.changed', isLatest: true, routeVersion: null})
    const snapshot = actor.getSnapshot()
    expect(snapshot.value).toEqual({loaded: {rename: 'idle'}})
    expect(snapshot.context.draftHidden).toBe(true)
    expect(selectRenderableBlocks(snapshot)).toBe(publishedBlocks)
    actor.stop()
  })

  it('ignores publish.start while hidden even with a persisted draft', () => {
    const publishInputs: any[] = []
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<WriteDraftOutput, any>(async () => ({id: 'draft-1'})),
        publishDocument: fromPromise<HMDocument, any>(async ({input}) => {
          publishInputs.push(input)
          return mockDocument
        }),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, isLatest: true, routeVersion: null},
    })
    actor.start()
    startEditingWithDraft(actor)
    actor.send({type: 'draftHidden.set', hidden: true})
    expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}})

    actor.send({type: 'publish.start', pathOverride: ['doc', 'custom-slug']})
    const snapshot = actor.getSnapshot()
    expect(snapshot.value).toEqual({loaded: {rename: 'idle'}})
    expect(snapshot.context.draftHidden).toBe(true)
    expect(publishInputs).toHaveLength(0)
    actor.stop()
  })

  it('ignores publish.start during the hide flush, while saving out of editing', async () => {
    const publishInputs: any[] = []
    let resolveWrite: ((output: WriteDraftOutput) => void) | null = null
    const machine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<WriteDraftOutput, any>(
          () =>
            new Promise((resolve) => {
              resolveWrite = resolve
            }),
        ),
        publishDocument: fromPromise<HMDocument, any>(async ({input}) => {
          publishInputs.push(input)
          return mockDocument
        }),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
      delays: {autosaveTimeout: 10, saveIndicatorDismiss: 10},
    })
    const actor = createActor(machine, {
      input: {documentId: mockDocumentId, canEdit: true, isLatest: true, routeVersion: null},
    })
    actor.start()
    startEditingWithDraft(actor)
    actor.send({type: 'change', metadata: {name: 'Unsaved title'}})
    // Hiding a dirty draft flushes the pending save first: the machine sits in
    // editing.draft.saving with draftHidden already true.
    actor.send({type: 'draftHidden.set', hidden: true})
    expect(actor.getSnapshot().matches({editing: {draft: 'saving'}})).toBe(true)
    expect(actor.getSnapshot().context.draftHidden).toBe(true)

    actor.send({type: 'publish.start'})
    expect(actor.getSnapshot().context.pendingPublish).toBe(false)

    resolveWrite!({id: 'draft-1'})
    await vi.waitFor(() => expect(actor.getSnapshot().value).toEqual({loaded: {rename: 'idle'}}))
    expect(actor.getSnapshot().context.draftHidden).toBe(true)
    expect(publishInputs).toHaveLength(0)
    actor.stop()
  })

  it('ignores publish.start while hidden without a persisted draft', () => {
    const actor = createTestActor()
    actor.start()
    loadDocument(actor, publishedDoc)
    actor.send({type: 'draftHidden.set', hidden: true})
    expect(actor.getSnapshot().context.draftHidden).toBe(true)

    actor.send({type: 'publish.start'})
    const snapshot = actor.getSnapshot()
    expect(snapshot.value).toEqual({loaded: {rename: 'idle'}})
    expect(snapshot.context.draftHidden).toBe(true)
    actor.stop()
  })

  it('selectCanToggleDraftHidden requires a draft, a published version, an editable latest route', () => {
    const actor = createTestActor()
    actor.start()
    startEditingWithDraft(actor)
    expect(selectCanToggleDraftHidden(actor.getSnapshot())).toBe(true)

    // No published version → nothing to preview.
    const unpublished = createTestActor()
    unpublished.start()
    unpublished.send({type: 'document.loaded', document: {...publishedDoc, version: ''} as HMDocument})
    unpublished.send({type: 'draft.resolved', draftId: 'draft-1', content: draftBlocks, cursorPosition: null})
    expect(selectCanToggleDraftHidden(unpublished.getSnapshot())).toBe(false)
    unpublished.stop()

    // No draft → nothing to show back.
    const noDraft = createTestActor()
    noDraft.start()
    loadDocument(noDraft, publishedDoc)
    expect(selectCanToggleDraftHidden(noDraft.getSnapshot())).toBe(false)
    noDraft.stop()

    // Old-version route → the draft does not apply here.
    actor.send({type: 'version.changed', isLatest: false, routeVersion: 'old-version'})
    expect(selectCanToggleDraftHidden(actor.getSnapshot())).toBe(false)
    actor.send({type: 'version.changed', isLatest: true, routeVersion: null})
    expect(selectCanToggleDraftHidden(actor.getSnapshot())).toBe(true)

    // Read-only → no editing affordances.
    actor.send({type: 'capability.changed', canEdit: false})
    expect(selectCanToggleDraftHidden(actor.getSnapshot())).toBe(false)
    actor.stop()
  })

  it('selectDraftBlocks returns the draft content even while hidden', () => {
    const actor = createTestActor()
    actor.start()
    startEditingWithDraft(actor)
    expect(selectDraftBlocks(actor.getSnapshot())).toBe(draftBlocks)

    actor.send({type: 'draftHidden.set', hidden: true})
    const snapshot = actor.getSnapshot()
    expect(snapshot.context.draftHidden).toBe(true)
    // The renderable view shows the published doc, the draft blocks stay readable.
    expect(selectRenderableBlocks(snapshot)).toBe(publishedBlocks)
    expect(selectDraftBlocks(snapshot)).toBe(draftBlocks)
    actor.stop()
  })
})
