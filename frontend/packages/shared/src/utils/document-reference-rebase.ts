import {documentQueryCoversChild, isCollectionContent} from '@seed-hypermedia/client/document-placement'
import {unpackHmId, type HMBlockNode} from '@seed-hypermedia/client/hm-types'
import {applyDocumentCardCleanupToBlockNodes, hmLinkTargetsDocument} from './document-card-cleanup'
import {applyRebasePlan, classifyRebase, createBlocksMap, isBlocksEqual} from './document-changes'

type RebaseJob = {
  operation?: string
  sourceDocumentId?: string
  targetDocumentId?: string
  parentDocumentId?: string
  deletedDocumentId?: string
  targetBlockId?: string
  childDraftId?: string
  cardBlockId?: string
  /** True when the parent draft's removedChildDraftIds contains job.childDraftId. */
  cardRemoved?: boolean
}

/**
 * Reconciles maintenance changes. `add` jobs merge onto the draft's own
 * structure and keep the draft's version on conflicts (reported via
 * `conflictedBlockIds`); other operations preserve local deletions and refuse
 * unrelated conflicts.
 */
export function rebaseDocumentReferenceDraft(
  job: RebaseJob,
  base: HMBlockNode[],
  mine: HMBlockNode[],
  published: HMBlockNode[],
): {content: HMBlockNode[]; mineTouchedIds: string[]; conflictedBlockIds: string[]} {
  const operation = job.operation || 'remove'
  const sourceDocumentId = job.sourceDocumentId || job.deletedDocumentId
  const targetDocumentId = job.targetDocumentId || sourceDocumentId
  const mineTouchedIdsFor = (result: HMBlockNode[]) => {
    const resultMap = createBlocksMap(result, '')
    const publishedMap = createBlocksMap(published, '')
    return Array.from(new Set([...Object.keys(resultMap), ...Object.keys(publishedMap)])).filter((id) => {
      const local = resultMap[id]
      const remote = publishedMap[id]
      return (
        !local ||
        !remote ||
        !isBlocksEqual(local.block, remote.block) ||
        local.parent !== remote.parent ||
        local.left !== remote.left
      )
    })
  }
  if (operation === 'add') {
    const {content, conflictedBlockIds} = mergeAddJobDraft(job, targetDocumentId, base, mine, published)
    return {content, mineTouchedIds: mineTouchedIdsFor(content), conflictedBlockIds}
  }
  const transform = (content: HMBlockNode[]) => {
    if (operation === 'delete-child' || operation === 'add-cards') return content
    return applyDocumentCardCleanupToBlockNodes(content, {
      operation,
      sourceDocumentId,
      targetDocumentId,
      targetBlockId: job.targetBlockId,
    } as Parameters<typeof applyDocumentCardCleanupToBlockNodes>[1]).content
  }
  const nextMine = transform(mine)
  const transformedBase = transform(base)
  // Maintenance-only fast path: when the published tree equals the transformed
  // baseline, keep the draft's own structure instead of rebasing.
  const sameBlockTrees = (a: HMBlockNode[], b: HMBlockNode[]) => {
    const mapA = createBlocksMap(a, '')
    const mapB = createBlocksMap(b, '')
    const idsA = Object.keys(mapA)
    if (idsA.length !== Object.keys(mapB).length) return false
    return idsA.every((id) => {
      const x = mapA[id]!
      const y = mapB[id]
      return !!y && x.parent === y.parent && x.left === y.left && isBlocksEqual(x.block, y.block)
    })
  }
  if (sameBlockTrees(published, transformedBase)) {
    return {content: nextMine, mineTouchedIds: mineTouchedIdsFor(nextMine), conflictedBlockIds: []}
  }
  const baseMap = createBlocksMap(base, '')
  const mineMap = createBlocksMap(nextMine, '')
  const correctedBaseMap = createBlocksMap(transformedBase, '')
  const publishedMap = createBlocksMap(published, '')
  const touched = new Set<string>()
  for (const id of Array.from(new Set([...Object.keys(baseMap), ...Object.keys(mineMap)]))) {
    const before = baseMap[id]
    const after = mineMap[id]
    if (
      !before ||
      !after ||
      !isBlocksEqual(before.block, after.block) ||
      before.parent !== after.parent ||
      before.left !== after.left
    ) {
      touched.add(id)
    }
  }
  const classification = classifyRebase(base, nextMine, published, touched, new Set())
  const picks: Record<string, 'mine' | 'theirs'> = {}
  for (const id of classification.conflictedBlockIds) {
    const expected = correctedBaseMap[id]
    const actual = publishedMap[id]
    // A local deletion must remain deleted, including when maintenance renamed its card.
    // Other conflicts are safe only when the remote block changed exclusively by this job.
    if (!mineMap[id] && !expected && !actual) {
      picks[id] = 'mine'
    } else if (mineMap[id] && actual && isBlocksEqual(mineMap[id]!.block, actual.block)) {
      picks[id] = 'mine'
    } else if (
      (!mineMap[id] && expected && actual && isBlocksEqual(expected.block, actual.block)) ||
      (expected &&
        actual &&
        isBlocksEqual(expected.block, actual.block) &&
        expected.parent === actual.parent &&
        expected.left === actual.left)
    ) {
      picks[id] = 'mine'
    } else {
      throw new Error('Parent draft has conflicting remote edits. Review and rebase the draft before retrying.')
    }
  }
  const content = applyRebasePlan(nextMine, published, classification.plan, picks)
  return {content, mineTouchedIds: mineTouchedIdsFor(content), conflictedBlockIds: []}
}

