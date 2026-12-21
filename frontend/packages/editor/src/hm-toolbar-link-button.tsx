import {Button} from '@shm/ui/button'
import {Tooltip} from '@shm/ui/tooltip'
import {cn} from '@shm/ui/utils'
import {Link2} from 'lucide-react'
import {useState} from 'react'
import {BlockNoteEditor, BlockSchema, useEditorContentChange, useEditorSelectionChange} from './blocknote'
import {linkAtSelection} from './blocknote/core/extensions/HyperlinkToolbar/inlineLink'

export const HMLinkToolbarButton = <BSchema extends BlockSchema>(props: {
  editor: BlockNoteEditor<BSchema>
  testId: string
}) => {
  const {editor} = props
  const isLinked = () => !!linkAtSelection(editor._tiptapEditor.state)
  const [active, setActive] = useState(isLinked)
  const refresh = () => setActive(isLinked())
  useEditorSelectionChange(editor, refresh)
  useEditorContentChange(editor, refresh)
  const label = active ? 'Link options' : 'Insert link'

  return (
    <Tooltip content={label}>
      <Button
        type="button"
        data-testid={props.testId}
        aria-label={label}
        aria-pressed={active}
        size="icon"
        variant="ghost"
        className={cn(
          'format-toolbar-item rounded-md border border-black/10 hover:bg-black/10 dark:border-white/10 dark:hover:bg-white/10',
          active && 'bg-foreground text-background hover:bg-foreground/90 hover:text-background',
        )}
        onClick={() => editor.hyperlinkToolbar?.openInlineLink()}
      >
        <Link2 className="size-4" />
      </Button>
    </Tooltip>
  )
}
