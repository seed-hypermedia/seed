// @vitest-environment jsdom
import React from 'react'
import {createRoot, Root} from 'react-dom/client'
;(globalThis as typeof globalThis & {React?: typeof React}).React = React
import {act} from 'react-dom/test-utils'
import {editorBlocksToHMBlockNodes} from '@seed-hypermedia/client/editorblock-to-hmblock'
import {hmBlocksToEditorContent} from '@seed-hypermedia/client/hmblock-to-editorblock'
import {beforeEach, describe, expect, it, vi} from 'vitest'

const {selectMock, handlersRefMock} = vi.hoisted(() => ({
  selectMock: {
    blocks: [] as any[],
    document: null as any,
    draftId: null as string | null,
    editorBaseline: null as any,
    metadata: {} as Record<string, any>,
    navigation: undefined as any,
    saveStatus: 'idle' as 'idle' | 'changed' | 'saving' | 'saved',
    schemaDraft: null as Record<string, any> | null,
    bindingSchemaDrafts: null as Record<string, Record<string, any>> | null,
  },
  handlersRefMock: {current: null as any},
}))

vi.mock('../use-document-machine', () => ({
  useDocumentSelector: (selector: (snapshot: any) => any) => {
    const snapshot = {
      context: {
        blocks: selectMock.blocks,
        document: selectMock.document,
        draftId: selectMock.draftId,
        editorBaseline: selectMock.editorBaseline,
        metadata: selectMock.metadata,
        navigation: selectMock.navigation,
        schemaDraft: selectMock.schemaDraft,
        bindingSchemaDrafts: selectMock.bindingSchemaDrafts,
      },
      matches: () => false,
    }
    return selector(snapshot)
  },
  selectDraftBlocks: (s: any) => s.context.blocks,
  selectDocument: (s: any) => s.context.document,
  selectDraftId: (s: any) => s.context.draftId,
  selectEditorBaseline: (s: any) => s.context.editorBaseline,
  selectIsEditing: () => true,
  selectMetadata: (s: any) => s.context.metadata,
  selectNavigation: (s: any) => s.context.navigation,
  selectSaveStatus: () => selectMock.saveStatus,
  selectSchemaDraft: (s: any) => s.context.schemaDraft,
  selectBindingSchemaDrafts: (s: any) => s.context.bindingSchemaDrafts,
}))

vi.mock('../editor-handlers-context', () => ({
  useEditorHandlersRef: () => handlersRefMock,
}))

vi.mock('../../utils/navigation-changes', () => ({
  getNavigationChanges: () => [],
}))

import {useUnpublishedChangeCount} from '../use-unpublished-change-count'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

function paragraphBlock(text: string) {
  return [
    {
      block: {
        id: 'block-1',
        type: 'Paragraph',
        text,
        annotations: [],
        attributes: {},
      },
      children: [],
    },
  ]
}

function emptyParagraphBlock() {
  return [
    {
      id: 'empty-1',
      type: 'paragraph',
      props: {},
      content: [],
      children: [],
    },
  ]
}

function CountProbe() {
  const count = useUnpublishedChangeCount()
  return <div data-count={count} />
}

function renderProbe() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(<CountProbe />)
  })
  return {container, root}
}

function cleanup(root: Root, container: HTMLDivElement) {
  act(() => {
    root.unmount()
  })
  container.remove()
}

