import type {HMMetadata} from '@seed-hypermedia/client/hm-types'
import {FileText, ImagePlus, Plus, Smile} from 'lucide-react'
import {forwardRef, useCallback, useEffect, useId, useRef, useState} from 'react'
import {Button} from './button'
import {ImagePickerPopover} from './image-picker'
import {AVATAR_IMAGE_POLICY, COVER_IMAGE_POLICY, processImage} from './image-processing'
import {MenuItemType, OptionsDropdown} from './options-dropdown'
import {cn} from './utils'

type MetadataAffordanceKey = 'icon' | 'cover'

export type DocumentMetadataAffordanceButtonsProps = {
  metadata?: Pick<HMMetadata, 'icon' | 'cover' | 'summary'> | null
  visible: boolean
  onMetadata: (values: Partial<HMMetadata>) => void
  onRequestSummary: () => void
  fileUpload?: (file: File) => Promise<string>
  className?: string
  onBeforeMetadataChange?: () => void
  showSummary?: boolean
  keepSummaryButtonVisible?: boolean
  hideSummaryButton?: boolean
  alwaysVisibleOnMobile?: boolean
  mobileOnly?: boolean
}

export type EditableDocumentMetadataFieldsProps = {
  name: string
  /** Home title. When unset on a published home, the space name readers see is shown instead. */
  intro?: string
  summary: string
  metadata?: Pick<HMMetadata, 'icon' | 'cover' | 'summary'> | null
  onMetadata: (values: Partial<HMMetadata>) => void
  onBeginEdit: () => void
  fileUpload?: (file: File) => Promise<string>
  className?: string
  titleClassName?: string
  summaryClassName?: string
  isHomeDocument?: boolean
  /** Keep an empty summary editable, and the introduction empty, until the home's first publication. */
  showEmptySummary?: boolean
  focusTitleOnMount?: boolean
  onCancelEdit?: () => void
  onSummaryEnter?: () => void
  summaryRequested: boolean
  onSummaryRequestedChange: (requested: boolean) => void
}

function toIpfsUrl(cidOrUrl: string) {
  return cidOrUrl.startsWith('ipfs://') ? cidOrUrl : `ipfs://${cidOrUrl}`
}

