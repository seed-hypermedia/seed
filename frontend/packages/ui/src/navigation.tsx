import {
  HMBlockNode,
  HMDocumentInfo,
  HMDraft,
  HMListedDraft,
  HMMetadata,
  HMResourceVisibility,
  UnpackedHypermediaId,
} from '@seed-hypermedia/client/hm-types'
import {
  extractRefs,
  getDraftMentionRefs,
  getDraftNodesOutline,
  getMetadataName,
  getNodesOutline,
  getOutlineEmbedLinks,
  NavRoute,
  NodeOutline,
  useRouteLink,
} from '@shm/shared'
import {useMentionNames} from '@shm/shared/models/inline-mentions'
import {useOutlineEmbeds} from '@shm/shared/models/outline-embeds'
import {getVersionHeads} from '@shm/shared/utils/entity-id-url'
import {useIsomorphicLayoutEffect} from '@shm/shared/utils/use-isomorphic-layout-effect'
import {ReactNode, useMemo} from 'react'
import {HoverCard, HoverCardContent, HoverCardTrigger} from './/hover-card'
import {ButtonProps} from './button'
import {useHighlighter} from './highlight-context'
import {HMIcon} from './hm-icon'
import {SmallListItem} from './list-item'
import {MergedBadge} from './merged-badge'
import {PrivateBadge} from './private-badge'
import {scrollToEmbeddedBlock} from './use-block-scroll'
import {useMedia} from './use-media'
import {usePopoverState} from './use-popover-state'
import {cn} from './utils'

export function DocumentSmallListItem({
  metadata,
  id,
  active,
  onClick,
  draftId,
  isPublished,
  visibility,
}: {
  metadata?: HMMetadata
  id?: UnpackedHypermediaId
  active?: boolean
  onClick?: ButtonProps['onClick']
  draftId?: string | null | undefined
  isPublished?: boolean
  visibility?: HMResourceVisibility
}) {
  const route: NavRoute | undefined = draftId ? {key: 'draft', id: draftId} : id && {key: 'document', id}
  if (!route) {
    throw new Error('No route for DocumentSmallListItem. Must provide either id or draftId')
  }
  const linkProps = useRouteLink(route, {onClick: onClick})
  const color = isPublished === false ? '$color11' : undefined
  const highlight = useHighlighter()
  const isPrivate = visibility === 'PRIVATE'
  const icon = id ? <HMIcon id={id} name={metadata?.name} icon={metadata?.icon} size={20} /> : null

  const headCount = getVersionHeads(id?.version).length
  const accessory =
    isPrivate || headCount > 1 ? (
      <div className="flex items-center gap-1">
        {isPrivate && <PrivateBadge size="sm" />}
        {headCount > 1 && <MergedBadge count={headCount} size="sm" />}
      </div>
    ) : null

  return (
    <SmallListItem
      multiline
      bold
      color={color}
      key={draftId || id?.id}
      title={getMetadataName(metadata)}
      {...highlight(id)}
      icon={icon}
      active={active}
      isDraft={!!draftId}
      accessory={accessory}
      {...linkProps}
    />
  )
}

export type DocNavigationItem = {
  key: string
  metadata: HMMetadata
  isPublished?: boolean
  id?: UnpackedHypermediaId
  webUrl?: string
  draftId?: string | null | undefined
  sortTime?: Date
  visibility?: HMResourceVisibility
}

/** Whether a top-header navigation item is complete enough to render publicly. */
export function isValidSiteHeaderItem(item: DocNavigationItem): boolean {
  const hasLabel = !!item.metadata.name?.trim()
  const hasDestination = !!item.id || !!item.webUrl?.trim() || !!item.draftId
  return hasLabel && hasDestination
}

