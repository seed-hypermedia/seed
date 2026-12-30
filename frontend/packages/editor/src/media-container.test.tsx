// @vitest-environment jsdom
import {CommentContentContext} from '@shm/shared/readonly-viewer-context'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {Schema} from 'prosemirror-model'
import {EditorState, NodeSelection} from 'prosemirror-state'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {MultipleNodeSelection} from './blocknote/core/extensions/SideMenu/MultipleNodeSelection'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

const editorGate = {canEdit: false, isEditing: false, beginEditIfNeeded: vi.fn()}
const fragmentActions = {current: null as any}

vi.mock('@shm/shared/models/use-editor-gate', () => ({
  useEditorGate: () => editorGate,
}))

vi.mock('./fragment-actions-context', () => ({
  useFragmentActions: () => fragmentActions.current,
}))

vi.mock('@shm/ui/tooltip', () => ({
  Tooltip: ({children}: any) => <>{children}</>,
}))

vi.mock('./blocknote/react/ReactBlockSpec', () => ({
  InlineContent: (props: any) => <span data-testid="inline-content" {...props} />,
  // Block specs pulled in transitively (e.g. button.tsx) just need a value.
  createReactBlockSpec: (config: any) => ({config}),
}))

import {MediaContainer} from './media-container'

function makeBlock(id = 'block-1') {
  return {id, type: 'image', props: {}, content: [], children: []} as any
}

const schema = new Schema({
  nodes: {
    doc: {content: 'blockNode+'},
    blockNode: {
      group: 'blockNodeChild',
      attrs: {id: {default: ''}},
      content: 'block',
      toDOM: (node) => ['div', {'data-node-type': 'blockNode', 'data-id': node.attrs.id}, 0],
    },
    image: {
      group: 'block',
      content: 'inline*',
      selectable: true,
      toDOM: () => ['div', {'data-content-type': 'image'}, 0],
    },
    text: {group: 'inline'},
  },
})

function createSelectableEditorState() {
  const doc = schema.node('doc', null, [
    schema.node('blockNode', {id: 'block-1'}, [schema.node('image')]),
    schema.node('blockNode', {id: 'block-2'}, [schema.node('image')]),
    schema.node('blockNode', {id: 'block-3'}, [schema.node('image')]),
  ])
  return EditorState.create({schema, doc})
}

function makeEditor(isEditable: boolean, withView = false) {
  let state = createSelectableEditorState()
  const currentBlock = {id: 'block-1'}
  const nextBlock = {id: 'block-2'}
  const view = {
    get state() {
      return state
    },
    dispatch: vi.fn((tr) => {
      state = state.apply(tr)
    }),
    focus: vi.fn(),
  }

  return {
    isEditable,
    renderType: 'editor',
    sideMenu: {blockDragStart: vi.fn(), blockDragEnd: vi.fn()},
    handleFileAttachment: undefined,
    commentEditor: false,
    _tiptapEditor: withView ? {view} : undefined,
    __view: view,
    getTextCursorPosition: vi.fn(() => ({block: currentBlock, nextBlock})),
    setTextCursorPosition: vi.fn(),
    insertBlocks: vi.fn(),
    focus: vi.fn(),
    removeBlocks: vi.fn(),
  } as any
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  editorGate.canEdit = false
  editorGate.isEditing = false
  editorGate.beginEditIfNeeded.mockClear()
  fragmentActions.current = null
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => {
    root.unmount()
  })
  container.remove()
})

function renderImageContainer(editor: ReturnType<typeof makeEditor>) {
  act(() => {
    root.render(
      <MediaContainer editor={editor} block={makeBlock()} mediaType="image" assign={() => {}}>
        <div data-testid="media-child" />
      </MediaContainer>,
    )
  })
  const caption = container.querySelector('[data-testid="inline-content"]') as HTMLElement | null
  if (!caption) throw new Error('Caption not rendered')
  return caption
}

