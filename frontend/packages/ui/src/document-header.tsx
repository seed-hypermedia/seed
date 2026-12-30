import {
  HMDocument,
  HMMetadata,
  HMMetadataPayload,
  HMResourceVisibility,
  UnpackedHypermediaId,
} from '@seed-hypermedia/client/hm-types'
import {abbreviateUid, getProfileName, getSpaceName, useRouteLink} from '@shm/shared'
import {IS_DESKTOP} from '@shm/shared/constants'
import {useAccount} from '@shm/shared/models/entity'
import type {NavRoute} from '@shm/shared/routes'
import {useTx} from '@shm/shared/translation'
import {useNavRoute} from '@shm/shared/utils/navigation'
import {Check, ChevronDown, ListTree, X} from 'lucide-react'
import {ReactNode, useMemo, useState} from 'react'
import {Button} from './button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from './components/dropdown-menu'
import {Container} from './container'
import {DocumentKindIcon, getDocumentKind} from './document-kind-icon'
import {DocumentDate} from './document-date'
import {useHighlighter} from './highlight-context'
import {HMIcon} from './hm-icon'
import {ImagePickerPopover} from './image-picker'
import {AccountAvatar} from './account-avatar'
import {HoverCard, HoverCardContent, HoverCardTrigger} from './hover-card'
import {Home} from './icons'
import {getContextualProfileRoute} from './inline-descriptor'
import {Spinner} from './spinner'
import {SizableText} from './text'
import {Tooltip} from './tooltip'
import {cn} from './utils'

const DOCUMENT_HEADER_COVER_OVERLAP = 120
const HOME_HEADER_COVER_OVERLAP = 64
const DOCUMENT_ICON_HEADER_OVERLAP = 40

export type AuthorPayload = HMMetadataPayload

export type BreadcrumbEntry =
  | {
      id: UnpackedHypermediaId
      metadata: HMMetadata
      isCollection?: boolean
      visibility?: HMResourceVisibility
      isLoading?: boolean
      isNotFound?: boolean
      isTombstone?: boolean
      isError?: boolean
      /** Set on the last crumb when the current page is an unpublished local draft. */
      isUnpublishedDraft?: boolean
      /** Local draft route target for unpublished breadcrumb sections. */
      draftId?: string
      fallbackName?: string
    }
  | {label: string}

