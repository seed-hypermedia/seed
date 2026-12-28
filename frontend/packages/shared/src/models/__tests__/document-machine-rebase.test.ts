import {HMDocument, HMBlockNode} from '@seed-hypermedia/client/hm-types'
import {describe, expect, it} from 'vitest'
import {createActor, fromPromise} from 'xstate'
import {documentMachine, DocumentMachineInput} from '../document-machine'
import {selectPendingRemoteVersion} from '../use-document-machine'

const documentId = {
  id: 'hm://z6Mktest/doc',
  uid: 'z6Mktest',
  path: ['doc'],
  version: null,
  blockRef: null,
  blockRange: null,
  hostname: null,
  scheme: 'hm',
} as DocumentMachineInput['documentId']

const baseBlocks: HMBlockNode[] = [
  {block: {type: 'Paragraph', id: 'b1', text: 'one', attributes: {}} as HMBlockNode['block'], children: []},
  {block: {type: 'Paragraph', id: 'b2', text: 'two', attributes: {}} as HMBlockNode['block'], children: []},
]

const baseDocument = {
  content: baseBlocks,
  version: 'baseVersion',
  account: 'z6Mktest',
  authors: ['z6Mktest'],
  path: '/doc',
  createTime: '2025-01-01T00:00:00Z',
  updateTime: '2025-01-01T00:00:00Z',
  metadata: {name: 'Test Doc'},
  genesis: 'bafygenesis',
  visibility: 'DEFAULT',
} as unknown as HMDocument

const remoteDocument = {
  ...baseDocument,
  version: 'remoteVersion',
  content: [
    {block: {type: 'Paragraph', id: 'b1', text: 'one updated', attributes: {}} as HMBlockNode['block'], children: []},
    {block: {type: 'Paragraph', id: 'b2', text: 'two', attributes: {}} as HMBlockNode['block'], children: []},
  ],
} as unknown as HMDocument

function createTestActor() {
  const machine = documentMachine.provide({
    actors: {
      writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-123'})),
      publishDocument: fromPromise<HMDocument, any>(async () => remoteDocument),
    },
    delays: {saveIndicatorDismiss: 50},
  })
  return createActor(machine, {input: {documentId, canEdit: true}})
}

function enterEditing(actor: ReturnType<typeof createTestActor>) {
  actor.start()
  actor.send({type: 'document.loaded', document: baseDocument})
  actor.send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null})
  actor.send({type: 'edit.start'})
}

