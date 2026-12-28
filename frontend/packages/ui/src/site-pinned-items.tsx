import {combine} from '@atlaskit/pragmatic-drag-and-drop/combine'
import {draggable, dropTargetForElements} from '@atlaskit/pragmatic-drag-and-drop/element/adapter'
import type {HMMetadata, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {getSpaceName} from '@shm/shared/content'
import {useDocumentActions} from '@shm/shared/document-actions-context'
import {pinRoute, type PinItem} from '@shm/shared/models/pins'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {useAccounts, useResources} from '@shm/shared/models/entity'
import {useRouteLink} from '@shm/shared/routing'
import {
  Blocks,
  Bot,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  GripVertical,
  History,
  Layers,
  Lock,
  MessageSquare,
  MessagesSquare,
  Pin,
  PinOff,
  Quote,
  User,
  Users,
  Wrench,
} from 'lucide-react'
import {useCallback, useEffect, useId, useMemo, useRef, useState} from 'react'
import {Button} from './button'
import {HMIcon} from './hm-icon'
import {DocumentKindIcon, getDocumentKind} from './document-kind-icon'
import {Separator} from './separator'
import {Tooltip} from './tooltip'
import {cn} from './utils'

type Edge = 'before' | 'after'

/** A pin is "active" when it points at a plain document (no view/app/tool/comment facet) matching the active document id. */
function isActivePin(pin: PinItem, activeDocumentId: UnpackedHypermediaId | null): boolean {
  return (
    pin.type === 'document' &&
    !pin.viewTerm &&
    !pin.agentView &&
    !pin.appView &&
    !pin.toolCallId &&
    activeDocumentId?.id === pin.id.id
  )
}

const VIEW_TERM_ICONS: Record<string, typeof FileText> = {
  ':content': FileText,
  ':comments': MessagesSquare,
  ':activity': Quote,
  ':collaborators': Users,
  ':directory': Folder,
  ':feed': History,
  ':all-documents': Layers,
}

type PinResourceResult = ReturnType<typeof useResources>[number]

function titleForPin(pin: PinItem, resource: PinResourceResult | undefined): string {
  if (pin.type === 'comment') return pin.commentTitle || pin.title || 'Untitled'
  const document = resource?.data?.type === 'document' ? resource.data.document : null
  if (document) {
    const metadata = pin.id.path?.length
      ? document.metadata
      : {...document.metadata, name: getSpaceName(document.metadata)}
    if (metadata?.name) return metadata.name
  }
  return pin.title || pin.id.path?.at(-1) || pin.id.uid || 'Untitled'
}

function isPrivatePin(pin: PinItem, resource: PinResourceResult | undefined) {
  return (
    pin.type !== 'comment' && resource?.data?.type === 'document' && resource.data.document.visibility === 'PRIVATE'
  )
}

function PinIcon({pin, resource}: {pin: PinItem; resource: PinResourceResult | undefined}) {
  if (pin.type === 'comment') return <MessageSquare className="size-4 shrink-0" />
  if (pin.type === 'profile') return <User className="size-4 shrink-0" />
  if (pin.appView) return <Blocks className="size-4 shrink-0" />
  if (pin.toolCallId) return <Wrench className="size-4 shrink-0" />
  if (pin.agentView) return <Bot className="size-4 shrink-0" />
  const ViewIcon = pin.viewTerm ? VIEW_TERM_ICONS[pin.viewTerm] : null
  if (ViewIcon) return <ViewIcon className="size-4 shrink-0" />
  const document = resource?.data?.type === 'document' ? resource.data.document : null
  if (document) {
    return (
      <DocumentKindIcon
        kind={getDocumentKind({metadata: document.metadata, visibility: document.visibility})}
        className="size-4 shrink-0"
      />
    )
  }
  return <FileText className="size-4 shrink-0" />
}

/** Compact manually ordered pins for one sidebar space. Desktop supplies the data/actions; web supplies neither. */
export function SitePinnedItems({
  siteId,
  activeDocumentId,
  onAfterNavigate,
}: {
  siteId: UnpackedHypermediaId
  activeDocumentId: UnpackedHypermediaId | null
  onAfterNavigate?: () => void
}) {
  const actions = useDocumentActions()
  const pins = useMemo(
    () => (actions.pins || []).filter((pin) => pin.spaceUid === siteId.uid).sort((a, b) => a.order - b.order),
    [actions.pins, siteId.uid],
  )
  const resourceIds = useMemo(() => pins.map((pin) => (pin.type === 'comment' ? null : pin.id)), [pins])
  const resources = useResources(resourceIds)
  const authorAccounts = useAccounts(pins.map((pin) => (pin.type === 'comment' ? pin.authorAccountId : null)))
  const titles = useMemo(
    () => new Map(pins.map((pin, index) => [pin.identityKey, titleForPin(pin, resources[index])])),
    [pins, resources],
  )
  const [expanded, setExpanded] = useState(false)
  const [instanceId] = useState(() => Symbol('sidebar-pins'))
  const [announcement, setAnnouncement] = useState('')
  const instructionsId = useId()

  // Pins start collapsed, and open when the active document is one of them.
  const activeIsPinned = useMemo(() => pins.some((pin) => isActivePin(pin, activeDocumentId)), [pins, activeDocumentId])
  useEffect(() => {
    if (activeIsPinned) setExpanded(true)
  }, [activeIsPinned])

  const move = useCallback(
    (sourceKey: string, targetKey: string, edge: Edge) => {
      const from = pins.findIndex((pin) => pin.identityKey === sourceKey)
      const target = pins.findIndex((pin) => pin.identityKey === targetKey)
      if (from < 0 || target < 0) return
      const insertion = target + (edge === 'after' ? 1 : 0)
      const to = insertion - (from < insertion ? 1 : 0)
      if (from === to) return
      actions.onReorderPins?.({spaceUid: siteId.uid, fromIndex: from, toIndex: to})
      setAnnouncement(`Moved ${titles.get(sourceKey) || 'Untitled'} to position ${to + 1} of ${pins.length}.`)
    },
    [pins, actions, siteId.uid, titles],
  )
  const moveByKeyboard = useCallback(
    (index: number, direction: -1 | 1) => {
      const to = index + direction
      const pin = pins[index]
      if (!pin || to < 0 || to >= pins.length) return
      actions.onReorderPins?.({spaceUid: siteId.uid, fromIndex: index, toIndex: to})
      setAnnouncement(`Moved ${titles.get(pin.identityKey) || 'Untitled'} to position ${to + 1} of ${pins.length}.`)
    },
    [pins, actions, siteId.uid, titles],
  )

  if (!actions.pins || !pins.length) return null

  return (
    <section aria-label="Pinned items" className="mb-2">
      <button
        type="button"
        aria-label={expanded ? 'Collapse pinned items' : 'Expand pinned items'}
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className="text-icon hover:bg-accent/60 focus-visible:ring-ring flex h-8 w-full items-center gap-1 rounded-md pr-2 text-left text-sm outline-none focus-visible:ring-2"
      >
        <span className="flex w-5 shrink-0 items-center justify-center">
          {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        </span>
        <span className="flex min-w-0 items-center gap-2">
          <Pin className="size-3.5 shrink-0" />
          Pinned <span className="text-muted-foreground text-xs">{pins.length}</span>
        </span>
      </button>
      <span id={instructionsId} className="sr-only">
        Drag to reorder, or press Alt and an arrow key to move up or down.
      </span>
      <span aria-live="polite" className="sr-only">
        {announcement}
      </span>
      {expanded &&
        pins.map((pin, index) => (
          <PinnedItemRow
            key={`${pin.spaceUid}:${pin.identityKey}`}
            pin={pin}
            resource={resources[index]}
            authorMetadata={pin.type === 'comment' ? authorAccounts[index]?.data?.metadata : undefined}
            title={titles.get(pin.identityKey) || 'Untitled'}
            instanceId={instanceId}
            instructionsId={instructionsId}
            activeDocumentId={activeDocumentId}
            onAfterNavigate={onAfterNavigate}
            onMove={move}
            onKeyboardMove={(direction) => moveByKeyboard(index, direction)}
          />
        ))}
      <Separator className="mt-2" />
    </section>
  )
}

function PinnedItemRow({
  pin,
  resource,
  authorMetadata,
  title,
  instanceId,
  instructionsId,
  activeDocumentId,
  onAfterNavigate,
  onMove,
  onKeyboardMove,
}: {
  pin: PinItem
  resource: PinResourceResult | undefined
  authorMetadata?: HMMetadata | null
  title: string
  instanceId: symbol
  instructionsId: string
  activeDocumentId: UnpackedHypermediaId | null
  onAfterNavigate?: () => void
  onMove: (sourceKey: string, targetKey: string, edge: Edge) => void
  onKeyboardMove: (direction: -1 | 1) => void
}) {
  const actions = useDocumentActions()
  const rowRef = useRef<HTMLDivElement>(null)
  const handleRef = useRef<HTMLButtonElement>(null)
  const [edge, setEdge] = useState<Edge | null>(null)
  const [dragging, setDragging] = useState(false)
  const pinKey = pin.identityKey
  const canReorder = !!actions.onReorderPins
  useEffect(() => {
    const element = rowRef.current
    const dragHandle = handleRef.current
    if (!element || !dragHandle || !canReorder) return
    const data = {type: 'sidebar-pin', instanceId, pinKey}
    return combine(
      draggable({
        element,
        dragHandle,
        getInitialData: () => data,
        onDragStart: () => setDragging(true),
        onDrop: () => setDragging(false),
      }),
      dropTargetForElements({
        element,
        canDrop: ({source}) =>
          source.data.type === 'sidebar-pin' && source.data.instanceId === instanceId && source.data.pinKey !== pinKey,
        getData: ({input}) => ({
          ...data,
          edge:
            input.clientY < element.getBoundingClientRect().top + element.getBoundingClientRect().height / 2
              ? 'before'
              : 'after',
        }),
        onDrag: ({self}) => setEdge(self.data.edge as Edge),
        onDragEnter: ({self}) => setEdge(self.data.edge as Edge),
        onDragLeave: () => setEdge(null),
        onDrop: ({source, self, location}) => {
          setEdge(null)
          if (location.current.dropTargets[0]?.element === element)
            onMove(source.data.pinKey as string, pinKey, self.data.edge as Edge)
        },
      }),
    )
  }, [canReorder, instanceId, pinKey, onMove])

  const route = pinRoute(pin)
  const {href, onClick} = useRouteLink(route || {key: 'document', id: pin.type === 'comment' ? pin.targetId : pin.id}, {
    onClick: onAfterNavigate,
  })
  const isActive = isActivePin(pin, activeDocumentId)

  return (
    <div
      ref={rowRef}
      data-pin-key={pinKey}
      className={cn(
        'group hover:bg-accent/60 relative flex min-w-0 items-center rounded-md',
        isActive && 'bg-accent text-accent-foreground',
        dragging && 'opacity-40',
      )}
    >
      {edge && (
        <div
          aria-hidden="true"
          data-drop-edge={edge}
          className={cn(
            'bg-primary pointer-events-none absolute right-0 left-0 z-10 h-0.5',
            edge === 'before' ? 'top-0' : 'bottom-0',
          )}
        />
      )}
      {canReorder && (
        <Tooltip content={dragging ? '' : 'Drag to reorder (Alt + ↑ / ↓)'} contentClassName="pointer-events-none">
          <button
            ref={handleRef}
            type="button"
            aria-label={`Reorder ${title}`}
            aria-describedby={instructionsId}
            onKeyDown={(event) => {
              if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
                event.preventDefault()
                onKeyboardMove(event.key === 'ArrowUp' ? -1 : 1)
              }
            }}
            className="text-icon focus-visible:ring-ring flex h-8 w-5 shrink-0 cursor-grab items-center justify-center rounded-md opacity-0 outline-none group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:ring-2 active:cursor-grabbing"
          >
            <GripVertical className="size-3.5" />
          </button>
        </Tooltip>
      )}
      <a
        href={href}
        aria-current={isActive ? 'page' : undefined}
        onClick={onClick}
        className={cn(
          'focus-visible:ring-ring flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md pr-1 text-left text-sm outline-none focus-visible:ring-2',
          !canReorder && 'pl-5',
        )}
      >
        {pin.type === 'comment' ? (
          <span className="relative size-5 shrink-0">
            <HMIcon id={hmId(pin.authorAccountId)} name={authorMetadata?.name} icon={authorMetadata?.icon} size={20} />
            <span className="bg-background ring-background absolute -right-1 -bottom-1 z-10 flex size-3 items-center justify-center rounded-full ring-1">
              <MessageSquare className="text-foreground size-2" />
            </span>
          </span>
        ) : (
          <PinIcon pin={pin} resource={resource} />
        )}
        <span className="truncate">{title}</span>
        {isPrivatePin(pin, resource) ? (
          <Lock aria-label="Private" className="text-muted-foreground size-3.5 shrink-0" />
        ) : null}
      </a>
      <div className="flex shrink-0 items-center opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
        {actions.onUnpinItem && (
          <Tooltip content="Unpin">
            <Button
              variant="ghost"
              size="iconSm"
              aria-label={`Unpin ${title}`}
              onClick={() => actions.onUnpinItem?.(pin)}
            >
              <PinOff className="size-3.5" />
            </Button>
          </Tooltip>
        )}
      </div>
    </div>
  )
}
