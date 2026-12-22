import type {
  EditorBlock,
  EditorBlockProps,
  EditorBlockType,
  EditorInlineEmbed,
  EditorLink,
  EditorText,
  HMInlineContent,
  MediaBlockProps,
} from './editor-types'
import {
  getSupportedHMQueryFilters,
  HMBlockDisplaySizeSchema,
  isSurrogate,
  type HMAnnotation,
  type HMBlock,
  type HMBlockChildrenType,
  type HMBlockNode,
  type HMBlockType,
} from './hm-types'
import type {SpanAnnotation} from './unicode'

type ServerToEditorRecursiveOpts = {
  level?: number
}

function toEditorBlockType(hmBlockType: HMBlockType): EditorBlockType {
  if (hmBlockType === 'Heading') return 'heading'
  if (hmBlockType === 'Paragraph') return 'paragraph'
  if (hmBlockType === 'Code') return 'code-block'
  if (hmBlockType === 'Math') return 'math'
  if (hmBlockType === 'Image') return 'image'
  if (hmBlockType === 'Video') return 'video'
  if (hmBlockType === 'File') return 'file'
  if (hmBlockType === 'Button') return 'button'
  if (hmBlockType === 'Embed') return 'embed'
  if (hmBlockType === 'WebEmbed') return 'web-embed'
  if (hmBlockType === 'Query') return 'query'
  if (hmBlockType === 'Table') return 'table'
  if (hmBlockType === 'TableRow') return 'tableRow'
  if (hmBlockType === 'TableColumn') return 'tableColumn'
  if (hmBlockType === 'Slot') return 'slot'
  return 'unknown'
}

/** Convert an array of HMBlockNode trees into BlockNote EditorBlock arrays.
 *
 * parentType is the BlockNode type of the surrounding block. Used to drop
 * orphan table row and column blocks that ended up outside a table parent. */
export function hmBlocksToEditorContent(
  blocks: HMBlockNode[],
  opts: ServerToEditorRecursiveOpts & {
    childrenType?: HMBlockChildrenType
    start?: string
    parentType?: HMBlockType
  } = {level: 1},
): Array<EditorBlock> {
  const childRecursiveOpts: ServerToEditorRecursiveOpts = {
    level: opts.level || 0,
  }
  const parentIsTable = opts.parentType === 'Table'
  // Track index of each TableRow / TableColumn within a Table parent to
  // enforce the position-0 invariant on the load path: only row 0 / col 0
  // may carry isHeader=true. Wire format coming from older servers or buggy
  // clients may violate this; we normalize on read.
  let rowIdx = 0
  let colIdx = 0
  return blocks
    .filter((hmBlock: HMBlockNode) => {
      const t = hmBlock.block?.type
      if ((t === 'TableRow' || t === 'TableColumn') && !parentIsTable) {
        console.warn(
          `[hmBlocksToEditorContent] dropping orphan ${t} block (parent type: ${opts.parentType ?? 'root'})`,
          hmBlock.block?.id,
        )
        return false
      }
      return true
    })
    .map((hmBlock: HMBlockNode) => {
      let positionIdx: number | undefined
      if (parentIsTable) {
        const t = hmBlock.block?.type
        if (t === 'TableRow') positionIdx = rowIdx++
        else if (t === 'TableColumn') positionIdx = colIdx++
      }

      let res = hmBlock.block ? hmBlockToEditorBlock(hmBlock.block as unknown as HMBlock) : null

      // Position-0 invariant: strip isHeader from editor-block props for
      // non-position-0 rows / columns.
      if (res && positionIdx !== undefined && positionIdx > 0) {
        const props = res.props as any
        if (props && 'isHeader' in props) {
          delete props.isHeader
        }
      }

      if (res && hmBlock.children?.length) {
        const childrenType = ((hmBlock.block as any)?.attributes || {})?.childrenType
        // Ensure we only assign valid values to childrenType
        const validChildrenType: HMBlockChildrenType =
          childrenType === 'Group' ||
          childrenType === 'Ordered' ||
          childrenType === 'Unordered' ||
          childrenType === 'Blockquote' ||
          childrenType === 'Grid'
            ? childrenType
            : 'Group'

        res.children = hmBlocksToEditorContent(hmBlock.children, {
          level: childRecursiveOpts.level ? childRecursiveOpts.level + 1 : 1,
          childrenType: validChildrenType,
          parentType: hmBlock.block?.type as HMBlockType | undefined,
        })
      }
      return res as EditorBlock
    })
    .filter((block): block is EditorBlock => block !== null)
}

