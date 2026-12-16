import {HMInlineContent} from '@seed-hypermedia/client/editor-types'
import {HMBlockNode, HMDocument, HMDraft, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {getDocumentTitle} from './content'
import {blockToPlainText} from './content-to-text'
import type {MentionRef} from './models/inline-mentions'
import {unpackHmId} from './utils'

type IconDefinition = React.FC<{size: any; color: any}>

export type NodeOutline = {
  title?: string
  id: string
  entityId?: UnpackedHypermediaId
  parentBlockId?: string
  embedBlockId?: string
  children?: NodeOutline[]
  icon?: IconDefinition
}
export type NodesOutline = NodeOutline[]

/** Documents embedded in the content, keyed by embed link. */
export type OutlineEmbeds = Readonly<Record<string, HMDocument>>

/** Builds the heading outline of published block content. */
export function getNodesOutline(
  children: HMBlockNode[],
  entityId?: UnpackedHypermediaId,
  embeds?: OutlineEmbeds,
  resolvedNames: Readonly<Record<string, string>> = {},
  visitedEmbedIds: Set<string> = new Set(entityId ? [entityId.id] : []),
): NodesOutline {
  const outline: NodesOutline = []
  children.forEach((child) => {
    if (child.block.type === 'Heading') {
      outline.push({
        id: child.block.id,
        title: blockToPlainText(child.block, resolvedNames),
        entityId: entityId,
        children: child.children && getNodesOutline(child.children, entityId, embeds, resolvedNames, visitedEmbedIds),
      })
    } else if (child.block.type === 'Embed' && isContentView(child.block.attributes?.view)) {
      outline.push(...getEmbedOutline(child.block.id, child.block.link, embeds, resolvedNames, visitedEmbedIds))
    } else if (child.children) {
      outline.push(...getNodesOutline(child.children, entityId, embeds, resolvedNames, visitedEmbedIds))
    }
  })
  return outline
}

/** Card, Link and Comments embeds do not show the document's content, so they have nothing to outline. */
function isContentView(view: string | null | undefined) {
  return !view || view === 'Content'
}

/** Outlines an embed by what it shows on the page. An embed whose document is not loaded is left out. */
function getEmbedOutline(
  blockId: string,
  link: string,
  embeds: OutlineEmbeds | undefined,
  resolvedNames: Readonly<Record<string, string>>,
  visitedEmbedIds: Set<string>,
): NodesOutline {
  const embedId = unpackHmId(link)
  const document = embeds?.[link]
  if (!embedId || !document) return []

  // Documents can embed each other, so stop at one that is already being outlined.
  const embedKey = embedId.id + (embedId.blockRef || '')
  if (visitedEmbedIds.has(embedKey)) return []
  const visited = new Set(visitedEmbedIds).add(embedKey)
  const getChildren = (content: HMBlockNode[] | undefined) =>
    setEmbedBlockId(getNodesOutline(content ?? [], embedId, embeds, resolvedNames, visited), blockId)

  if (!embedId.blockRef) {
    return [
      {id: blockId, title: getDocumentTitle(document, 'Untitled Document'), children: getChildren(document.content)},
    ]
  }

  const embedded = findContentBlock(document.content ?? [], embedId.blockRef)
  if (embedded?.block.type !== 'Heading') return []
  // A block embed shows the blocks under it only when its link is expanded.
  const isExpanded = !!embedId.blockRange && 'expanded' in embedId.blockRange && embedId.blockRange.expanded
  return [
    {
      id: blockId,
      title: blockToPlainText(embedded.block, resolvedNames),
      entityId: embedId,
      children: isExpanded ? getChildren(embedded.children) : [],
    },
  ]
}

function setEmbedBlockId(outline: NodesOutline, embedBlockId: string): NodesOutline {
  return outline.map((node) => ({
    ...node,
    embedBlockId,
    children: node.children && setEmbedBlockId(node.children, embedBlockId),
  }))
}

/** Collects the links of the embeds that an outline of published blocks or draft editor blocks needs loaded. */
export function getOutlineEmbedLinks(blocks: HMBlockNode[] | HMDraft['content']): string[] {
  const links = new Set<string>()
  function walk(nodes: any[]) {
    nodes.forEach((node) => {
      const isEmbed = node.block ? node.block.type === 'Embed' : node.type === 'embed'
      const view = node.block ? node.block.attributes?.view : node.props?.view
      const link = node.block ? node.block.link : node.props?.url
      if (isEmbed && link && isContentView(view)) links.add(link)
      if (node.children) walk(node.children)
    })
  }
  walk(blocks)
  return Array.from(links)
}

export function findContentBlock(content: HMBlockNode[], blockRef: string): HMBlockNode | null {
  let block: HMBlockNode | null = null
  content.find((node) => {
    if (node.block.id === blockRef) {
      block = node
      return true
    } else if (node.children) {
      block = findContentBlock(node.children, blockRef)
      return !!block
    }
    return false
  })
  return block
}

/** Builds the heading outline of draft editor blocks. */
export function getDraftNodesOutline(
  children: HMDraft['content'],
  parentEntityId?: UnpackedHypermediaId,
  embeds?: OutlineEmbeds,
  resolvedNames: Readonly<Record<string, string>> = {},
  visitedEmbedIds: Set<string> = new Set(parentEntityId ? [parentEntityId.id] : []),
): NodesOutline {
  const outline: NodesOutline = []
  children.forEach((child) => {
    if (child.type === 'heading') {
      const title = getInlineContentText(child.content, resolvedNames)
      outline.push({
        id: child.id,
        title: title || undefined,
        entityId: parentEntityId,
        children:
          child.children &&
          getDraftNodesOutline(child.children, parentEntityId, embeds, resolvedNames, visitedEmbedIds),
      })
    } else if (child.type === 'embed' && isContentView(child.props?.view)) {
      outline.push(...getEmbedOutline(child.id, child.props.url, embeds, resolvedNames, visitedEmbedIds))
    } else if (child.children) {
      outline.push(...getDraftNodesOutline(child.children, parentEntityId, embeds, resolvedNames, visitedEmbedIds))
    }
  })
  return outline
}

/** Collects the inline mention links in draft editor blocks to load their names. */
export function getDraftMentionRefs(blocks: HMDraft['content']): MentionRef[] {
  const refs: MentionRef[] = []
  function walkInline(content: HMInlineContent[]) {
    content.forEach((c) => {
      if (c.type === 'inline-embed') refs.push({link: c.link, mentionKind: c.mentionKind})
      else if (c.type === 'link') walkInline(c.content)
    })
  }
  function walk(blocks: HMDraft['content']) {
    blocks.forEach((block) => {
      if (Array.isArray(block.content)) walkInline(block.content)
      if (block.children) walk(block.children)
    })
  }
  walk(blocks)
  return refs
}

// Collects the plain text of editor inline content, descending into links
// so their text is kept and replacing mentions with their resolved names.
function getInlineContentText(content: HMInlineContent[], resolvedNames: Readonly<Record<string, string>>): string {
  return content
    .map((c) => {
      if (c.type === 'text') return c.text
      if (c.type === 'link') return getInlineContentText(c.content, resolvedNames)
      return (c.mentionKind ? resolvedNames[`${c.mentionKind}:${c.link}`] : undefined) ?? resolvedNames[c.link] ?? ''
    })
    .join('')
}
