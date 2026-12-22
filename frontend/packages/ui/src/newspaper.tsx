import type {HMBlockDisplaySize, HMBlockImage} from '@seed-hypermedia/client/hm-types'
import {
  HMAccountsMetadata,
  HMDocumentInfo,
  HMQueryBlockItemSummary,
  HMResourceFetchResult,
  UnpackedHypermediaId,
} from '@seed-hypermedia/client/hm-types'
import {
  findFirstBlock,
  hmId,
  plainTextOfContent,
  useRouteLink,
  useUniversalAppContext,
  type DocumentRoute,
} from '@shm/shared'
import {useDocumentActions} from '@shm/shared/document-actions-context'
import {useInteractionSummary} from '@shm/shared/models/interaction-summary'
import {
  canShowMoveDocumentAction,
  canShowRepublishDocumentAction,
  type DocumentCardActionOrigin,
} from '@shm/shared/utils/document-actions'
import {createWebHMUrl, getVersionHeads, hmIdToURL} from '@shm/shared/utils/entity-id-url'
import {useNavigate} from '@shm/shared/utils/navigation'
import {Copy, FileText, Forward, GitCompareArrows, History, Layers, MessageSquare, Pencil, Split} from 'lucide-react'
import {HTMLAttributes, ReactNode, useMemo} from 'react'
import {Button} from './button'
import {createCopyLinkMenuItem, getWebCopyLinkHostname} from './copy-link-menu'
import {copyUrlToClipboardWithFeedback} from './copy-to-clipboard'
import {DocumentKindIcon, getDocumentKind, type DocumentKind} from './document-kind-icon'
import {createDocumentVersionsPanelRoute} from './document-versions-panel'
import {DraftBadge} from './draft-badge'
import {FacePile} from './face-pile'
import {useImageUrl} from './get-file-url'
import {useHighlighter} from './highlight-context'
import {Download, Trash} from './icons'
import {MergedBadge} from './merged-badge'
import {MenuItemType, OptionsDropdown} from './options-dropdown'
import {PrivateBadge} from './private-badge'
import {DocumentPrivacyLock} from './space-private-badge'
import {SizableText} from './text'
import {Tooltip} from './tooltip'
import {cn} from './utils'

export type DocumentCardMenuProps = {
  docId: UnpackedHypermediaId
  doc?: HMResourceFetchResult['document'] | null
  relocationOrigin?: DocumentCardActionOrigin
}