describe('useUnpublishedChangeCount', () => {
  beforeEach(() => {
    selectMock.blocks = []
    selectMock.document = {detachedBlocks: {}}
    selectMock.draftId = null
    selectMock.schemaDraft = null
    selectMock.bindingSchemaDrafts = null
    selectMock.editorBaseline = null
    selectMock.metadata = {}
    selectMock.navigation = undefined
    selectMock.saveStatus = 'idle'
    handlersRefMock.current = null
  })

  it('falls back to machine draft blocks before editor handlers are ready', () => {
    selectMock.document = {content: paragraphBlock('Published text'), version: 'bafypublished'}
    selectMock.editorBaseline = hmBlocksToEditorContent(selectMock.document.content)
    selectMock.blocks = paragraphBlock('Draft text')

    const {container, root} = renderProbe()
    try {
      expect(container.firstElementChild?.getAttribute('data-count')).toBe('1')
    } finally {
      cleanup(root, container)
    }
  })

  it('counts machine-owned folder configuration changes when the editor content is unchanged', () => {
    const publishedBlocks = paragraphBlock('Published text')
    selectMock.document = {
      content: publishedBlocks,
      detachedBlocks: {},
    }
    selectMock.editorBaseline = hmBlocksToEditorContent(publishedBlocks as any)
    selectMock.blocks = paragraphBlock('Updated folder configuration')
    handlersRefMock.current = {
      getCurrentBlocks: () => hmBlocksToEditorContent(publishedBlocks as any),
    }

    const {container, root} = renderProbe()
    try {
      expect(container.firstElementChild?.getAttribute('data-count')).toBe('1')
    } finally {
      cleanup(root, container)
    }
  })

  it('counts machine blocks that are already in editor-block form', () => {
    const publishedBlocks = paragraphBlock('Published text')
    selectMock.document = {
      content: publishedBlocks,
      detachedBlocks: {},
    }
    selectMock.editorBaseline = hmBlocksToEditorContent(publishedBlocks as any)
    selectMock.blocks = hmBlocksToEditorContent(paragraphBlock('Updated machine content') as any)
    handlersRefMock.current = {
      getCurrentBlocks: () => hmBlocksToEditorContent(publishedBlocks as any),
    }

    const {container, root} = renderProbe()
    try {
      expect(container.firstElementChild?.getAttribute('data-count')).toBe('1')
    } finally {
      cleanup(root, container)
    }
  })

  it('keeps comparing against published content when a draft exists', () => {
    selectMock.document = {
      content: paragraphBlock('Published text'),
      detachedBlocks: {},
    }
    selectMock.draftId = 'draft-1'
    selectMock.editorBaseline = hmBlocksToEditorContent(paragraphBlock('Draft text') as any)
    selectMock.blocks = paragraphBlock('Draft text')

    const {container, root} = renderProbe()
    try {
      expect(container.firstElementChild?.getAttribute('data-count')).toBe('1')
    } finally {
      cleanup(root, container)
    }
  })

  it('does not count stale draft metadata that matches the published document', () => {
    selectMock.document = {
      content: [],
      version: 'bafypublished',
      metadata: {name: 'Published title', theme: {layout: 'paper'}},
      detachedBlocks: {},
    }
    selectMock.draftId = 'draft-1'
    selectMock.metadata = {name: 'Published title', theme: {layout: 'paper'}}

    const {container, root} = renderProbe()
    try {
      expect(container.firstElementChild?.getAttribute('data-count')).toBe('0')
    } finally {
      cleanup(root, container)
    }
  })

  it.each(['empty blocks', 'empty paragraph', 'empty text node'])(
    'counts deleting all published content with %s',
    (emptyShape) => {
      const childBlock = paragraphBlock('Nested text')[0]!
      childBlock.block.id = 'child-1'
      const publishedBlocks = [{...paragraphBlock('Published text')[0]!, children: [childBlock]}]
      selectMock.document = {content: publishedBlocks, version: 'bafypublished', metadata: {name: 'Title'}}
      selectMock.metadata = {name: 'Title'}
      selectMock.draftId = 'draft-1'
      const emptyBlocks =
        emptyShape === 'empty blocks'
          ? []
          : emptyShape === 'empty paragraph'
            ? emptyParagraphBlock()
            : hmBlocksToEditorContent(paragraphBlock('') as any)
      // A reopened draft's editor baseline is already empty; compare to the published content.
      selectMock.editorBaseline = emptyBlocks
      selectMock.blocks = emptyBlocks

      const {container, root} = renderProbe()
      try {
        expect(container.firstElementChild?.getAttribute('data-count')).toBe('2')

        handlersRefMock.current = {getCurrentBlocks: () => emptyBlocks}
        selectMock.saveStatus = 'changed'
        act(() => root.render(<CountProbe />))
        expect(container.firstElementChild?.getAttribute('data-count')).toBe('2')

        // Publishing the deletion must clear the count, including the editor placeholder.
        selectMock.document = {...selectMock.document, content: [], version: 'bafyempty'}
        selectMock.draftId = null
        selectMock.editorBaseline = []
        act(() => root.render(<CountProbe />))
        expect(container.firstElementChild?.getAttribute('data-count')).toBe('0')
      } finally {
        cleanup(root, container)
      }
    },
  )

  it('counts deleting the last block in the live editor before the draft is saved', () => {
    const publishedBlocks = paragraphBlock('Published text')
    selectMock.document = {content: publishedBlocks, version: 'bafypublished'}
    selectMock.editorBaseline = hmBlocksToEditorContent(publishedBlocks as any)
    selectMock.blocks = publishedBlocks
    handlersRefMock.current = {getCurrentBlocks: () => emptyParagraphBlock()}

    const {container, root} = renderProbe()
    try {
      expect(container.firstElementChild?.getAttribute('data-count')).toBe('1')
    } finally {
      cleanup(root, container)
    }
  })

  it('counts draft metadata for a document that has not been published yet', () => {
    selectMock.document = {
      content: [],
      version: '',
      metadata: {name: 'New document'},
      detachedBlocks: {},
    }
    selectMock.draftId = 'draft-1'
    selectMock.metadata = {name: 'New document'}

    const {container, root} = renderProbe()
    try {
      expect(container.firstElementChild?.getAttribute('data-count')).toBe('1')
    } finally {
      cleanup(root, container)
    }
  })

  it('ignores a trailing empty paragraph placeholder for an unchanged empty document', () => {
    selectMock.document = {
      content: [],
      detachedBlocks: {},
    }
    selectMock.editorBaseline = []
    handlersRefMock.current = {
      getCurrentBlocks: () => emptyParagraphBlock(),
    }

    const {container, root} = renderProbe()
    try {
      expect(container.firstElementChild?.getAttribute('data-count')).toBe('0')
    } finally {
      cleanup(root, container)
    }
  })

  // Regression: after a publish, the machine's baseline is rebuilt from the
  // published document via `hmBlocksToEditorContent`, which represents an empty
  // trailing paragraph as `content: [{type: 'text', text: ''}]` — NOT `content: []`
  // like the live editor. If `removeTrailingEmptyParagraphs` only stripped the
  // `content: []` form, the two representations diffed into a permanent phantom
  // "delete", leaving the Publish button green forever after publishing.
  it('does not count a trailing empty paragraph that carries an empty text node (post-publish baseline shape)', () => {
    const contentBlock = {
      id: 'c1',
      type: 'paragraph',
      props: {},
      content: [{type: 'text', text: 'Hello', styles: {}}],
      children: [],
    }
    const trailingEmptyWithTextNode = {
      id: 'e1',
      type: 'paragraph',
      props: {},
      content: [{type: 'text', text: '', styles: {}}],
      children: [],
    }
    // Freshly published content includes a trailing empty paragraph.
    selectMock.draftId = null
    selectMock.document = {
      content: editorBlocksToHMBlockNodes([contentBlock, trailingEmptyWithTextNode] as any),
      version: 'bafypublished',
    }
    selectMock.editorBaseline = [contentBlock, trailingEmptyWithTextNode] as any
    selectMock.blocks = [contentBlock, trailingEmptyWithTextNode]
    handlersRefMock.current = {
      getCurrentBlocks: () => [contentBlock],
    }

    const {container, root} = renderProbe()
    try {
      expect(container.firstElementChild?.getAttribute('data-count')).toBe('0')
    } finally {
      cleanup(root, container)
    }
  })

  it('counts drafted schemas as changes when nothing else changed', () => {
    const STRUCT = {type: 'hm://hyper.media/struct', properties: {}}
    selectMock.draftId = 'draft-1'
    selectMock.bindingSchemaDrafts = {childAttributesSchema: STRUCT}
    const first = renderProbe()
    expect(first.container.firstElementChild?.getAttribute('data-count')).toBe('1')
    cleanup(first.root, first.container)

    selectMock.schemaDraft = STRUCT
    selectMock.bindingSchemaDrafts = {attributesSchema: STRUCT, childAttributesSchema: STRUCT}
    const second = renderProbe()
    expect(second.container.firstElementChild?.getAttribute('data-count')).toBe('3')
    cleanup(second.root, second.container)
  })
})
