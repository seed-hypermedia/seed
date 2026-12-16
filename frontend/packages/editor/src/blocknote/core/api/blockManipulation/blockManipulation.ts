import {Editor} from '@tiptap/core'
import {BlockIdentifier} from '../../extensions/Blocks/api/blockTypes'

export function removeBlocks(blocksToRemove: BlockIdentifier[], editor: Editor) {
  const idsOfBlocksToRemove = new Set<string>(
    blocksToRemove.map((block) => (typeof block === 'string' ? block : block.id)),
  )

  let removedSize = 0

  editor.state.doc.descendants((node, pos) => {
    // Skips traversing nodes after all target blocks have been removed.
    if (idsOfBlocksToRemove.size === 0) {
      return false
    }

    // Keeps traversing nodes if block with target ID has not been found.
    if (node.type.name !== 'blockNode' || !idsOfBlocksToRemove.has(node.attrs.id)) {
      return true
    }

    idsOfBlocksToRemove.delete(node.attrs.id)
    const oldDocSize = editor.state.doc.nodeSize

    editor.commands.BNDeleteBlock(pos - removedSize + 1)

    const newDocSize = editor.state.doc.nodeSize
    removedSize += oldDocSize - newDocSize

    return false
  })

  if (idsOfBlocksToRemove.size > 0) {
    // @ts-ignore
    const notFoundIds = [...idsOfBlocksToRemove].join('\n')

    throw Error('Blocks with the following IDs could not be found in the editor: ' + notFoundIds)
  }
}
