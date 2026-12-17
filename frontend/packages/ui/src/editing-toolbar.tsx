import {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {useIsHomeDraftOverride} from '@shm/shared/home-draft-context'
import {type DocumentMachineEvent} from '@shm/shared/models/document-machine'
import {useAccount} from '@shm/shared/models/entity'
import {
  selectCanToggleDraftHidden,
  selectDiscardChildDraftIds,
  selectDocument,
  selectDraftHidden,
  selectDraftId,
  selectEffectivePublishPath,
  selectMetadata,
  selectPublishPath,
  selectRebaseConflict,
  selectRenameError,
  selectRenameState,
  selectSaveIndicatorStatus,
  useDocumentSelector,
  useDocumentSend,
} from '@shm/shared/models/use-document-machine'
import {useUnpublishedChangeCount} from '@shm/shared/models/use-unpublished-change-count'
import {getRoutePanel, type DocumentPanelRoute} from '@shm/shared/routes'
import {type AnyTimestamp, formattedDateMedium, formattedDateShort, normalizeDate} from '@shm/shared/utils/date'
import {useNavRoute} from '@shm/shared/utils/navigation'
import {pathNameify} from '@shm/shared/utils/path'
import {Check, ChevronRight, Clock, Copy, Eye, EyeOff, FileDiff, Pencil, Trash, X} from 'lucide-react'
import React, {forwardRef, useCallback, useEffect, useRef, useState} from 'react'
import {Button} from './button'
import {PathInput} from './path-input'
import {Popover, PopoverAnchor, PopoverContent} from './components/popover'
import {Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle} from './components/dialog'
import {copyTextToClipboard} from './copy-to-clipboard'
import {isDocumentVersionsPanelRoute} from './document-versions-panel'
import {MenuItemType, OptionsDropdown} from './options-dropdown'
import {Separator} from './separator'
import {Spinner} from './spinner'
import {toast} from './toast'
import {Tooltip} from './tooltip'
import {usePopoverState} from './use-popover-state'
import {cn} from './utils'

/** Show a compact publication error with a dialog for viewing and copying its details. */
export function usePublishError() {
  const [details, setDetails] = useState<string | null>(null)
  const showError = useCallback((error: unknown) => {
    const errorDetails = error instanceof Error ? error.stack || error.message : String(error)
    toast.error('Failed to publish', {
      id: 'document-publish-error',
      duration: 10_000,
      closeButton: true,
      action: {
        label: 'Show error details',
        onClick: () => setDetails(errorDetails),
      },
    })
  }, [])

  return {
    showError,
    content: (
      <Dialog open={details !== null} onOpenChange={(open) => !open && setDetails(null)}>
        <DialogContent aria-describedby={undefined}>
          <DialogHeader className="pr-6">
            <DialogTitle>Error details</DialogTitle>
          </DialogHeader>
          <pre
            tabIndex={0}
            className="bg-muted max-h-96 overflow-auto rounded-md p-3 text-xs break-words whitespace-pre-wrap select-text"
          >
            {details}
          </pre>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                if (details === null) return
                void copyTextToClipboard(details).catch(() => toast.error('Failed to copy error details'))
              }}
            >
              <Copy className="size-4" />
              Copy
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    ),
  }
}

/** Platform callbacks injected by the host (desktop or web). */
export type EditingToolbarCallbacks = {
  /** Resolve the public URL where this doc is/will be available. */
  getDocumentUrl?: (docId: UnpackedHypermediaId) => string | null
  /** Confirm + perform discard. Desktop opens delete-draft dialog; web shows a simple confirm. */
  onDiscardConfirm?: (draftId: string, send: (e: DocumentMachineEvent) => void, childDraftIds?: string[]) => void
  /** Navigate to document versions panel. Row hidden when undefined. */
  onGoToVersions?: (docId: UnpackedHypermediaId) => void
  /**
   * Walks the editor's content for embed blocks pointing at
   * unpublished child drafts.
   */
  getUnpublishedChildCount?: () => number
  /**
   * Intercept the publish action before it reaches the document machine. Return
   * true when handled to skip the normal publish. Return false/undefined
   * to publish normally.
   */
  onPublishIntercept?: (pathOverride?: string[]) => boolean
}

