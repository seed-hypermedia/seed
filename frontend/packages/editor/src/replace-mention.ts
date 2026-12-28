import {createChainableState} from '@tiptap/core'
import {closeHistory} from '@tiptap/pm/history'
import type {EditorState} from '@tiptap/pm/state'
import type {PartialBlock} from './blocknote/core'
import {splitBlockCommand} from './blocknote/core/api/blockManipulation/commands/splitBlock'
import {blockToNode} from './blocknote/core/api/nodeConversions/nodeConversions'
import {getBlockInfoFromPos} from './blocknote/core/extensions/Blocks/helpers/getBlockInfoFromPos'
import type {HMBlockSchema} from './schema'

/** Replace only the selected mention. Searching by URL can match a different occurrence. */
export function replaceMention(state: EditorState, from: number, replacement?: PartialBlock<HMBlockSchema>) {
  const mention = state.doc.nodeAt(from)
  if (mention?.type.name !== 'inline-embed') throw new Error('Expected a selected mention')
  const to = from + mention.nodeSize
  const tr = closeHistory(state.tr).setMeta('preventAutolink', true)
  if (!replacement) return tr.delete(from, to)
  const node = blockToNode<HMBlockSchema>(replacement, state.schema)
  const content = node.firstChild!
  if (replacement.type === 'paragraph') return tr.replaceWith(from, to, content.content)

  const {block, blockContent} = getBlockInfoFromPos(state, from)
  const before = from > blockContent.beforePos + 1
  const after = to < blockContent.afterPos - 1
  if (!before && !after) return tr.replaceWith(blockContent.beforePos, blockContent.afterPos, content)
  tr.delete(from, to)
  if (!before || !after) return tr.insert(before ? tr.mapping.map(block.afterPos) : block.beforePos, node)
  // Reuse the slash menu's split in the same transaction so Undo restores both text runs.
  splitBlockCommand(
    from,
    true,
    true,
    node,
  )({state: createChainableState({state, transaction: tr}), dispatch: undefined})
  return tr
}
