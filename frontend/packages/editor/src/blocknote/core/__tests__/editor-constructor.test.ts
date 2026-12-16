import {TextSelection} from 'prosemirror-state'
import {describe, expect, it} from 'vitest'
import {BlockNoteEditor} from '../BlockNoteEditor'

/**
 * Phase 1 regression tests — BlockNoteEditor constructor.
 *
 * Validates:
 *  1. renderType defaults to 'document'
 *  2. renderType can be set to 'embed' or 'comment'
 *  3. editable defaults to true
 *  4. editable: false produces a non-editable editor
 *  5. enableInputRules/enablePasteRules are disabled when editable: false
 */
describe('BlockNoteEditor constructor (Phase 1)', () => {
  it('defaults renderType to "document"', () => {
    const editor = new BlockNoteEditor({})
    expect(editor.renderType).toBe('document')
    editor._tiptapEditor.destroy()
  })

  it('accepts renderType "embed"', () => {
    const editor = new BlockNoteEditor({renderType: 'embed'})
    expect(editor.renderType).toBe('embed')
    editor._tiptapEditor.destroy()
  })

  it('accepts renderType "comment"', () => {
    const editor = new BlockNoteEditor({renderType: 'comment'})
    expect(editor.renderType).toBe('comment')
    editor._tiptapEditor.destroy()
  })

  it('defaults to editable: true', () => {
    const editor = new BlockNoteEditor({})
    expect(editor.isEditable).toBe(true)
    editor._tiptapEditor.destroy()
  })

  it('respects editable: false', () => {
    const editor = new BlockNoteEditor({editable: false})
    expect(editor.isEditable).toBe(false)
    editor._tiptapEditor.destroy()
  })

  it('registers block hover actions outside embed render type', () => {
    const editor = new BlockNoteEditor({})
    expect(editor.blockHoverActions).not.toBeNull()
    editor._tiptapEditor.destroy()
  })

  it('allows toggling isEditable at runtime', () => {
    const editor = new BlockNoteEditor({editable: true})
    expect(editor.isEditable).toBe(true)

    editor.isEditable = false
    expect(editor.isEditable).toBe(false)

    editor.isEditable = true
    expect(editor.isEditable).toBe(true)

    editor._tiptapEditor.destroy()
  })

  it('disables input rules when editable: false', () => {
    const editor = new BlockNoteEditor({editable: false})
    // TipTap stores enableInputRules on the options object
    expect(editor._tiptapEditor.options.enableInputRules).toBe(false)
    editor._tiptapEditor.destroy()
  })

  it('disables paste rules when editable: false', () => {
    const editor = new BlockNoteEditor({editable: false})
    expect(editor._tiptapEditor.options.enablePasteRules).toBe(false)
    editor._tiptapEditor.destroy()
  })

  it('enables input rules when editable: true', () => {
    const editor = new BlockNoteEditor({editable: true})
    expect(editor._tiptapEditor.options.enableInputRules).toBe(true)
    editor._tiptapEditor.destroy()
  })

  it('enables paste rules when editable: true', () => {
    const editor = new BlockNoteEditor({editable: true})
    expect(editor._tiptapEditor.options.enablePasteRules).toBe(true)
    editor._tiptapEditor.destroy()
  })

  it('registers input rules when created with editable:false + willBeEditable:true, so toggling isEditable true at runtime activates the `# ` shortcut', () => {
    // Regression: document-editor.tsx creates the editor with
    // `editable: false, willBeEditable: canEdit`, but canEdit often arrives
    // asynchronously (capability.changed). BlockNoteEditor only registers
    // enableInputRules/enablePasteRules when `editable || willBeEditable`,
    // and later toggling `editor.isEditable = true` does NOT re-register
    // them. The markdown shortcut then silently no-ops until the editor is
    // recreated (e.g. after publishing). The fix is to pass
    // `willBeEditable: true` so rules are always registered (inert while
    // read-only).
    const editor = new BlockNoteEditor({
      editable: false,
      willBeEditable: true,
      initialContent: [{id: 'b1', type: 'paragraph'}],
    })

    // Rules must be registered at construction time even though the editor
    // starts read-only.
    expect(editor._tiptapEditor.options.enableInputRules).toBe(true)

    // Simulate the async capability arrival: flip editability on at runtime.
    editor.isEditable = true
    expect(editor.isEditable).toBe(true)

    // Place the cursor at the start of the empty paragraph using the same
    // depth-aware walk the heading-input-rule tests use.
    const view = editor._tiptapEditor.view
    let target: number | null = null
    view.state.doc.descendants((node, pos) => {
      if (target !== null) return false
      if (node.type.name === 'blockNode' && node.attrs.id === 'b1') {
        target = pos + 1 /* enter blockNode */ + 1 /* enter blockContent */
        return false
      }
      return true
    })
    if (target === null) throw new Error('Block "b1" not found')
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, target)))

    // Drive `# ` through the same handleTextInput path the browser uses.
    const typeChar = (text: string) => {
      const v = editor._tiptapEditor.view
      const {from, to} = v.state.selection
      const handled = v.someProp('handleTextInput', (fn) => fn(v, from, to, text))
      if (!handled) {
        v.dispatch(v.state.tr.insertText(text, from, to))
      }
    }
    typeChar('#')
    typeChar(' ')

    const block = editor.topLevelBlocks.find((b) => b.id === 'b1')
    expect(block?.type).toBe('heading')

    editor._tiptapEditor.destroy()
  })
})
