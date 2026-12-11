// @vitest-environment jsdom
import type {HMDocument} from '@seed-hypermedia/client/hm-types'
import {hmBlocksToEditorContent} from '@seed-hypermedia/client/hmblock-to-editorblock'
import {createRoot, Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {fromPromise, waitFor} from 'xstate'
import {documentMachine} from '../document-machine'
import {useEditorHandlersRef} from '../editor-handlers-context'
import {
  DocumentMachineProvider,
  useDocumentSend,
  useDocumentMachineRef,
  type DocumentMachineActorRef,
} from '../use-document-machine'
import {useUnpublishedChangeCount} from '../use-unpublished-change-count'

const mockDocumentId = {
  id: 'hm://z6Mktest/doc',
  uid: 'z6Mktest',
  path: ['doc'],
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
  path: '/doc',
  createTime: '2025-01-01T00:00:00Z',
  updateTime: '2025-01-01T00:00:00Z',
  metadata: {name: 'Test Doc'},
  genesis: 'bafygenesis',
  visibility: 'DEFAULT',
} as unknown as HMDocument

/** A machine whose publish returns the doc with the edited metadata + a new version. */
function mockMachine() {
  return documentMachine.provide({
    actors: {
      writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-123'})),
      publishDocument: fromPromise<HMDocument, any>(async ({input}: any) => ({
        ...mockDocument,
        version: 'bafynew',
        metadata: {...mockDocument.metadata, ...(input?.metadata ?? {})},
      })),
      discardDraft: fromPromise<void, any>(async () => {}),
    },
  })
}

let container: HTMLDivElement
let root: Root
let actor: DocumentMachineActorRef
let changeCount = -1
let send: (event: any) => void = () => {}

function Probe() {
  actor = useDocumentMachineRef()
  changeCount = useUnpublishedChangeCount()
  send = useDocumentSend()
  return null
}

function EditorProbe({blocks}: {blocks: any[]}) {
  const handlersRef = useEditorHandlersRef()
  handlersRef.current = {
    setEditable: () => {},
    applyInitialContent: () => {},
    placeCursor: () => {},
    getCurrentBlocks: () => blocks,
    replaceCurrentContent: (nextBlocks) => {
      blocks.splice(0, blocks.length, ...nextBlocks)
    },
  }
  return <Probe />
}

beforeEach(() => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  changeCount = -1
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

function renderProviderWithEditor(machine: ReturnType<typeof mockMachine>, blocks: any[]) {
  act(() => {
    root.render(
      <DocumentMachineProvider machine={machine} input={{documentId: mockDocumentId, canEdit: true} as any}>
        <EditorProbe blocks={blocks} />
      </DocumentMachineProvider>,
    )
  })
}

describe('publish button state after refreshing a published document', () => {
  it('ignores a read-only editor snapshot while the published document loads', () => {
    const content = [
      {
        block: {id: 'block-1', type: 'Paragraph', text: 'Published text', annotations: [], attributes: {}},
        children: [],
      },
    ]
    const liveEditorBlocks: any[] = []
    renderProviderWithEditor(mockMachine(), liveEditorBlocks)
    act(() => send({type: 'document.loaded', document: {...mockDocument, content}}))
    act(() => send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null}))

    // The editor registers its new content after render. Updating the handler ref
    // alone does not invalidate the memoized change count.
    liveEditorBlocks.push(...hmBlocksToEditorContent(content as any))
    expect(changeCount).toBe(0)

    act(() => send({type: 'edit.start'}))
    expect(changeCount).toBe(0)
    liveEditorBlocks.length = 0
    act(() => send({type: 'change'}))
    expect(changeCount).toBe(1)
  })
})

describe('publish button state after publishing an attribute edit', () => {
  it('resets the unpublished change count to 0 after publishing metadata', async () => {
    renderProvider(mockMachine())

    act(() => send({type: 'document.loaded', document: mockDocument}))
    act(() => send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null}))
    act(() => send({type: 'edit.start'}))
    act(() => send({type: 'change', metadata: {name: 'Edited Title'}}))

    // While editing an attribute there is exactly one pending change → green button.
    expect(changeCount).toBe(1)

    act(() => send({type: 'publish.start'}))
    await flush(60)

    // After publishing, there is nothing left to publish → the button greys out.
    expect(changeCount).toBe(0)
  })

  it('a publish that throws keeps the change count (button stays green for retry)', async () => {
    // Correct machine behavior: when publish genuinely fails, the machine returns
    // to editing with the staged metadata intact so the user can retry. The bug
    // was that the WEB publishDocument actor threw *after a successful publish*
    // (its post-publish version re-fetch lagged), abusing this path — that is
    // fixed in web-document-actors (resolvePublishedDocument retries + falls back).
    const throwingMachine = documentMachine.provide({
      actors: {
        writeDraft: fromPromise<{id: string}, any>(async () => ({id: 'draft-123'})),
        publishDocument: fromPromise<HMDocument, any>(async () => {
          throw new Error('post-publish resource is not a document')
        }),
        discardDraft: fromPromise<void, any>(async () => {}),
      },
    })
    renderProvider(throwingMachine)
    act(() => send({type: 'document.loaded', document: mockDocument}))
    act(() => send({type: 'draft.resolved', draftId: null, content: null, cursorPosition: null}))
    act(() => send({type: 'edit.start'}))
    act(() => send({type: 'change', metadata: {name: 'Edited Title'}}))
    expect(changeCount).toBe(1)

    act(() => send({type: 'publish.start'}))
    await flush(60)

    // A genuine publish failure keeps the pending change (button green) so the
    // user can retry — this is intended.
    expect(changeCount).toBe(1)
  })
})

describe('publish button state after discarding a draft', () => {
  it.each(['edited content', 'deleted content'])(
    'clears %s on discard and stays clean when editing resumes',
    async (change) => {
      const publishedContent = [
        {
          block: {id: 'block-1', type: 'Paragraph', text: 'Published text', annotations: [], attributes: {}},
          children: [],
        },
      ]
      const draftContent =
        change === 'deleted content'
          ? []
          : [
              {
                block: {id: 'block-1', type: 'Paragraph', text: 'Draft text', annotations: [], attributes: {}},
                children: [],
              },
            ]
      const document = {...mockDocument, content: publishedContent} as HMDocument
      const liveEditorBlocks = hmBlocksToEditorContent(draftContent as any)

      renderProviderWithEditor(mockMachine(), liveEditorBlocks)
      act(() => send({type: 'draft.resolved', draftId: 'draft-123', content: draftContent, cursorPosition: null}))
      act(() => send({type: 'document.loaded', document}))
      act(() => send({type: 'editor.baselineUpdate', blocks: structuredClone(liveEditorBlocks)}))

      expect(changeCount).toBe(1)

      await act(async () => {
        send({type: 'edit.discard'})
        await waitFor(actor, (snapshot) => snapshot.matches('loaded'))
      })

      expect(actor.getSnapshot().context.draftId).toBeNull()
      expect(liveEditorBlocks).toEqual(hmBlocksToEditorContent(publishedContent as any, {childrenType: 'Group'}))
      expect(changeCount).toBe(0)

      act(() => send({type: 'edit.start'}))
      expect(changeCount).toBe(0)
      act(() => send({type: 'change', metadata: {name: 'Edited title'}}))
      expect(changeCount).toBe(1)
      await act(async () => {
        send({type: 'edit.discard'})
        await waitFor(actor, (snapshot) => snapshot.matches('loaded'))
      })
      expect(changeCount).toBe(0)
    },
  )
})
