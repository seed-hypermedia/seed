import {getMarkRange, posToDOMRect, Range} from '@tiptap/core'
import {closeHistory} from '@tiptap/pm/history'
import {Decoration, DecorationSet, EditorView} from '@tiptap/pm/view'
import {Mark, Node as PMNode} from 'prosemirror-model'
import {Plugin, PluginKey, TextSelection, Transaction} from 'prosemirror-state'
import {domTextSelection} from '../../api/util/domTextSelection'
import type {BlockNoteEditor} from '../../BlockNoteEditor'
import {BaseUiElementState} from '../../shared/BaseUiElementTypes'
import {EventEmitter} from '../../shared/EventEmitter'
import {BlockSchema} from '../Blocks/api/blockTypes'
import {getGroupInfoFromPos} from '../Blocks/helpers/getGroupInfoFromPos'
import {InlineLink, inlineLinkForSelection, replaceLinkRange, saveInlineLink} from './inlineLink'

export type HyperlinkNodeType = 'link' | 'inline-embed' | 'embed' | 'card' | 'embed-link' | 'button' | null

export type HyperlinkToolbarState = BaseUiElementState & {
  inline?: InlineLink
  // The link node's URL
  url: string
  // The text of the link or button. Not relevant with mention and embed
  text: string
  // Type of the link node
  type: HyperlinkNodeType
  id: string

  props?: {
    alignment?: 'flex-start' | 'center' | 'flex-end'
    view?: string
    [key: string]: any // extensible
  }
}

class HyperlinkToolbarView<BSchema extends BlockSchema> {
  private hyperlinkToolbarState?: HyperlinkToolbarState
  private linkEditTime?: number
  public updateHyperlinkToolbar: () => void

  selectedNode: Mark | PMNode | undefined
  selectedNodeRange: Range | undefined

  constructor(
    private readonly editor: BlockNoteEditor<BSchema>,
    private readonly pmView: EditorView,
    updateHyperlinkToolbar: (hyperlinkToolbarState: HyperlinkToolbarState) => void,
  ) {
    this.updateHyperlinkToolbar = () => {
      if (!this.hyperlinkToolbarState) return
      updateHyperlinkToolbar(this.hyperlinkToolbarState)
    }

    document.addEventListener('click', this.clickHandler, true)
    document.addEventListener('pointerdown', this.dismissOutside, true)
  }

  dismissOutside = (event: PointerEvent) => {
    if (!this.hyperlinkToolbarState?.inline || !event.target || isEventInsideToolbar(event.target as Node)) return
    this.editor.hyperlinkToolbar?.closeInlineLink()
  }

  clickHandler = (event: MouseEvent) => {
    const target = event.target as Node | null
    if (!target) return
    if (isEventInsideToolbar(target)) {
      return
    }

    const editorWrapper = this.pmView.dom.parentElement!
    const clickedOutsideEditor = !(editorWrapper === target || editorWrapper?.contains(target))

    if (
      // Toolbar is open.
      this.selectedNode &&
      // The clicked element is not the editor.
      clickedOutsideEditor
    ) {
      if (this.hyperlinkToolbarState?.show) {
        this.hyperlinkToolbarState = {
          ...this.hyperlinkToolbarState,
          show: false,
        }
        this.updateHyperlinkToolbar()
      }
    }
  }

