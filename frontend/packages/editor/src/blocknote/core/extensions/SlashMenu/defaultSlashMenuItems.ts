import {splitBlockCommand} from '../../api/blockManipulation/commands/splitBlock'
import {blockToNode} from '../../api/nodeConversions/nodeConversions'
import {BlockNoteEditor} from '../../BlockNoteEditor'
import {BlockSchema, PartialBlock} from '../Blocks/api/blockTypes'

export function insertOrUpdateBlock<BSchema extends BlockSchema>(
  editor: BlockNoteEditor<BSchema>,
  block: PartialBlock<BSchema>,
  isNode?: boolean,
  keepSelection?: boolean,
) {
  const currentBlock = editor.getTextCursorPosition().block

  if (
    (currentBlock.content.length === 1 &&
      // @ts-ignore
      currentBlock.content[0].type === 'text' &&
      // @ts-ignore
      currentBlock.content[0].text === '/') ||
    currentBlock.content.length === 0
  ) {
    if (keepSelection === undefined) {
      editor.updateBlock(currentBlock, block)
    } else {
      editor.updateBlock(currentBlock, block, keepSelection)
    }
    if (isNode) {
      const cursorPosition = editor.getTextCursorPosition()
      editor.focus()
      if (cursorPosition.nextBlock) editor.setTextCursorPosition(cursorPosition.nextBlock, 'start')
      else {
        // editor.insertBlocks(
        //   [{type: 'paragraph', content: ''}],
        //   currentBlock,
        //   'after',
        // )
        editor.setTextCursorPosition(editor.getTextCursorPosition().block, 'start')
      }
    }
  } else {
    // editor.insertBlocks([block], currentBlock, 'after')
    // editor.setTextCursorPosition(editor.getTextCursorPosition().nextBlock!)
    const {state, view} = editor._tiptapEditor
    editor._tiptapEditor.commands.command(
      splitBlockCommand(state.selection.from, true, true, blockToNode(block, state.schema)),
    )
  }
}
