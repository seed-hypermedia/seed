// @vitest-environment jsdom
import type {HMDocument, HMMetadata} from '@seed-hypermedia/client/hm-types'
import {createRoot, Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {fromPromise} from 'xstate'
import {documentMachine} from '../document-machine'
import {
  DocumentMachineProvider,
  useDocumentMetadataOptional,
  useDocumentMachineRef,
  type DocumentMachineActorRef,
} from '../use-document-machine'

const mockDocumentId = {
  id: 'hm://z6Mktest/doc',
  uid: 'z6Mktest',
  path: [],
  version: null,
  blockRef: null,
  blockRange: null,
  hostname: null,
  scheme: 'hm',
} as any

const mockDocument = {
  content: [],
  version: 'bafyabc',
  account: 'z6Mktest',
  authors: ['z6Mktest'],
  path: '/',
  createTime: '2025-01-01T00:00:00Z',
  updateTime: '2025-01-01T00:00:00Z',
  metadata: {name: 'Old', icon: 'ipfs://old'},
  genesis: 'bafygenesis',
  visibility: 'DEFAULT',
} as unknown as HMDocument

function mockMachine() {
  return documentMachine.provide({
    actors: {
      writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-123'})),
      publishDocument: fromPromise<HMDocument, any>(async () => ({...mockDocument, version: 'bafynew'})),
      discardDraft: fromPromise<void, any>(async () => {}),
    },
  })
}

let container: HTMLDivElement
let root: Root
let actor: DocumentMachineActorRef
let metadata: HMMetadata | undefined

function Probe() {
  actor = useDocumentMachineRef()
  metadata = useDocumentMetadataOptional()
  return null
}

function OptionalProbe() {
  metadata = useDocumentMetadataOptional()
  return null
}

beforeEach(() => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  metadata = undefined
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const flush = (ms = 0) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })

function renderProvider(machine: ReturnType<typeof mockMachine>) {
  act(() => {
    root.render(
      <DocumentMachineProvider machine={machine} input={{documentId: mockDocumentId, canEdit: true} as any}>
        <Probe />
      </DocumentMachineProvider>,
    )
  })
}

describe('useDocumentMetadataOptional', () => {
  it('returns undefined outside a DocumentMachineProvider', () => {
    act(() => {
      root.render(<OptionalProbe />)
    })
    expect(metadata).toBeUndefined()
  })

  it('returns the machine metadata after a change event carries a new icon and name', async () => {
    renderProvider(mockMachine())
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null})
    await vi.waitFor(() => expect(actor.getSnapshot().matches('loaded')).toBe(true))

    // Before any change, the machine metadata is the empty object seeded by draft.resolved
    // (no pending metadata edits), so the selector returns {}.
    expect(metadata).toEqual({})

    actor.send({type: 'edit.start'})
    actor.send({type: 'change', metadata: {name: 'New name', icon: 'ipfs://new'}})
    await flush()

    expect(metadata).toMatchObject({name: 'New name', icon: 'ipfs://new'})
  })

  it('returns undefined while the draft is hidden, then the metadata again once un-hidden', async () => {
    renderProvider(mockMachine())
    // Loading a published document sets context.publishedVersion, which
    // setDraftHidden requires before it will actually hide the draft.
    actor.send({type: 'document.loaded', document: mockDocument})
    actor.send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null})
    await vi.waitFor(() => expect(actor.getSnapshot().matches('loaded')).toBe(true))

    actor.send({type: 'edit.start'})
    actor.send({type: 'change', metadata: {name: 'New name', icon: 'ipfs://new'}})
    await flush()
    expect(metadata).toMatchObject({name: 'New name', icon: 'ipfs://new'})

    // Hiding the draft (Show changes) gates the live metadata out — the header
    // should fall back to the published metadata while the user previews it.
    actor.send({type: 'draftHidden.set', hidden: true})
    await flush()
    expect(metadata).toBeUndefined()

    // Un-hiding brings the live draft metadata back.
    actor.send({type: 'draftHidden.set', hidden: false})
    await flush()
    expect(metadata).toMatchObject({name: 'New name', icon: 'ipfs://new'})
  })
})