describe('MediaContainer image caption', () => {
  it('is not editable when the editor is not in edit mode', () => {
    const caption = renderImageContainer(makeEditor(false))
    expect(caption.getAttribute('contentEditable')).toBe('false')
  })

  it('is editable when the editor is in edit mode', () => {
    editorGate.canEdit = true
    editorGate.isEditing = true
    const caption = renderImageContainer(makeEditor(true))
    expect(caption.getAttribute('contentEditable')).toBe('true')
  })

  it('is not nested inside a non-editable ancestor', () => {
    editorGate.canEdit = true
    editorGate.isEditing = true
    const caption = renderImageContainer(makeEditor(true))

    for (let el = caption.parentElement; el && el !== container; el = el.parentElement) {
      expect(el.getAttribute('contentEditable')).not.toBe('false')
    }
  })

  it('is not nested inside a draggable ancestor', () => {
    editorGate.canEdit = true
    editorGate.isEditing = true
    const caption = renderImageContainer(makeEditor(true))

    for (let el = caption.parentElement; el && el !== container; el = el.parentElement) {
      expect(el.getAttribute('draggable')).not.toBe('true')
    }
  })

  it('keeps the media surface non-editable and draggable', () => {
    editorGate.canEdit = true
    editorGate.isEditing = true
    const editor = makeEditor(true, true)
    act(() => {
      root.render(
        <MediaContainer editor={editor} block={makeBlock()} mediaType="image" assign={() => {}}>
          <div data-testid="media-child" />
        </MediaContainer>,
      )
    })

    const surface = (container.querySelector('[data-testid="media-child"]') as HTMLElement).parentElement!
    expect(surface.getAttribute('contentEditable')).toBe('false')
    expect(surface.getAttribute('draggable')).toBe('true')
  })

  it('does not select the image block when the caption is clicked', () => {
    editorGate.canEdit = true
    editorGate.isEditing = true
    const editor = makeEditor(true, true)
    const caption = renderImageContainer(editor)

    act(() => {
      caption.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true}))
    })

    expect(editorGate.beginEditIfNeeded).not.toHaveBeenCalled()
    expect(editor.__view.dispatch).not.toHaveBeenCalled()
    expect(editor.__view.focus).not.toHaveBeenCalled()
    expect(editor.__view.state.selection instanceof NodeSelection).toBe(false)
  })

  it('still selects the image block when the media surface is clicked', () => {
    editorGate.canEdit = true
    editorGate.isEditing = true
    const editor = makeEditor(true, true)
    act(() => {
      root.render(
        <MediaContainer editor={editor} block={makeBlock()} mediaType="image" assign={() => {}}>
          <div data-testid="media-child" />
        </MediaContainer>,
      )
    })

    const mediaChild = container.querySelector('[data-testid="media-child"]') as HTMLElement
    act(() => {
      mediaChild.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true}))
    })

    expect(editorGate.beginEditIfNeeded).toHaveBeenCalledOnce()
    expect(editor.__view.dispatch).toHaveBeenCalledOnce()
    expect(editor.__view.focus).toHaveBeenCalledOnce()
    expect(editor.__view.state.selection instanceof NodeSelection).toBe(true)
  })

  it('selects a contiguous media block range when shift-clicking another media block', () => {
    editorGate.canEdit = true
    editorGate.isEditing = true
    const editor = makeEditor(true, true)
    act(() => {
      root.render(
        <>
          <MediaContainer editor={editor} block={makeBlock('block-1')} mediaType="image" assign={() => {}}>
            <div data-testid="media-child-1" />
          </MediaContainer>
          <MediaContainer editor={editor} block={makeBlock('block-3')} mediaType="image" assign={() => {}}>
            <div data-testid="media-child-3" />
          </MediaContainer>
        </>,
      )
    })

    const firstMediaChild = container.querySelector('[data-testid="media-child-1"]') as HTMLElement
    const thirdMediaChild = container.querySelector('[data-testid="media-child-3"]') as HTMLElement

    act(() => {
      firstMediaChild.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true}))
      thirdMediaChild.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, shiftKey: true}))
    })

    expect(editor.__view.state.selection instanceof MultipleNodeSelection).toBe(true)
    const selection = editor.__view.state.selection as MultipleNodeSelection
    expect(selection.nodes.map((node) => node.attrs.id)).toEqual(['block-1', 'block-2', 'block-3'])
  })

  it('does not render copy or comment actions inside the media selection menu', () => {
    editorGate.canEdit = true
    editorGate.isEditing = true
    fragmentActions.current = {
      onCopyFragmentLink: vi.fn(),
      onComment: vi.fn(),
      onCopyBlockLink: vi.fn(),
      onCommentOnBlock: vi.fn(),
    }
    const editor = makeEditor(true)

    act(() => {
      root.render(
        <MediaContainer editor={editor} block={makeBlock()} mediaType="image" assign={() => {}} onSubmitUrl={() => {}}>
          <div data-testid="media-child" />
        </MediaContainer>,
      )
    })

    expect(container.querySelector('[data-testid="image-selection-menu"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="image-more"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="image-copy-link"]')).toBeNull()
    expect(container.querySelector('[data-testid="image-comment"]')).toBeNull()
  })
})

describe('MediaContainer comment preview options', () => {
  function makeImageBlock() {
    return {id: 'block-1', type: 'image', props: {url: 'ipfs://bafyimage'}, content: [], children: []} as any
  }

  function makeReadonlyViewerEditor() {
    return {
      ...makeEditor(false),
      renderType: 'viewer',
    } as any
  }

  it('shows the Image options menu for a read-only image outside a comment', () => {
    const editor = makeReadonlyViewerEditor()
    act(() => {
      root.render(
        <MediaContainer
          editor={editor}
          block={makeImageBlock()}
          mediaType="image"
          assign={() => {}}
          onSubmitUrl={() => {}}
        >
          <div data-testid="media-child" />
        </MediaContainer>,
      )
    })

    expect(container.querySelector('[aria-label="Image options"]')).not.toBeNull()
  })

  it('hides the Image options menu for a read-only image inside a published comment', () => {
    const editor = makeReadonlyViewerEditor()
    act(() => {
      root.render(
        <CommentContentContext.Provider value={true}>
          <MediaContainer
            editor={editor}
            block={makeImageBlock()}
            mediaType="image"
            assign={() => {}}
            onSubmitUrl={() => {}}
          >
            <div data-testid="media-child" />
          </MediaContainer>
        </CommentContentContext.Provider>,
      )
    })

    expect(container.querySelector('[aria-label="Image options"]')).toBeNull()
  })
})
