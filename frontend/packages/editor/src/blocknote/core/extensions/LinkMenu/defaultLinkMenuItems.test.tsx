// @vitest-environment jsdom
import {TextSelection} from 'prosemirror-state'
import {afterEach, describe, expect, it} from 'vitest'
import {unpackHmId, writeableStateStream} from '@shm/shared'
// BlockNoteEditor must load before the HM schema, which depends on it through a cycle.
import {BlockNoteEditor} from '../../BlockNoteEditor'
import {hmBlockSchema} from '../../../../schema'
import {getLinkMenuItems} from './defaultLinkMenuItems'
import type {HMBlockSchema} from '../../../../schema'

const editors: BlockNoteEditor<any>[] = []
afterEach(() => {
  for (const editor of editors) editor._tiptapEditor.destroy()
  editors.length = 0
})

const UID = 'zChild'
const PATH = 'restaurant-ontology'

function createEditorWithEmptyParagraph() {
  const editor = new BlockNoteEditor({
    initialContent: [{id: 'p1', type: 'paragraph'}],
    blockSchema: hmBlockSchema,
  })
  editors.push(editor)
  // Place a collapsed selection inside the empty paragraph's blockContent,
  // matching the cursor state the link menu acts on after a paste.
  const view = editor._tiptapEditor.view
  let target: number | null = null
  view.state.doc.descendants((node, pos) => {
    if (target !== null) return false
    if (node.type.name === 'blockNode' && node.attrs.id === 'p1') {
      target = pos + 1 /* enter blockNode */ + 1 /* enter blockContent */
      return false
    }
    return true
  })
  if (target === null) throw new Error('Block "p1" not found')
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, target)))
  return editor
}

function findItem(items: ReturnType<typeof getLinkMenuItems>, key: string) {
  const item = items.find((i) => i.key === key)
  if (!item) throw new Error(`link menu item "${key}" not found`)
  return item
}

function embedBlockProps(editor: BlockNoteEditor<HMBlockSchema>) {
  const block = editor.topLevelBlocks.find((b) => b.type === 'embed')
  if (!block) throw new Error('no embed block was inserted')
  return block.props as {url: string; view: string}
}

const gwUrl = writeableStateStream('https://example.com')

describe('getLinkMenuItems — Card/Embed url versioning', () => {
  it('Card from an unversioned link follows latest (hm://uid/path?v=latest&l)', () => {
    const editor = createEditorWithEmptyParagraph()
    const sourceUrl = `hm://${UID}/${PATH}`
    const items = getLinkMenuItems({
      isLoading: false,
      hmId: unpackHmId(sourceUrl)!,
      type: 'Document',
      sourceUrl,
      gwUrl,
      latestVersion: 'bafyLatest',
    })
    findItem(items, 'card').execute(editor, sourceUrl)

    const props = embedBlockProps(editor)
    expect(props.view).toBe('Card')
    expect(props.url).toBe(`hm://${UID}/${PATH}?v=bafyLatest&l`)
  })

  it('Card from a link with an explicit ?v= stays pinned (no &l)', () => {
    const editor = createEditorWithEmptyParagraph()
    const sourceUrl = `hm://${UID}/${PATH}?v=bafyPinned`
    const items = getLinkMenuItems({
      isLoading: false,
      hmId: unpackHmId(sourceUrl)!,
      type: 'Document',
      sourceUrl,
      gwUrl,
      latestVersion: 'bafyLatest',
    })
    findItem(items, 'card').execute(editor, sourceUrl)

    const props = embedBlockProps(editor)
    expect(props.view).toBe('Card')
    expect(props.url).toBe(`hm://${UID}/${PATH}?v=bafyPinned`)
  })

  it('Embed (Content) from an unversioned link stays pinned to latest version (unchanged)', () => {
    const editor = createEditorWithEmptyParagraph()
    const sourceUrl = `hm://${UID}/${PATH}`
    const items = getLinkMenuItems({
      isLoading: false,
      hmId: unpackHmId(sourceUrl)!,
      type: 'Document',
      sourceUrl,
      gwUrl,
      latestVersion: 'bafyLatest',
    })
    findItem(items, 'embed').execute(editor, sourceUrl)

    const props = embedBlockProps(editor)
    expect(props.view).toBe('Content')
    expect(props.url).toBe(`hm://${UID}/${PATH}?v=bafyLatest`)
  })
})