/** Builds the DocumentCard inline menu items */
export function useDocumentCardMenuItems(
  docId: UnpackedHypermediaId,
  doc?: HMResourceFetchResult['document'] | null,
  relocationOrigin?: DocumentCardActionOrigin,
): MenuItemType[] {
  const actions = useDocumentActions()
  const draft = actions.getDraft?.(docId)
  const navigate = useNavigate()
  const {onCopyReference, onPushReference, origin, experiments} = useUniversalAppContext()
  const draftId = actions.getDraftId?.(docId) ?? draft?.id
  const isOwner = actions.selectedAccountUid === docId.uid
  const hasPath = !!docId.path?.length
  const selectedAccountCanWriteSource = isOwner || !!actions.canWriteDocument?.(docId)

  return useMemo(() => {
    const items: MenuItemType[] = []
    if (actions.onEditDocument && isOwner) {
      items.push({
        key: 'edit',
        label: draftId ? 'Resume Editing' : 'Edit',
        icon: <Pencil className="size-4" />,
        onClick: (e) => {
          e?.stopPropagation()
          actions.onEditDocument!(docId, draftId)
        },
      })
    }
    items.push({
      key: 'versions',
      label: 'Versions history',
      icon: <History className="size-4" />,
      onClick: (e) => {
        e?.stopPropagation()
        navigate({
          key: 'document',
          id: docId,
          panel: createDocumentVersionsPanelRoute(docId),
        } as any)
      },
    })
    if (actions.onCopyLink) {
      const copyCanonical = onCopyReference ? () => onCopyReference(docId) : null
      const copyGateway = async () => {
        const gwUrl = getWebCopyLinkHostname(origin)
        const url = createWebHMUrl(docId.uid, {
          path: docId.path,
          version: docId.version,
          latest: docId.latest,
          blockRef: docId.blockRef,
          blockRange: docId.blockRange,
          hostname: gwUrl,
        })
        await copyUrlToClipboardWithFeedback(url, 'Gateway')
        onPushReference?.(docId)
      }
      items.push(
        createCopyLinkMenuItem({
          advanced: experiments?.advancedCopyLinkOptions,
          label: 'Copy link',
          canonical: {copy: copyCanonical},
          gateway: {copy: copyGateway},
          hypermedia: {
            copy: () => copyUrlToClipboardWithFeedback(hmIdToURL(docId), 'Hypermedia'),
          },
        }),
      )
    }
    if (
      actions.onMoveDocument &&
      canShowMoveDocumentAction({
        id: docId,
        selectedAccountUid: actions.selectedAccountUid,
        canWriteSource: selectedAccountCanWriteSource,
      })
    ) {
      items.push({
        key: 'move',
        label: 'Move',
        icon: <Forward className="size-4" />,
        onClick: (e) => {
          e?.stopPropagation()
          actions.onMoveDocument!(docId, relocationOrigin)
        },
      })
    }
    if (actions.onDuplicateDocument && isOwner && !!docId.path?.length) {
      items.push({
        key: 'duplicate',
        label: 'Duplicate document',
        icon: <Copy className="size-4" />,
        onClick: (e) => {
          e?.stopPropagation()
          actions.onDuplicateDocument!(docId)
        },
      })
    }
    if (
      actions.onRepublishDocument &&
      canShowRepublishDocumentAction({id: docId, selectedAccountUid: actions.selectedAccountUid})
    ) {
      items.push({
        key: 'republish',
        label: 'Republish',
        icon: <Split className="size-4" />,
        onClick: (e) => {
          e?.stopPropagation()
          actions.onRepublishDocument!(docId, relocationOrigin)
        },
      })
    }
    if (actions.onExportDocument && doc) {
      items.push({
        key: 'export',
        label: 'Export document',
        icon: <Download className="size-4" />,
        onClick: (e) => {
          e?.stopPropagation()
          actions.onExportDocument!(doc)
        },
      })
    }
    items.push({
      key: 'directory',
      label: 'Sub documents',
      icon: <Layers className="size-4" />,
      onClick: (e) => {
        e?.stopPropagation()
        navigate({key: 'directory', id: docId} as any)
      },
    })
    if (actions.onDeleteDocument && isOwner && hasPath) {
      items.push({
        key: 'delete',
        label: 'Delete document',
        icon: <Trash className="size-4" />,
        variant: 'destructive' as const,
        onClick: (e) => {
          e?.stopPropagation()
          actions.onDeleteDocument!(docId)
        },
      })
    }
    return items
  }, [
    actions,
    docId,
    selectedAccountCanWriteSource,
    hasPath,
    doc,
    isOwner,
    navigate,
    onCopyReference,
    onPushReference,
    origin,
    experiments?.advancedCopyLinkOptions,
    draftId,
    relocationOrigin,
  ])
}

function DocumentCardMenu({docId, doc, relocationOrigin}: DocumentCardMenuProps) {
  const items = useDocumentCardMenuItems(docId, doc, relocationOrigin)
  return items.length ? (
    <OptionsDropdown
      menuItems={items}
      align="end"
      side="top"
      hiddenUntilItemHover
      className="focus-within:opacity-100"
    />
  ) : null
}