/** A child placeholder alone must not prevent a pending sole self-query from becoming a Collection. */
function redundantCollectionPlaceholder(
  job: RebaseJob,
  targetDocumentId: string | undefined,
  mine: HMBlockNode[],
): string | undefined {
  if (!job.childDraftId) return
  const parent = unpackHmId(job.parentDocumentId)
  const child = unpackHmId(targetDocumentId)
  if (!parent || !child) return

  // The editor keeps empty paragraphs after clearing prose and at the end.
  // Ignore them for detection only; don't remove them from the rebased draft.
  const content = mine.filter(
    ({block, children}) =>
      block.type !== 'Paragraph' || !!block.text || !!block.annotations?.length || !!children?.length,
  )
  if (content.length !== 2) return
  const placeholder = content.find(
    ({block, children}) =>
      block.type === 'Embed' &&
      block.attributes?.view === 'Card' &&
      block.attributes?.draftId === job.childDraftId &&
      !children?.length,
  )
  if (!placeholder) return
  const query = content.filter((node) => node !== placeholder)
  const queryBlock = query[0]?.block
  if (queryBlock?.type !== 'Query' || query[0]?.children?.length) return
  if (queryBlock.attributes?.query?.filters?.length || queryBlock.attributes?.query?.limit) return
  if (!isCollectionContent(query, parent) || !documentQueryCoversChild({content: query}, parent, child)) return
  return placeholder.block.id
}

/**
 * Three-way merge for child-publish (`add`) jobs on top of the draft's own
 * structure: `mine` is the scaffold, `theirs` (the freshly published parent)
 * contributes only changes the draft did not touch. Card blocks never conflict;
 * the draft's version and position of them always win.
 */