/** Subtle inline buttons that hint at optional document metadata fields. */
export function DocumentMetadataAffordanceButtons({
  metadata,
  visible,
  onMetadata,
  onRequestSummary,
  fileUpload,
  className,
  onBeforeMetadataChange,
  showSummary = true,
  keepSummaryButtonVisible = false,
  hideSummaryButton = false,
  alwaysVisibleOnMobile = false,
  mobileOnly = false,
}: DocumentMetadataAffordanceButtonsProps) {
  const summaryMenuRequestedRef = useRef(false)
  const menuPickerRequestRef = useRef<MetadataAffordanceKey | null>(null)
  const [picker, setPicker] = useState<MetadataAffordanceKey | null>(null)
  const hasIcon = !!metadata?.icon
  const hasCover = !!metadata?.cover
  const hasSummary = !!metadata?.summary
  const showIconButton = !hasIcon && !!fileUpload
  const showSummaryButton = showSummary && !hideSummaryButton && (!hasSummary || keepSummaryButtonVisible)
  const showCoverButton = !hasCover && !!fileUpload
  const hiddenClass = alwaysVisibleOnMobile
    ? 'opacity-100 md:pointer-events-none md:opacity-0'
    : 'pointer-events-none opacity-0'
  const rowIsAccessible = visible || alwaysVisibleOnMobile
  const tabIndex = rowIsAccessible ? undefined : -1

  async function handlePickedFile(field: MetadataAffordanceKey, file: File) {
    if (!fileUpload) return
    const imagePolicy = field === 'icon' ? AVATAR_IMAGE_POLICY : COVER_IMAGE_POLICY
    const cid = await fileUpload(await processImage(file, imagePolicy))
    onBeforeMetadataChange?.()
    onMetadata({[field]: toIpfsUrl(cid)} as Partial<HMMetadata>)
  }

  function renderPicker(field: MetadataAffordanceKey, trigger: React.ReactNode) {
    return (
      <ImagePickerPopover
        kind={field}
        open={picker === field}
        onOpenChange={(open) => setPicker(open ? field : null)}
        onFile={(file) => handlePickedFile(field, file)}
      >
        {trigger}
      </ImagePickerPopover>
    )
  }

  if (!showIconButton && !showSummaryButton && !showCoverButton) {
    return null
  }

  if (mobileOnly) {
    const menuItems: (MenuItemType | null)[] = [
      showIconButton
        ? {
            key: 'icon',
            label: 'Add icon',
            icon: <Smile className="size-3.5" />,
            onClick: () => {
              menuPickerRequestRef.current = 'icon'
            },
          }
        : null,
      showSummaryButton
        ? {
            key: 'summary',
            label: 'Add Summary',
            icon: <FileText className="size-3.5" />,
            onClick: () => {
              summaryMenuRequestedRef.current = true
              onBeforeMetadataChange?.()
            },
          }
        : null,
      showCoverButton
        ? {
            key: 'cover',
            label: 'Add cover image',
            icon: <ImagePlus className="size-3.5" />,
            onClick: () => {
              menuPickerRequestRef.current = 'cover'
            },
          }
        : null,
    ]

    return (
      <div className="relative md:hidden">
        {/* The pickers open after the menu closes, anchored where the menu was. */}
        {showIconButton
          ? renderPicker('icon', <span aria-hidden className="absolute right-0 bottom-0 size-0" />)
          : null}
        {showCoverButton
          ? renderPicker('cover', <span aria-hidden className="absolute right-0 bottom-0 size-0" />)
          : null}
        <OptionsDropdown
          menuItems={menuItems}
          align="end"
          side="bottom"
          button={
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-muted-foreground hover:text-foreground h-7 shrink-0 rounded-full px-2 text-xs font-medium opacity-80 hover:bg-black/5 hover:opacity-100 active:scale-[0.98] dark:hover:bg-white/10"
              aria-label="Add document metadata"
            >
              <Plus className="size-3.5" />
              <span>Add</span>
            </Button>
          }
          onCloseAutoFocus={(event) => {
            if (summaryMenuRequestedRef.current) {
              event.preventDefault()
              onRequestSummary()
            }
            if (menuPickerRequestRef.current) {
              event.preventDefault()
              setPicker(menuPickerRequestRef.current)
            }
            summaryMenuRequestedRef.current = false
            menuPickerRequestRef.current = null
          }}
        />
      </div>
    )
  }

  return (
    <div
      data-document-metadata-affordances
      className={cn(
        'flex flex-wrap items-center gap-1.5 transition-opacity duration-200 motion-reduce:transition-none',
        visible || picker ? 'opacity-100' : hiddenClass,
        className,
      )}
      aria-hidden={!rowIsAccessible}
    >
      {showIconButton
        ? renderPicker(
            'icon',
            <MetadataHintButton
              aria-label="Add document icon"
              icon={<Smile className="size-3.5" />}
              tabIndex={tabIndex}
            >
              Add icon
            </MetadataHintButton>,
          )
        : null}
      {showSummaryButton ? (
        <MetadataHintButton
          aria-label="Add document summary"
          icon={<FileText className="size-3.5" />}
          tabIndex={tabIndex}
          onClick={() => {
            onBeforeMetadataChange?.()
            onRequestSummary()
          }}
        >
          Add Summary
        </MetadataHintButton>
      ) : null}
      {showCoverButton
        ? renderPicker(
            'cover',
            <MetadataHintButton
              aria-label="Add document cover image"
              icon={<ImagePlus className="size-3.5" />}
              tabIndex={tabIndex}
            >
              Add cover image
            </MetadataHintButton>,
          )
        : null}
    </div>
  )
}

/** Home intro and summary lengths. */
export const HOME_INTRO_MAX_LENGTH = 40
export const HOME_SUMMARY_MAX_LENGTH = 60

