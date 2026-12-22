import {normalizeDate} from '@shm/shared/utils/date'
import type {HMBlockNode, HMComment, HMRawCitation} from '@seed-hypermedia/client/hm-types'
import {getBlockText, hmId, type NavRoute, UNKNOWN_PROFILE_NAME, unpackHmId, useUniversalAppContext} from '@shm/shared'
import type {CitationClickPosition, CitationFragmentHighlight, CitationSource} from '@shm/shared/document-content-props'
import {useAccountsMetadata, useResource, useResources} from '@shm/shared/models/entity'
import {hmIdToURL, parseFragment, routeToUrl} from '@shm/shared/utils/entity-id-url'
import {useNavigate, useNavRoute} from '@shm/shared/utils/navigation'
import {useQuery} from '@tanstack/react-query'
import {FileText, MessageSquare} from 'lucide-react'
import {useCallback, useMemo, useRef, useState} from 'react'
import {Popover, PopoverAnchor, PopoverContent} from './components/popover'
import {HMIcon} from './hm-icon'
import {getBlockNodeById} from './blocks-content-utils'

type CitationSourceClick = CitationClickPosition & {citations: CitationSource[]}

function sourceTypeKind(sourceType?: string): CitationSource['sourceType'] {
  const normalized = sourceType?.toLowerCase() ?? ''
  if (normalized.startsWith('doc/') || normalized === 'ref') return 'document'
  if (normalized.startsWith('comment/') || normalized === 'comment') return 'comment'
  return 'unknown'
}

function sourceCommentId(source?: string): string | null {
  if (!source) return null
  const unpacked = unpackHmId(source)
  if (!unpacked) return null
  return [unpacked.uid, ...(unpacked.path ?? [])].join('/')
}

export function normalizeCitationSources(citations: HMRawCitation[] | undefined): CitationSource[] {
  return (citations ?? []).flatMap((citation, index) => {
    const fragment = parseFragment(citation.targetFragment ?? null)
    if (!fragment?.blockId) {
      return []
    }

    const kind = sourceTypeKind(citation.sourceType || citation.citationType)
    const sourceId = unpackHmId(citation.source) ?? null
    if (!sourceId || kind === 'unknown') return []
    const sourceDocumentId =
      kind === 'comment' ? unpackHmId(citation.sourceDocument || citation.source) ?? sourceId : sourceId
    const sourceBlockId = citation.citationType?.toLowerCase().startsWith('metadata/')
      ? null
      : citation.sourceContext?.trim() || null

    return [
      {
        id: `${citation.source || 'unknown'}:${citation.targetFragment || ''}:${citation.sourceContext || ''}:${index}`,
        targetBlockId: fragment.blockId,
        targetRange:
          fragment.start != null && fragment.end != null && fragment.end > fragment.start
            ? {start: fragment.start, end: fragment.end}
            : undefined,
        sourceType: kind,
        sourceId:
          kind === 'document' && sourceId
            ? {
                ...sourceId,
                version: sourceId.version,
                blockRef: sourceBlockId,
                blockRange: sourceBlockId ? {expanded: true} : null,
              }
            : sourceId,
        sourceDocumentId,
        sourceBlockId,
        sourceCommentId: kind === 'comment' ? sourceCommentId(citation.source) : null,
        sourceAuthorUid: citation.sourceBlob?.author || sourceId?.uid || null,
        targetBlockRevision: citation.targetBlockRevision || null,
        raw: citation,
      },
    ]
  })
}

function blockNodeText(node: HMBlockNode): string {
  const ownText = node.block ? getBlockText(node.block) : ''
  const childText = (node.children ?? []).map(blockNodeText).join(' ')
  return `${ownText} ${childText}`.trim()
}

function commentPreviewText(comment: HMComment | undefined): string {
  if (!comment) return 'Loading comment…'
  const text = comment.content.map(blockNodeText).join(' ').replace(/\s+/g, ' ').trim()
  if (!text) return 'Comment'
  if (text.length <= 50) return text
  return `${text.slice(0, 50).trimEnd()}…`
}

function documentCitationTitle(citation: CitationSource, resource?: ReturnType<typeof useResource>['data']) {
  if (resource?.type === 'document')
    return resource.document?.metadata?.name || citation.sourceId?.path?.join('/') || 'Untitled document'
  return citation.sourceId?.path?.join('/') || citation.sourceId?.uid || 'Document citation'
}