/** Dark pill shown top-right while autosave is saving or just saved. */
export function SaveIndicator() {
  const status = useDocumentSelector(selectSaveIndicatorStatus)

  if (status === 'hidden') return null

  const label = status === 'saving' ? 'Saving…' : 'Saved'
  const icon = status === 'saving' ? <Spinner className="size-3" /> : <Check className="size-3" />

  return (
    <div className="flex items-center gap-1.5 rounded-full bg-neutral-800 px-2 py-1 text-white sm:px-3 dark:bg-neutral-700">
      {icon}
      <span className="hidden text-xs sm:inline">{label}</span>
    </div>
  )
}

function formatRelativeTime(updateTime: AnyTimestamp): string | null {
  const date = normalizeDate(updateTime)
  if (!date) return null
  const diffSeconds = (Date.now() - date.getTime()) / 1000
  if (diffSeconds < 60) return 'just now'
  if (diffSeconds < 3600) return `${Math.floor(diffSeconds / 60)}m ago`
  if (diffSeconds < 86400) return `${Math.floor(diffSeconds / 3600)}h ago`
  if (diffSeconds < 86400 * 7) return `${Math.floor(diffSeconds / 86400)}d ago`
  return formattedDateShort(date)
}

/**
 * Popover body shown when the user clicks Publish.
 * Exported for testing.
 */