/** Convert a single HMBlock into a BlockNote EditorBlock. */
export function hmBlockToEditorBlock(block: HMBlock): EditorBlock {
  const blockType = toEditorBlockType(block.type)

  // Handle unknown block types by preserving original data
  if (blockType === 'unknown') {
    return {
      id: block.id,
      type: 'unknown',
      content: [],
      props: {
        revision: (block as any).revision,
        originalType: block.type,
        originalData: JSON.stringify(block),
      },
      children: [],
    } as EditorBlock
  }

  let out: EditorBlock = {
    id: block.id,
    type: blockType,
    content: [],
    props: {
      revision: (block as any).revision,
    },
    children: [],
  } as EditorBlock

  const attributes = (block as any).attributes || {}
  if ('childrenType' in attributes && attributes.childrenType) {
    const childrenType = attributes.childrenType
    // Ensure we only assign valid values to childrenType
    if (
      childrenType === 'Group' ||
      childrenType === 'Ordered' ||
      childrenType === 'Unordered' ||
      childrenType === 'Blockquote' ||
      childrenType === 'Grid'
    ) {
      ;(out.props as EditorBlockProps).childrenType = childrenType
    }
    if (childrenType === 'Grid' && attributes.columnCount != null) {
      ;(out.props as any).columnCount = String(attributes.columnCount)
    }
  }

  const textAlignment = attributes.textAlignment
  // Ensure we only assign valid values to textAlignment; anything else falls back to the editor default (`left`).
  if (textAlignment === 'center' || textAlignment === 'right' || textAlignment === 'justify') {
    ;(out.props as EditorBlockProps).textAlignment = textAlignment
  }

  // if (block.attributes?.start) {
  //   out.props.start =
  //     typeof block.attributes.start == 'number'
  //       ? block.attributes.start.toString()
  //       : block.attributes.start
  // }

  if (['code-block', 'video', 'image', 'file', 'button', 'embed', 'web-embed', 'math', 'nostr'].includes(blockType)) {
    if ((block as any).link) {
      ;(out.props as MediaBlockProps).url = (block as any).link
    }

    if (blockType == 'code-block') {
      out.type = 'code-block'
    }

    if ((block as any).attributes) {
      Object.entries((block as any).attributes).forEach(([key, value]) => {
        if (value !== undefined && key !== 'textAlignment') {
          if (key === 'collection' && out.type === 'embed') {
            if (attributes.view === 'Collection') out.props.collection = JSON.stringify(value)
          } else if (key === 'size' && (out.type === 'button' || out.type === 'embed')) {
            // Files use this key for bytes. Only buttons and Card embeds use a display size.
            const size = HMBlockDisplaySizeSchema.safeParse(value)
            if (size.success && (out.type === 'button' || attributes.view === 'Card')) out.props.size = size.data
          } else if (key == 'width' || key == 'size') {
            if (typeof value == 'number') {
              ;(out.props as any)[key] =
                blockType === 'image' && key === 'width' && value > 0 && value <= 100 ? `${value}%` : String(value)
            }
          } else if (typeof value == 'boolean') {
            ;(out.props as any)[key] = String(value)
          } else {
            ;(out.props as any)[key] = value
          }
        }
      })
    }

    // return out
  }

  if (block.type === 'Paragraph') {
    const columnId = (block as any).attributes?.columnId
    if (typeof columnId === 'string' && columnId) {
      ;(out.props as EditorBlockProps).columnId = columnId
    }
  }

  if (block.type === 'TableColumn') {
    const width = (block as any).attributes?.width
    if (typeof width === 'number') {
      ;(out.props as any).width = String(width)
    }
    const isHeader = (block as any).attributes?.isHeader
    if (isHeader === true) {
      ;(out.props as any).isHeader = true
    }
  }

  if (block.type === 'TableRow') {
    const isHeader = (block as any).attributes?.isHeader
    if (isHeader === true) {
      ;(out.props as any).isHeader = true
    }
  }

  if (block.type === 'Query') {
    const queryProps = out.props as any
    queryProps.style = block.attributes?.style
    queryProps.columnCount = String(block.attributes?.columnCount || '')
    queryProps.queryIncludes = JSON.stringify(block.attributes?.query?.includes || [])
    queryProps.querySort = JSON.stringify(block.attributes?.query?.sort || [])
    queryProps.queryFilters = JSON.stringify(getSupportedHMQueryFilters(block.attributes?.query?.filters))
    queryProps.banner = block.attributes?.banner ? 'true' : 'false'
    queryProps.queryLimit = String(block.attributes?.query?.limit || '')
    if (block.attributes?.table) queryProps.tableConfig = JSON.stringify(block.attributes.table)
  }

  const blockText = (block as any).text || ''
  const leaves = out.content

  let leaf: EditorText | null = null

  let inlineBlockContent: HMInlineContent | null = null

  let textStart = 0

  let i = 0

  const stopPoint = (block as any).text ? (block as any).text.length - 1 : 0

  let pos = 0

  const leafAnnotations = new Set<HMAnnotation>()

  if (blockText == '') {
    leaves.push({type: 'text', text: blockText, styles: {}})
    return out
  }

  while (i < blockText.length) {
    const inlineEmbed = findInlineEmbedStartingAt(pos)
    if (inlineEmbed) {
      if (leaf) {
        finishLeaf(textStart, i)
        leaf = null
      }
      if (inlineBlockContent) {
        leaves.push(inlineBlockContent)
        inlineBlockContent = null
      }
      leaves.push({
        type: 'inline-embed',
        styles: {},
        link: inlineEmbed.link,
        ...(inlineEmbed.mentionKind ? {mentionKind: inlineEmbed.mentionKind} : {}),
      } as EditorInlineEmbed)
      skipToCodepoint(inlineEmbed.end)
      textStart = i
      leafAnnotations.clear()
      if (i >= blockText.length) return out
      continue
    }

    let ul = 1

    let annotationsChanged = trackPosAnnotations(pos)

    let surrogate = isSurrogate(blockText, i)

    if (surrogate) {
      ul++

      let onlyOneSurrogate = pos + ul
      if (onlyOneSurrogate == blockText.length) {
        if (!leaf) {
          startLeaf(leafAnnotations)
        }

        finishLeaf(textStart, i + 2)

        if (inlineBlockContent) {
          const lastLeaf = leaves[leaves.length - 1]
          if (lastLeaf && !isText(lastLeaf)) {
            // leaves.push({type: 'text', text: '', styles: {}})
          }

          leaves.push(inlineBlockContent)
          //   leaves.push({type: 'text', text: '', styles: {}})
          inlineBlockContent = null
        }
        return out
      }
    }

    if (stopPoint < 0) {
      console.warn('STOP IS LESS THAN ZERO', block)
    }

    if (i == stopPoint) {
      if (annotationsChanged) {
        if (leaf) {
          finishLeaf(textStart, i)
        }
        startLeaf(leafAnnotations)
      } else {
        startLeaf(leafAnnotations)
      }

      finishLeaf(textStart, i + 1)

      if (inlineBlockContent) {
        const lastLeaf = leaves[leaves.length - 1]
        if (lastLeaf && !isText(lastLeaf)) {
          //   leaves.push({type: 'text', text: '', styles: {}})
        }
        leaves.push(inlineBlockContent)
        // leaves.push({type: 'text', text: '', styles: {}})
        inlineBlockContent = null
      }

      return out
    }

    // On the first iteration we won't have the leaf.
    if (!leaf) {
      startLeaf(leafAnnotations)
      advance(ul)
      continue
    }

    // When annotations change we need to finish the current leaf and start the new one.
    if (annotationsChanged) {
      finishLeaf(textStart, i)
      startLeaf(leafAnnotations)
    }

    advance(ul)

    // we check here if the new value of `i` is the same as the text's block length.
    // This means that th last character is Surrogate, and we just finished the transformation
    if (i == blockText.length) {
      finishLeaf(textStart, i)
      return out
    }
  }

  // We should never get here, because we would returned when we reach the stop point.
  throw Error('BUG: should not get here')

  // Advances our position. Used after every iteration.
  // Accepts the number of code units to advance the UTF-16 position.
  // Mostly it is 1, but for surrogate pairs it's 2.
  function advance(codeUnits: number) {
    pos++
    i += codeUnits
  }

  // Creates a new leaf, and makes it current.
  // Uses annotations current position belongs to.
  function startLeaf(posAnnotations: Set<HMAnnotation>) {
    const newLeaf: EditorText = {
      type: 'text',
      text: '',
      styles: {},
    }
    leaf = newLeaf

    type CustomAnnotation = {
      type: string
      link?: string
      href?: string
      starts?: number[]
      ends?: number[]
    }

    let linkAnnotation: CustomAnnotation | null = null
    for (const l of Array.from(posAnnotations)) {
      const annotationData = l as unknown as CustomAnnotation

      if (annotationData.type === 'Link') {
        linkAnnotation = {
          type: 'Link',
          href: annotationData.link || '',
        }
      }

      if (annotationData.type === 'Embed') {
        linkAnnotation = {
          type: 'Embed',
          link: annotationData.link || '',
        }
      }

      if (['Bold', 'Italic', 'Strike', 'Underline', 'Code', 'Range'].includes(annotationData.type)) {
        const styleKey = annotationData.type.toLowerCase()
        ;(newLeaf.styles as Record<string, boolean>)[styleKey] = true
      }

      if (annotationData.type === 'TextColor') {
        // Fallback to attributes.color for documents published before
        // the schema was renamed.
        const attrs = (annotationData as any).attributes
        const color = attrs?.value ?? attrs?.color
        if (typeof color === 'string' && color) {
          ;(newLeaf.styles as Record<string, string | boolean>).textColor = color
        }
      }

      if (annotationData.type === 'BackgroundColor') {
        const attrs = (annotationData as any).attributes
        const color = attrs?.value ?? attrs?.color
        if (typeof color === 'string' && color) {
          ;(newLeaf.styles as Record<string, string | boolean>).backgroundColor = color
        }
      }

      if (annotationData.type === 'TextSize') {
        const size = (annotationData as any).attributes?.value
        if (typeof size === 'string' && size) {
          ;(newLeaf.styles as Record<string, string | boolean>).textSize = size
        }
      }

      if (annotationData.type === 'TextFamily') {
        const family = (annotationData as any).attributes?.value
        if (typeof family === 'string' && family) {
          ;(newLeaf.styles as Record<string, string | boolean>).textFamily = family
        }
      }
    }

    if (linkAnnotation) {
      if (linkAnnotation.type === 'Embed') {
        leaves.push({
          type: 'inline-embed',
          styles: {},
          link: linkAnnotation.link || '',
        } as EditorInlineEmbed)
        textStart = i + 1
      } else if (inlineBlockContent) {
        if (linkChangedIdentity(linkAnnotation as any)) {
          leaves.push(inlineBlockContent)
          if (linkAnnotation.type === 'Link') {
            inlineBlockContent = {
              type: 'link',
              content: [],
              href: linkAnnotation.href || '',
            } as EditorLink
          } else {
            inlineBlockContent = {
              type: 'inline-embed',
              styles: {},
              link: linkAnnotation.link || '',
            } as EditorInlineEmbed
          }
        }
      } else {
        if (linkAnnotation.type === 'Link') {
          inlineBlockContent = {
            type: 'link',
            content: [],
            href: linkAnnotation.href || '',
          } as EditorLink
        } else {
          inlineBlockContent = {
            type: 'inline-embed',
            styles: {},
            link: linkAnnotation.link || '',
          } as EditorInlineEmbed
        }
      }
    } else {
      if (inlineBlockContent) {
        leaves.push(inlineBlockContent)
        inlineBlockContent = null
      }
    }
  }

  function linkChangedIdentity(annotation: any): boolean {
    if (!inlineBlockContent) return false
    let currentLink = (inlineBlockContent as any).link || (inlineBlockContent as EditorLink).href
    return currentLink != annotation.link && currentLink != annotation.href
  }

  function finishLeaf(low: number, high: number) {
    let newValue = blockText.substring(low, high)
    if (leaf) (leaf as EditorText).text = newValue

    textStart = high

    if (inlineBlockContent) {
      if (leaf && inlineBlockContent.type == 'link') {
        ;(inlineBlockContent as EditorLink).content.push(leaf)
      } else if (inlineBlockContent.type == 'inline-embed' && leaf) {
        // For inline-embed we just ignore the leaf since it doesn't have content
      } else if (leaf) {
        const typedLeaf: EditorText = {
          type: 'text',
          text: '',
          styles: leaf.styles,
        }
        ;((inlineBlockContent as EditorLink).content as HMInlineContent[]).push(typedLeaf)
      }
    } else {
      if (leaf && !(leaf.type === 'text' && leaf.text === '' && Object.keys(leaf.styles).length === 0)) {
        leaves.push(leaf)
      }
    }
  }

  function trackPosAnnotations(pos: number): boolean {
    // Whenever we detect that annotations of the current position are not the same as the ones for
    // the previous position, we change this to true, and use it to start a new leaf later.
    let annotationsChanged = false

    // early return if annotations does not exist
    if (!(block as any).annotations) {
      return false
    }

    // When position matches — we enable the annotation for the current leaf.
    // When it doesn't match — we disable the annotation for the current leaf.
    const blockAnnotations = (block as any).annotations as unknown[]
    blockAnnotations.forEach((l) => {
      let spanIdx = annotationContains(l as SpanAnnotation, pos)
      if (spanIdx === -1) {
        // If the annotation was in the set, we remove it and mark set as "dirty".
        if (leafAnnotations.delete(l as unknown as HMAnnotation)) {
          annotationsChanged = true
        }
        return
      }

      // If the annotation was already enabled we continue.
      if (leafAnnotations.has(l as unknown as HMAnnotation)) {
        return
      }

      // Whenever we found a new annotation that current position matches,
      // we add it to the set and mark te set as "dirty".
      leafAnnotations.add(l as unknown as HMAnnotation)
      annotationsChanged = true
    })

    return annotationsChanged
  }

  function findInlineEmbedStartingAt(
    pos: number,
  ): {link: string; end: number; mentionKind?: 'account' | 'document'} | null {
    const blockAnnotations = (block as any).annotations as unknown[] | undefined
    if (!blockAnnotations) return null

    for (const annotation of blockAnnotations) {
      const annotationData = annotation as unknown as {
        type?: string
        attributes?: {mentionKind?: 'account' | 'document'}
        link?: string
        starts?: number[]
        ends?: number[]
      }
      if (annotationData.type !== 'Embed') continue

      const spanIndex = annotationData.starts?.findIndex((start) => start === pos) ?? -1
      if (spanIndex === -1) continue

      const end = annotationData.ends?.[spanIndex]
      if (typeof end !== 'number' || end <= pos) continue

      return {link: annotationData.link || '', end, mentionKind: annotationData.attributes?.mentionKind}
    }

    return null
  }

  function skipToCodepoint(end: number) {
    while (pos < end && i < blockText.length) {
      i += isSurrogate(blockText, i) ? 2 : 1
      pos++
    }
  }
}

/**
 * Checks if a position expressed in code points is within any span
 * of this annotation.
 *
 * Assumes starts and ends arrays are sorted (binary search).
 * Returns the index of the matching span, or -1.
 */
export function annotationContains(annotation: SpanAnnotation, pos: number): number {
  let low = 0
  let high = annotation.starts.length - 1
  let mid = 0

  while (low <= high) {
    mid = Math.floor((low + high) / 2)
    // Binary search. If the midpoint span ends before the position
    // we're checking — we drop the left side of the array entirely.
    const endAtMid = annotation.ends[mid]
    if (endAtMid === undefined) break
    if (endAtMid <= pos) {
      low = mid + 1
    } else {
      high = mid - 1
    }
  }

  if (low == annotation.starts.length) {
    return -1
  }

  const startAtLow = annotation.starts[low]
  const endAtLow = annotation.ends[low]
  if (startAtLow !== undefined && endAtLow !== undefined && startAtLow <= pos && pos < endAtLow) {
    return low
  }

  return -1
}

function isText(entry: HMInlineContent): boolean {
  return entry?.type && entry.type == 'text' && typeof (entry as EditorText).text == 'string'
}
