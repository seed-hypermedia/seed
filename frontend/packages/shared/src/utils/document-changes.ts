import {Empty} from '@bufbuild/protobuf'
import type {EditorBlock} from '@seed-hypermedia/client/editor-types'
import {editorBlockToHMBlock} from '@seed-hypermedia/client/editorblock-to-hmblock'
import type {
  HMBlock,
  HMBlockNode,
  HMMetadata,
  HMPrepareDocumentChangeInput,
  HMQuery,
} from '@seed-hypermedia/client/hm-types'
import isEqual from 'lodash/isEqual'
import {nanoid} from 'nanoid'
import {DocumentChange_SetAttribute} from '../client'
import {Block, DocumentChange} from '../client/.generated/documents/v3alpha/documents_pb'

type PlainDocumentChange = HMPrepareDocumentChangeInput['changes'][number]

/** Convert protobuf blocks (including Struct attributes) to plain API change payloads. */
export function documentChangesToPlain(changes: (DocumentChange | PlainDocumentChange)[]): PlainDocumentChange[] {
  return changes.map(({op}) => {
    if (op.case === 'replaceBlock') {
      return {
        op: {
          case: 'replaceBlock',
          value: op.value instanceof Block ? op.value.toJson({emitDefaultValues: true}) : op.value,
        },
      } as PlainDocumentChange
    }
    return {op}
  })
}

export type BlocksMap = Record<string, BlocksMapItem>

export type BlocksMapItem = {
  parent: string
  left: string
  block: HMBlock
}

export function getDocAttributeChanges(metadata: HMMetadata, baseMetadata?: HMMetadata) {
  return getAttributeChangesForObject(
    metadata as Record<string, unknown>,
    baseMetadata as Record<string, unknown> | undefined,
  )
}

/** Recursively null every leaf of an object. */
function deepNullObject(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    out[k] = isPlainObject(v) ? deepNullObject(v) : null
  }
  return out
}

/**
 * Rewrite object-removal tombstones into per-leaf nulls before publishing.
 *
 * Removing an object stages `{key: null}`. Publishing that as a single
 * parent-null attribute op is unreliable: the server only clears one child of
 * a multi-child object, so the rest (and thus the object) survive. Where the
 * published document holds `key` as an object, replace the null with a
 * deeply-nulled copy so publish emits an explicit `nullValue` op per leaf.
 *
 * Only null-valued keys whose published value is an object are touched; every
 * other key (including keys absent from a partial draft) passes through
 * unchanged, so un-edited metadata is never affected.
 */
export function expandObjectRemovals(
  metadata: HMMetadata,
  publishedMetadata: HMMetadata | undefined | null,
): HMMetadata {
  if (!publishedMetadata) return metadata
  const meta = metadata as Record<string, unknown>
  const published = publishedMetadata as Record<string, unknown>
  const out: Record<string, unknown> = {...meta}
  for (const [key, value] of Object.entries(meta)) {
    const pub = published[key]
    if (value === null && isPlainObject(pub)) {
      out[key] = deepNullObject(pub)
    } else if (isPlainObject(value) && isPlainObject(pub)) {
      out[key] = expandObjectRemovals(value as HMMetadata, pub as HMMetadata)
    }
  }
  return out as HMMetadata
}

function getAttributeChangesForObject(
  metadata: Record<string, unknown>,
  baseMetadata: Record<string, unknown> | undefined,
) {
  const changes: DocumentChange[] = []
  const keys = new Set([...Object.keys(baseMetadata ?? {}), ...Object.keys(metadata ?? {})])
  // Legacy home addresses are read-only. Don't copy or delete one when publishing a draft.
  keys.delete('siteUrl')
  for (const key of Array.from(keys)) {
    pushAttributeChanges(changes, [key], metadata?.[key], baseMetadata?.[key])
  }
  return changes
}

