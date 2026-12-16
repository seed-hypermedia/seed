import type {HMBlockNode, HMBlockSlot} from '@seed-hypermedia/client/hm-types'

/** Display pre-fix empty list paragraphs as invisible Slots, without rewriting signed blocks. */
export function renderListContainers(nodes: HMBlockNode[]): HMBlockNode[] {
  let changed = false
  const result = nodes.map((node): HMBlockNode => {
    const children = node.children?.length ? renderListContainers(node.children) : node.children
    const block = node.block
    if (
      block.type === 'Paragraph' &&
      block.text === '' &&
      !block.annotations?.length &&
      !block.link &&
      children?.length &&
      Object.keys(block.attributes).length === 1 &&
      ['Unordered', 'Ordered', 'Blockquote'].includes(String(block.attributes.childrenType))
    ) {
      changed = true
      const slot: HMBlockSlot = {
        type: 'Slot',
        id: block.id,
        revision: block.revision,
        attributes: {childrenType: block.attributes.childrenType},
      }
      return {...node, block: slot, children}
    }
    if (children === node.children) return node
    changed = true
    return {...node, children}
  })
  return changed ? result : nodes
}
