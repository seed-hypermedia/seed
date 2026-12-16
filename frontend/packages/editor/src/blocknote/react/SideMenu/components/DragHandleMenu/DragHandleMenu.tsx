import {Block, BlockNoteEditor, BlockSchema} from '../../../../core'
export type DragHandleMenuProps<BSchema extends BlockSchema> = {
  editor: BlockNoteEditor<BSchema>
  block: Block<BSchema>
}