export function getSiteNavDirectory({
  id,
  directory,
  drafts,
  includePrivate = false,
}: {
  id: UnpackedHypermediaId
  directory?: HMDocumentInfo[]
  drafts?: HMListedDraft[]
  includePrivate?: boolean
}): DocNavigationItem[] {
  const draftsArray = Array.isArray(drafts) ? drafts : []
  const editIds = new Set<string>(
    draftsArray
      // @ts-expect-error
      .map((d) => d.editId)
      .filter((id) => !!id)
      .map((id) => id.id),
  )
  const unpublishedDraftItems: DocNavigationItem[] = draftsArray
    // @ts-expect-error
    .filter((draft) => draft.locationId && draft.locationId.id === id.id)
    .map(
      (draft) =>
        ({
          key: draft.id,
          id: undefined,
          draftId: draft.id,
          metadata: draft.metadata,
          sortTime: new Date(draft.lastUpdateTime),
          isPublished: false,
        }) satisfies DocNavigationItem,
    )
  const publishedItems: DocNavigationItem[] =
    directory
      ?.filter((item) => includePrivate || item.visibility !== 'PRIVATE')
      .map((item) => {
        const id = item.id
        const sortTime = item.sortTime
        return {
          key: id.id,
          id,
          metadata: item.metadata,
          sortTime,
          draftId: editIds.has(id.id)
            ? // @ts-expect-error
              draftsArray.find((d) => d.editId?.id === id.id)?.id
            : undefined,
          isPublished: true,
          visibility: item.visibility,
        }
      }) ?? []
  unpublishedDraftItems.sort((a, b) => (b.sortTime?.getTime() || 0) - (a.sortTime?.getTime() || 0)).reverse()
  publishedItems.sort((a, b) => (b.sortTime?.getTime() || 0) - (a.sortTime?.getTime() || 0)).reverse()
  const directoryItems: DocNavigationItem[] = [...publishedItems, ...unpublishedDraftItems]
  return directoryItems
}

/** Outlines published blocks or draft editor blocks, with the documents embedded in them. */
export function useNodesOutline(
  content: HMBlockNode[] | HMDraft['content'] | null | undefined,
  id: UnpackedHypermediaId,
): NodeOutline[] {
  const firstBlock = content?.[0]
  const isEditorFormat = !!firstBlock && !('block' in firstBlock)
  const embeds = useOutlineEmbeds(useMemo(() => getOutlineEmbedLinks(content ?? []), [content]))
  const mentionNames = useMentionNames(
    useMemo(
      () => [
        ...(isEditorFormat ? getDraftMentionRefs(content as HMDraft['content']) : extractRefs(asBlockNodes(content))),
        ...Object.values(embeds).flatMap((document) => extractRefs(document.content ?? [])),
      ],
      [content, isEditorFormat, embeds],
    ),
  )
  return useMemo(
    () =>
      isEditorFormat
        ? getDraftNodesOutline(content as HMDraft['content'], id, embeds, mentionNames)
        : getNodesOutline(asBlockNodes(content), id, embeds, mentionNames),
    [content, isEditorFormat, id, embeds, mentionNames],
  )
}

function asBlockNodes(content: HMBlockNode[] | HMDraft['content'] | null | undefined) {
  return (content ?? []) as HMBlockNode[]
}

export function DocumentOutline({
  outline,
  indented,
  onActivateBlock,
  onClick,
  id,
  activeBlockId,
  onCloseNav,
}: {
  outline: NodeOutline[]
  indented?: number
  onActivateBlock: (blockId: string) => void
  onClick?: ButtonProps['onClick']
  id: UnpackedHypermediaId
  activeBlockId: string | null
  onCloseNav?: () => void
}) {
  return outline.map((node) => (
    <OutlineNode
      node={node}
      key={node.id}
      indented={indented}
      onActivateBlock={onActivateBlock}
      onClick={onClick}
      activeBlockId={activeBlockId}
      onCloseNav={onCloseNav}
      docId={id}
    />
  ))
}