function documentCitationPreview(citation: CitationSource, resource?: ReturnType<typeof useResource>['data']) {
  if (resource?.type !== 'document' || !resource.document) return undefined
  const block = citation.sourceBlockId
    ? getBlockNodeById(resource.document.content, citation.sourceBlockId)
    : resource.document.content[0]
  return block ? blockNodeText(block).replace(/\s+/g, ' ').trim().slice(0, 200) : undefined
}

function CitationSourcePopover({
  click,
  onClose,
  onCitationSelect,
  restoreFocus,
}: {
  click: CitationSourceClick
  onClose: () => void
  restoreFocus: () => void
  onCitationSelect: (citation: CitationSource) => void
}) {
  const {universalClient} = useUniversalAppContext()
  const documentCitations = click.citations.filter(
    (citation) => citation.sourceType === 'document' && citation.sourceId,
  )
  const documentResources = useResources(
    documentCitations.map((citation) => citation.sourceId),
    {enabled: documentCitations.length > 0},
  )
  const sourceDocumentIds = Array.from(
    new Map(
      click.citations
        .filter((citation) => citation.sourceType === 'comment' && citation.sourceDocumentId)
        .map((citation) => [citation.sourceDocumentId!.id, citation.sourceDocumentId!]),
    ).values(),
  )
  const commentsQuery = useQuery({
    queryKey: ['citation-fragment-comment-previews', sourceDocumentIds.map((id) => id.id).join('|')],
    queryFn: async () => {
      const entries = await Promise.all(
        sourceDocumentIds.map(async (id) => {
          const result = await universalClient.request('ListComments', {targetId: id})
          return [id.id, result] as const
        }),
      )
      return Object.fromEntries(entries)
    },
    enabled: sourceDocumentIds.length > 0,
  })
  const accountMetadata = useAccountsMetadata(
    Array.from(
      new Set(click.citations.map((citation) => citation.sourceAuthorUid).filter((uid): uid is string => !!uid)),
    ),
  )
  const documentResourceByCitation = new Map(
    documentCitations.map((citation, index) => [citation.id, documentResources[index]?.data]),
  )

  return (
    <Popover open onOpenChange={(open) => !open && onClose()}>
      <PopoverAnchor asChild>
        <span
          className="pointer-events-none fixed z-50 size-px"
          style={{left: click.clientX, top: click.clientY}}
          aria-hidden="true"
        />
      </PopoverAnchor>
      <PopoverContent
        aria-label="References"
        align="start"
        side="bottom"
        className="max-h-80 w-80 overflow-y-auto p-2"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          restoreFocus()
        }}
      >
        <div className="flex flex-col gap-1">
          <div className="text-muted-foreground px-2 py-1 text-xs font-medium">
            References ({click.citations.length})
          </div>
          {click.citations.map((citation) => {
            const commentData = citation.sourceDocumentId
              ? commentsQuery.data?.[citation.sourceDocumentId.id]
              : undefined
            const comment = commentData?.comments?.find((item: HMComment) => item.id === citation.sourceCommentId)
            const authorUid = comment?.author || citation.sourceAuthorUid || undefined
            const author = authorUid ? commentData?.authors?.[authorUid] || accountMetadata.data[authorUid] : null
            const preview = documentCitationPreview(citation, documentResourceByCitation.get(citation.id))
            return (
              <button
                key={citation.id}
                type="button"
                className="hover:bg-accent flex w-full items-start gap-2 rounded-md px-2 py-2 text-left"
                onClick={() => onCitationSelect(citation)}
              >
                {citation.sourceType === 'comment' ? (
                  <>
                    {authorUid ? (
                      <HMIcon
                        id={hmId(authorUid)}
                        name={author?.metadata?.name}
                        icon={author?.metadata?.icon}
                        size={24}
                      />
                    ) : (
                      <div className="bg-muted size-6 shrink-0 rounded-full" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="text-muted-foreground flex items-center gap-1 text-xs">
                        <MessageSquare className="size-3 shrink-0" aria-hidden="true" />
                        <span className="truncate">
                          Comment · {author?.metadata?.name || authorUid || UNKNOWN_PROFILE_NAME}
                        </span>
                      </div>
                      <div className="line-clamp-2 text-sm">{commentPreviewText(comment)}</div>
                    </div>
                  </>
                ) : (
                  <>
                    <FileText className="text-muted-foreground mt-0.5 size-5 shrink-0" aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <div className="text-muted-foreground text-xs">Document</div>
                      <div className="truncate text-sm font-medium">
                        {documentCitationTitle(citation, documentResourceByCitation.get(citation.id))}
                      </div>
                      {preview ? <div className="text-muted-foreground line-clamp-2 text-sm">{preview}</div> : null}
                    </div>
                  </>
                )}
              </button>
            )
          })}
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** One destination per comment or citing document block, keeping the newest record. */
export function uniqueCitationSources(citations: CitationSource[]): CitationSource[] {
  const sources = new Map<string, CitationSource>()
  for (const citation of citations) {
    const key = JSON.stringify([
      citation.sourceType,
      citation.sourceId?.id,
      citation.sourceType === 'document' ? citation.sourceBlockId : null,
    ])
    const previous = sources.get(key)
    if (
      !previous ||
      (normalizeDate(citation.raw.sourceBlob?.createTime)?.getTime() ?? 0) >
        (normalizeDate(previous.raw.sourceBlob?.createTime)?.getTime() ?? 0)
    )
      sources.set(key, citation)
  }
  return Array.from(sources.values())
}

/** The shared source chooser for text highlights, superscripts, and block citation actions. */
export function useCitationSourceNavigation(citations: HMRawCitation[] | undefined) {
  const route = useNavRoute()
  const navigate = useNavigate()
  const {origin: appOrigin, originHomeId, openRouteNewWindow, openUrl} = useUniversalAppContext()
  const [click, setClick] = useState<CitationSourceClick | null>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const sources = useMemo(() => normalizeCitationSources(citations), [citations])
  const fragmentHighlights = useMemo(
    () => sources.filter((source): source is CitationFragmentHighlight => !!source.targetRange),
    [sources],
  )
  const byBlock = useMemo(() => {
    const groups: Record<string, CitationSource[]> = {}
    for (const source of sources) (groups[source.targetBlockId] ??= []).push(source)
    return Object.fromEntries(Object.entries(groups).map(([id, entries]) => [id, uniqueCitationSources(entries)]))
  }, [sources])
  const blockCitations = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(byBlock).map(([id, entries]) => [
          id,
          {
            comments: entries.filter((entry) => entry.sourceType === 'comment').length,
            citations: entries.filter((entry) => entry.sourceType === 'document').length,
          },
        ]),
      ),
    [byBlock],
  )
  const selectCitation = useCallback(
    (citation: CitationSource) => {
      setClick(null)
      if (citation.sourceType === 'comment' && citation.sourceDocumentId && citation.sourceCommentId) {
        if (route.key !== 'document' && route.key !== 'feed') return
        navigate({
          ...route,
          panel: {
            key: 'comments',
            id: citation.sourceDocumentId,
            openComment: citation.sourceCommentId,
          },
        })
        return
      }

      if (citation.sourceType === 'document' && citation.sourceId) {
        const sourceRoute: NavRoute = {
          key: 'document',
          id: {
            ...citation.sourceId,
            blockRef: citation.sourceBlockId,
            blockRange: citation.sourceBlockId ? {expanded: true} : null,
          },
        }
        if (openRouteNewWindow) {
          openRouteNewWindow(sourceRoute)
        } else {
          const href = routeToUrl(sourceRoute, {hostname: appOrigin, originHomeId}) || hmIdToURL(sourceRoute.id)
          openUrl(href, true)
        }
      }
    },
    [appOrigin, navigate, openRouteNewWindow, openUrl, originHomeId, route],
  )

  const onCitationClick = useCallback(
    (click: CitationSourceClick) => {
      const unique = uniqueCitationSources(click.citations)
      const [singleCitation] = unique
      if (!singleCitation) return
      if (unique.length === 1) {
        selectCitation(singleCitation)
        return
      }
      trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      setClick({...click, citations: unique})
    },
    [selectCitation],
  )

  const onBlockCitationClick = useCallback(
    (blockId?: string | null, position?: CitationClickPosition) => {
      if (!blockId) return
      onCitationClick({
        citations: byBlock[blockId] ?? [],
        clientX: position?.clientX ?? 0,
        clientY: position?.clientY ?? 0,
      })
    },
    [byBlock, onCitationClick],
  )
  const close = useCallback(() => setClick(null), [])
  return {
    blockCitations,
    fragmentHighlights,
    onBlockCitationClick,
    onCitationClick,
    close,
    popover: click ? (
      <CitationSourcePopover
        click={click}
        onClose={close}
        onCitationSelect={selectCitation}
        restoreFocus={() => trigger.current?.focus({preventScroll: true})}
      />
    ) : null,
  }
}
