import {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {getRoutePanel, type DocumentPanelRoute, type DocumentRoute, type NavRoute} from '@shm/shared'
import {useRouteLink} from '@shm/shared/routing'
import {packHmId} from '@shm/shared/utils/entity-id-url'
import {useNavRoute} from '@shm/shared/utils/navigation'
import {ChevronDown, ChevronUp} from 'lucide-react'
import {HTMLAttributes, MouseEvent, PropsWithChildren, ReactNode, useMemo, useRef} from 'react'
import {blockStyles} from './blocks-content-utils'
import './blocks-content.css'
import {Button} from './button'
import {useHighlighter} from './highlight-context'
import {Tooltip} from './tooltip'
import {cn} from './utils'

function isInteractiveEmbedClickTarget(event: MouseEvent<HTMLElement>) {
  const target = event.target as HTMLElement | null
  if (!target?.closest) return false

  const embedEl = target.closest('[data-content-type="embed"]')
  const interactiveEl = target.closest(
    'a[href], .link[href], button, input, textarea, select, [role="button"], [data-embed-interactive]',
  )

  return !!interactiveEl && interactiveEl !== embedEl
}

/**
 * Builds a document route for an embed while retaining the currently active panel.
 * When `options.keepVersion` is true, same-document block references keep the embed's
 * pinned version instead of dropping it onto the current (latest) route — used when the
 * referenced block no longer exists in the latest version.
 */
export function getEmbedDocumentRoute(
  id: UnpackedHypermediaId,
  currentRoute: NavRoute,
  options: {keepVersion?: boolean} = {},
): DocumentRoute {
  const keepVersionId = (routeId: UnpackedHypermediaId) => ({
    ...routeId,
    version: id.version,
    latest: false,
    blockRef: id.blockRef,
    blockRange: id.blockRange,
  })
  if (currentRoute.key === 'comments' && currentRoute.openComment) {
    return {
      key: 'document',
      id:
        currentRoute.id.id === id.id && id.blockRef
          ? options.keepVersion
            ? keepVersionId(currentRoute.id)
            : {...currentRoute.id, blockRef: id.blockRef, blockRange: id.blockRange}
          : id,
      panel: {
        key: 'comments',
        id: currentRoute.id,
        openComment: currentRoute.openComment,
        replyCommentId: currentRoute.replyCommentId,
      },
    }
  }
  if (currentRoute.key === 'document' && currentRoute.id.id === id.id) {
    return id.blockRef
      ? {
          ...currentRoute,
          id: options.keepVersion
            ? keepVersionId(currentRoute.id)
            : {...currentRoute.id, blockRef: id.blockRef, blockRange: id.blockRange},
        }
      : currentRoute
  }
  const panel = getRoutePanel(currentRoute) as DocumentPanelRoute | null
  return panel ? {key: 'document', id, panel} : {key: 'document', id}
}

/** Source navigation and quote frame shared by all embed presentations. */
export function EmbedWrapper({
  id,
  parentBlockId,
  children,
  depth,
  viewType = 'Content',
  hideBorder = false,
  isRange = false,
  route,
  openOnClick = true,
  keepVersion = false,
  ...props
}: PropsWithChildren<
  {
    id?: UnpackedHypermediaId
    parentBlockId: string | null
    depth?: number
    viewType?: 'Content' | 'Card' | 'Comments' | 'Link'
    hideBorder?: boolean
    isRange?: boolean
    route?: NavRoute
    openOnClick?: boolean
    /** Keep the route id's pinned version when it targets the currently shown document. */
    keepVersion?: boolean
  } & Omit<HTMLAttributes<HTMLElement>, 'id'>
>) {
  const highlight = useHighlighter()
  const currentRoute = useNavRoute()

  // Preserve any active panel when navigating an embed to a document.
  const effectiveRoute = useMemo(() => {
    if (!route) return route
    if (route.key === 'document' && !route.panel) {
      return getEmbedDocumentRoute(route.id, currentRoute, {keepVersion})
    }
    return route
  }, [route, currentRoute, keepVersion])

  const linkProps = useRouteLink(effectiveRoute ?? null, {replace: !!id?.blockRef})
  const {onClick: routeOnClick, tag: _routeTag, ...linkAttributes} = linkProps
  const sourceLink = useRef<HTMLAnchorElement>(null)
  const pressStart = useRef<{x: number; y: number} | null>(null)
  const canNavigate = !!(openOnClick && effectiveRoute)

  const openSource = (event: MouseEvent<HTMLElement>) => {
    const middleClick = event.type === 'auxclick' && event.button === 1
    if (event.type === 'auxclick' && !middleClick) return
    if (isInteractiveEmbedClickTarget(event)) return

    const start = pressStart.current
    pressStart.current = null
    const selection = window.getSelection()
    // A stationary press can select an entire non-editable embed in Chromium. Only
    // suppress navigation for a real text-selection drag, not that browser artifact.
    const dragged = start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4
    if (selection && selection.toString().length > 0 && (!start || dragged)) {
      event.preventDefault()
      return
    }
    // A middle-click uses the same new-tab route as Ctrl-click on the source link.
    if (middleClick) event.preventDefault()
    event.stopPropagation()
    const link = sourceLink.current
    if (!link) return
    const previousTarget = link.getAttribute('target')
    // Browsers do not apply modifier navigation to synthetic clicks.
    if (middleClick || event.ctrlKey || event.metaKey || event.shiftKey) link.target = '_blank'
    try {
      link.dispatchEvent(
        new window.MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          ctrlKey: event.ctrlKey || middleClick,
          metaKey: event.metaKey,
          shiftKey: event.shiftKey,
          altKey: event.altKey,
        }),
      )
    } finally {
      if (previousTarget === null) link.removeAttribute('target')
      else link.setAttribute('target', previousTarget)
    }
  }

  if (!id) return null
  return (
    <div
      contentEditable={false}
      onMouseDownCapture={(event) => {
        // Let the browser select text, but keep ProseMirror from selecting the embed node.
        pressStart.current =
          canNavigate && event.button === 0 && !isInteractiveEmbedClickTarget(event)
            ? {x: event.clientX, y: event.clientY}
            : null
        if (canNavigate && !isInteractiveEmbedClickTarget(event)) event.stopPropagation()
      }}
      className={cn(
        'block-embed hm-prose flex flex-col',
        blockStyles,
        !hideBorder && 'border-l-primary border-l-3',
        'focus-within:outline-ring m-0 focus-within:outline-2 focus-within:outline-offset-2',
        // Hover highlight for link view is rounded.
        viewType === 'Link' ? 'rounded-md' : 'rounded-none',
        openOnClick && effectiveRoute && 'cursor-pointer text-inherit no-underline',
      )}
      data-is-range={isRange ? 'true' : undefined}
      data-content-type="embed"
      data-url={packHmId(id)}
      data-view={viewType}
      data-resourceid={id?.blockRef ? undefined : id?.id}
      onClickCapture={(event) => {
        // A whole-document embed is already at its destination. Keep its reading position,
        // including the current selection, but leave modified clicks and nested controls alone.
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
        if (id.blockRef || effectiveRoute?.key !== 'document' || id.id !== effectiveRoute.id.id) return
        if (currentRoute.key !== 'document' || currentRoute.id.id !== id.id) return
        const target = event.target as HTMLElement
        if (target.closest('[data-content-type="embed"]') !== event.currentTarget) return
        const anchor = target.closest('a[href]')
        if (!canNavigate && !anchor) return
        if (isInteractiveEmbedClickTarget(event) && anchor?.getAttribute('href') !== linkAttributes.href) return
        event.preventDefault()
        event.stopPropagation()
      }}
      onClick={canNavigate ? openSource : undefined}
      onAuxClick={canNavigate ? openSource : undefined}
      {...highlight(id)}
      {...props}
    >
      {canNavigate ? (
        <a ref={sourceLink} {...linkAttributes} onClick={routeOnClick} className="sr-only">
          Open embedded content
        </a>
      ) : null}
      {children}
    </div>
  )
}

/** Displays a fragment with a caret that expands its source in place. */
export function FragmentEmbedControls({
  expanded,
  onExpandedChange,
  children,
  sourceLabel = 'block',
}: {
  expanded: boolean
  onExpandedChange: (expanded: boolean) => void
  children: ReactNode
  sourceLabel?: 'block' | 'comment'
}) {
  const toggleLabel = expanded ? `Hide full ${sourceLabel}` : `Show full ${sourceLabel}`
  const Caret = expanded ? ChevronUp : ChevronDown
  return (
    <div className="bg-primary/5 relative min-h-8 rounded-sm py-1">
      {children}
      <Tooltip content={toggleLabel} asChild>
        <Button
          type="button"
          variant="ghost"
          size="iconSm"
          className={cn(
            'text-muted-foreground hover:text-foreground active:bg-accent absolute right-1 size-6',
            expanded ? 'top-1' : 'top-1/2 -translate-y-1/2',
          )}
          aria-label={toggleLabel}
          aria-expanded={expanded}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            onExpandedChange(!expanded)
          }}
        >
          <Caret className="size-3" aria-hidden="true" />
        </Button>
      </Tooltip>
    </div>
  )
}
