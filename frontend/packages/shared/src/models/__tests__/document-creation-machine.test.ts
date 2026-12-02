import {hmId} from '../../utils/entity-id-url'
import type {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {describe, expect, it} from 'vitest'
import {createActor, waitFor} from 'xstate'
import {buildInlineDraftWrite} from '../../utils/inline-draft'
import {
  documentCreationMachine,
  resolveDocumentCreationDestination,
  resolveInlineCreationPlacement,
  type DocumentCreationInput,
  type DocumentCreationResolutionInput,
} from '../document-creation-machine'

const currentId = hmId('alice', {path: ['projects', 'one']})
const parentId = hmId('alice', {path: ['projects']})
const schema = {attributes: [{key: 'status', type: 'text' as const}]}

function start(
  resolution: DocumentCreationResolutionInput,
  create: DocumentCreationInput['create'] = async () => hmId('alice', {path: ['new']}),
) {
  return createActor(documentCreationMachine, {
    input: {
      currentId,
      resolve: async () => resolution,
      create,
    },
  }).start()
}

describe('documentCreationMachine', () => {
  it('resolves a nested collection as its own creation destination', () => {
    expect(
      resolveDocumentCreationDestination(currentId, {
        canEditCurrent: true,
        currentIsCollection: true,
        parentId,
        parentIsCollection: true,
        canEditParent: true,
      }),
    ).toEqual(currentId)
  })

  it('creates a schema-shaped sibling for an editable collection child', async () => {
    const calls: any[] = []
    const actor = start(
      {
        canEditCurrent: true,
        currentIsCollection: false,
        parentId,
        parentIsCollection: true,
        canEditParent: true,
        schema,
      },
      async (request) => {
        calls.push(request)
        return hmId('alice', {path: ['projects', 'new']})
      },
    )
    await waitFor(actor, (state) => state.matches({resolved: 'ready'}))
    expect(actor.getSnapshot().can({type: 'create.requested', kind: 'subdocument'})).toBe(true)
    actor.send({type: 'create.requested', kind: 'document'})
    await waitFor(actor, (state) => state.matches({resolved: 'ready'}))
    expect(calls).toEqual([{kind: 'document', destination: parentId, metadata: {status: ''}}])
  })

  it('does not allow subdocument creation from a collection document', async () => {
    const actor = start({
      canEditCurrent: true,
      currentIsCollection: true,
      parentId,
      parentIsCollection: true,
      canEditParent: true,
      schema,
    })
    await waitFor(actor, (state) => state.matches({resolved: 'ready'}))

    expect(actor.getSnapshot().can({type: 'create.requested', kind: 'subdocument'})).toBe(false)
  })

  it.each(['document', 'collection'] as const)(
    'creates a %s inside the rendered collection instead of its parent collection',
    async (kind) => {
      const calls: any[] = []
      const actor = start(
        {
          canEditCurrent: true,
          currentIsCollection: true,
          parentId,
          parentIsCollection: true,
          canEditParent: true,
          schema,
        },
        async (request) => {
          calls.push(request)
          return hmId('alice', {path: ['projects', 'one', 'new']})
        },
      )
      await waitFor(actor, (state) => state.matches({resolved: 'ready'}))

      actor.send({type: 'create.requested', kind})
      await waitFor(actor, (state) => state.matches({resolved: 'ready'}))

      expect(calls).toEqual([{kind, destination: currentId, metadata: {status: ''}}])
    },
  )

  it('imports inside the rendered collection instead of its parent collection', async () => {
    const actor = start({
      canEditCurrent: true,
      currentIsCollection: true,
      parentId,
      parentIsCollection: true,
      canEditParent: true,
      schema,
    })
    await waitFor(actor, (state) => state.matches({resolved: 'ready'}))

    actor.send({type: 'import.requested'})
    await waitFor(actor, (state) => state.status === 'done')

    expect(actor.getSnapshot().output).toEqual({
      type: 'import',
      destination: currentId,
      capabilityCid: undefined,
      schema,
    })
  })

  it('falls back to a normal child when the collection parent is not editable', async () => {
    const calls: any[] = []
    const actor = start(
      {
        canEditCurrent: true,
        currentIsCollection: false,
        parentId,
        parentIsCollection: true,
        canEditParent: false,
        schema,
      },
      async (request) => {
        calls.push(request)
        return currentId
      },
    )
    await waitFor(actor, (state) => state.matches({resolved: 'ready'}))
    expect(actor.getSnapshot().can({type: 'create.requested', kind: 'subdocument'})).toBe(false)
    actor.send({type: 'create.requested', kind: 'document'})
    await waitFor(actor, (state) => state.matches({resolved: 'ready'}))
    expect(calls).toEqual([{kind: 'document', destination: currentId, metadata: {}}])
  })

  it('hides creation from non-editors', async () => {
    const actor = start({canEditCurrent: false, currentIsCollection: false})
    await waitFor(actor, (state) => state.matches({resolved: 'hidden'}))
    expect(actor.getSnapshot().can({type: 'create.requested', kind: 'document'})).toBe(false)
  })

  it('finishes with the resolved import handoff', async () => {
    const actor = start({
      canEditCurrent: true,
      currentIsCollection: true,
      schema,
      capabilityCid: 'cap',
    })
    await waitFor(actor, (state) => state.matches({resolved: 'ready'}))
    actor.send({type: 'import.requested'})
    await waitFor(actor, (state) => state.status === 'done')
    expect(actor.getSnapshot().output).toEqual({
      type: 'import',
      destination: currentId,
      capabilityCid: 'cap',
      schema,
    })
  })
})

describe('resolveInlineCreationPlacement', () => {
  const request = (overrides: Partial<{destination: UnpackedHypermediaId; kind: 'document' | 'collection'}>) => ({
    kind: overrides.kind ?? 'document',
    destination: overrides.destination ?? currentId,
    metadata: {},
  })

  it('appends a card for a regular doc child', () => {
    expect(
      resolveInlineCreationPlacement({
        request: request({}),
        currentId,
        currentIsCollection: false,
        hasSelfQuery: false,
        canCreateInline: true,
      }),
    ).toBe('append-card')
  })

  it('uses the query-block slot on a collection page', () => {
    expect(
      resolveInlineCreationPlacement({
        request: request({}),
        currentId,
        currentIsCollection: true,
        hasSelfQuery: false,
        canCreateInline: true,
      }),
    ).toBe('query-block')
  })

  it('uses the query-block slot when the doc has a self-referential query block', () => {
    expect(
      resolveInlineCreationPlacement({
        request: request({}),
        currentId,
        currentIsCollection: false,
        hasSelfQuery: true,
        canCreateInline: true,
      }),
    ).toBe('query-block')
  })

  it('navigates for a sibling in an editable parent collection', () => {
    expect(
      resolveInlineCreationPlacement({
        request: request({destination: parentId}),
        currentId,
        currentIsCollection: false,
        hasSelfQuery: false,
        canCreateInline: true,
      }),
    ).toBe('navigate')
  })

  it('appends a card for a subdocument on a child-of-collection (no self-query)', () => {
    expect(
      resolveInlineCreationPlacement({
        request: request({}),
        currentId,
        currentIsCollection: false,
        hasSelfQuery: false,
        canCreateInline: true,
      }),
    ).toBe('append-card')
  })

  it('uses the query-block slot for a subdocument when the doc has a self-query', () => {
    expect(
      resolveInlineCreationPlacement({
        request: request({}),
        currentId,
        currentIsCollection: false,
        hasSelfQuery: true,
        canCreateInline: true,
      }),
    ).toBe('query-block')
  })

  it('appends a card for an inline collection-kind child on a regular doc', () => {
    expect(
      resolveInlineCreationPlacement({
        request: request({kind: 'collection'}),
        currentId,
        currentIsCollection: false,
        hasSelfQuery: false,
        canCreateInline: true,
      }),
    ).toBe('append-card')
  })

  it('uses the query-block slot for an inline collection-kind child on a collection page', () => {
    expect(
      resolveInlineCreationPlacement({
        request: request({kind: 'collection'}),
        currentId,
        currentIsCollection: true,
        hasSelfQuery: false,
        canCreateInline: true,
      }),
    ).toBe('query-block')
  })

  it('navigates when inline creation is not allowed (private)', () => {
    expect(
      resolveInlineCreationPlacement({
        request: request({}),
        currentId,
        currentIsCollection: false,
        hasSelfQuery: false,
        canCreateInline: false,
      }),
    ).toBe('navigate')
  })
})

describe('buildInlineDraftWrite metadata', () => {
  it('merges caller metadata over the empty name seed', () => {
    const write = buildInlineDraftWrite({
      parentId: currentId,
      draftId: 'draft1',
      options: {metadata: {status: 'open', icon: '📄'}},
    })
    expect(write.metadata).toEqual({name: '', status: 'open', icon: '📄'})
  })

  it('seeds the self-query collection content and preserves request metadata', () => {
    const write = buildInlineDraftWrite({
      parentId: currentId,
      draftId: 'draft1',
      options: {
        metadata: {icon: '🗂', summary: 'A new collection'},
        initialContent: [
          {
            block: {
              type: 'Query',
              attributes: {query: {includes: []}},
            },
            children: [],
          },
        ] as any,
      },
    })
    expect(write.metadata).toEqual({name: '', icon: '🗂', summary: 'A new collection'})
    expect(write.content).toHaveLength(1)
    expect((write.content[0] as any).block.type).toBe('Query')
  })

  it('name option still wins when no metadata is supplied', () => {
    const write = buildInlineDraftWrite({
      parentId: currentId,
      draftId: 'draft1',
      options: {name: 'My Draft'},
    })
    expect(write.metadata).toEqual({name: 'My Draft'})
  })
})