function OutlineNode({
  node,
  indented = 0,
  activeBlockId,
  onActivateBlock,
  onClick,
  onCloseNav,
  docId,
}: {
  node: NodeOutline
  indented?: number
  activeBlockId: string | null
  onActivateBlock: (blockId: string) => void
  onClick?: ButtonProps['onClick']
  onCloseNav?: () => void
  docId?: UnpackedHypermediaId
}) {
  const routeLinkResult = useRouteLink(
    docId
      ? {
          key: 'document',
          id: {
            ...docId,
            // Links resolve only the page's own blocks, so a heading inside an embed links to the embed.
            blockRef: node.embedBlockId ?? node.id,
            blockRange: {expanded: true},
          },
        }
      : {
          key: 'document',
          id: {
            id: '',
            uid: '',
            path: null,
            version: null,
            blockRef: null,
            blockRange: null,
            hostname: null,
            scheme: null,
          },
        },
    {replace: true},
  )
  const outlineProps = docId ? routeLinkResult : undefined
  return (
    <>
      <SmallListItem
        {...outlineProps}
        key={node.id}
        multiline
        active={node.id === activeBlockId}
        title={node.title}
        indented={indented}
        onClick={(e: React.MouseEvent<HTMLButtonElement>) => {
          e.preventDefault()
          // Following the link would scroll to the embed instead of the heading inside it.
          const scrollsInsideEmbed = !!node.embedBlockId && !(e.metaKey || e.ctrlKey || e.shiftKey)
          if (!scrollsInsideEmbed) outlineProps?.onClick?.(e)
          onClick?.(e)
          onCloseNav?.()
          if (!node.embedBlockId) onActivateBlock(node.id)
          else if (scrollsInsideEmbed) scrollToEmbeddedBlock(node.embedBlockId, node.id)
        }}
      />
      {node.children?.length
        ? node.children.map((child) => (
            <OutlineNode
              node={child}
              key={child.id}
              indented={indented + 1}
              activeBlockId={activeBlockId}
              onActivateBlock={onActivateBlock}
              onClick={onClick}
              onCloseNav={onCloseNav}
              docId={docId}
            />
          ))
        : null}
    </>
  )
}

export function DocNavigationWrapper({
  children,
  showCollapsed,
  outline,
}: {
  children: ReactNode
  showCollapsed: boolean
  outline: Array<NodeOutline>
}) {
  const popoverState = usePopoverState()
  const media = useMedia()
  useIsomorphicLayoutEffect(() => {
    if (media.gtSm && popoverState.open) {
      popoverState.onOpenChange(false)
    }
  }, [media.gtSm])

  const limitedOutline = outline?.length > 7 ? outline.slice(0, 7) : outline

  return showCollapsed ? (
    <div className="flex items-center justify-center">
      <HoverCard openDelay={100}>
        <HoverCardTrigger className="flex w-5 flex-col gap-3">
          {limitedOutline?.length
            ? limitedOutline.map((node) => <CollapsedOutlineNode key={node.id} node={node} />)
            : null}
        </HoverCardTrigger>
        <HoverCardContent
          side="right"
          align="start"
          sideOffset={12}
          collisionPadding={{bottom: 24}}
          className="z-50 p-1"
        >
          <div className="h-full max-h-[80vh] w-full overflow-auto">{children}</div>
        </HoverCardContent>
      </HoverCard>
    </div>
  ) : (
    <div
      className="hide-scrollbar h-full overflow-auto"
      // paddingVertical="$4"
    >
      {children}
    </div>
  )
}

function CollapsedOutlineNode({node, level = 1}: {node: NodeOutline; level?: number}) {
  const nodes =
    !node.children?.length || node.children.length < 2
      ? undefined
      : node.children.length < 8
        ? node.children
        : node.children.slice(0, 8)
  return (
    <>
      <div key={node.id} className="bg-muted-foreground/40 h-0.5 w-full rounded-full" />
      {nodes ? (
        <div className={cn('flex flex-col gap-3', level < 3 && 'pl-[3px]')}>
          {nodes.map((child) => (
            <CollapsedOutlineNode key={child.id} node={child} level={level + 1} />
          ))}
        </div>
      ) : null}
    </>
  )
}