export function DocumentHeader({
  docId,
  docMetadata,
  authors = [],
  updateTime = null,
  siteUrl,
  documentTools,
  showTitle = true,
  showByline = true,
  isHomeDocument = !docId?.path?.length,
  children,
  onRemoveIcon,
  onChangeIcon,
  mobileBylineAction,
  titleAccessory,
  flushByline = false,
}: {
  docId: UnpackedHypermediaId | null
  docMetadata: HMMetadata | null
  authors: AuthorPayload[]
  updateTime: HMDocument['updateTime'] | null
  siteUrl?: string
  documentTools?: React.ReactNode
  visibility?: HMResourceVisibility
  version?: HMDocument['version'] | null
  showTitle?: boolean
  /** Show the authors/date/siteUrl row. Metadata actions remain available when hidden (e.g. home documents). */
  showByline?: boolean
  /** Includes new home drafts whose temporary route has a non-root path. */
  isHomeDocument?: boolean
  children?: React.ReactNode
  onRemoveIcon?: () => void
  /** Replaces the document icon with an image chosen in the icon picker. */
  onChangeIcon?: (file: File) => Promise<void>
  mobileBylineAction?: React.ReactNode
  /** Small affordance rendered to the right of the document name (e.g. the Schema button). */
  titleAccessory?: React.ReactNode
  /** Removes the divider and bottom padding beneath the author/date row. */
  flushByline?: boolean
}) {
  const hasCover = useMemo(() => !!docMetadata?.cover, [docMetadata])
  const hasIcon = useMemo(() => !!docMetadata?.icon, [docMetadata])
  const [iconPickerOpen, setIconPickerOpen] = useState(false)
  const coverOverlap = isHomeDocument ? HOME_HEADER_COVER_OVERLAP : DOCUMENT_HEADER_COVER_OVERLAP
  const highlighter = useHighlighter()
  const displayAuthors = useMemo(() => {
    const seen = new Set<string>()
    return authors.filter((author) => {
      const key = author.id.id
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }, [authors])
  const displayAuthorName = docMetadata?.displayAuthor?.trim() || null

  return (
    <Container
      className={cn(
        'dark:bg-background relative w-full rounded-lg bg-white',
        isHomeDocument
          ? cn('px-4 pt-4 pb-4 md:px-8 md:pb-6', hasCover ? 'md:pt-6' : 'md:pt-15')
          : hasCover
            ? 'pt-2'
            : 'pt-2 md:pt-15',
        isHomeDocument && hasCover && 'rounded-b-none',
      )}
      style={{
        marginTop: hasCover ? -coverOverlap : 0,
        // A title-only home must still reach the bottom of the cover.
        minHeight: isHomeDocument && hasCover ? coverOverlap : undefined,
      }}
    >
      <div className="flex flex-col gap-2 md:gap-4">
        {docId && hasIcon ? (
          <div
            className={cn('group/icon relative flex w-fit', isHomeDocument ? 'mb-2 md:mb-0' : '-mb-2 md:-mb-4')}
            style={{
              marginTop: hasCover ? -DOCUMENT_ICON_HEADER_OVERLAP : 0,
            }}
          >
            {onChangeIcon ? (
              <ImagePickerPopover
                kind="icon"
                open={iconPickerOpen}
                onOpenChange={setIconPickerOpen}
                onFile={onChangeIcon}
                onRemove={onRemoveIcon}
              >
                <button
                  type="button"
                  aria-label="Change document icon"
                  className="focus-visible:ring-ring/50 rounded-full outline-none focus-visible:ring-[3px] active:scale-[0.98]"
                >
                  <HMIcon size={100} id={docId} name={docMetadata?.name} icon={docMetadata?.icon} />
                </button>
              </ImagePickerPopover>
            ) : (
              <HMIcon size={100} id={docId} name={docMetadata?.name} icon={docMetadata?.icon} />
            )}
            {onRemoveIcon ? (
              <Button
                type="button"
                variant="ghost"
                size="iconSm"
                aria-label="Remove document icon"
                className="absolute -top-2 -right-2 z-20 size-7 rounded-full bg-black/40 text-white opacity-100 shadow-sm backdrop-blur-sm transition-opacity hover:bg-black/60 md:pointer-events-none md:opacity-0 md:group-hover/icon:pointer-events-auto md:group-hover/icon:opacity-100 md:focus-visible:pointer-events-auto md:focus-visible:opacity-100"
                onClick={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  onRemoveIcon()
                }}
              >
                <X className="size-3.5" />
              </Button>
            ) : null}
          </div>
        ) : null}
        {children ? (
          titleAccessory ? (
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">{children}</div>
              <div className="pt-2">{titleAccessory}</div>
            </div>
          ) : (
            children
          )
        ) : (
          <>
            {showTitle && (
              <div className="flex items-center gap-3">
                <SizableText
                  className={cn(
                    'hm-document-title min-w-0 max-md:leading-tight',
                    isHomeDocument ? 'text-3xl md:text-5xl lg:text-6xl' : 'text-2xl md:text-4xl lg:text-5xl',
                  )}
                  weight="bold"
                  {...highlighter(docId)}
                >
                  {isHomeDocument ? docMetadata?.intro || getSpaceName(docMetadata) : docMetadata?.name}
                </SizableText>
                {titleAccessory}
              </div>
            )}
            {docMetadata?.summary ? (
              <span className={cn('text-muted-foreground font-sans', isHomeDocument ? 'text-2xl' : 'text-xl')}>
                {docMetadata?.summary}
              </span>
            ) : null}
          </>
        )}
        {showByline ? (
          <div className={cn('flex flex-col gap-2', !flushByline && 'pb-2 md:pb-4')}>
            {siteUrl ? <SiteURLButton siteUrl={siteUrl} /> : null}
            <div className="flex flex-1 items-center justify-between gap-3">
              <div className="hidden flex-1 flex-wrap items-center gap-3 md:flex">
                {displayAuthorName ? (
                  <>
                    <p className="text-sm font-bold">
                      <DisplayAuthorByline name={displayAuthorName} authors={displayAuthors} siteUid={docId?.uid} />
                    </p>
                    <div className="bg-border h-6 w-px" />
                  </>
                ) : displayAuthors.length ? (
                  <>
                    <p className="text-sm font-bold">
                      {displayAuthors.flatMap((a, index) => {
                        return [
                          <AuthorLink id={a.id} key={a.id.id} siteUid={docId?.uid} />,
                          index !== displayAuthors.length - 1 ? (
                            index === displayAuthors.length - 2 ? (
                              <SizableText key={`${a.id.id}-and`} size="xs" weight="bold">
                                {' & '}
                              </SizableText>
                            ) : (
                              <SizableText size="xs" key={`${a.id.id}-comma`} weight="bold">
                                {', '}
                              </SizableText>
                            )
                          ) : null,
                        ]
                      })}
                    </p>
                    <div className="bg-border h-6 w-px" />
                  </>
                ) : null}
                {updateTime ? <DocumentDate metadata={docMetadata || undefined} updateTime={updateTime} /> : null}
              </div>
              <div className="flex min-w-0 flex-1 items-center gap-2 md:hidden">
                {displayAuthorName ? (
                  <p className="min-w-0 truncate text-xs font-medium">
                    <DisplayAuthorByline name={displayAuthorName} authors={displayAuthors} siteUid={docId?.uid} />
                  </p>
                ) : displayAuthors.length ? (
                  <>
                    <div className="flex shrink-0 items-center -space-x-2">
                      {displayAuthors.slice(0, 3).map((author) => (
                        <div
                          key={author.id.id}
                          className="dark:border-background dark:bg-background size-5 overflow-hidden rounded-full border-2 border-white bg-white"
                        >
                          <AccountAvatar
                            id={author.id}
                            name={author.metadata?.name}
                            icon={author.metadata?.icon}
                            size={20}
                            siteUid={docId?.uid}
                          />
                        </div>
                      ))}
                    </div>
                    <p className="min-w-0 truncate text-xs font-medium">
                      <AuthorLink id={displayAuthors[0]!.id} siteUid={docId?.uid} />
                      {displayAuthors.length > 1 ? ` & ${displayAuthors.length - 1} others` : null}
                    </p>
                  </>
                ) : null}
                {(displayAuthorName || displayAuthors.length) && updateTime ? (
                  <SizableText size="xs" className="shrink-0" aria-hidden="true">
                    ·
                  </SizableText>
                ) : null}
                {updateTime ? <DocumentDate metadata={docMetadata || undefined} updateTime={updateTime} /> : null}
              </div>
              {mobileBylineAction}
            </div>
          </div>
        ) : mobileBylineAction ? (
          <div className="flex justify-end md:hidden">{mobileBylineAction}</div>
        ) : null}
      </div>
      {documentTools}
    </Container>
  )
}

/**
 * Byline for a document whose `displayAuthor` metadata overrides the signing accounts.
 * Shown in brand color like an overridden publish date; hovering reveals who actually signed it.
 */
function DisplayAuthorByline({name, authors, siteUid}: {name: string; authors: AuthorPayload[]; siteUid?: string}) {
  const tx = useTx()
  return (
    <HoverCard>
      <HoverCardTrigger>
        <SizableText color="brand" className="cursor-default">
          {name}
        </SizableText>
      </HoverCardTrigger>
      <HoverCardContent>
        <div className="flex flex-col items-center justify-center gap-2">
          <SizableText size="sm" className="brand">
            {tx('Author')}: {name}
          </SizableText>
          {authors.length ? (
            <SizableText size="sm" color="muted">
              {tx('Signed by')}:{' '}
              {authors.map((author, index) => (
                <span key={author.id.id}>
                  {index > 0 ? ', ' : null}
                  <AuthorLink id={author.id} siteUid={siteUid} />
                </span>
              ))}
            </SizableText>
          ) : null}
        </div>
      </HoverCardContent>
    </HoverCard>
  )
}

/** Renders a clickable author name with a spinner while the account is loading. */
function AuthorLink({id, siteUid}: {id: UnpackedHypermediaId; siteUid?: string}) {
  const currentRoute = useNavRoute()
  const account = useAccount(id.uid, {subscribe: true})
  const linkProps = useRouteLink(getContextualProfileRoute(currentRoute, id, siteUid))
  const isLoading = account.isLoading
  const resolvedName = account.data?.metadata?.name
  const displayName = isLoading ? abbreviateUid(id.uid) : getProfileName(account.data?.metadata)
  return (
    <a
      {...linkProps}
      className={`no-underline underline-offset-4 hover:underline ${resolvedName ? '' : 'text-muted-foreground'}`}
    >
      {displayName}
      {isLoading ? (
        <span className="ml-1">
          <Spinner size="small" />
        </span>
      ) : null}
    </a>
  )
}

/**
 * Renders the document's location trail, ending with the current document as
 * non-navigable text. A lone crumb still renders: it is the home document.
 */
export function Breadcrumbs({breadcrumbs, className}: {breadcrumbs: BreadcrumbEntry[]; className?: string}) {
  if (breadcrumbs.length === 0) return null

  const [first, ...rest] = breadcrumbs
  const lastIndex = breadcrumbs.length - 1

  return (
    <nav aria-label="Breadcrumb" className={cn('text-muted-foreground flex min-w-0 items-center', className)}>
      <ol className="flex min-w-0 items-center gap-2">
        {first && 'id' in first ? (
          <li className="flex shrink-0 items-center">
            <HomeBreadcrumb crumb={first} isCurrent={lastIndex === 0} />
          </li>
        ) : first && 'label' in first ? (
          <li className="flex min-w-0 items-center">
            <span
              aria-current={lastIndex === 0 ? 'page' : undefined}
              className="min-w-0 truncate text-xs whitespace-nowrap"
            >
              {first.label}
            </span>
          </li>
        ) : null}
        {rest.map((crumb, i) => {
          const index = i + 1
          const key = 'id' in crumb ? crumb.id.id : `label-${i}`
          const isCurrent = index === lastIndex
          return (
            <li key={key} className="flex min-w-0 items-center gap-2">
              <SizableText aria-hidden="true" color="muted" size="xs" className="shrink-0">
                {'>'}
              </SizableText>
              {'id' in crumb ? (
                <BreadcrumbLink crumb={crumb} isCurrent={isCurrent} />
              ) : (
                <span
                  aria-current={isCurrent ? 'page' : undefined}
                  className="min-w-0 truncate text-xs whitespace-nowrap"
                >
                  {crumb.label}
                </span>
              )}
            </li>
          )
        })}
      </ol>
    </nav>
  )
}

type DocumentBreadcrumbEntry = Extract<BreadcrumbEntry, {id: any}>

/** Compact access to the same hierarchy shown by the inline breadcrumbs. */
export function DocumentPathMenu({breadcrumbs}: {breadcrumbs: BreadcrumbEntry[]}) {
  if (breadcrumbs.length < 2) return null

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="outline" aria-label="Document path" className="gap-1 px-2">
          <ListTree className="size-4" />
          <ChevronDown className="size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" collisionPadding={16} className="w-80 max-w-[calc(100vw-2rem)] p-1.5">
        <DropdownMenuLabel className="text-muted-foreground px-2 py-2 text-xs">Document path</DropdownMenuLabel>
        {breadcrumbs.map((crumb, depth) => {
          const isCurrent = depth === breadcrumbs.length - 1
          return 'id' in crumb ? (
            depth === 0 ? (
              <HomeBreadcrumb key={depth} crumb={crumb} isCurrent={isCurrent} menuDepth={depth} />
            ) : (
              <BreadcrumbLink key={depth} crumb={crumb} isCurrent={isCurrent} menuDepth={depth} />
            )
          ) : (
            <PathMenuItem key={depth} depth={depth} isCurrent={isCurrent}>
              <span className="truncate">{crumb.label}</span>
            </PathMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function PathMenuItem({
  depth,
  isCurrent,
  linkProps,
  icon,
  children,
}: {
  depth: number
  isCurrent: boolean
  linkProps?: React.AnchorHTMLAttributes<HTMLAnchorElement>
  icon?: ReactNode
  children: ReactNode
}) {
  const content = (
    <>
      <span className="flex size-4 shrink-0 items-center justify-center">{icon}</span>
      <span data-path-label="" className="min-w-0 flex-1 truncate">
        {children}
      </span>
      {isCurrent ? <Check className="size-4" aria-hidden /> : null}
    </>
  )
  const className = cn(
    'min-h-10 min-w-0 gap-2.5 text-sm',
    isCurrent && 'bg-accent/50 font-semibold data-[disabled]:opacity-100',
  )
  const style = {paddingLeft: 8 + Math.min(depth, 6) * 12}
  return (
    <DropdownMenuItem asChild disabled={isCurrent || !linkProps} className={className} style={style}>
      {isCurrent || !linkProps ? (
        <div aria-current={isCurrent ? 'page' : undefined}>{content}</div>
      ) : (
        <a {...linkProps}>{content}</a>
      )}
    </DropdownMenuItem>
  )
}

function HomeBreadcrumb({
  crumb,
  isCurrent,
  menuDepth,
}: {
  crumb: DocumentBreadcrumbEntry
  isCurrent: boolean
  menuDepth?: number
}) {
  const linkProps = useRouteLink({key: 'document', id: crumb.id})
  if (menuDepth !== undefined) {
    return (
      <PathMenuItem depth={menuDepth} isCurrent={isCurrent} linkProps={linkProps} icon={<Home className="size-4" />}>
        Home
      </PathMenuItem>
    )
  }
  if (isCurrent) {
    return (
      <span aria-current="page" className="text-muted-foreground flex items-center gap-1">
        <Home className="size-3" />
      </span>
    )
  }
  return (
    <a {...linkProps} className="text-muted-foreground flex items-center gap-1 no-underline hover:underline">
      <Home className="size-3" />
    </a>
  )
}

function BreadcrumbLink({
  crumb,
  isCurrent,
  menuDepth,
}: {
  crumb: DocumentBreadcrumbEntry
  isCurrent: boolean
  menuDepth?: number
}) {
  const route: NavRoute =
    crumb.draftId && IS_DESKTOP ? {key: 'draft', id: crumb.draftId} : {key: 'document', id: crumb.id}
  const linkProps = useRouteLink(route)
  const title = crumb.metadata?.name
  const fallbackName = crumb.fallbackName || crumb.id.path?.at(-1) || crumb.id.uid.slice(0, 8)
  const displayName = title || fallbackName

  const renderText = (className: string, label: ReactNode = displayName) =>
    menuDepth !== undefined ? (
      <PathMenuItem
        depth={menuDepth}
        isCurrent={isCurrent}
        linkProps={linkProps}
        icon={<DocumentKindIcon kind={getDocumentKind(crumb)} className="size-4" />}
      >
        <span className={cn('block', className, 'text-sm')}>{label}</span>
      </PathMenuItem>
    ) : isCurrent ? (
      <span aria-current="page" className={className}>
        {label}
      </span>
    ) : (
      <a {...linkProps} className={`${className} no-underline hover:underline`}>
        {label}
      </a>
    )

  if (crumb.isLoading) {
    const content = (
      <>
        {title || 'Loading…'}
        <Spinner size="small" />
      </>
    )
    const className = 'text-muted-foreground flex min-w-0 items-center gap-1 truncate text-xs whitespace-nowrap'
    return renderText(className, content)
  }

  if (crumb.isTombstone) {
    return (
      <Tooltip content="This document has been deleted">
        {renderText('min-w-0 truncate text-xs whitespace-nowrap text-red-500')}
      </Tooltip>
    )
  }

  if (crumb.isUnpublishedDraft) {
    return (
      <Tooltip content="This document is a draft and has not been published yet — its URL is private to you.">
        {renderText('text-muted-foreground min-w-0 truncate text-xs whitespace-nowrap italic')}
      </Tooltip>
    )
  }

  if (crumb.isNotFound) {
    return (
      <Tooltip content="Document not found on the network">
        {renderText('min-w-0 truncate text-xs whitespace-nowrap text-red-500')}
      </Tooltip>
    )
  }

  if (crumb.isError) {
    return (
      <Tooltip content="Failed to load this document">
        {renderText('min-w-0 truncate text-xs whitespace-nowrap text-red-500')}
      </Tooltip>
    )
  }

  if (!crumb.metadata?.name) {
    return renderText('text-muted-foreground min-w-0 truncate text-xs whitespace-nowrap')
  }

  return renderText('min-w-0 truncate overflow-hidden text-xs whitespace-nowrap', crumb.metadata.name)
}

function SiteURLButton({siteUrl, onSiteUrlClick}: {siteUrl: string; onSiteUrlClick?: (url: string) => void}) {
  return (
    <SizableText
      size="sm"
      className="no-underline underline-offset-4 hover:underline"
      onClick={() => onSiteUrlClick?.(siteUrl)}
    >
      {siteUrl}
    </SizableText>
  )
}