/** A document count in a collection row or an embed. Only the discussion count opens a panel. */
export function DocumentAttributeCount({
  kind,
  label,
  value,
  commentTarget,
}: {
  kind: 'children' | 'comments' | 'citations'
  label: string
  value: string | number
  commentTarget?: UnpackedHypermediaId
}) {
  const navigate = useNavigate()
  const Icon = kind === 'children' ? FileText : kind === 'comments' ? MessageSquare : GitCompareArrows
  if (kind === 'comments' && commentTarget) {
    return (
      <Button
        variant="ghost"
        size="sm"
        className="no-window-drag h-auto gap-1 p-1 text-xs"
        title={label}
        aria-label={`View discussions (${value})`}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          navigate({key: 'comments', id: commentTarget})
        }}
      >
        <Icon className="size-3.5" />
        {value}
      </Button>
    )
  }
  return (
    <span className="inline-flex items-center gap-1" title={label}>
      <Icon className="size-3.5" />
      {value}
    </span>
  )
}

/**
 * Shared container className for card-style document representations
 * (published {@link DocumentCard} and unpublished draft placeholders alike).
 */
export function documentCardContainerClassName({
  banner = false,
  hasCover = false,
}: {banner?: boolean; hasCover?: boolean} = {}) {
  return cn(
    'group/item hover:bg-accent dark:hover:bg-accent @container flex w-full overflow-hidden rounded-lg border border-border bg-white shadow-md transition-colors duration-300 dark:bg-black',
    banner && hasCover && 'rounded-xl md:min-h-[240px] lg:min-h-[280px]',
    banner && !hasCover && 'rounded-xl',
  )
}

// Keep the menu and counts at their usual hit sizes in every layout.
const embedCardSizes = {
  S: {
    row: 'gap-3 p-3',
    thumbnail: 'size-8',
    cover: '@md:h-11 @md:w-24',
    icon: 'size-4',
    title: 'text-sm!',
    summary: 'mt-1 text-xs!',
  },
  M: {
    row: 'gap-4 p-4',
    thumbnail: 'size-10',
    cover: '@md:h-14 @md:w-32',
    icon: 'size-5',
    title: 'text-base!',
    summary: 'mt-2 text-sm!',
  },
  L: {
    row: 'gap-5 p-5',
    thumbnail: 'size-14',
    cover: '@md:h-20 @md:w-40',
    icon: 'size-7',
    title: 'text-xl!',
    summary: 'mt-2 text-base!',
  },
} satisfies Record<HMBlockDisplaySize, Record<string, string>>

/** Left-hand thumbnail for a document card: wide cover, square icon, or the document type placeholder. */
export function DocumentCardThumbnail({
  coverImage,
  iconImage,
  kind = 'document',
  variant = 'row',
  embedSize = 'M',
  fill = false,
}: {
  coverImage?: string
  iconImage?: string
  /** Picks the placeholder icon when no image is available. */
  kind?: DocumentKind
  variant?: 'row' | 'banner' | 'compact' | 'embed'
  embedSize?: HMBlockDisplaySize
  /** Fills a fixed thumbnail slot: without a cover, the icon sits centred on a panel the size of a cover. */
  fill?: boolean
}) {
  const imageUrl = useImageUrl()
  if (variant === 'compact' || variant === 'embed') {
    const image = coverImage || iconImage
    const styles = embedCardSizes[embedSize]
    return (
      <div
        className={cn(
          'bg-accent flex shrink-0 items-center justify-center overflow-hidden rounded-lg',
          styles.thumbnail,
          variant === 'embed' && coverImage && styles.cover,
        )}
      >
        {image ? (
          <img src={imageUrl(image, 'S')} alt="" className="size-full object-cover" />
        ) : (
          <DocumentKindIcon
            kind={kind}
            className={cn('text-primary dark:text-brand-4', styles.icon)}
            strokeWidth={1.5}
          />
        )}
      </div>
    )
  }
  if (coverImage) {
    // Cover image. Banner cards keep a half width cover.
    // Regular row cards get a rectangle that stretches
    // vertically to fill the card's row height.
    return (
      <div
        data-testid="document-card-thumbnail"
        className={cn(
          'relative m-3 h-24 shrink-0 overflow-hidden rounded-md @md:m-3 @md:h-auto',
          variant === 'banner' ? '@md:w-1/2' : '@md:w-32',
        )}
      >
        <img className="absolute top-0 left-0 h-full w-full object-cover" src={imageUrl(coverImage, 'L')} alt="" />
      </div>
    )
  }
  if (fill) {
    return (
      <div
        data-testid="document-card-thumbnail"
        className="bg-muted m-3 flex flex-1 items-center justify-center overflow-hidden rounded-md"
      >
        {iconImage ? (
          <img src={imageUrl(iconImage, 'S')} alt="" className="size-14 rounded-md object-cover" />
        ) : (
          <DocumentKindIcon kind={kind} className="text-muted-foreground size-8" strokeWidth={1.5} />
        )}
      </div>
    )
  }
  if (iconImage) {
    // No cover, but the doc has an icon — render it as a square
    // thumbnail aligned top-left next to the title.
    return (
      <div className="bg-muted m-3 flex aspect-square size-12 shrink-0 items-center justify-center overflow-hidden rounded-md @md:size-14">
        <img src={imageUrl(iconImage, 'S')} alt="" className="size-full object-cover" />
      </div>
    )
  }
  // Neither cover nor icon — use the document type placeholder.
  return (
    <div className="bg-muted m-3 flex aspect-square size-12 shrink-0 items-center justify-center rounded-md @md:size-14">
      <DocumentKindIcon kind={kind} className="text-muted-foreground size-6" strokeWidth={1.5} />
    </div>
  )
}