export function PublishPopoverBody({
  docId,
  changeCount,
  onPublish,
  onClose,
  publishDisabled,
  unpublishedChildCount = 0,
  publishButtonRef,
  getDocumentUrl,
  onGoToVersions,
  conflict,
  isOwnConflict,
  onPublishAnyway,
  onReloadLatest,
}: {
  docId: UnpackedHypermediaId
  changeCount: number
  onPublish: () => void
  onClose: () => void
  publishDisabled: boolean
  /** When greater than 0, publish is blocked because the doc embeds child drafts that haven't been published yet. */
  unpublishedChildCount?: number
  /** The primary publish action, so the popover can focus it on open. */
  publishButtonRef?: React.Ref<HTMLButtonElement>
  /** Rebase conflict state, or null when there is no conflict. */
  conflict?: {conflictedBlockIds: string[]; author: string | null; authorId: string | null; resolving: boolean} | null
  /** Whether the conflict was authored by the current signing account (another window). */
  isOwnConflict?: boolean
  /** Publish anyway: dismiss the conflict and publish the draft from its current base deps. */
  onPublishAnyway?: () => void
  /** Reload latest: take the latest published version of the conflicted blocks. */
  onReloadLatest?: () => void
} & EditingToolbarCallbacks) {
  const publishedDoc = useDocumentSelector(selectDocument)
  const metadata = useDocumentSelector(selectMetadata)
  const renameState = useDocumentSelector(selectRenameState)
  const renameError = useDocumentSelector(selectRenameError)
  const persistedPublishPath = useDocumentSelector(selectPublishPath)
  const effectivePath = useDocumentSelector(selectEffectivePublishPath)
  const canToggleDraftHidden = useDocumentSelector(selectCanToggleDraftHidden)
  const draftHidden = useDocumentSelector(selectDraftHidden)
  const send = useDocumentSend()
  const route = useNavRoute()
  const panelRoute = getRoutePanel(route) as DocumentPanelRoute | null
  const versionsPanelOpen = isDocumentVersionsPanelRoute(panelRoute)

  const homeDraftOverride = useIsHomeDraftOverride()
  const isHomeDoc = homeDraftOverride ?? (docId.path?.length ?? 0) === 0
  const isFirstPublish = !publishedDoc?.version && !isHomeDoc
  const isPrivate = publishedDoc?.visibility === 'PRIVATE'

  const [renameSegment, setRenameSegment] = useState<string | null>(null)

  const renameActive = renameState === 'renaming' || renameState === 'committing' || renameState === 'error'
  const committing = renameState === 'committing'

  const startRename = () => {
    if (isFirstPublish) {
      const persisted = persistedPublishPath?.at(-1)
      setRenameSegment(persisted ? persisted : pathNameify(metadata?.name || ''))
    } else {
      setRenameSegment(docId.path?.at(-1) ?? '')
    }
    send({type: 'rename.start'})
  }

  const cancelRename = () => {
    setRenameSegment(null)
    send({type: 'rename.cancel'})
  }

  const buildPath = () => {
    const slug = renameSegment ?? ''
    const parent = (effectivePath ?? []).slice(0, -1)
    return {slug, path: [...parent, slug]}
  }

  const commitRename = () => {
    const {path} = buildPath()
    send({type: 'rename.commit', path})
  }

  const retryRename = () => {
    const {path} = buildPath()
    send({type: 'rename.retry', path})
  }

  const currentSlug = renameSegment ?? ''
  const unchanged = !isFirstPublish && currentSlug === (docId.path?.at(-1) ?? '')
  const canCommitRename = !committing && currentSlug.length > 0 && !unchanged

  const effectiveDocId = {...docId, path: effectivePath}
  const documentUrl = getDocumentUrl?.(effectiveDocId) ?? null
  const canRename = !isHomeDoc && !isPrivate

  const firstAuthorUid = publishedDoc?.authors?.[0]
  const authorAccount = useAccount(firstAuthorUid)
  const authorName = authorAccount.data?.metadata?.name
  const relativeTime = formatRelativeTime(publishedDoc?.updateTime)
  const absoluteTime = publishedDoc?.updateTime ? formattedDateMedium(publishedDoc.updateTime) : undefined

  return (
    <div className="flex flex-col gap-5">
      {/* URL row */}
      <div className="flex flex-col gap-3">
        <p className="text-base font-medium">Your document will be available at</p>
        {renameActive ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <PathInput
                autoFocus
                value={renameSegment ?? ''}
                onValueChange={setRenameSegment}
                onFocus={(e: React.FocusEvent<HTMLInputElement>) => e.target.select()}
                onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
                  if (e.key === 'Enter' && canCommitRename) {
                    commitRename()
                  } else if (e.key === 'Escape') {
                    cancelRename()
                  }
                }}
                placeholder="document-path"
                className="h-10 border-black/10 text-sm dark:border-white/20"
              />
              <Tooltip content="Save">
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="Save path"
                  className="shrink-0"
                  disabled={!canCommitRename}
                  onClick={commitRename}
                >
                  {committing ? <Spinner className="size-4" /> : <Check size={18} />}
                </Button>
              </Tooltip>
              <Tooltip content="Cancel">
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label="Cancel path edit"
                  className="shrink-0"
                  onClick={cancelRename}
                >
                  <X size={18} />
                </Button>
              </Tooltip>
            </div>
            {renameState === 'error' ? (
              <div className="flex items-center justify-between gap-2">
                <p className="text-destructive text-sm">{renameError ?? 'Failed to rename'}</p>
                <Button size="sm" variant="ghost" aria-label="Retry rename" onClick={retryRename}>
                  Retry
                </Button>
              </div>
            ) : null}
          </div>
        ) : documentUrl ? (
          <div className="flex items-center gap-3">
            <span
              className="text-muted-foreground min-w-0 flex-1 text-sm"
              style={{
                direction: 'rtl',
                textAlign: 'left',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {documentUrl}
            </span>
            {canRename ? (
              <Tooltip content="Edit path">
                <Button size="icon" variant="ghost" aria-label="Edit path" className="shrink-0" onClick={startRename}>
                  <Pencil size={18} />
                </Button>
              </Tooltip>
            ) : null}
            <Tooltip content="Copy URL">
              <Button
                size="icon"
                variant="ghost"
                className="shrink-0"
                onClick={() => {
                  copyTextToClipboard(documentUrl).then(() => toast.success('Copied document URL'))
                }}
              >
                <Copy size={18} />
              </Button>
            </Tooltip>
          </div>
        ) : (
          <div className="text-muted-foreground flex items-center gap-2 text-sm">
            <Spinner className="size-4" />
            <span>Loading…</span>
          </div>
        )}
      </div>

      <Separator className="bg-black/10 dark:bg-white/10" />

      {/* Last published row — clickable only when onGoToVersions provided */}
      {!!publishedDoc?.version ? (
        onGoToVersions ? (
          <button
            type="button"
            onClick={() => {
              onClose()
              onGoToVersions(docId)
            }}
            title={absoluteTime}
            className="hover:bg-muted -mx-3 flex items-center gap-3 rounded px-3 py-2.5 text-left text-sm"
          >
            <Clock className="text-muted-foreground size-5" />
            <span className="flex-1">
              <span className="text-foreground">{relativeTime ?? 'Published'}</span>
              {authorName ? <span className="text-muted-foreground"> by {authorName}</span> : null}
            </span>
            <ChevronRight className="text-muted-foreground size-5" />
          </button>
        ) : (
          <div title={absoluteTime} className="-mx-3 flex items-center gap-3 rounded px-3 py-2.5 text-sm">
            <Clock className="text-muted-foreground size-5" />
            <span className="flex-1">
              <span className="text-foreground">{relativeTime ?? 'Published'}</span>
              {authorName ? <span className="text-muted-foreground"> by {authorName}</span> : null}
            </span>
          </div>
        )
      ) : (
        <div className="-mx-3 flex items-center gap-3 rounded px-3 py-2.5 text-sm">
          <Clock className="text-muted-foreground size-5" />
          <span className="text-muted-foreground flex-1">Not yet published</span>
        </div>
      )}

      {/* Changes count row */}
      <div className="-mx-3 flex items-center gap-3 rounded px-3 py-2.5 text-sm">
        <FileDiff className="text-muted-foreground size-5" />
        <span className="flex-1">
          {changeCount === 0
            ? 'No changes to publish'
            : `${changeCount} ${changeCount === 1 ? 'change' : 'changes'}${draftHidden ? ' hidden' : ''}`}
        </span>
        {canToggleDraftHidden ? (
          <Tooltip content={draftHidden ? 'Show my changes' : 'Hide my changes'}>
            <Button
              size="icon"
              variant="ghost"
              aria-label={draftHidden ? 'Show my changes' : 'Hide my changes'}
              className="text-muted-foreground -my-2 size-7 shrink-0"
              onClick={() => {
                send({type: 'draftHidden.set', hidden: !draftHidden})
                onClose()
                if (!draftHidden && !versionsPanelOpen) {
                  onGoToVersions?.(docId)
                }
              }}
            >
              {draftHidden ? <Eye className="size-4" /> : <EyeOff className="size-4" />}
            </Button>
          </Tooltip>
        ) : null}
      </div>

      {unpublishedChildCount > 0 ? (
        <p className="text-muted-foreground -mx-2 px-4 text-sm">
          {unpublishedChildCount === 1
            ? 'An unpublished document stays in your draft until you publish it.'
            : `${unpublishedChildCount} unpublished documents stay in your draft until you publish them.`}
        </p>
      ) : null}

      <Separator className="bg-black/10 dark:bg-white/10" />

      {conflict ? (
        <div className="flex flex-col gap-2 pt-1">
          {(() => {
            const n = conflict.conflictedBlockIds.length
            const who = conflict.author ?? 'Another author'
            return (
              <p role="status" className="text-muted-foreground -mx-2 px-4 text-sm">
                {isOwnConflict
                  ? `This draft is open in another window, where ${n} ${
                      n === 1 ? 'block was' : 'blocks were'
                    } also changed and published. Choose which version to keep.`
                  : `${who} also changed ${n} ${
                      n === 1 ? 'block' : 'blocks'
                    } you edited. Choose which version to keep.`}
              </p>
            )
          })()}
          <Button
            ref={publishButtonRef}
            size="default"
            variant="brand"
            className={cn(
              'h-11 text-base font-semibold',
              publishDisabled && 'bg-muted text-muted-foreground hover:bg-muted disabled:opacity-100',
            )}
            disabled={publishDisabled || conflict.resolving}
            onClick={() => onPublishAnyway?.()}
          >
            Publish anyway
          </Button>
          <Button
            size="default"
            variant="outline"
            className="h-10 text-base"
            disabled={conflict.resolving}
            onClick={() => onReloadLatest?.()}
          >
            {conflict.resolving ? 'Reloading latest…' : 'Reload latest'}
          </Button>
          <p className="text-muted-foreground -mx-2 px-4 text-xs">
            Reload latest keeps your other edits and uses the latest published version of the conflicting blocks.
          </p>
          <Button size="default" variant="ghost" className="h-10 text-base" onClick={onClose}>
            Cancel
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-2 pt-1">
          <Button
            ref={publishButtonRef}
            size="default"
            variant={publishDisabled ? 'ghost' : 'brand'}
            className={cn(
              'h-11 text-base font-semibold',
              publishDisabled && 'bg-muted text-muted-foreground hover:bg-muted disabled:opacity-100',
            )}
            disabled={publishDisabled}
            onClick={() => onPublish()}
          >
            Publish: Make it live now
          </Button>
          <Button size="default" variant="ghost" className="h-10 text-base" onClick={onClose}>
            Cancel
          </Button>
        </div>
      )}
    </div>
  )
}