/** Editable title/summary fields with subtle metadata add buttons. */
export function EditableDocumentMetadataFields({
  name,
  intro,
  summary,
  metadata,
  onMetadata,
  onBeginEdit,
  fileUpload,
  className,
  titleClassName,
  summaryClassName,
  focusTitleOnMount,
  isHomeDocument = false,
  showEmptySummary = false,
  onCancelEdit,
  onSummaryEnter,
  summaryRequested,
  onSummaryRequestedChange,
}: EditableDocumentMetadataFieldsProps) {
  const titleRef = useRef<HTMLTextAreaElement | null>(null)
  const summaryRef = useRef<HTMLTextAreaElement | null>(null)
  const [hovered, setHovered] = useState(false)
  const [summaryFocused, setSummaryFocused] = useState(false)
  const summaryText = summary ?? ''
  const titleText = isHomeDocument ? intro ?? (showEmptySummary ? '' : name) : name
  const titleCounterId = useId()
  const summaryCounterId = useId()
  const showSummaryInput = showEmptySummary || !!summaryText || summaryRequested || summaryFocused
  const showAffordances = hovered || summaryRequested

  const reflowTextareas = useCallback(() => {
    const resize = () => {
      if (titleRef.current) resizeTextarea(titleRef.current)
      if (summaryRef.current) resizeTextarea(summaryRef.current)
    }

    resize()
    requestAnimationFrame(resize)
    ;(document as Document & {fonts?: FontFaceSet}).fonts?.ready.then(resize).catch(() => {})
  }, [])

  useEffect(() => {
    if (titleRef.current) resizeTextarea(titleRef.current)
  }, [titleText])

  useEffect(() => {
    const resizeTextareas = () => {
      if (titleRef.current) resizeTextarea(titleRef.current)
      if (summaryRef.current) resizeTextarea(summaryRef.current)
    }

    resizeTextareas()
    window.addEventListener('resize', resizeTextareas)
    return () => window.removeEventListener('resize', resizeTextareas)
  }, [])

  useEffect(() => {
    if (focusTitleOnMount) titleRef.current?.focus()
  }, [focusTitleOnMount])

  useEffect(() => {
    if (summaryRef.current) resizeTextarea(summaryRef.current)
  }, [summaryText, showSummaryInput])

  useEffect(() => {
    reflowTextareas()
    window.addEventListener('resize', reflowTextareas)

    const container = titleRef.current?.parentElement
    const observer = container && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(reflowTextareas) : null
    observer?.observe(container!)

    return () => {
      window.removeEventListener('resize', reflowTextareas)
      observer?.disconnect()
    }
  }, [reflowTextareas])

  useEffect(() => {
    if (!summaryRequested) return
    summaryRef.current?.focus()
  }, [summaryRequested])

  function requestSummary() {
    onSummaryRequestedChange(true)
  }

  return (
    <div
      className={cn(
        'relative flex flex-col gap-2',
        metadata?.cover && (metadata?.icon ? 'pt-8 md:pt-0' : 'pt-8'),
        className,
      )}
      data-publish-shortcut="allow"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <DocumentMetadataAffordanceButtons
        metadata={metadata}
        visible={showAffordances}
        fileUpload={fileUpload}
        className={cn(
          'absolute z-10 max-md:hidden',
          // The header's 100px icon ends at the title's top edge. Leave a 12px gap beside it.
          metadata?.icon
            ? 'right-0 bottom-full left-28'
            : cn('left-0 -ml-2 pb-1', metadata?.cover ? 'top-0' : 'bottom-full'),
        )}
        onBeforeMetadataChange={onBeginEdit}
        onMetadata={onMetadata}
        onRequestSummary={requestSummary}
        keepSummaryButtonVisible={summaryRequested}
        hideSummaryButton={showEmptySummary || (summaryFocused && !summaryRequested && !summaryText)}
        alwaysVisibleOnMobile
      />
      <FieldWithCounter
        id={titleCounterId}
        length={titleText.length}
        maxLength={isHomeDocument ? HOME_INTRO_MAX_LENGTH : undefined}
      >
        <textarea
          ref={titleRef}
          rows={1}
          aria-label="Document title"
          aria-describedby={isHomeDocument ? titleCounterId : undefined}
          maxLength={isHomeDocument ? HOME_INTRO_MAX_LENGTH : undefined}
          className={cn(
            'w-full resize-none border-none border-transparent bg-transparent text-2xl font-bold shadow-none ring-0 ring-transparent outline-none focus:ring-0 max-md:leading-tight md:text-4xl',
            isHomeDocument && 'text-3xl md:text-5xl lg:text-6xl',
            titleClassName,
          )}
          value={titleText}
          onFocus={onBeginEdit}
          onInput={(event) => {
            resizeTextarea(event.currentTarget)
            const value = event.currentTarget.value
            onMetadata(isHomeDocument ? {intro: value} : {name: value})
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              onCancelEdit?.()
              event.currentTarget.blur()
              return
            }
            if (event.key === 'Enter') {
              event.preventDefault()
              requestSummary()
            }
          }}
          placeholder={isHomeDocument ? 'Introduce your space here' : 'Document Title'}
        />
      </FieldWithCounter>
      {showSummaryInput ? (
        <FieldWithCounter
          id={summaryCounterId}
          length={summaryText.length}
          maxLength={isHomeDocument ? HOME_SUMMARY_MAX_LENGTH : undefined}
        >
          <textarea
            ref={summaryRef}
            rows={1}
            aria-label="Document summary"
            aria-describedby={isHomeDocument ? summaryCounterId : undefined}
            maxLength={isHomeDocument ? HOME_SUMMARY_MAX_LENGTH : undefined}
            className={cn(
              'text-muted-foreground w-full resize-none border-none border-transparent bg-transparent font-sans text-xl font-normal shadow-none ring-0 ring-transparent outline-none focus:ring-0',
              isHomeDocument && 'text-2xl',
              summaryClassName,
            )}
            value={summaryText}
            onFocus={() => {
              setSummaryFocused(true)
              onBeginEdit()
            }}
            onInput={(event) => {
              const nextSummary = event.currentTarget.value.replace(/\n/g, '')
              resizeTextarea(event.currentTarget)
              onMetadata({summary: nextSummary})
            }}
            onBlur={(event) => {
              const relatedTarget = event.relatedTarget
              if (
                relatedTarget instanceof Element &&
                relatedTarget.closest('[role="menu"], [data-radix-menu-content], [data-radix-popover-content]')
              ) {
                return
              }
              onSummaryRequestedChange(false)
              setSummaryFocused(false)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                onCancelEdit?.()
                event.currentTarget.blur()
                return
              }
              if (event.key === 'Enter') {
                event.preventDefault()
                onSummaryEnter?.()
              }
            }}
            placeholder={isHomeDocument ? 'Add a summary of what your space is about' : 'Document Summary'}
          />
        </FieldWithCounter>
      ) : null}
    </div>
  )
}