  updateHyperlink(url: string, text: string, hideMenu: boolean) {
    let tr = this.pmView.state.tr
    const markOrNode = this.selectedNode
    const range = this.selectedNodeRange
    if (!this.hyperlinkToolbarState?.show || !range || !markOrNode) return
    if (markOrNode instanceof Mark && !this.isCurrentLink(markOrNode, range)) return this.resetHyperlink()

    const pos = range.from
    if (this.hyperlinkToolbarState.type === 'inline-embed') {
      tr = tr.setNodeMarkup(pos, null, {
        link: url,
      })
    } else if (this.hyperlinkToolbarState.type === 'button') {
      const alignment = this.hyperlinkToolbarState.props
        ? this.hyperlinkToolbarState.props.alignment
        : markOrNode?.attrs.alignment
      tr = tr.setNodeMarkup(pos, null, {
        url: url,
        name: text,
        alignment: alignment,
      })
    } else if (
      this.hyperlinkToolbarState.type === 'embed' ||
      this.hyperlinkToolbarState.type === 'card' ||
      this.hyperlinkToolbarState.type === 'embed-link'
    ) {
      tr = tr.setNodeMarkup(pos, null, {
        url: url,
        view:
          this.hyperlinkToolbarState.type === 'card'
            ? 'Card'
            : this.hyperlinkToolbarState.type === 'embed-link'
              ? 'Link'
              : 'Content',
      })
    } else if (markOrNode instanceof Mark) {
      const {schema} = this.pmView.state
      const newText = text || ' '
      const newLength = range.from + newText.length
      const link = schema.mark('link', {...markOrNode.attrs, href: url})
      tr.setMeta('preventAutolink', true)
      replaceLinkRange(tr, range, link, newText)
      if (tr.docChanged) {
        if (this.linkEditTime === undefined) {
          this.linkEditTime = tr.time
          closeHistory(tr)
        }
        tr.setTime(this.linkEditTime)
      }
      this.selectedNode = link
      this.selectedNodeRange = {from: range.from, to: newLength}
    }

    if (tr.docChanged) this.pmView.dispatch(tr)

    if (hideMenu) this.resetHyperlink()
  }

  highlightHyperlink() {}

  resetHyperlink() {
    this.linkEditTime = undefined
    if (!this.hyperlinkToolbarState) return
    this.hyperlinkToolbarState = {
      ...this.hyperlinkToolbarState,
      show: false,
      url: '',
      text: '',
      type: null,
      id: '',
    }
    this.updateHyperlinkToolbar()
  }

  // The same paragraph can contain repeated URLs or nearby mentions. Never
  // recover a lost selection by applying an edit to another mark in the block.
  private isCurrentLink(mark: Mark, range: Range) {
    const {doc} = this.pmView.state
    if (range.from >= range.to || range.to > doc.content.size) return false
    const found = getMarkRange(doc.resolve(range.from + 1), mark.type, mark.attrs)
    return found && found.from === range.from && found.to === range.to
  }

  updateFormRect() {
    const markOrNode = this.selectedNode
    const range = this.selectedNodeRange
    if (markOrNode && range && this.hyperlinkToolbarState) {
      const nodeRect = posToDOMRect(this.pmView, range.from, range.to)
      const dom = this.pmView.domAtPos(range.from).node as HTMLElement
      const buttonElement = dom.querySelector('button') as HTMLElement | null

      const buttonRect = buttonElement?.getBoundingClientRect?.() ?? nodeRect

      this.hyperlinkToolbarState = {
        ...this.hyperlinkToolbarState,
        referencePos: buttonRect,
        props: {
          alignment: markOrNode.attrs.alignment,
        },
      }

      this.updateHyperlinkToolbar()
    }
  }

