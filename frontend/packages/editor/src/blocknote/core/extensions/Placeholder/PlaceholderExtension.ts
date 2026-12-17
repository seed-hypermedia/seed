import {Editor, Extension} from '@tiptap/core'
import {Node as ProsemirrorNode} from 'prosemirror-model'
import {Plugin, PluginKey} from 'prosemirror-state'
import {Decoration, DecorationSet} from 'prosemirror-view'
import {slashMenuPluginKey} from '../SlashMenu/SlashMenuPlugin'

const PLUGIN_KEY = new PluginKey(`blocknote-placeholder`)

/**
 * This is a modified version of the tiptap
 * placeholder plugin, that also sets hasAnchorClass
 *
 * It does not set a data-placeholder (text is currently done in css)
 *
 */
export interface PlaceholderOptions {
  emptyEditorClass: string
  emptyNodeClass: string
  firstEmptyBlockClass: string
  isFilterClass: string
  hasAnchorClass: string
  emptyGridCellClass: string
  currentEmptyBlockClass: string
  placeholder:
    | ((PlaceholderProps: {editor: Editor; node: ProsemirrorNode; pos: number; hasAnchor: boolean}) => string)
    | string
  showOnlyWhenEditable: boolean
  showOnlyCurrent: boolean
  includeChildren: boolean
}

export const Placeholder = Extension.create<PlaceholderOptions>({
  name: 'placeholder',

  addOptions() {
    return {
      emptyEditorClass: 'is-editor-empty',
      emptyNodeClass: 'is-empty',
      firstEmptyBlockClass: 'is-first-empty-block',
      isFilterClass: 'is-filter',
      hasAnchorClass: 'has-anchor',
      emptyGridCellClass: 'is-empty-grid-cell',
      currentEmptyBlockClass: 'is-current-empty-block',
      placeholder: 'Write something …',
      showOnlyWhenEditable: true,
      showOnlyCurrent: true,
      includeChildren: false,
    }
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: PLUGIN_KEY,
        props: {
          decorations: (state) => {
            const {doc, selection} = state
            // Get state of slash menu
            const menuState = slashMenuPluginKey.getState(state)
            const active = this.editor.isEditable || !this.options.showOnlyWhenEditable
            const {anchor} = selection
            const decorations: Decoration[] = []
            const firstDocChild = doc.firstChild
            let firstTopLevelBlockNodePos: number | null = null

            if (!active) {
              return
            }

            if (firstDocChild) {
              doc.descendants((node, pos, parent) => {
                if (firstTopLevelBlockNodePos !== null) {
                  return false
                }

                if (node.type.name === 'blockNode' && parent === firstDocChild) {
                  firstTopLevelBlockNodePos = pos
                  return false
                }

                return true
              })
            }

            const firstTopLevelBlockContentPos =
              firstTopLevelBlockNodePos === null ? null : firstTopLevelBlockNodePos + 1

            doc.descendants((node, pos) => {
              const hasAnchor = anchor >= pos && anchor <= pos + node.nodeSize
              const isEmpty = !node.isLeaf && !node.childCount
              const isFirstTopLevelBlockContent = pos === firstTopLevelBlockContentPos
              const showsFilterPlaceholder =
                hasAnchor && isEmpty && menuState?.triggerCharacter === '' && menuState?.active
              const showsFirstBlockPlaceholder = isEmpty && isFirstTopLevelBlockContent
              const showsGridCellPlaceholder = isEmpty && node.type.name === 'paragraph' && isGridCellContent(doc, pos)
              // The tip next to the inline + button: the cursor's own empty
              // paragraph, when it isn't already covered by another placeholder
              // (first block, slash filter, grid cell) and isn't inside a table
              // cell (mirrors InlineAddBlockButton's table exclusion).
              const showsCurrentBlockPlaceholder =
                hasAnchor &&
                isEmpty &&
                node.type.name === 'paragraph' &&
                !showsFilterPlaceholder &&
                !isGridCellContent(doc, pos) &&
                !isInTableCell(doc, pos) &&
                !isFirstTopLevelBlockContent

              if (
                showsFirstBlockPlaceholder ||
                showsFilterPlaceholder ||
                showsGridCellPlaceholder ||
                showsCurrentBlockPlaceholder
              ) {
                const classes: string[] = []

                if (showsGridCellPlaceholder) {
                  classes.push(this.options.emptyGridCellClass)
                }

                if (showsFirstBlockPlaceholder) {
                  classes.push(this.options.emptyNodeClass, this.options.firstEmptyBlockClass)

                  // TODO: Doesn't work?
                  if (this.editor.isEmpty) {
                    classes.push(this.options.emptyEditorClass)
                  }
                }

                if (showsCurrentBlockPlaceholder) {
                  classes.push(this.options.currentEmptyBlockClass)
                }

                if (hasAnchor) {
                  classes.push(this.options.hasAnchorClass)
                }

                // If slash menu is of drag type and active, show the filter placeholder
                if (showsFilterPlaceholder) {
                  classes.push(this.options.isFilterClass)
                }
                // using widget, didn't work (caret position bug)
                // const decoration = Decoration.widget(
                //   pos + 1,
                //   () => {
                //     const el = document.createElement("span");
                //     el.innerText = "hello";
                //     return el;
                //   },
                //   { side: 0 }

                // Code that sets variables / classes
                // const ph =
                //   typeof this.options.placeholder === "function"
                //     ? this.options.placeholder({
                //         editor: this.editor,
                //         node,
                //         pos,
                //         hasAnchor,
                //       })
                //     : this.options.placeholder;
                // const decoration = Decoration.node(pos, pos + node.nodeSize, {
                //   class: classes.join(" "),
                //   style: `--placeholder:'${ph.replaceAll("'", "\\'")}';`,
                //   "data-placeholder": ph,
                // });

                // Latest version, only set isEmpty and hasAnchor, rest is done via CSS

                const decoration = Decoration.node(pos, pos + node.nodeSize, {
                  class: classes.join(' '),
                })
                decorations.push(decoration)
              }

              return this.options.includeChildren
            })

            return DecorationSet.create(doc, decorations)
          },
        },
      }),
    ]
  },
})

/** Whether the block content node at `pos` belongs to a direct child of a Grid group. */
function isGridCellContent(doc: ProsemirrorNode, pos: number) {
  const $pos = doc.resolve(pos)
  if ($pos.depth < 1 || $pos.parent.type.name !== 'blockNode') return false
  const group = $pos.node($pos.depth - 1)
  return group.type.name === 'blockChildren' && group.attrs.listType === 'Grid'
}

/** Whether the block content node at `pos` is inside a table cell or header. */
function isInTableCell(doc: ProsemirrorNode, pos: number) {
  const $pos = doc.resolve(pos)
  for (let d = $pos.depth; d > 0; d--) {
    const ancestor = $pos.node(d)
    if (ancestor.type.name === 'tableCell' || ancestor.type.name === 'tableHeader') {
      return true
    }
  }
  return false
}