/** A text field with a limit counter beside it. */
function FieldWithCounter({
  id,
  length,
  maxLength,
  children,
}: {
  id: string
  length: number
  maxLength?: number
  children: React.ReactNode
}) {
  if (maxLength === undefined) return <>{children}</>
  return (
    <div className="flex items-start gap-4">
      <div className="min-w-0 flex-1">{children}</div>
      <span
        id={id}
        className={cn(
          'shrink-0 pt-2 text-sm tabular-nums',
          // A value saved elsewhere, or before the limit, can be longer.
          length > maxLength ? 'text-destructive' : 'text-muted-foreground',
        )}
      >
        {length}/{maxLength}
      </span>
    </div>
  )
}

const MetadataHintButton = forwardRef<
  HTMLButtonElement,
  React.ComponentProps<'button'> & {icon: React.ReactNode; loading?: boolean}
>(function MetadataHintButton({children, icon, ...props}, ref) {
  return (
    <Button
      ref={ref}
      type="button"
      variant="ghost"
      size="xs"
      className="text-muted-foreground hover:text-foreground h-7 rounded-full px-2 text-xs font-medium opacity-80 hover:bg-black/5 hover:opacity-100 active:scale-[0.98] dark:hover:bg-white/10"
      {...props}
    >
      {icon}
      <span>{children}</span>
    </Button>
  )
})

function resizeTextarea(el: HTMLTextAreaElement) {
  el.style.height = 'auto'
  el.style.height = `${el.scrollHeight}px`
}
