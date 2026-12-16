import {EditorState, Transaction} from '@tiptap/pm/state'
import {CellSelection, isInTable, selectionCell, TableMap} from '@tiptap/pm/tables'
import {sinkListItem} from '../../blocknote/core/api/blockManipulation/commands/nestBlock'
import {isInGridContainer} from '../../blocknote/core/extensions/Blocks/nodes/BlockChildren'

/**
 * Nests the table block under its previous sibling when Tab should indent the table rather than move between cells:
 * when table cells are selected, or when a collapsed cursor sits at the very start of the table's first cell (the same
 * way Tab at the start of a code block nests the code block instead of indenting its text).
 *
 * The table becomes an unmarked (Group) child, so a table indented under a list item is not numbered or bulleted.
 * Returns false, leaving Tab to move between cells, when the cursor is elsewhere or the table cannot be nested.
 */
export function nestTableOnTab(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const {selection} = state
  if (!(selection instanceof CellSelection) && !isCursorAtTableStart(state)) return false
  if (isInGridContainer(state, selection.from)) return false

  return sinkListItem(
    state.schema.nodes['blockNode']!,
    state.schema.nodes['blockChildren']!,
    'Group',
  )({state, dispatch})
}

function isCursorAtTableStart(state: EditorState): boolean {
  const {selection} = state
  if (!selection.empty || !isInTable(state)) return false

  const $cell = selectionCell(state)
  const isFirstCell = TableMap.get($cell.node(-1)).map[0] === $cell.pos - $cell.start(-1)
  // Cell start + 1 is the start of the cell's first paragraph.
  return isFirstCell && selection.from === $cell.pos + 2
}