/**
 * Whether Cmd/Ctrl+Enter from this event target should publish the document.
 *
 * Non-editable targets (buttons, the page body, the popover) always qualify. Editable targets
 * qualify only inside a document editing surface tagged `data-publish-shortcut="allow"` (the
 * document editor and its title/summary fields), so comment editors, the assistant composer and
 * other inputs keep their own Mod+Enter meaning. Code blocks keep Mod+Enter for splitting.
 * Exported for testing.
 */
export function isPublishShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true
  if (target.closest('[data-publish-shortcut="ignore"]')) return false
  const editable =
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    isContentEditable(target)
  if (!editable) return true
  if (!target.closest('[data-publish-shortcut="allow"]')) return false
  // A keydown targets the focused contenteditable root, so the caret's block has to come from the
  // selection rather than the event target.
  const anchor = target.ownerDocument.getSelection()?.anchorNode ?? null
  const anchorElement = anchor instanceof Element ? anchor : anchor?.parentElement
  if (anchorElement && target.contains(anchorElement) && anchorElement.closest('pre')) return false
  return true
}

function isContentEditable(element: Element): boolean {
  if (element instanceof HTMLElement && typeof element.isContentEditable === 'boolean') {
    return element.isContentEditable
  }
  const host = element.closest('[contenteditable]')
  return !!host && host.getAttribute('contenteditable') !== 'false'
}