describe('documentMachine rebase transitions', () => {
  it('snapshots baseBlocks when entering editing', () => {
    const actor = createTestActor()
    enterEditing(actor)
    expect(actor.getSnapshot().context.baseBlocks).toEqual(baseBlocks)
    expect(actor.getSnapshot().context.mineTouchedIds).toEqual([])
    // Fresh edit (no draft): no stale-draft rebase to queue.
    expect(actor.getSnapshot().context.pendingRemoteDocument).toBeNull()
    actor.stop()
  })

  it('rebase.blockTouched accumulates unique block ids', () => {
    const actor = createTestActor()
    enterEditing(actor)
    actor.send({type: 'rebase.blockTouched', blockIds: ['b1', 'b2']})
    actor.send({type: 'rebase.blockTouched', blockIds: ['b1', 'b3']})
    expect(actor.getSnapshot().context.mineTouchedIds.sort()).toEqual(['b1', 'b2', 'b3'])
    actor.stop()
  })

  it('document.remoteUpdate stashes pendingRemoteDocument + version', () => {
    const actor = createTestActor()
    enterEditing(actor)
    actor.send({type: 'document.remoteUpdate', document: remoteDocument})
    const ctx = actor.getSnapshot().context
    expect(ctx.pendingRemoteDocument).toBe(remoteDocument)
    expect(selectPendingRemoteVersion(actor.getSnapshot())).toBe('remoteVersion')
    // Still in editing (rebase detection/apply happens outside machine)
    expect(actor.getSnapshot().value).toEqual({
      editing: {draft: 'idle', saveIndicator: 'hidden', rebase: 'idle', rename: 'idle'},
    })
    actor.stop()
  })

  it('rebase.apply commits merged blocks + clears pending + updates deps', () => {
    const actor = createTestActor()
    enterEditing(actor)
    actor.send({type: 'document.remoteUpdate', document: remoteDocument})
    actor.send({type: 'rebase.blockTouched', blockIds: ['b1']})
    const merged = remoteDocument.content
    actor.send({type: 'rebase.apply', mergedBlocks: merged, newDocument: remoteDocument})
    const ctx = actor.getSnapshot().context
    expect(ctx.document).toBe(remoteDocument)
    expect(ctx.publishedVersion).toBe('remoteVersion')
    expect(ctx.deps).toEqual(['remoteVersion'])
    expect(ctx.baseBlocks).toBe(merged)
    expect(ctx.mineTouchedIds).toEqual([])
    expect(ctx.pendingRemoteDocument).toBeNull()
    expect(selectPendingRemoteVersion(actor.getSnapshot())).toBeNull()
    expect(ctx.pendingRebase).toBeNull()
    actor.stop()
  })

  it('keeps the published baseline separate from merged local edits and splits version heads', () => {
    const actor = createTestActor()
    enterEditing(actor)
    const incoming = {...remoteDocument, version: 'headA.headB'}
    const merged: HMBlockNode[] = [
      {block: {type: 'Paragraph', id: 'local', text: 'Unpublished edit', attributes: {}}, children: []},
    ]
    actor.send({type: 'rebase.apply', mergedBlocks: merged, newDocument: incoming})
    expect(actor.getSnapshot().context.baseBlocks).toBe(incoming.content)
    expect(actor.getSnapshot().context.deps).toEqual(['headA', 'headB'])
    actor.stop()
  })

  it('retains local edits, additions, deletions, and touched moves for the next rebase', () => {
    const actor = createTestActor()
    enterEditing(actor)
    const paragraph = (id: string, text = id): HMBlockNode => ({
      block: {type: 'Paragraph', id, text, attributes: {}},
      children: [],
    })
    const incoming = {
      ...remoteDocument,
      content: ['edited', 'deleted', 'moved', 'unchanged', 'resolved'].map((id) => paragraph(id)),
    }
    const merged = [
      paragraph('edited', 'My unsaved text'),
      paragraph('unchanged'),
      paragraph('resolved'),
      paragraph('moved'),
      paragraph('added'),
    ]
    actor.send({type: 'rebase.blockTouched', blockIds: ['edited', 'deleted', 'moved', 'resolved']})
    actor.send({type: 'rebase.apply', mergedBlocks: merged, newDocument: incoming})
    expect(actor.getSnapshot().context.mineTouchedIds.sort()).toEqual(['added', 'deleted', 'edited', 'moved'])
    actor.stop()
  })

  it('preserves an empty saved baseline when restoring a draft against a newer document', () => {
    const actor = createTestActor()
    actor.start()
    actor.send({type: 'document.loaded', document: remoteDocument})
    actor.send({
      type: 'draft.resolved',
      draftId: 'saved',
      content: baseBlocks,
      cursorPosition: null,
      baseBlocks: [],
      mineTouchedIds: ['b1'],
    })
    actor.send({type: 'edit.start'})
    expect(actor.getSnapshot().context.baseBlocks).toEqual([])
    expect(actor.getSnapshot().context.mineTouchedIds).toEqual(['b1'])
    actor.stop()
  })

  it('rebase.detectConflict preserves pending remote update and enters conflict state', () => {
    const actor = createTestActor()
    enterEditing(actor)
    actor.send({type: 'document.remoteUpdate', document: remoteDocument})
    actor.send({
      type: 'rebase.detectConflict',
      conflictedBlockIds: ['b1'],
      author: 'Alice',
      authorId: 'z6Mkalice',
    })
    const snapshot = actor.getSnapshot()
    const ctx = snapshot.context
    expect(ctx.pendingRebase).toEqual({
      kind: 'conflict',
      conflictedBlockIds: ['b1'],
      author: 'Alice',
      authorId: 'z6Mkalice',
    })
    expect(ctx.pendingRemoteDocument).toBe(remoteDocument)
    expect(selectPendingRemoteVersion(actor.getSnapshot())).toBe('remoteVersion')
    expect(snapshot.matches({editing: {rebase: 'conflict'}})).toBe(true)
    actor.stop()
  })

  it('rebase.detectConflict defaults authorId to null when omitted', () => {
    const actor = createTestActor()
    enterEditing(actor)
    actor.send({type: 'document.remoteUpdate', document: remoteDocument})
    actor.send({
      type: 'rebase.detectConflict',
      conflictedBlockIds: ['b1'],
      author: 'Alice',
    })
    expect(actor.getSnapshot().context.pendingRebase).toEqual({
      kind: 'conflict',
      conflictedBlockIds: ['b1'],
      author: 'Alice',
      authorId: null,
    })
    actor.stop()
  })

  it('rebase.dismiss clears pendingRebase and pendingRemoteDocument', () => {
    const actor = createTestActor()
    enterEditing(actor)
    actor.send({type: 'document.remoteUpdate', document: remoteDocument})
    actor.send({
      type: 'rebase.detectConflict',
      conflictedBlockIds: ['b1'],
      author: 'Alice',
    })
    actor.send({type: 'rebase.dismiss'})
    const ctx = actor.getSnapshot().context
    expect(ctx.pendingRebase).toBeNull()
    expect(ctx.pendingRemoteDocument).toBeNull()
    expect(selectPendingRemoteVersion(actor.getSnapshot())).toBeNull()
    actor.stop()
  })

  it('edit.cancel clears all rebase state', () => {
    const actor = createTestActor()
    enterEditing(actor)
    actor.send({type: 'document.remoteUpdate', document: remoteDocument})
    actor.send({type: 'rebase.blockTouched', blockIds: ['b1']})
    actor.send({
      type: 'rebase.detectConflict',
      conflictedBlockIds: ['b1'],
      author: 'Alice',
    })
    actor.send({type: 'edit.cancel'})
    const ctx = actor.getSnapshot().context
    expect(ctx.mineTouchedIds).toEqual([])
    expect(ctx.pendingRemoteDocument).toBeNull()
    expect(ctx.pendingRebase).toBeNull()
    expect(ctx.baseBlocks).toBeNull()
    actor.stop()
  })

  it('publish.start is blocked while a rebase conflict is unresolved', async () => {
    const actor = createTestActor()
    enterEditing(actor)
    actor.send({type: 'document.remoteUpdate', document: remoteDocument})
    // Ensure draft id exists; hasDraftId guard is the only one for publish.
    actor.send({type: 'change'})
    await new Promise((r) => setTimeout(r, 600))
    expect(actor.getSnapshot().context.draftId).toBe('draft-123')
    actor.send({
      type: 'rebase.detectConflict',
      conflictedBlockIds: ['b1'],
      author: 'Alice',
    })
    expect(actor.getSnapshot().matches({editing: {rebase: 'conflict'}})).toBe(true)
    expect(actor.getSnapshot().context.pendingRemoteDocument).toBe(remoteDocument)
    actor.send({type: 'publish.start'})
    expect(actor.getSnapshot().matches('publishing')).toBe(false)
    expect(actor.getSnapshot().matches({editing: {rebase: 'conflict'}})).toBe(true)
    actor.stop()
  })

  it('publish.start succeeds after rebase.dismiss clears the conflict', async () => {
    const actor = createTestActor()
    enterEditing(actor)
    actor.send({type: 'document.remoteUpdate', document: remoteDocument})
    actor.send({type: 'change'})
    await new Promise((r) => setTimeout(r, 600))
    actor.send({
      type: 'rebase.detectConflict',
      conflictedBlockIds: ['b1'],
      author: 'Alice',
    })
    actor.send({type: 'rebase.dismiss'})
    actor.send({type: 'publish.start'})
    expect(actor.getSnapshot().matches('publishing')).toBe(true)
    actor.stop()
  })

  it('publish anyway: rebase.dismiss then publish.start publishes from the draft base deps', async () => {
    let publishInput: any
    const actor = createActor(
      documentMachine.provide({
        actors: {
          writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-123'})),
          publishDocument: fromPromise<HMDocument, any>(async ({input}) => {
            publishInput = input
            return remoteDocument
          }),
        },
        delays: {saveIndicatorDismiss: 50},
      }),
      {input: {documentId, canEdit: true, deps: ['baseVersion']}},
    )
    enterEditing(actor)
    actor.send({type: 'document.remoteUpdate', document: remoteDocument})
    actor.send({type: 'change'})
    await new Promise((r) => setTimeout(r, 600))
    actor.send({type: 'rebase.detectConflict', conflictedBlockIds: ['b1'], author: 'Alice'})
    // "Publish anyway": dismiss the conflict, then publish from the draft's base deps.
    actor.send({type: 'rebase.dismiss'})
    actor.send({type: 'publish.start'})
    expect(actor.getSnapshot().matches('publishing')).toBe(true)
    expect(publishInput.deps).toEqual(['baseVersion'])
    actor.stop()
  })

  it('resolveWithLatest: conflict -> resolvingWithLatest, publish blocked; rebase.apply -> idle + deps remote', async () => {
    const actor = createTestActor()
    enterEditing(actor)
    actor.send({type: 'document.remoteUpdate', document: remoteDocument})
    actor.send({type: 'change'})
    await new Promise((r) => setTimeout(r, 600))
    actor.send({type: 'rebase.detectConflict', conflictedBlockIds: ['b1'], author: 'Alice'})
    actor.send({type: 'rebase.resolveWithLatest'})
    expect(actor.getSnapshot().matches({editing: {rebase: 'resolvingWithLatest'}})).toBe(true)
    // pendingRebase stays set while resolving, so publish stays blocked.
    expect(actor.getSnapshot().context.pendingRebase?.kind).toBe('conflict')
    actor.send({type: 'publish.start'})
    expect(actor.getSnapshot().matches('publishing')).toBe(false)
    // The React layer applies the merged blocks (taking theirs) and sends rebase.apply.
    actor.send({type: 'rebase.apply', mergedBlocks: remoteDocument.content, newDocument: remoteDocument})
    const ctx = actor.getSnapshot().context
    expect(actor.getSnapshot().matches({editing: {rebase: 'idle'}})).toBe(true)
    expect(ctx.pendingRebase).toBeNull()
    expect(ctx.deps).toEqual(['remoteVersion'])
    // publish.start now enters publishing once the draft is persisted.
    actor.send({type: 'change'})
    await new Promise((r) => setTimeout(r, 600))
    actor.send({type: 'publish.start'})
    expect(actor.getSnapshot().matches('publishing')).toBe(true)
    actor.stop()
  })

  it('rebase.dismiss from resolvingWithLatest returns to idle', async () => {
    const actor = createTestActor()
    enterEditing(actor)
    actor.send({type: 'document.remoteUpdate', document: remoteDocument})
    actor.send({type: 'change'})
    await new Promise((r) => setTimeout(r, 600))
    actor.send({type: 'rebase.detectConflict', conflictedBlockIds: ['b1'], author: 'Alice'})
    actor.send({type: 'rebase.resolveWithLatest'})
    expect(actor.getSnapshot().matches({editing: {rebase: 'resolvingWithLatest'}})).toBe(true)
    actor.send({type: 'rebase.dismiss'})
    expect(actor.getSnapshot().matches({editing: {rebase: 'idle'}})).toBe(true)
    expect(actor.getSnapshot().context.pendingRebase).toBeNull()
    expect(actor.getSnapshot().context.pendingRemoteDocument).toBeNull()
    actor.stop()
  })

  it('queues a rebase when a saved draft is based on an older published version', () => {
    const actor = createTestActor()
    actor.start()
    actor.send({type: 'document.loaded', document: remoteDocument})
    actor.send({
      type: 'draft.resolved',
      draftId: 'saved',
      content: [
        {block: {type: 'Paragraph', id: 'b1', text: 'one mine', attributes: {}} as HMBlockNode['block'], children: []},
        {block: {type: 'Paragraph', id: 'b2', text: 'two', attributes: {}} as HMBlockNode['block'], children: []},
      ],
      cursorPosition: null,
      deps: ['baseVersion'],
      baseBlocks,
      mineTouchedIds: ['b1'],
    })
    actor.send({type: 'edit.start'})
    const snapshot = actor.getSnapshot()
    const ctx = snapshot.context
    expect(snapshot.matches({editing: {draft: 'idle'}})).toBe(true)
    expect(ctx.pendingRemoteDocument).toBe(remoteDocument)
    expect(selectPendingRemoteVersion(snapshot)).toBe('remoteVersion')
    // Draft keeps its own deps until the rebase is applied.
    expect(ctx.deps).toEqual(['baseVersion'])
    expect(ctx.baseBlocks).toEqual(baseBlocks)
    actor.stop()
  })

  it('queues a rebase when draft.resolved arrives before document.loaded', () => {
    const actor = createTestActor()
    actor.start()
    actor.send({
      type: 'draft.resolved',
      draftId: 'saved',
      content: [
        {block: {type: 'Paragraph', id: 'b1', text: 'one mine', attributes: {}} as HMBlockNode['block'], children: []},
        {block: {type: 'Paragraph', id: 'b2', text: 'two', attributes: {}} as HMBlockNode['block'], children: []},
      ],
      cursorPosition: null,
      deps: ['baseVersion'],
      baseBlocks,
      mineTouchedIds: ['b1'],
    })
    actor.send({type: 'document.loaded', document: remoteDocument})
    actor.send({type: 'edit.start'})
    const snapshot = actor.getSnapshot()
    const ctx = snapshot.context
    expect(snapshot.matches({editing: {draft: 'idle'}})).toBe(true)
    expect(ctx.pendingRemoteDocument).toBe(remoteDocument)
    expect(selectPendingRemoteVersion(snapshot)).toBe('remoteVersion')
    expect(ctx.deps).toEqual(['baseVersion'])
    expect(ctx.baseBlocks).toEqual(baseBlocks)
    actor.stop()
  })

  it('does not queue a rebase when draft deps equal the published version (multi-head reorder)', () => {
    const actor = createTestActor()
    actor.start()
    const multiHead = {...baseDocument, version: 'h1.h2'}
    actor.send({type: 'document.loaded', document: multiHead})
    actor.send({
      type: 'draft.resolved',
      draftId: 'saved',
      content: baseBlocks,
      cursorPosition: null,
      deps: ['h2', 'h1'],
      baseBlocks,
      mineTouchedIds: ['b1'],
    })
    actor.send({type: 'edit.start'})
    const snapshot = actor.getSnapshot()
    expect(snapshot.context.pendingRemoteDocument).toBeNull()
    actor.stop()
  })
})

it('passes the restored maintenance epoch to the next autosave', async () => {
  let capture!: (value: number | undefined) => void
  const savedEpoch = new Promise<number | undefined>((resolve) => {
    capture = resolve
  })
  const actor = createActor(
    documentMachine.provide({
      actors: {
        writeDraft: fromPromise(async ({input}) => {
          capture(input.maintenanceRevision)
          return {id: 'existing-draft'}
        }),
        publishDocument: fromPromise(async () => baseDocument),
      },
    }),
    {input: {documentId, canEdit: true}},
  )
  actor.start()
  actor.send({type: 'document.loaded', document: baseDocument})
  actor.send({
    type: 'draft.resolved',
    draftId: 'existing-draft',
    content: baseBlocks,
    cursorPosition: null,
    maintenanceRevision: 7,
  })
  actor.send({type: 'edit.start'})
  actor.send({type: 'edit.cancel'})
  actor.send({type: 'edit.start'})
  actor.send({type: 'change'})
  actor.send({type: 'publish.start'})
  expect(await savedEpoch).toBe(7)
  actor.stop()
})