function mergeAddJobDraft(
  job: RebaseJob,
  targetDocumentId: string | undefined,
  base: HMBlockNode[],
  mine: HMBlockNode[],
  published: HMBlockNode[],
): {content: HMBlockNode[]; conflictedBlockIds: string[]} {
  // Conversion (only when targetDocumentId is set): every draft card for this
  // child — and the tracked cardBlockId embed — becomes a published card in
  // place, keeping its id, position, and children.
  const cardIds = new Set<string>()
  if (job.cardBlockId) cardIds.add(job.cardBlockId)
  const convert = (nodes: HMBlockNode[]): HMBlockNode[] =>
    nodes.map((node) => {
      let block = node.block
      const attributes = (block as {attributes?: Record<string, unknown>}).attributes
      if (
        targetDocumentId &&
        block.type === 'Embed' &&
        (block.id === job.cardBlockId || attributes?.draftId === job.childDraftId)
      ) {
        const nextAttributes = {...attributes}
        delete nextAttributes.draftId
        block = {...block, attributes: nextAttributes, link: targetDocumentId, revision: undefined}
        cardIds.add(block.id)
      }
      return {...node, block, children: convert(node.children || [])}
    })
  const redundantPlaceholder = redundantCollectionPlaceholder(job, targetDocumentId, mine)
  const nextMine = convert(redundantPlaceholder ? mine.filter((node) => node.block.id !== redundantPlaceholder) : mine)
  const transformedBase = convert(base)
  const theirs = published

  // Per-tree structure: id -> {parent, siblings} where siblings is the ordered
  // id list of the node's containing children array ('' parent = root).
  type TreeInfo = {
    parent: Map<string, string>
    siblings: Map<string, string[]>
    blocks: Map<string, HMBlockNode['block']>
    roots: string[]
  }
  const analyze = (nodes: HMBlockNode[]): TreeInfo => {
    const info: TreeInfo = {parent: new Map(), siblings: new Map(), blocks: new Map(), roots: []}
    const walk = (ns: HMBlockNode[], parentId: string) => {
      info.siblings.set(
        parentId,
        ns.map((n) => n.block.id),
      )
      if (!parentId) info.roots = ns.map((n) => n.block.id)
      for (const n of ns) {
        info.parent.set(n.block.id, parentId)
        info.blocks.set(n.block.id, n.block)
        if (n.children?.length) walk(n.children, n.block.id)
      }
    }
    walk(nodes, '')
    return info
  }
  const baseInfo = analyze(transformedBase)
  const mineInfo = analyze(nextMine)
  const theirsInfo = analyze(theirs)
  const baseIds = new Set(baseInfo.blocks.keys())
  const mineIds = new Set(mineInfo.blocks.keys())
  const theirsIds = new Set(theirsInfo.blocks.keys())

  // Position comparison counts only siblings that exist in both base and the
  // compared tree, so inserts and deletes around a block do not count as moves.
  const commonLeft = (siblings: string[], id: string, otherIds: Set<string>) => {
    const index = siblings.indexOf(id)
    for (let i = index - 1; i >= 0; i--) {
      if (otherIds.has(siblings[i]!)) return siblings[i]!
    }
    return ''
  }
  const positionChanged = (id: string, side: 'mine' | 'theirs') => {
    const sideInfo = side === 'mine' ? mineInfo : theirsInfo
    const sideIds = side === 'mine' ? mineIds : theirsIds
    const sideParent = sideInfo.parent.get(id) ?? ''
    const baseParent = baseInfo.parent.get(id) ?? ''
    if (sideParent !== baseParent) return true
    const sideSiblings = sideInfo.siblings.get(sideParent) ?? []
    const baseSiblings = baseInfo.siblings.get(baseParent) ?? []
    const sideLeft = commonLeft(sideSiblings, id, baseIds)
    const baseLeft = commonLeft(baseSiblings, id, sideIds)
    return sideLeft !== baseLeft
  }

  const inBase = (id: string) => baseInfo.blocks.has(id)
  const inMine = (id: string) => mineInfo.blocks.has(id)
  const inTheirs = (id: string) => theirsInfo.blocks.has(id)
  const contentChanged = (id: string, side: 'mine' | 'theirs') => {
    const sideBlock = (side === 'mine' ? mineInfo : theirsInfo).blocks.get(id)
    const baseBlock = baseInfo.blocks.get(id)
    return !!sideBlock && !!baseBlock && !isBlocksEqual(baseBlock, sideBlock)
  }

  const conflicts: string[] = []
  const conflict = (id: string) => {
    if (!cardIds.has(id) && !conflicts.includes(id)) conflicts.push(id)
  }

  // Mutable result scaffold: copies of the draft's own structure.
  const resultRoots = nextMine
  const nodeById = new Map<string, HMBlockNode>()
  const parentOf = new Map<string, string>()
  const childrenArrays = new Map<string, HMBlockNode[]>()
  const register = (nodes: HMBlockNode[], parentId: string) => {
    childrenArrays.set(parentId, nodes)
    for (const n of nodes) {
      nodeById.set(n.block.id, n)
      parentOf.set(n.block.id, parentId)
      n.children = n.children ?? []
      register(n.children, n.block.id)
    }
  }
  register(resultRoots, '')

  const mineChangedIds = new Set<string>()
  const allIds = new Set<string>()
  baseIds.forEach((id) => allIds.add(id))
  mineIds.forEach((id) => allIds.add(id))
  theirsIds.forEach((id) => allIds.add(id))
  allIds.forEach((id) => {
    if (inBase(id) && inMine(id)) {
      if (contentChanged(id, 'mine') || positionChanged(id, 'mine')) mineChangedIds.add(id)
    }
  })

  // Deleted by theirs: remove unless mine changed its content or position.
  // Remaining children are spliced into the removed node's place.
  const removeFromResult = (id: string) => {
    const parentId = parentOf.get(id) ?? ''
    const siblings = childrenArrays.get(parentId)
    const node = nodeById.get(id)
    if (!siblings || !node) return
    const index = siblings.findIndex((n) => n.block.id === id)
    if (index < 0) return
    const lifted = node.children ?? []
    siblings.splice(index, 1, ...lifted)
    for (const child of lifted) parentOf.set(child.block.id, parentId)
    nodeById.delete(id)
  }
  baseInfo.blocks.forEach((_, id) => {
    if (!inMine(id) || inTheirs(id)) return
    if (cardIds.has(id)) return // card copies always keep mine's position
    if (mineChangedIds.has(id)) {
      conflict(id)
      return
    }
    removeFromResult(id)
  })

  // Deleted by mine: stays deleted; a remote content edit is a conflict.
  baseInfo.blocks.forEach((_, id) => {
    if (inMine(id) || !inTheirs(id)) return
    if (contentChanged(id, 'theirs')) conflict(id)
  })

  // Content merge for surviving blocks.
  mineInfo.blocks.forEach((_, id) => {
    const node = nodeById.get(id)
    if (!node) return
    if (cardIds.has(id)) return // card copies keep mine's version
    const mineChanged = contentChanged(id, 'mine')
    const theirsChanged = contentChanged(id, 'theirs')
    if (theirsChanged && !mineChanged && inTheirs(id)) {
      node.block = {...theirsInfo.blocks.get(id)!}
    } else if (mineChanged && theirsChanged && !isBlocksEqual(node.block, theirsInfo.blocks.get(id)!)) {
      conflict(id)
    }
  })

  // Whether the converted draft already carries a card for this child.
  const referencesTarget = (nodes: HMBlockNode[]): boolean =>
    nodes.some((node) => {
      const link = 'link' in node.block ? (node.block as {link?: unknown}).link : undefined
      return (
        (typeof link === 'string' && !!targetDocumentId && hmLinkTargetsDocument(link, targetDocumentId)) ||
        referencesTarget(node.children || [])
      )
    })
  const draftLinksTarget = !!targetDocumentId && referencesTarget(nextMine)

  // Placement: under theirs' parent (root when root; inserts whose parent is
  // missing append at the end of the root), right after the nearest preceding
  // theirs-sibling present among that parent's children in the result.
  const place = (node: HMBlockNode, id: string, isInsert: boolean) => {
    const theirsParent = theirsInfo.parent.get(id) ?? ''
    let siblings: HMBlockNode[] | undefined
    if (!theirsParent) {
      siblings = resultRoots
    } else {
      const parentNode = nodeById.get(theirsParent)
      if (parentNode) {
        parentNode.children = parentNode.children ?? []
        siblings = parentNode.children
      }
    }
    if (!siblings) {
      if (isInsert) {
        resultRoots.push(node)
        parentOf.set(id, '')
      }
      return // moves with a missing parent keep their current position
    }
    const theirsSiblings = theirsInfo.siblings.get(theirsParent) ?? []
    const index = theirsSiblings.indexOf(id)
    let anchor = ''
    for (let i = index - 1; i >= 0; i--) {
      if (siblings.some((n) => n.block.id === theirsSiblings[i])) {
        anchor = theirsSiblings[i]!
        break
      }
    }
    const at = anchor ? siblings.findIndex((n) => n.block.id === anchor) + 1 : 0
    siblings.splice(at, 0, node)
    parentOf.set(id, theirsParent)
  }

  const detach = (id: string): HMBlockNode | undefined => {
    const parentId = parentOf.get(id) ?? ''
    const siblings = childrenArrays.get(parentId)
    if (!siblings) return undefined
    const index = siblings.findIndex((n) => n.block.id === id)
    if (index < 0) return undefined
    return siblings.splice(index, 1)[0]
  }

  const deepClone = (node: HMBlockNode, skipIds: Set<string>): HMBlockNode | undefined => {
    if (skipIds.has(node.block.id)) return undefined
    return {
      ...node,
      block: {...node.block},
      children: (node.children || [])
        .map((child) => deepClone(child, skipIds))
        .filter((child): child is HMBlockNode => !!child),
    }
  }

  // Position merge + theirs-only inserts, in theirs' preorder so parents and
  // left siblings are placed before the blocks that anchor to them.
  const walkTheirs = (nodes: HMBlockNode[]) => {
    for (const n of nodes) {
      const id = n.block.id
      if (!inBase(id)) {
        // Inserted by theirs.
        const isV2Card = id === job.cardBlockId
        const skipCard =
          (isV2Card && (job.cardRemoved || draftLinksTarget)) ||
          (!!redundantPlaceholder && (isV2Card || id === redundantPlaceholder) && !n.children?.length)
        if (!skipCard && !nodeById.has(id)) {
          const clone = deepClone(n, new Set(nodeById.keys()))
          if (clone) {
            place(clone, id, true)
            // Register the inserted subtree so later inserts and moves can
            // anchor inside it.
            const registerSubtree = (node: HMBlockNode) => {
              nodeById.set(node.block.id, node)
              node.children = node.children ?? []
              childrenArrays.set(node.block.id, node.children)
              for (const child of node.children) {
                parentOf.set(child.block.id, node.block.id)
                registerSubtree(child)
              }
            }
            registerSubtree(clone)
          }
        }
      } else {
        // In base and theirs. Moves apply only when theirs alone moved it.
        const mineMoved = inMine(id) && positionChanged(id, 'mine')
        const theirsMoved = positionChanged(id, 'theirs')
        if (cardIds.has(id)) {
          // card copies keep mine's position — never moved, never a conflict
        } else if (theirsMoved && !mineMoved && nodeById.has(id)) {
          const parentId = theirsInfo.parent.get(id) ?? ''
          const parentExists = !parentId || nodeById.has(parentId)
          if (parentExists) {
            const node = detach(id)
            if (node) place(node, id, false)
          }
        } else if (theirsMoved && mineMoved) {
          const mineLeft = commonLeft(mineInfo.siblings.get(mineInfo.parent.get(id) ?? '') ?? [], id, theirsIds)
          const theirsLeft = commonLeft(theirsInfo.siblings.get(theirsInfo.parent.get(id) ?? '') ?? [], id, mineIds)
          if ((mineInfo.parent.get(id) ?? '') !== (theirsInfo.parent.get(id) ?? '') || mineLeft !== theirsLeft) {
            conflict(id)
          }
        }
      }
      if (n.children?.length) walkTheirs(n.children)
    }
  }
  walkTheirs(theirs)

  return {content: resultRoots, conflictedBlockIds: conflicts}
}
