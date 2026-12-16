// @vitest-environment jsdom
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
;(globalThis as typeof globalThis & {React?: typeof React}).React = React
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

const publishSpaceDraft = vi.hoisted(() => vi.fn())
const onCreateInlineDraft = vi.hoisted(() => vi.fn())
const appendWebDraftCardEmbed = vi.hoisted(() => vi.fn())
const sendToDocument = vi.hoisted(() => vi.fn())
const draftActions = vi.hoisted(() => ({current: null as null | {onCreateInlineDraft?: typeof onCreateInlineDraft}}))

vi.mock('./web-create-space-dialog', () => ({usePublishSpaceDraft: () => publishSpaceDraft}))
vi.mock('./web-utils', () => ({appendWebDraftCardEmbed}))
vi.mock('./document-edit/web-create-draft', () => ({createWebDocumentDraftFromMarkdownFile: vi.fn()}))
vi.mock('@shm/editor/draft-actions-context', () => ({useDraftActions: () => draftActions.current}))
vi.mock('@shm/shared/models/use-document-machine', () => ({useDocumentSend: () => sendToDocument}))
vi.mock('@shm/shared/utils/navigation', () => ({useNavigate: () => vi.fn()}))
vi.mock('@shm/shared', async () => ({
  ...(await vi.importActual<typeof import('@shm/shared')>('@shm/shared')),
  useUniversalClient: () => ({request: vi.fn()}),
}))

const {WebSpaceOnboardingBlock} = await import('./web-space-onboarding-block')

let container: HTMLDivElement
let root: Root
const getEditor = () => ({focus: vi.fn()})

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  publishSpaceDraft.mockResolvedValue(undefined)
  onCreateInlineDraft.mockResolvedValue({draftId: 'child-draft', draftPath: ['-child-draft']})
  draftActions.current = null
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.clearAllMocks()
})

function render(props: {homeDraftId: string | null; editorReady?: boolean}) {
  act(() =>
    root.render(
      <WebSpaceOnboardingBlock
        uid="space"
        signingAccountId="space"
        getEditor={getEditor}
        editorReady={props.editorReady ?? true}
        homeDraftId={props.homeDraftId}
      />,
    ),
  )
}

function click(text: string) {
  const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.startsWith(text))
  if (!button) throw new Error(`Missing ${text}`)
  act(() => button.click())
}

describe('WebSpaceOnboardingBlock', () => {
  it('publishes Home, then adds the picked collection to the published Home as a Card', async () => {
    render({homeDraftId: 'home-draft'})
    click('Start from scratch')
    click('Collection')
    expect(publishSpaceDraft).toHaveBeenCalledWith('home-draft')
    expect(onCreateInlineDraft).not.toHaveBeenCalled()

    // Publishing opens the published Home, where children can be created.
    draftActions.current = {onCreateInlineDraft}
    await act(async () => render({homeDraftId: null}))

    expect(onCreateInlineDraft).toHaveBeenCalledOnce()
    const [parentId, options] = onCreateInlineDraft.mock.calls[0]!
    expect(parentId.id).toBe('hm://space')
    expect(options.initialContent[0].block.type).toBe('Query')
    expect(appendWebDraftCardEmbed).toHaveBeenCalledWith(getEditor, 'child-draft')
    // Home is edited before the card goes in, so the card is saved with Home's draft instead of being
    // replaced by Home's saved content when editing starts.
    expect(sendToDocument).toHaveBeenCalledWith({type: 'edit.start'})
    expect(sendToDocument.mock.invocationCallOrder[0]).toBeLessThan(
      appendWebDraftCardEmbed.mock.invocationCallOrder[0]!,
    )
    expect(container.textContent).toBe('')
  })

  it('does nothing on a published Home when no starting point was picked', async () => {
    draftActions.current = {onCreateInlineDraft}
    await act(async () => render({homeDraftId: null}))
    expect(onCreateInlineDraft).not.toHaveBeenCalled()
  })

  it('opens the Markdown picker from Import', () => {
    render({homeDraftId: 'home-draft'})
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!
    const pick = vi.spyOn(input, 'click')
    click('Import')
    expect(pick).toHaveBeenCalledOnce()
    // Nothing is published until a file is chosen.
    expect(publishSpaceDraft).not.toHaveBeenCalled()
  })
})