function canPublishDocument({changeCount}: {changeCount: number}) {
  return changeCount > 0
}

/** Trigger button for the Publish popover. */
const PublishTrigger = forwardRef<
  HTMLButtonElement,
  {canPublish: boolean; disabled?: boolean; onClick: (e: React.MouseEvent) => void}
>(({canPublish, disabled, onClick}, ref) => {
  const enabled = canPublish && !disabled
  return (
    <Button
      ref={ref}
      size="sm"
      variant={enabled ? 'green' : 'ghost'}
      disabled={disabled}
      className={cn('gap-1.5', !enabled && 'bg-muted text-muted-foreground hover:bg-muted disabled:opacity-100')}
      onClick={onClick}
    >
      <span>Publish</span>
    </Button>
  )
})
PublishTrigger.displayName = 'PublishTrigger'

/**
 * Publish button + popover + options dropdown.
 * Must be rendered inside DocumentMachineProvider.
 */
export function PublishButtonWithPopover({
  docId,
  existingMenuItems,
  unpublishedChildCount = 0,
  getDocumentUrl,
  onDiscardConfirm,
  onGoToVersions,
  getUnpublishedChildCount,
  onPublishIntercept,
  hidePublishWhenClean = false,
}: {
  docId: UnpackedHypermediaId
  existingMenuItems: MenuItemType[]
  /** When greater than 0, publish is blocked because the doc embeds child drafts that haven't been published yet. */
  unpublishedChildCount?: number
  /**
   * Show only the options dropdown until the draft holds something to publish. Agent pages use
   * this: their content is the agent, so a Publish button with nothing behind it is noise.
   */
  hidePublishWhenClean?: boolean
} & EditingToolbarCallbacks) {
  const draftId = useDocumentSelector(selectDraftId)
  const publishedDoc = useDocumentSelector(selectDocument)
  const draftHidden = useDocumentSelector(selectDraftHidden)
  const conflict = useDocumentSelector(selectRebaseConflict)
  const signingAccountId = useDocumentSelector((s) => s.context.signingAccountId)
  const isOwnConflict = !!conflict?.authorId && conflict.authorId === signingAccountId
  const isUnpublishedDraft = !!draftId && !publishedDoc?.version
  const changeCount = useUnpublishedChangeCount()
  const showPublish = !hidePublishWhenClean || isUnpublishedDraft || changeCount > 0
  const effectiveUnpublishedChildCount = Math.max(unpublishedChildCount, getUnpublishedChildCount?.() ?? 0)
  // Publish stays in place while the draft is hidden — it anchors the popover —
  // but is disabled until the draft shows again.
  const canPublish = canPublishDocument({changeCount}) && !draftHidden
  const send = useDocumentSend()
  const discardChildDraftIds = useDocumentSelector(selectDiscardChildDraftIds)

  const popoverState = usePopoverState()

  const editingTrailingItems: MenuItemType[] = []

  if (draftId && (isUnpublishedDraft || changeCount > 0 || effectiveUnpublishedChildCount > 0)) {
    editingTrailingItems.push({
      key: 'discard-changes',
      label: isUnpublishedDraft ? 'Delete Draft' : 'Discard Changes',
      icon: <Trash className="size-4" />,
      variant: 'destructive' as const,
      onClick: () => {
        if (onDiscardConfirm) {
          onDiscardConfirm(draftId, send, discardChildDraftIds)
        } else {
          send({type: 'edit.discard'})
        }
      },
    })
  }

  const allItems = [
    ...existingMenuItems.filter((item) => !isUnpublishedDraft || item.key !== 'delete'),
    ...editingTrailingItems,
  ]

  const publishNow = () => {
    if (!canPublish) return
    // While a rebase conflict is unresolved, Publish opens the popover so the
    // user can pick "Publish anyway" or "Reload latest" instead of silently
    // doing nothing. This also covers the Cmd/Ctrl+Enter shortcut.
    if (conflict) {
      popoverState.onOpenChange(true)
      return
    }
    popoverState.onOpenChange(false)
    // Signed-out drafts hand off to account creation instead of publishing directly.
    if (onPublishIntercept?.()) return
    send({type: 'edit.start'})
    send({type: 'publish.start'})
  }

  const publishAnyway = () => {
    if (!canPublish) return
    send({type: 'rebase.dismiss'})
    popoverState.onOpenChange(false)
    if (onPublishIntercept?.()) return
    send({type: 'edit.start'})
    send({type: 'publish.start'})
  }

  const reloadLatest = () => {
    // Keep the popover open; it re-renders without the conflict once merged.
    send({type: 'rebase.resolveWithLatest'})
  }

  const handlePublishTriggerClick = (e: React.MouseEvent) => {
    e.preventDefault()
    popoverState.onOpenChange(!popoverState.open)
  }

  // Cmd/Ctrl+Enter opens the publish popover; pressed again while it is open it publishes, so
  // "Cmd+Enter, Enter" and "Cmd+Enter, Cmd+Enter" both publish from the keyboard. The listener
  // runs in the capture phase because the title field, inline draft cards and other inputs swallow
  // Enter before it would bubble up here; `isPublishShortcutTarget` decides which editable surfaces
  // the shortcut applies to.
  const shortcutRef = useRef({open: popoverState.open, publishNow, setOpen: popoverState.onOpenChange, showPublish})
  shortcutRef.current = {open: popoverState.open, publishNow, setOpen: popoverState.onOpenChange, showPublish}
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return
      if (!isPublishShortcutTarget(event.target)) return
      if (!shortcutRef.current.showPublish) return
      event.preventDefault()
      event.stopPropagation()
      const {open, publishNow: publish, setOpen} = shortcutRef.current
      if (open) publish()
      else setOpen(true)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  // Keyboard focus belongs on the publish action while the popover is open, so Enter publishes.
  // On open the action can still be disabled (the first autosave may be in flight), so focus parks
  // on the popover itself and moves to the action once publishing becomes possible, unless the user
  // has already moved focus to another control inside the popover.
  const publishButtonRef = useRef<HTMLButtonElement>(null)
  const focusPublishButton = (event: Event) => {
    event.preventDefault()
    const button = publishButtonRef.current
    if (button && !button.disabled) button.focus()
    else (event.currentTarget as HTMLElement | null)?.focus()
  }
  useEffect(() => {
    if (!popoverState.open || !canPublish) return
    const frame = requestAnimationFrame(() => {
      const button = publishButtonRef.current
      if (!button || button.disabled) return
      const content = button.closest('[data-slot="popover-content"]')
      const active = document.activeElement
      if (active && active !== content && content?.contains(active)) return
      button.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [popoverState.open, canPublish])

  // Typed resources (tools, triggers, agents) hide Publish while clean; once they hold changes,
  // Discard sits beside Publish as a button rather than only in the menu.
  const discardItem = editingTrailingItems.find((item) => item.key === 'discard-changes')
  return (
    <div className="flex items-center gap-2">
      {hidePublishWhenClean && discardItem ? (
        <Button size="sm" variant="ghost" onClick={discardItem.onClick}>
          {isUnpublishedDraft ? 'Delete Draft' : 'Discard'}
        </Button>
      ) : null}
      {showPublish ? (
        <Popover open={popoverState.open} onOpenChange={popoverState.onOpenChange}>
          <PopoverAnchor asChild>
            <PublishTrigger canPublish={canPublish} disabled={draftHidden} onClick={handlePublishTriggerClick} />
          </PopoverAnchor>
          <PopoverContent
            tabIndex={-1}
            align="end"
            className="w-[26rem] max-w-[calc(100vw-2rem)] p-6"
            onOpenAutoFocus={focusPublishButton}
          >
            <PublishPopoverBody
              docId={docId}
              changeCount={changeCount}
              onPublish={publishNow}
              onClose={() => popoverState.onOpenChange(false)}
              publishDisabled={!canPublish}
              unpublishedChildCount={effectiveUnpublishedChildCount}
              publishButtonRef={publishButtonRef}
              getDocumentUrl={getDocumentUrl}
              onGoToVersions={onGoToVersions}
              conflict={conflict}
              isOwnConflict={isOwnConflict}
              onPublishAnyway={publishAnyway}
              onReloadLatest={reloadLatest}
            />
          </PopoverContent>
        </Popover>
      ) : null}
      <OptionsDropdown menuItems={allItems} align="end" side="bottom" />
    </div>
  )
}

/**
 * Combined right-actions for DocumentTools when editing.
 * Must be rendered inside DocumentMachineProvider.
 */
export function EditingDocToolsRight({
  docId,
  existingMenuItems,
  unpublishedChildCount,
  beforePublish,
  hidePublishWhenClean,
  ...callbacks
}: {
  docId: UnpackedHypermediaId
  existingMenuItems: MenuItemType[]
  unpublishedChildCount?: number
  /** Contextual actions rendered immediately before Publish. */
  beforePublish?: React.ReactNode
  /** Hide the Publish button until the draft holds changes. */
  hidePublishWhenClean?: boolean
} & EditingToolbarCallbacks) {
  return (
    <div className="relative flex items-center gap-2">
      <div className="pointer-events-none absolute right-full mr-2">
        <SaveIndicator />
      </div>
      {beforePublish}
      <PublishButtonWithPopover
        docId={docId}
        existingMenuItems={existingMenuItems}
        unpublishedChildCount={unpublishedChildCount}
        hidePublishWhenClean={hidePublishWhenClean}
        {...callbacks}
      />
    </div>
  )
}