/**
 * Presentational body of a document card: thumbnail, title, summary, badges, and an
 * actions row. Shared by published cards and unpublished draft placeholders; compact
 * rows align their thumbnail, content, and actions horizontally when space allows.
 */
export function DocumentCardShell({
  interactive = false,
  hasCover = false,
  compact = false,
  embedSize = 'M',
  uniformHeight = false,
  thumbnail,
  title,
  summary,
  details,
  badges,
  actionDetails,
  actions,
}: {
  interactive?: boolean
  hasCover?: boolean
  compact?: boolean
  embedSize?: HMBlockDisplaySize
  /**
   * Gives the card a fixed height whatever its cover, summary and badges: 264px stacked, 104px horizontal.
   * Callers clamp the title and summary so the content fits.
   */
  uniformHeight?: boolean
  thumbnail: ReactNode
  title: ReactNode
  summary?: ReactNode
  details?: ReactNode
  badges?: ReactNode
  actionDetails?: ReactNode
  actions?: ReactNode
}) {
  // A card with nothing under its title puts the title and its actions on one row, centred with the thumbnail,
  // instead of pinning the title to the top and the actions to the bottom.
  const inlineActions = !uniformHeight && (compact || (!summary && !details && !actionDetails))
  const raisedClassName =
    'pointer-events-none relative z-10 [&_[role=button]]:pointer-events-auto [&_a]:pointer-events-auto [&_button]:pointer-events-auto'
  // Give the title room before the counts and menu wrap to a second line together.
  const wrapActions = compact && !!actionDetails
  return (
    <div
      className={cn(
        'flex max-w-full min-w-0 flex-1',
        interactive && 'cursor-pointer',
        // Stack items vertically in narrow containers like grid items.
        // Switch to horizontal once the card has room.
        compact ? ['flex-row items-center', embedCardSizes[embedSize].row] : 'flex-col @md:flex-row @md:items-center',
        wrapActions && 'flex-wrap gap-y-2',
        hasCover && !compact && '@md:items-stretch',
        // The card's 1px borders make these 264px and 104px tall.
        uniformHeight && 'h-[262px] @md:h-[102px]',
      )}
    >
      {uniformHeight ? (
        // A thumbnail slot as tall as a cover, so titles line up across stacked cards with and without one.
        // Side by side, the slot is as wide as a cover so titles line up in the same way.
        <div className="flex h-[120px] shrink-0 flex-col @md:h-auto @md:w-[152px] @md:flex-row @md:self-stretch">
          {thumbnail}
        </div>
      ) : (
        thumbnail
      )}
      <div
        className={cn(
          'flex min-h-0 min-w-0 flex-1',
          inlineActions ? 'items-center' : 'flex-col justify-between',
          wrapActions && 'contents',
          uniformHeight && '@md:flex-row @md:items-center',
        )}
      >
        <div
          className={cn(
            !compact && !uniformHeight && 'p-3',
            inlineActions && 'min-w-0 flex-1',
            wrapActions && 'basis-32',
            uniformHeight && 'min-h-0 overflow-hidden px-3 @md:min-w-0 @md:flex-1',
          )}
        >
          {title}
          {uniformHeight ? null : <div className={raisedClassName}>{badges}</div>}
          {summary}
          {uniformHeight ? (
            // Badges and details share one line that clips instead of growing the card.
            <div className={cn(raisedClassName, 'mt-1.5 flex items-center gap-2 overflow-hidden empty:hidden')}>
              {badges}
              {details}
            </div>
          ) : (
            <div className={raisedClassName}>{details}</div>
          )}
        </div>
        <div
          data-testid="document-card-action-row"
          className={cn(
            'flex items-center justify-between pl-3',
            compact ? 'shrink-0' : uniformHeight ? 'shrink-0 pr-2 pb-1 @md:pb-0' : 'py-2 pr-2',
            wrapActions && 'ml-auto max-w-full gap-3 pl-0',
          )}
        >
          <div
            className={cn(
              'pointer-events-none relative z-10 flex items-center gap-3 [&_[role=button]]:pointer-events-auto [&_a]:pointer-events-auto [&_button]:pointer-events-auto',
              wrapActions &&
                'text-muted-foreground flex-wrap justify-end gap-2 text-sm @sm:gap-3 [&_button]:px-1 [&_button]:text-sm [&_button]:text-inherit',
            )}
          >
            {actionDetails}
          </div>
          <div className="pointer-events-none relative z-10 [&_[role=button]]:pointer-events-auto [&_a]:pointer-events-auto [&_button]:pointer-events-auto">
            {actions}
          </div>
        </div>
      </div>
    </div>
  )
}