  private updateFromSelection(): HyperlinkToolbarState | null {
    this.selectedNode = undefined
    this.selectedNodeRange = undefined
    let nextState: HyperlinkToolbarState | null = null

    const {from, to, $from} = this.pmView.state.selection
    const marksAtPos = $from.marks()
    const textNode = $from.nodeAfter

    // Marks at this boundary can belong to the preceding text, even when the mention itself is selected.
    if (textNode?.type.name === 'inline-embed' && to === from + textNode.nodeSize) {
      this.selectedNode = textNode
      this.selectedNodeRange = {from, to}
    } else if (marksAtPos.length > 0) {
      // Desktop text links are owned by the range-based session below.
      if (this.editor.hyperlinkToolbar?.inlineEnabled) return null
      for (const mark of marksAtPos) {
        if (mark.type.name === this.pmView.state.schema.mark('link').type.name) {
          this.selectedNode = mark
          this.selectedNodeRange = getMarkRange(this.pmView.state.selection.$from, mark.type, mark.attrs) || undefined

          break
        }
      }
    } else if (textNode?.type.name === 'button' || textNode?.type.name === 'embed') {
      this.selectedNode = textNode
      this.selectedNodeRange = {from, to}
    }

    if (this.selectedNode && this.selectedNodeRange) {
      const {container} = getGroupInfoFromPos(this.selectedNodeRange.from, this.pmView.state)
      const nodeRect = posToDOMRect(this.pmView, this.selectedNodeRange.from, this.selectedNodeRange.to)
      if (this.selectedNode instanceof Mark) {
        nextState = {
          show: this.pmView.state.selection.empty,
          referencePos: nodeRect,
          url: this.selectedNode!.attrs.href,
          text: this.pmView.state.doc.textBetween(this.selectedNodeRange.from, this.selectedNodeRange.to),
          type: 'link',
          id: container ? container.attrs.id : '',
        }
      } else if (this.selectedNode instanceof PMNode) {
        if (this.selectedNode.type.name === 'inline-embed')
          nextState = {
            show: true,
            referencePos: nodeRect,
            url: this.selectedNode!.attrs.link,
            text: ' ',
            type: 'inline-embed',
            id: container ? container.attrs.id : '',
            // Identical mentions in one paragraph still need distinct menu anchors and actions.
            props: {mentionFrom: from},
          }
        else if (this.selectedNode.type.name === 'button') {
          const dom = this.pmView.domAtPos(this.selectedNodeRange.from).node as HTMLElement
          const buttonElement = dom.querySelector('button') as HTMLElement | null

          const buttonRect = buttonElement?.getBoundingClientRect?.() ?? nodeRect

          const alignAttr = this.selectedNode!.attrs.alignment
          const alignment = typeof alignAttr === 'string' && alignAttr.length > 0 ? alignAttr : 'flex-start'

          nextState = {
            show: true,
            referencePos: buttonRect,
            url: this.selectedNode!.attrs.url,
            text: this.selectedNode!.attrs.name,
            type: 'button',
            id: container ? container.attrs.id : '',
            props: {
              // @ts-ignore
              alignment: alignment,
            },
          }
        } else if (this.selectedNode.type.name === 'embed') {
          if (!this.selectedNode.attrs.url.length) return null
          const dom = this.pmView.domAtPos(this.selectedNodeRange.from).node as HTMLElement
          const embedElement = dom.querySelector('[data-content-type="embed"]')
          const embedRect = embedElement?.getBoundingClientRect?.() ?? nodeRect
          const embedTopRightRect = new DOMRect(embedRect.right - 162, embedRect.top + 12, 1, 1)
          nextState = {
            show: true,
            referencePos: embedTopRightRect,
            url: this.selectedNode!.attrs.url,
            text: '',
            type:
              this.selectedNode.attrs.view === 'Card'
                ? 'card'
                : this.selectedNode.attrs.view === 'Link'
                  ? 'embed-link'
                  : 'embed',
            id: container ? container.attrs.id : '',
          }
        }
      }

      return nextState
    }

    return nextState
  }