function pushAttributeChanges(changes: DocumentChange[], key: string[], value: unknown, baseValue: unknown) {
  if (isPlainObject(value) || isPlainObject(baseValue)) {
    const valueObj = isPlainObject(value) ? value : undefined
    const baseObj = isPlainObject(baseValue) ? baseValue : undefined
    const keys = new Set([...Object.keys(baseObj ?? {}), ...Object.keys(valueObj ?? {})])
    // An object with no leaves can't be represented in the attribute model
    // (there's no "set empty object" op). Emit a removal so an emptied object
    // is cleared on publish instead of silently persisting the old value.
    if (keys.size === 0) {
      changes.push(docAttributeChangeNull(key))
      return
    }
    for (const childKey of Array.from(keys)) {
      pushAttributeChanges(changes, [...key, childKey], valueObj?.[childKey], baseObj?.[childKey])
    }
    return
  }

  if (baseValue !== undefined && value === undefined) {
    changes.push(docAttributeChangeNull(key))
    return
  }
  if (baseValue !== undefined && value === baseValue) return

  if (typeof value === 'string') {
    changes.push(docAttributeChangeString(key, value))
  } else if (typeof value === 'boolean') {
    changes.push(docAttributeChangeBool(key, value))
  } else if (typeof value === 'number' && Number.isInteger(value)) {
    changes.push(docAttributeChangeInt(key, value))
  } else if (typeof value === 'bigint') {
    changes.push(docAttributeChangeInt(key, value))
  } else if (value === null) {
    changes.push(docAttributeChangeNull(key))
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

type PrimitiveValue = string | number | boolean | null | undefined

export function extractMetaEntries(jsonObject: Record<string, unknown>): [string[], PrimitiveValue][] {
  return Object.entries(jsonObject).flatMap(([key, value]) => {
    if (typeof value === 'object' && value !== null) {
      return extractMetaEntries(value as Record<string, unknown>).map(
        ([k, v]) => [[key, ...k], v] as [string[], PrimitiveValue],
      )
    }
    return [[[key], value as PrimitiveValue]] as [string[], PrimitiveValue][]
  })
}

function docAttributeChangeString(key: string[], value: string) {
  return new DocumentChange({
    op: {
      case: 'setAttribute',
      value: new DocumentChange_SetAttribute({
        blockId: '',
        key,
        value: {
          case: 'stringValue',
          value,
        },
      }),
    },
  })
}
function docAttributeChangeInt(key: string[], value: number | bigint) {
  return new DocumentChange({
    op: {
      case: 'setAttribute',
      value: new DocumentChange_SetAttribute({
        blockId: '',
        key,
        value: {
          case: 'intValue',
          value: BigInt(value),
        },
      }),
    },
  })
}

function docAttributeChangeNull(key: string[]) {
  return new DocumentChange({
    op: {
      case: 'setAttribute',
      value: new DocumentChange_SetAttribute({
        blockId: '',
        key,
        value: {
          case: 'nullValue',
          value: new Empty(),
        },
      }),
    },
  })
}
function docAttributeChangeBool(key: string[], value: boolean) {
  return new DocumentChange({
    op: {
      case: 'setAttribute',
      value: new DocumentChange_SetAttribute({
        blockId: '',
        key,
        value: {
          case: 'boolValue',
          value,
        },
      }),
    },
  })
}

export function createBlocksMap(blockNodes: Array<HMBlockNode> = [], parentId: string) {
  let result: BlocksMap = {}
  blockNodes.forEach((bn, idx) => {
    if (bn.block?.id) {
      let prevBlockNode = idx > 0 ? blockNodes[idx - 1] : undefined

      if (bn.block) {
        result[bn.block.id] = {
          parent: parentId,
          left: prevBlockNode && prevBlockNode.block ? prevBlockNode.block.id : '',
          block: bn.block,
        }
      }

      if (bn.children?.length) {
        // recursively call the block children and append to the result
        result = {...result, ...createBlocksMap(bn.children, bn.block.id)}
      }
    }
  })

  return result
}

/** An embed is an unpublished draft card only while it has a draftId and no URL. */
function isEditorDraftCard(block: EditorBlock): boolean {
  const props = block.props as {draftId?: string; url?: string}
  return block.type === 'embed' && !!props.draftId && !props.url
}

/**
 * Remove draft card embeds (unlinked embeds whose `props.draftId` is set)
 * together with their whole subtree. An embed that still carries a stale
 * `draftId` next to a real URL is a published card: it is kept, with the
 * `draftId` stripped. Used at publish time so unpublished child cards and
 * everything nested under them stay out of the published changes.
 */
export function removeDraftCardsFromEditorBlocks(blocks: Array<EditorBlock>): Array<EditorBlock> {
  return blocks
    .filter((block) => !isEditorDraftCard(block))
    .map((block) => {
      const cleaned =
        block.type === 'embed' && !!(block.props as {draftId?: string}).draftId
          ? ({...block, props: {...block.props, draftId: undefined}} as EditorBlock)
          : block
      return cleaned.children?.length
        ? ({...cleaned, children: removeDraftCardsFromEditorBlocks(cleaned.children)} as EditorBlock)
        : cleaned
    })
}

/** An embed is an unpublished draft card only while it has a draftId and no link. */
function isDraftCardNode(node: HMBlockNode): boolean {
  const attrs = (node.block as {attributes?: Record<string, unknown>}).attributes
  const link = 'link' in node.block ? (node.block as {link?: unknown}).link : undefined
  return node.block.type === 'Embed' && !!attrs?.draftId && !link
}

/** True when any embed in the tree still references an unpublished child draft. */
export function hasDraftCards(nodes: HMBlockNode[]): boolean {
  for (const node of nodes) {
    if (isDraftCardNode(node)) return true
    if (node.children?.length && hasDraftCards(node.children)) return true
  }
  return false
}

/**
 * Overrides that keep a local draft alive after publishing while it still
 * embeds unpublished child draft cards. Returns `null` when the content has no
 * draft cards — the draft should be deleted as usual. Otherwise returns the
 * fields to spread over the stored draft: `deps`/`baseBlocks` from the version
 * just published, `mineTouchedIds` covering the card subtrees, and cleared
 * child-removal, schema, navigation and publish-path overlays (those were just
 * published, so keeping them would show phantom changes and could republish
 * them). The caller spreads the result over the stored draft so unrelated
 * stored fields (maintenance revision, location, signing account) survive.
 */
export function getDraftOverridesAfterPublish(
  contentNodes: HMBlockNode[],
  published: {version: string; content?: HMBlockNode[]},
): {
  deps: string[]
  baseBlocks: HMBlockNode[] | undefined
  mineTouchedIds: string[]
  removedChildDocumentIds: string[]
  removedChildDraftIds: string[]
  schemaDraft: undefined
  bindingSchemaDrafts: undefined
  navigation: undefined
  publishPath: undefined
} | null {
  const mineTouchedIds: string[] = []
  const collectCardSubtreeIds = (nodes: HMBlockNode[], insideCard: boolean) => {
    for (const node of nodes) {
      const inCard = insideCard || isDraftCardNode(node)
      if (inCard) mineTouchedIds.push(node.block.id)
      if (node.children?.length) collectCardSubtreeIds(node.children, inCard)
    }
  }
  collectCardSubtreeIds(contentNodes, false)
  if (!mineTouchedIds.length) return null
  return {
    deps: published.version ? published.version.split('.') : [],
    baseBlocks: published.content,
    mineTouchedIds,
    removedChildDocumentIds: [],
    removedChildDraftIds: [],
    schemaDraft: undefined,
    bindingSchemaDrafts: undefined,
    navigation: undefined,
    publishPath: undefined,
  }
}

export function compareBlocksWithMap(blocksMap: BlocksMap, blocks: Array<EditorBlock>, parentId: string) {
  const repaired = deduplicateBlockIds(blocks, new Set(Object.keys(blocksMap)))
  return compareUniqueBlocksWithMap(blocksMap, repaired, parentId)
}

function compareUniqueBlocksWithMap(blocksMap: BlocksMap, blocks: Array<EditorBlock>, parentId: string) {
  let changes: Array<DocumentChange> = []
  let touchedBlocks: Array<string> = []

  // iterate over editor blocks
  blocks?.forEach((block, idx) => {
    // add blockid to the touchedBlocks list to capture deletes later
    touchedBlocks.push(block.id)

    // compare replace
    let prevBlockState = blocksMap[block.id]

    // const childGroup = getBlockGroup(editor, block.id) // TODO: do this with no editor
    let currentBlockState = editorBlockToHMBlock(block)

    if (!prevBlockState) {
      const serverBlock = editorBlockToHMBlock(block)

      // add moveBlock change by default to all blocks
      changes.push(
        new DocumentChange({
          op: {
            case: 'moveBlock',
            value: {
              blockId: block.id,
              leftSibling: idx > 0 ? blocks[idx - 1]?.id ?? '' : '',
              parent: parentId,
            },
          },
        }),
        new DocumentChange({
          op: {
            case: 'replaceBlock',
            value: Block.fromJson(serverBlock),
          },
        }),
      )
    } else {
      let left = idx > 0 ? blocks[idx - 1]?.id ?? '' : ''
      if (prevBlockState.left !== left || prevBlockState.parent !== parentId) {
        changes.push(
          new DocumentChange({
            op: {
              case: 'moveBlock',
              value: {
                blockId: block.id,
                leftSibling: left,
                parent: parentId,
              },
            },
          }),
        )
      }

      if (!isBlocksEqual(prevBlockState.block, currentBlockState)) {
        // this means is a new block and we need to also add a replaceBlock change
        changes.push(
          new DocumentChange({
            op: {
              case: 'replaceBlock',
              value: Block.fromJson(currentBlockState),
            },
          }),
        )
      }
    }

    if (block.children.length) {
      let nestedResults = compareUniqueBlocksWithMap(blocksMap, block.children, block.id)
      changes = [...changes, ...nestedResults.changes]
      touchedBlocks = [...touchedBlocks, ...nestedResults.touchedBlocks]
    }
  })

  return {
    changes,
    touchedBlocks,
  }
}

export function extractDeletes(blocksMap: BlocksMap, touchedBlocks: Array<string>) {
  let deletedIds = Object.keys(blocksMap).filter((id) => !touchedBlocks.includes(id))

  return deletedIds.map(
    (dId) =>
      new DocumentChange({
        op: {
          case: 'deleteBlock',
          value: dId,
        },
      }),
  )
}

// Type for comparing blocks that may have different properties based on their type
type GenericBlockFields = {
  id: string
  type: string
  text?: string
  link?: string
  annotations?: unknown[]
  attributes?: Record<string, unknown>
}

export function isBlocksEqual(b1: HMBlock, b2: HMBlock): boolean {
  if (!b1 || !b2) {
    // console.log('Blocks not equal: One or both blocks are null/undefined', {
    //   b1,
    //   b2,
    // })
    return false
  }
  if (b1 === b2) return true

  // Cast to generic type for property access
  const block1 = b1 as GenericBlockFields
  const block2 = b2 as GenericBlockFields

  // Helper function to compare annotations, treating undefined and empty arrays as equal
  const areAnnotationsEqual = (a1?: unknown[], a2?: unknown[]) => {
    if (!a1 && !a2) return true
    if (!a1 && a2?.length === 0) return true
    if (!a2 && a1?.length === 0) return true
    return isEqual(a1, a2)
  }

  // Helper function to compare text, treating undefined and empty string as equal
  const isTextEqual = (t1?: string, t2?: string) => {
    if (!t1 && !t2) return true
    if (!t1 && t2 === '') return true
    if (!t2 && t1 === '') return true
    return t1 === t2
  }

  const checks = {
    id: block1.id === block2.id,
    text: isTextEqual(block1.text, block2.text),
    link: block1.link === block2.link,
    type: block1.type === block2.type,
    annotations: areAnnotationsEqual(block1.annotations, block2.annotations),
    attributes: isBlockAttributesEqual(b1, b2),
  }

  const result = Object.values(checks).every(Boolean)

  // if (!result) {
  //   console.log('Blocks not equal. Differences found:', {
  //     blockId: block1.id,
  //     differences: Object.entries(checks)
  //       .filter(([_, isEqual]) => !isEqual)
  //       .map(([prop]) => ({
  //         property: prop,
  //         b1Value:
  //           prop === 'annotations'
  //             ? block1.annotations
  //             : prop === 'attributes'
  //             ? block1.attributes
  //             : block1[prop as keyof GenericBlockFields],
  //         b2Value:
  //           prop === 'annotations'
  //             ? block2.annotations
  //             : prop === 'attributes'
  //             ? block2.attributes
  //             : block2[prop as keyof GenericBlockFields],
  //       })),
  //   })
  // }

  return result
}

function isBlockAttributesEqual(b1: HMBlock, b2: HMBlock): boolean {
  const a1 = (b1 as GenericBlockFields).attributes as Record<string, unknown> | undefined
  const a2 = (b2 as GenericBlockFields).attributes as Record<string, unknown> | undefined

  if (!a1 && !a2) return true
  if (!a1 || !a2) {
    console.log('Block attributes not equal: One side is missing attributes', {
      blockId: b1.id,
      a1,
      a2,
    })
    return false
  }

  // A missing childrenType means 'Group' (hmBlocksToEditorContent and the renderer both default to it), and the
  // editor reports 'Group' on every childless media/embed block. Documents written outside the editor (SDK, CLI,
  // agents) omit it, so without this an untouched image counted as an unpublished change.
  const childrenTypeOf = (attrs: Record<string, unknown>) => attrs.childrenType ?? 'Group'

  const attributesToCompare = [
    'childrenType',
    'start',
    'level',
    'url',
    'name',
    'alignment',
    'size',
    'href',
    'link',
    'language',
    'view',
    'width',
    'banner',
    'query',
    'table',
    'columnCount',
    'style', // Query block style attribute
    'autoplay',
    'loop',
    'muted',
  ]

  // Helper function to check if a single attribute is equal
  const isAttributeEqual = (attr: string) => {
    if (attr === 'query') {
      return isQueryEqual(a1.query as HMQuery | undefined, a2.query as HMQuery | undefined)
    }
    if (attr === 'table') return isEqual(a1.table, a2.table)
    if (attr === 'childrenType') return childrenTypeOf(a1) === childrenTypeOf(a2)
    return (a1[attr] === undefined && a2[attr] === undefined) || a1[attr] === a2[attr]
  }

  const result = attributesToCompare.every(isAttributeEqual)

  if (!result) {
    console.log('Block attributes not equal. Differences found:', {
      blockId: b1.id,
      differences: attributesToCompare
        .filter((attr) => !isAttributeEqual(attr))
        .map((attr) => ({
          attribute: attr,
          a1Value: a1[attr],
          a2Value: a2[attr],
        })),
    })
  }

  return result
}

// -- Rebase helpers --

/**
 * Flatten HMBlockNode tree into {id -> block}, preserving recursion into children.
 * Used by the rebase classifier to compare blocks across base / mine / theirs.
 */
function flattenBlocks(nodes: HMBlockNode[]): Map<string, HMBlock> {
  const out = new Map<string, HMBlock>()
  const walk = (ns: HMBlockNode[]) => {
    for (const n of ns) {
      if (n.block?.id) out.set(n.block.id, n.block)
      if (n.children?.length) walk(n.children)
    }
  }
  walk(nodes)
  return out
}

/** Collect all block IDs present in an HMBlockNode tree. */
function collectBlockIds(nodes: HMBlockNode[]): Set<string> {
  const out = new Set<string>()
  const walk = (ns: HMBlockNode[]) => {
    for (const n of ns) {
      if (n.block?.id) out.add(n.block.id)
      if (n.children?.length) walk(n.children)
    }
  }
  walk(nodes)
  return out
}

/**
 * Classify which block IDs were touched by the remote side (theirs).
 *
 * A block is considered "touched by theirs" when:
 *  - its `revision` (CID of the last change that modified it) is present in
 *    `newChangeCids` — the set of CIDs introduced since our base, OR
 *  - the block exists in base but is missing in theirs (structural delete), OR
 *  - the block is new in theirs but absent from base (structural add).
 *
 * If `revision` is missing (legacy blocks), falls back to a deep-equals check
 * against base.
 */
export function computeTheirsTouches(
  base: HMBlockNode[],
  theirs: HMBlockNode[],
  newChangeCids: Set<string>,
): Set<string> {
  const baseMap = flattenBlocks(base)
  const theirsMap = flattenBlocks(theirs)
  const touched = new Set<string>()

  theirsMap.forEach((block, id) => {
    const baseBlock = baseMap.get(id)
    if (!baseBlock) {
      touched.add(id) // structural add
      return
    }
    const rev = (block as {revision?: string}).revision
    if (rev && newChangeCids.has(rev)) {
      touched.add(id)
      return
    }
    if (!rev && !isBlocksEqual(baseBlock, block)) {
      touched.add(id)
    }
  })

  baseMap.forEach((_, id) => {
    if (!theirsMap.has(id)) touched.add(id) // structural delete
  })

  return touched
}

/**
 * A rebase plan describes, per-block, where the final merged tree should source
 * content from for each block id. This is the minimal shape consumed by
 * `applyRebasePlan` and extensible for Phase B per-block user picks.
 */
export type RebasePlan = {
  /** Final merged tree uses theirs as the scaffold (ordering, structure). */
  scaffold: 'theirs'
  /** Block IDs that should keep Mine's content, overriding theirs. */
  mineBlocks: Set<string>
  /** Block IDs that should use theirs. All other blocks also use theirs. */
  theirsBlocks: Set<string>
  /** Block IDs that need conflict resolution (in Phase B). */
  conflictedBlockIds: string[]
}

export type RebaseClassification = {
  /** True when there are no conflicts and the plan can be applied silently. */
  autoMergeable: boolean
  conflictedBlockIds: string[]
  plan: RebasePlan
}

/**
 * Collect ids of blocks present in both trees whose block differs by `isBlocksEqual`.
 *
 * `isBlocksEqual` already normalizes editor defaults (e.g. `childrenType: 'Group'`
 * on childless media/embed blocks), so an untouched image written outside the
 * editor does not count as a change. These are the edits a publish diff would
 * write, so a rebase must treat them as the user's even when persisted touch
 * tracking (`mineTouchedIds`) missed them — for example a draft restored from
 * disk whose touch list was incomplete.
 */
export function collectChangedBlockIds(base: HMBlockNode[], mine: HMBlockNode[]): string[] {
  const baseMap = flattenBlocks(base)
  const changed: string[] = []
  const walk = (ns: HMBlockNode[]) => {
    for (const n of ns) {
      const id = n.block?.id
      if (id) {
        const baseBlock = baseMap.get(id)
        if (baseBlock && !isBlocksEqual(baseBlock, n.block)) changed.push(id)
      }
      if (n.children?.length) walk(n.children)
    }
  }
  walk(mine)
  return changed
}

/**
 * Classify a rebase given three-way knowledge.
 *
 * - `base`: published blocks at edit-start time.
 * - `mine`: current editor blocks (the user's in-progress draft).
 * - `theirs`: blocks of the incoming remote document.
 * - `mineTouchedIds`: IDs the user edited locally, tracked by ProseMirror listener.
 * - `newChangeCids`: CIDs introduced between base and theirs' version.
 *
 * Conflicts = blocks touched on both sides. Includes edit-vs-edit, edit-vs-delete,
 * and delete-vs-edit via structural intersection logic.
 */
export function classifyRebase(
  base: HMBlockNode[],
  mine: HMBlockNode[],
  theirs: HMBlockNode[],
  mineTouchedIds: Iterable<string>,
  newChangeCids: Set<string>,
): RebaseClassification {
  const theirsTouched = computeTheirsTouches(base, theirs, newChangeCids)

  const baseIds = collectBlockIds(base)
  const mineIds = collectBlockIds(mine)

  // A remote edit or addition must not disappear silently with an ancestor deleted locally.
  // Stop at retained ancestors: their subtree can be reattached from the local tree.
  const theirsMap = createBlocksMap(theirs, '')
  Object.keys(theirsMap).forEach((id) => {
    if (!theirsTouched.has(id) || mineIds.has(id)) return
    let parentId = theirsMap[id]?.parent
    while (parentId && !mineIds.has(parentId)) {
      if (baseIds.has(parentId)) theirsTouched.add(parentId)
      parentId = theirsMap[parentId]?.parent
    }
  })

  // Extend mineTouched with structural deletes (in base, not in mine) so
  // "user deleted a block" participates in conflict detection.
  const mineTouched = new Set<string>(mineTouchedIds)
  baseIds.forEach((id) => {
    if (!mineIds.has(id)) mineTouched.add(id)
  })
  // And structural adds (in mine, not in base).
  mineIds.forEach((id) => {
    if (!baseIds.has(id)) mineTouched.add(id)
  })

  const conflicted: string[] = []
  mineTouched.forEach((id) => {
    if (theirsTouched.has(id)) conflicted.push(id)
  })

  // Blocks we take from mine: any block mine touched that theirs did NOT touch.
  const mineBlocks = new Set<string>()
  mineTouched.forEach((id) => {
    if (!theirsTouched.has(id)) mineBlocks.add(id)
  })

  const theirsBlocks = new Set<string>(theirsTouched)

  return {
    autoMergeable: conflicted.length === 0,
    conflictedBlockIds: conflicted,
    plan: {
      scaffold: 'theirs',
      mineBlocks,
      theirsBlocks,
      conflictedBlockIds: conflicted,
    },
  }
}

/**
 * Apply a rebase plan to produce the final merged HMBlockNode[] tree.
 *
 * Strategy: walk theirs' structure (ordering, nesting). For each block id:
 *   - If picked as "mine" (either by the plan or user pick in Phase B),
 *     take the block payload from `mine`, or remove it if mine deleted it.
 *   - Otherwise keep theirs.
 *
 * Then re-attach any mine-exclusive blocks (present in mine, absent from theirs
 * and not deleted by theirs) at the end of the children list under
 * their original parent when the parent still exists. If the parent was
 * removed by theirs, they are appended at the end of the root list.
 *
 * `picks` is an optional per-block override (used by Phase B conflict modal).
 * Default: conflicted blocks take theirs (Phase A never produces this path
 * because auto-merge gates on no conflicts; Phase B supplies picks).
 */
export function applyRebasePlan(
  mine: HMBlockNode[],
  theirs: HMBlockNode[],
  plan: RebasePlan,
  picks: Record<string, 'mine' | 'theirs'> = {},
): HMBlockNode[] {
  const mineFlat = flattenBlocks(mine)
  const mergedNodes = new Map<string, HMBlockNode>()
  const theirsIds = collectBlockIds(theirs)

  const chooseMine = (id: string): boolean => {
    const pick = picks[id]
    if (pick === 'mine') return true
    if (pick === 'theirs') return false
    return plan.mineBlocks.has(id)
  }

  const rebuild = (nodes: HMBlockNode[]): HMBlockNode[] =>
    nodes.flatMap((n) => {
      const id = n.block?.id
      // Retained descendants can move out of a deleted parent in the local tree.
      const children = n.children ? rebuild(n.children) : n.children
      if (id && chooseMine(id) && !mineFlat.has(id)) return []
      const block = id && chooseMine(id) ? mineFlat.get(id) : n.block
      const rebuilt = {
        block,
        children,
      } as HMBlockNode
      if (id) mergedNodes.set(id, rebuilt)
      return [rebuilt]
    })

  const rebuilt = rebuild(theirs)
  const attachedIds = collectBlockIds(rebuilt)

  // Walk the local tree once so new descendants stay nested and are not appended twice.
  const appendMineOnly = (nodes: HMBlockNode[], parentId?: string) => {
    for (const n of nodes) {
      const id = n.block?.id
      if (!id) continue
      if (
        !attachedIds.has(id) &&
        (theirsIds.has(id) || (picks[id] !== 'theirs' && (chooseMine(id) || !plan.theirsBlocks.has(id))))
      ) {
        const added = mergedNodes.get(id) ?? {...n, children: n.children ? [] : n.children}
        const parent = parentId ? mergedNodes.get(parentId) : undefined
        if (parent) {
          parent.children ??= []
          parent.children.push(added)
        } else {
          rebuilt.push(added)
        }
        mergedNodes.set(id, added)
        collectBlockIds([added]).forEach((attachedId) => attachedIds.add(attachedId))
      }
      if (n.children?.length) appendMineOnly(n.children, id)
    }
  }
  appendMineOnly(mine)

  // Explicit remote choices survive even when the user removes their ancestor.
  // Preorder attachment keeps selected descendants inside an already restored subtree.
  const appendPickedTheirs = (nodes: HMBlockNode[]) => {
    for (const n of nodes) {
      const id = n.block?.id
      if (id && picks[id] === 'theirs' && !attachedIds.has(id)) {
        const retained = mergedNodes.get(id)
        if (retained) {
          rebuilt.push(retained)
          collectBlockIds([retained]).forEach((attachedId) => attachedIds.add(attachedId))
        }
      }
      if (n.children?.length) appendPickedTheirs(n.children)
    }
  }
  appendPickedTheirs(theirs)
  return rebuilt
}

/**
 * Walk editor blocks and assign fresh IDs to duplicates so the CRDT
 * move-block operations never send block==left to the backend.
 *
 * Published IDs (from blocksMap) are "reserved": the first encounter
 * of a published ID always keeps it; only subsequent occurrences are
 * renamed. Non-published duplicate IDs follow the same first-wins rule.
 * Empty / falsy IDs are always replaced. The `generate` factory is
 * called in a loop until it produces an ID not already in use.
 */
export function deduplicateBlockIds(
  blocks: EditorBlock[],
  publishedIds = new Set<string>(),
  generate: () => string = () => nanoid(8),
): EditorBlock[] {
  const usedIds = new Set<string>(publishedIds)
  const claimedPublished = new Set<string>()

  function freshId(): string {
    let id = generate()
    while (!id || usedIds.has(id)) id = generate()
    return id
  }

  function walk(block: EditorBlock): EditorBlock {
    let id = block.id
    const isFirstPublishedEncounter = !!id && publishedIds.has(id) && !claimedPublished.has(id)

    if (!id || (usedIds.has(id) && !isFirstPublishedEncounter)) {
      id = freshId()
    }

    if (block.id && publishedIds.has(block.id)) claimedPublished.add(block.id)
    usedIds.add(id)

    const children = block.children.map(walk)
    if (id !== block.id || children !== block.children) {
      return {...block, id, children}
    }
    return block
  }

  return blocks.map(walk)
}

function isQueryEqual(q1?: HMQuery, q2?: HMQuery): boolean {
  if (!q1 && !q2) return true
  if (!q1 || !q2) return false

  // Compare limit
  if (q1.limit !== q2.limit) return false

  // Compare sorting arrays
  if (!isEqual(q1.sort || [], q2.sort || [])) return false

  // Compare includes arrays - handle undefined/null cases
  const includes1 = q1.includes || []
  const includes2 = q2.includes || []

  if (includes1.length !== includes2.length) return false

  // Deep compare each include item
  for (let i = 0; i < includes1.length; i++) {
    const include1 = includes1[i]
    const include2 = includes2[i]

    if (!include1 || !include2) return false
    if (include1.mode !== include2.mode) return false
    if (include1.path !== include2.path) return false
    if (include1.space !== include2.space) return false
  }

  // Note: The sort comparison above with _.isEqual should already handle this,
  // but keeping the explicit loop for consistency
  const sort1Arr = q1.sort || []
  const sort2Arr = q2.sort || []
  if (sort1Arr.length !== sort2Arr.length) return false

  for (let i = 0; i < sort1Arr.length; i++) {
    const sort1 = sort1Arr[i]
    const sort2 = sort2Arr[i]

    if (!sort1 || !sort2) return false
    if (sort1.reverse !== sort2.reverse) return false
    if (sort1.term !== sort2.term) return false
  }
  return true
}