export function DocumentCard({
  docId,
  route,
  entity,
  metadata,
  firstImageInContent,
  isCollection,
  visibility,
  version,
  interactionSummary: interactionSummaryProp,
  accountsMetadata,
  contributorUids,
  navigate: navigateProp = true,
  titleLinkOnly = false,
  onMouseEnter,
  onMouseLeave,
  banner = false,
  showSummary = false,
  details,
  actionDetails,
  embedded = false,
  embedSize = 'M',
  menu,
  showCommentAction = true,
  uniformHeight = false,
  relocationOrigin,
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  docId: UnpackedHypermediaId
  /** Optional document route for callers that need to preserve an active panel. */
  route?: DocumentRoute
  entity: HMResourceFetchResult | null | undefined
  metadata?: HMDocumentInfo['metadata']
  /** Indexer-derived fallback cover (see HMDocumentInfo.firstImageInContent). */
  firstImageInContent?: HMDocumentInfo['firstImageInContent']
  /** Collection status from the document listing, used for the fallback icon. */
  isCollection?: HMDocumentInfo['isCollection']
  visibility?: HMDocumentInfo['visibility']
  version?: string
  interactionSummary?: HMQueryBlockItemSummary | null
  accountsMetadata?: HMAccountsMetadata
  contributorUids?: string[]
  navigate?: boolean
  titleLinkOnly?: boolean
  onMouseEnter?: (id: UnpackedHypermediaId) => void
  onMouseLeave?: (id: UnpackedHypermediaId) => void
  banner?: boolean
  showSummary?: boolean
  /** Additional document details rendered below the title and summary. */
  details?: ReactNode
  /** Additional details rendered to the left of the card action buttons. */
  actionDetails?: ReactNode
  /** Show the built-in comment action when counts are not supplied by the caller. */
  showCommentAction?: boolean
  /** Card embeds keep counts and actions beside the text in both viewing and editing modes. */
  embedded?: boolean
  embedSize?: HMBlockDisplaySize
  menu?: ReactNode
  /** Keep the same height as sibling cards: one title line, and the summary clamped to fit. Ignored for banners. */
  uniformHeight?: boolean
  relocationOrigin?: DocumentCardActionOrigin
}) {
  const highlighter = useHighlighter()
  const linkProps = useRouteLink(route ?? (docId ? {key: 'document', id: docId} : null))
  const {onClick: routeOnClick, tag: _routeTag, ...linkAttributes} = linkProps
  const navigate = useNavigate()
  const actions = useDocumentActions()
  const draft = actions.getDraft?.(docId)

  const summaryId = useMemo(() => (docId ? hmId(docId.uid, {path: docId.path}) : null), [docId?.uid, docId?.path])
  const interactionSummary = useInteractionSummary(summaryId, {enabled: !interactionSummaryProp})
  const commentCount = showCommentAction
    ? interactionSummaryProp?.comments ?? interactionSummary.data?.comments ?? 0
    : 0
  const childCount = interactionSummaryProp?.children ?? interactionSummary.data?.children ?? 0
  const backlinkCount = interactionSummary.data?.citations ?? 0
  const showEmbedCounts = embedded && (childCount > 0 || commentCount > 0 || backlinkCount > 0)

  const baseMetadata = metadata ?? entity?.document?.metadata
  const resolvedMetadata = draft?.metadata ? {...baseMetadata, ...draft.metadata} : baseMetadata
  const textContent = useMemo(() => {
    if (!showSummary) return null
    if (resolvedMetadata?.summary) {
      return resolvedMetadata.summary
    }
    return plainTextOfContent(entity?.document?.content)
  }, [showSummary, resolvedMetadata, entity?.document?.content])

  const explicitCover = resolvedMetadata?.cover
  const explicitIcon = resolvedMetadata?.icon
  // The indexer precomputes the first content image, delivered as a typed
  // sibling of the card's fast metadata (listing callers). Entity-bearing
  // callers already hold the document, so they derive it from content in
  // hand. Either way a card NEVER fetches a document just for a fallback
  // cover — a doc the indexer hasn't derived yet simply renders coverless
  // until the backfill reindex catches up. An icon suppresses the fallback
  // cover entirely, even if a derived value lingers from before the icon
  // was set.
  const indexedFirstImage = explicitIcon ? undefined : firstImageInContent
  const inHandContent = entity?.document?.content
  const firstContentImage = useMemo(() => {
    if (explicitCover || explicitIcon || indexedFirstImage) return undefined
    if (!inHandContent?.length) return undefined
    const block = findFirstBlock<HMBlockImage>(
      inHandContent,
      (b): b is HMBlockImage => b.type === 'Image' && !!(b as any).link,
    )
    return block?.link || undefined
  }, [explicitCover, explicitIcon, indexedFirstImage, inHandContent])
  const coverImage = explicitCover || indexedFirstImage || firstContentImage
  const iconImage = explicitIcon
  const resolvedVisibility = visibility ?? entity?.document?.visibility
  const isPrivate = resolvedVisibility === 'PRIVATE'
  const doc = entity?.document
  const headCount = getVersionHeads(version ?? doc?.version).length

  // Context-driven state for the inline badges.
  const draftId = actions.getDraftId?.(docId) ?? draft?.id

  const sharedProps = {
    ...highlighter(docId),
    className: documentCardContainerClassName({banner, hasCover: !!coverImage}),
  }
  const uniform = uniformHeight && !banner && !embedded
  const titleClassName = cn(
    'text-foreground font-sans leading-tight! font-bold',
    banner ? 'block text-2xl' : uniform ? 'line-clamp-1 text-lg' : 'line-clamp-2 text-lg',
    embedded && embedCardSizes[embedSize].title,
  )
  const title = resolvedMetadata?.name
  // Raised above the card's stretched link so the lock's tooltip can be pointed at.
  const privacyLock = draftId ? null : (
    <DocumentPrivacyLock
      uid={docId.uid}
      visibility={resolvedVisibility}
      inheritedOnly
      className="relative z-10 ml-1.5 inline-flex align-middle"
    />
  )
  const content = (
    <DocumentCardShell
      interactive={navigateProp}
      compact={embedded}
      embedSize={embedSize}
      hasCover={!!coverImage}
      uniformHeight={uniform}
      thumbnail={
        <DocumentCardThumbnail
          variant={embedded ? 'embed' : banner ? 'banner' : 'row'}
          embedSize={embedSize}
          coverImage={coverImage}
          iconImage={iconImage}
          kind={getDocumentKind({metadata: resolvedMetadata, isCollection, visibility: resolvedVisibility})}
          fill={uniform}
        />
      }
      title={
        titleLinkOnly && linkAttributes.href ? (
          <a
            {...linkAttributes}
            onMouseDown={(e) => {
              e.stopPropagation()
            }}
            onClick={(e) => {
              e.stopPropagation()
              routeOnClick?.(e)
            }}
            className={cn(titleClassName, 'relative z-10 max-w-full cursor-pointer no-underline hover:underline')}
          >
            {title}
            {privacyLock}
          </a>
        ) : (
          <p className={titleClassName}>
            {title}
            {privacyLock}
          </p>
        )
      }
      summary={
        textContent ? (
          <p
            className={cn(
              'text-muted-foreground font-sans',
              !embedded && !banner && 'text-sm',
              uniform ? 'mt-1 line-clamp-2 leading-5 @md:line-clamp-1' : 'mt-2 line-clamp-2',
              embedded && embedCardSizes[embedSize].summary,
            )}
          >
            {textContent}
          </p>
        ) : null
      }
      details={details}
      actionDetails={
        showEmbedCounts ? (
          <>
            {childCount > 0 && <DocumentAttributeCount kind="children" label="Subdocuments" value={childCount} />}
            {commentCount > 0 && (
              <DocumentAttributeCount kind="comments" label="Comments" value={commentCount} commentTarget={docId} />
            )}
            {backlinkCount > 0 && <DocumentAttributeCount kind="citations" label="Backlinks" value={backlinkCount} />}
          </>
        ) : (
          actionDetails
        )
      }
      badges={
        <>
          {contributorUids && contributorUids.length > 0 && accountsMetadata && (
            <FacePile accounts={contributorUids} accountsMetadata={accountsMetadata} />
          )}
          {!!draftId && <DraftBadge />}
          {!draftId && isPrivate && <PrivateBadge size="sm" />}
          {!draftId && headCount > 1 && <MergedBadge count={headCount} size="sm" />}
        </>
      }
      actions={
        <div className="flex items-center gap-1">
          {!embedded && commentCount > 0 && (
            <Tooltip content="View discussions">
              <Button
                size="icon"
                variant="ghost"
                className="no-window-drag flex items-center gap-1"
                onClick={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  navigate({key: 'comments', id: docId})
                }}
              >
                <MessageSquare className="size-3.5" />
                <SizableText size="xs" className="font-sans">
                  {commentCount}
                </SizableText>
              </Button>
            </Tooltip>
          )}
          {menu ?? <DocumentCardMenu docId={docId} doc={doc} relocationOrigin={relocationOrigin} />}
        </div>
      }
    />
  )

  if (navigateProp && linkProps) {
    // Render the root as a div (not an <a>) so nested anchors (FacePile profile
    // links, titleLinkOnly title, attribute links) stay valid HTML. A
    // "stretched link" absolutely positioned over the card carries the
    // navigation; interactive descendants sit above it with relative z-10.
    return (
      <div {...sharedProps} {...props} className={cn(sharedProps.className, 'relative')}>
        {content}
        <a
          {...linkAttributes}
          onClick={routeOnClick}
          aria-label={title || 'Open document'}
          className="absolute inset-0 z-0 rounded-[inherit] focus-visible:outline-2 focus-visible:outline-offset-2"
        />
      </div>
    )
  }

  return (
    <div {...sharedProps} {...props}>
      {content}
    </div>
  )
}