  update() {
    const inline = hyperlinkToolbarPluginKey.getState(this.pmView.state)
    if (inline && this.pmView.editable) {
      if (this.hyperlinkToolbarState?.inline === inline) return
      this.selectedNode = undefined
      this.selectedNodeRange = undefined
      this.hyperlinkToolbarState = {
        show: true,
        type: 'link',
        id: getGroupInfoFromPos(inline.from, this.pmView.state).container?.attrs.id ?? '',
        referencePos: posToDOMRect(this.pmView, inline.from, inline.to),
        url: inline.url,
        text: inline.text,
        inline,
      }
      this.updateHyperlinkToolbar()
      return
    }
    if (this.hyperlinkToolbarState?.inline) {
      this.hyperlinkToolbarState = {...this.hyperlinkToolbarState, inline: undefined, type: null, show: false}
      this.updateHyperlinkToolbar()
    }

    // The cursor can land outside the mark after a replacement. Keep
    // tracking the exact range we just wrote, even with repeated URLs.
    const range = this.selectedNodeRange
    const mark = this.selectedNode
    if (this.hyperlinkToolbarState?.show && isToolbarFormFocused()) {
      if (mark instanceof Mark && range) {
        if (!this.isCurrentLink(mark, range)) return this.resetHyperlink()
        this.hyperlinkToolbarState = {
          ...this.hyperlinkToolbarState,
          url: mark.attrs.href,
          text: this.pmView.state.doc.textBetween(range.from, range.to),
          referencePos: posToDOMRect(this.pmView, range.from, range.to),
        }
        this.updateHyperlinkToolbar()
      }
      return
    }

    this.linkEditTime = undefined
    const selectionState = this.updateFromSelection()
    if (selectionState) {
      this.hyperlinkToolbarState = selectionState
      this.updateHyperlinkToolbar()
      return
    }

    // Hides menu when selection moves away from a hypermedia element.
    if (this.hyperlinkToolbarState?.show && !this.selectedNode) {
      if (mark instanceof Mark && !mark.attrs.href && range && this.isCurrentLink(mark, range)) {
        this.pmView.dispatch(
          this.pmView.state.tr.removeMark(range.from, range.to, mark.type).setMeta('preventAutolink', true),
        )
      }
      this.hyperlinkToolbarState = {...this.hyperlinkToolbarState, show: false}
      this.updateHyperlinkToolbar()
    }
  }

  destroy() {
    document.removeEventListener('click', this.clickHandler, true)
    document.removeEventListener('pointerdown', this.dismissOutside, true)
  }
}

export const hyperlinkToolbarPluginKey = new PluginKey<InlineLink | null>('HyperlinkToolbarPlugin')

export class HyperlinkToolbarProsemirrorPlugin<BSchema extends BlockSchema> extends EventEmitter<any> {
  private view: HyperlinkToolbarView<BSchema> | undefined
  public readonly plugin: Plugin

  // The desktop Seed positioner opts in. Other BlockNote renderers and mobile keep their existing controls.
  public inlineEnabled = false

  constructor(private readonly editor: BlockNoteEditor<BSchema>) {
    super()
    this.plugin = new Plugin({
      key: hyperlinkToolbarPluginKey,
      state: {
        init: () => null,
        apply: (tr, current: InlineLink | null, oldState, state) => {
          if (!this.inlineEnabled) return null
          const requested = tr.getMeta(hyperlinkToolbarPluginKey)
          if (requested !== undefined) return requested
          if (!tr.docChanged && state.selection.eq(oldState.selection)) return current
          // BlockNote can append a trailing paragraph and assign its id after
          // an edit. Keep the form open only if its exact range is intact.
          if (current?.mode === 'edit' && tr.getMeta('appendedTransaction') && state.selection.eq(oldState.selection)) {
            const {from, to} = current
            if (
              tr.mapping.map(from) === from &&
              tr.mapping.map(to, -1) === to &&
              oldState.doc.slice(from, to).eq(state.doc.slice(from, to))
            )
              return current
          }
          // Never reuse an old range after the document or selection changes.
          if (!state.selection.empty || !editor.isEditable) return null
          return inlineLinkForSelection(state)
        },
      },
      props: {
        decorations(state) {
          const link = hyperlinkToolbarPluginKey.getState(state)
          return link
            ? DecorationSet.create(state.doc, [Decoration.inline(link.from, link.to, {class: 'rounded-sm bg-link/10'})])
            : null
        },
        handleKeyDown: (view, event) => {
          if (!this.inlineEnabled || !view.editable) return false
          if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
            return this.openInlineLink(true)
          }
          if (event.key === 'Escape' && hyperlinkToolbarPluginKey.getState(view.state)) {
            this.closeInlineLink()
            return true
          }
          return false
        },
        handleClick: (view, pos, event) => {
          if (!this.inlineEnabled || !view.editable || event.shiftKey || event.metaKey || event.ctrlKey) return false
          const element = (event.target as Element).closest('[data-hm-link]')
          if (!element || element.closest('[contenteditable]') !== view.dom) return false
          // The DOM selection can reach ProseMirror after the next keydown. Resolve the
          // clicked mark now, even when the pointer lands after its last character.
          const {state} = view
          const start = view.posAtDOM(element, 0)
          const link = inlineLinkForSelection(state, false, TextSelection.create(state.doc, start))
          if (!link || pos < link.from || pos > link.to) return false
          view.dispatch(
            state.tr.setSelection(TextSelection.create(state.doc, pos)).setMeta(hyperlinkToolbarPluginKey, link),
          )
          return true
        },
      },
      view: (editorView) => {
        this.view = new HyperlinkToolbarView(editor, editorView, (state) => {
          this.emit('update', state)
        })
        return this.view
      },
    })
  }

  public openInlineLink(edit = false) {
    if (!this.inlineEnabled || !this.editor.isEditable) return false
    const {view} = this.editor._tiptapEditor
    const {state} = view
    const tr = state.tr
    // Shift+Arrow followed immediately by Mod+K can race the native selectionchange event.
    if (view.hasFocus() && state.selection instanceof TextSelection) {
      const selection = domTextSelection(view)
      if (selection && !selection.eq(state.selection)) tr.setSelection(selection)
    }
    const current = !tr.selectionSet && hyperlinkToolbarPluginKey.getState(state)
    const link = current && edit ? {...current, mode: 'edit'} : inlineLinkForSelection(state, edit, tr.selection)
    if (!link) return false
    view.dispatch(tr.setMeta(hyperlinkToolbarPluginKey, link))
    this.editor.formattingToolbar?.hide()
    return true
  }

  public editInlineLink(url: string, text: string) {
    const {view} = this.editor._tiptapEditor
    const link = hyperlinkToolbarPluginKey.getState(view.state)
    if (!view.editable || link?.mode !== 'edit' || !link.url || !url || !text.trim()) return
    const tr = saveInlineLink(view.state, link, url, text)
    if (!tr.docChanged) return
    if (link.editTime === undefined) closeHistory(tr)
    const editTime = link.editTime ?? tr.time
    const next: InlineLink = {...link, to: tr.mapping.map(link.to), text, url, editTime}
    view.dispatch(tr.setTime(editTime).setMeta(hyperlinkToolbarPluginKey, next))
  }

  public closeInlineLink(tr?: Transaction) {
    const {view} = this.editor._tiptapEditor
    const link = hyperlinkToolbarPluginKey.getState(view.state)
    if (!link) return
    const transaction = tr ?? view.state.tr
    if (link.editTime !== undefined) closeHistory(transaction)
    view.dispatch(transaction.setMeta(hyperlinkToolbarPluginKey, null))
  }

  public onUpdate(callback: (state: HyperlinkToolbarState) => void) {
    return this.on('update', callback)
  }

  /**
   * Edit the currently selected hyperlink.
   */
  public updateHyperlink = (url: string, text: string, hideMenu: boolean) => {
    this.view!.updateHyperlink(url, text, hideMenu)
  }

  /**
   * Delete the currently selected hyperlink.
   */
  public deleteHyperlink = () => {
    // this.view!.deleteHyperlink()
  }

  public updatePosition = () => {
    this.view!.updateFormRect()
  }

  public highlightHyperlink() {}

  public resetHyperlink = () => {
    this.view!.resetHyperlink()
  }
}

// CSS class used on the root of every hypermedia link toolbar popover
// (see HypermediaLinkPreview in `hm-link-preview.tsx`). Keep these two class
// names in sync: the plugin uses them to detect "a click/focus is inside the
// toolbar — don't close it".
const TOOLBAR_ROOT_CLASS = 'link-preview-toolbar'

function isEventInsideToolbar(target: Node): boolean {
  return !!(target as HTMLElement).closest?.(`.${TOOLBAR_ROOT_CLASS}`)
}

function isToolbarFormFocused(): boolean {
  if (typeof document === 'undefined') return false
  const active = document.activeElement
  if (!active) return false
  return !!active.closest?.(`.${TOOLBAR_ROOT_CLASS}`)
}
