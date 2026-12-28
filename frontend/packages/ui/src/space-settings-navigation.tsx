import {combine} from '@atlaskit/pragmatic-drag-and-drop/combine'
import {draggable, dropTargetForElements, monitorForElements} from '@atlaskit/pragmatic-drag-and-drop/element/adapter'
import type {HMDocument, HMNavigationItem, HMThemeFont, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {useResource} from '@shm/shared/models/entity'
import {readSpaceContentWidth} from '@shm/shared/space-settings'
import {resolveSpaceTheme, THEME_FONT_OPTIONS} from '@shm/shared/space-theme'
import {unpackHmId} from '@shm/shared/utils/entity-id-url'
import {
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  EllipsisVertical,
  FileText,
  Globe,
  GripVertical,
  Home,
  Link as LinkIcon,
  Lock,
  Pencil,
  Plus,
  Trash2,
  X,
  type LucideIcon,
} from 'lucide-react'
import {nanoid} from 'nanoid'
import {useContext, useEffect, useMemo, useRef, useState, type HTMLAttributes, type PointerEvent} from 'react'
import {Button} from './button'
import {Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle} from './components/dialog'
import {Input} from './components/input'
import {Label} from './components/label'
import {RadioGroup, RadioGroupItem} from './components/radio-group'
import {SegmentedControl} from './components/segmented-control'
import {useImageUrl} from './get-file-url'
import {HMDocURLInput} from './hm-doc-url-input'
import {HMIcon} from './hm-icon'
import {SmallListItem} from './list-item'
import {OptionsDropdown} from './options-dropdown'
import {Select, SelectContent, SelectItem, SelectTrigger, SelectValue} from './select-dropdown'
import {EditNavPanePlacementContext} from './site-header'
import {
  DiscardChangesDialog,
  SettingHint,
  SettingsToggle,
  useReportDirty,
  type SpaceHomeUpdater,
} from './space-settings'
import {SizableText} from './text'
import {toast} from './toast'
import {Tooltip} from './tooltip'
import {useResponsiveItems} from './use-responsive-items'
import {cn} from './utils'

// UI values for the header-layout select.
const HEADER_LAYOUTS = [
  {value: 'horizontal', label: 'Horizontal', stored: '' as const},
  {value: 'center', label: 'Vertical', stored: 'Center' as const},
]

// Order aware equality for nav items.
function navItemsEqual(a: HMNavigationItem[], b: HMNavigationItem[]): boolean {
  if (a.length !== b.length) return false
  return a.every((item, i) => item.id === b[i]?.id && item.text === b[i]?.text && item.link === b[i]?.link)
}

// Published nav block.
function readPublishedNav(document: HMDocument): HMNavigationItem[] {
  return (
    document.detachedBlocks?.navigation?.children
      ?.map((child) => {
        const linkBlock = child.block?.type === 'Link' ? child.block : null
        if (!linkBlock) return null
        return {
          id: linkBlock.id,
          type: 'Link',
          text: linkBlock.text || '',
          link: linkBlock.link ?? '',
        } satisfies HMNavigationItem
      })
      .filter((item): item is HMNavigationItem => item !== null) ?? []
  )
}

/** Preview of the navigation items. */
export function getNavigationPreviewItems(items: HMNavigationItem[]): HMNavigationItem[] {
  return [{id: '__site_home__', type: 'Link', text: 'Home', link: ''}, ...items]
}

/** How many links the top bar holds. */
export const MAX_NAV_LINKS = 6

const CONTENT_WIDTHS = [
  {value: 'S', label: 'Small'},
  {value: 'M', label: 'Medium'},
  {value: 'L', label: 'Large'},
] as const

/** The Navigation tab of Space Settings. */
export function SpaceSettingsNavigation({
  siteId,
  document,
  updateHome,
  onDirtyChange,
}: {
  siteId: UnpackedHypermediaId
  document: HMDocument
  updateHome: SpaceHomeUpdater
  onDirtyChange: (isDirty: boolean) => void
}) {
  const [navItems, setNavItems] = useState<HMNavigationItem[] | null>(null)
  const [headerLayout, setHeaderLayout] = useState<string | null>(null)
  const [contentWidth, setContentWidth] = useState<'S' | 'M' | 'L' | null>(null)
  const [showOutline, setShowOutline] = useState<boolean | null>(null)
  const [headingFont, setHeadingFont] = useState<HMThemeFont | null>(null)
  const [bodyFont, setBodyFont] = useState<HMThemeFont | null>(null)
  const [dialogItem, setDialogItem] = useState<HMNavigationItem | null>(null)
  const [dialogIsNew, setDialogIsNew] = useState(false)

  const publishedMetadata = document.metadata
  const publishedNav = useMemo(() => readPublishedNav(document), [document])
  const storedLayout = publishedMetadata.theme?.headerLayout ?? ''
  const currentLayout = HEADER_LAYOUTS.find((l) => l.stored === storedLayout)?.value || 'horizontal'
  const currentContentWidth = readSpaceContentWidth(publishedMetadata) ?? 'M'
  const currentShowOutline = publishedMetadata.showOutline !== false
  const currentFonts = resolveSpaceTheme(publishedMetadata.theme).fonts
  // Dirty state is derived by comparing edits against the published values.
  // This lets it self clear once the save's refetch lands.
  const isDirty =
    (navItems !== null && !navItemsEqual(navItems, publishedNav)) ||
    (headerLayout !== null && headerLayout !== currentLayout) ||
    (contentWidth !== null && contentWidth !== currentContentWidth) ||
    (showOutline !== null && showOutline !== currentShowOutline) ||
    (headingFont !== null && headingFont !== currentFonts.heading) ||
    (bodyFont !== null && bodyFont !== currentFonts.body)

  useReportDirty(isDirty, onDirtyChange)

  const navValue = navItems ?? publishedNav
  const layoutValue = headerLayout ?? currentLayout
  const contentWidthValue = contentWidth ?? currentContentWidth
  const showOutlineValue = showOutline ?? currentShowOutline
  const headingFontValue = headingFont ?? currentFonts.heading
  const bodyFontValue = bodyFont ?? currentFonts.body
  const canSave = isDirty && !updateHome.isPending
  const atLinkLimit = navValue.length >= MAX_NAV_LINKS

  const setNav = (items: HMNavigationItem[]) => setNavItems(items)

  const openNewDialog = () => {
    setDialogItem({id: nanoid(), type: 'Link', text: '', link: ''})
    setDialogIsNew(true)
  }
  const openEditDialog = (item: HMNavigationItem) => {
    setDialogItem(item)
    setDialogIsNew(false)
  }
  const submitDialog = (item: HMNavigationItem) => {
    if (dialogIsNew) setNav([...navValue, item])
    else setNav(navValue.map((i) => (i.id === item.id ? item : i)))
    setDialogItem(null)
  }
  const removeItem = (id: string) => setNav(navValue.filter((i) => i.id !== id))

  async function handleSave() {
    try {
      const stored = HEADER_LAYOUTS.find((l) => l.value === layoutValue)?.stored ?? ''
      await updateHome.mutateAsync({
        updateMetadata: (current) => ({
          ...current,
          // Width and outline apply to every document in the space once set, so
          // only write them when changed. The width moves into the theme, and the
          // older top-level key is removed so the space keeps a single value.
          ...(contentWidth !== null ? {contentWidth: undefined} : {}),
          ...(showOutline !== null ? {showOutline} : {}),
          theme: {
            ...current.theme,
            headerLayout: stored,
            ...(contentWidth !== null ? {contentWidth} : {}),
            // A space that never picked its fonts keeps following the defaults, so only write a font once picked.
            ...(headingFont !== null || bodyFont !== null
              ? {
                  fonts: {
                    ...current.theme?.fonts,
                    ...(headingFont !== null ? {heading: headingFont} : {}),
                    ...(bodyFont !== null ? {body: bodyFont} : {}),
                  },
                }
              : {}),
          },
        }),
        ...(navItems ? {navigation: navItems} : {}),
      })
      toast.success('Navigation updated')
    } catch (error) {
      // Edits stay in place, so retrying sends the same changes again.
      toast.error(error instanceof Error ? error.message : 'Failed to update navigation', {
        action: {label: 'Retry', onClick: () => void handleSave()},
      })
    }
  }

  return (
    <>
      <div className="flex items-center justify-between">
        <SizableText size="2xl" weight="bold">
          Navigation
        </SizableText>
        <Button variant="default" disabled={!canSave} onClick={handleSave}>
          {updateHome.isPending ? 'Saving…' : 'Save'}
        </Button>
      </div>

      <div className="flex flex-col gap-3">
        <SizableText weight="bold">Bar links</SizableText>
        <HeaderPreview
          siteId={siteId}
          name={publishedMetadata.name}
          icon={publishedMetadata.icon}
          logo={publishedMetadata.seedExperimentalLogo}
          items={navValue}
          isCenter={layoutValue === 'center'}
        />
        <NavItemList items={navValue} onReorder={setNav} onEdit={openEditDialog} onRemove={removeItem} />
        <Tooltip asChild content={atLinkLimit ? `The top bar holds up to ${MAX_NAV_LINKS} links` : ''}>
          <div className="w-full max-w-sm">
            <button
              type="button"
              onClick={openNewDialog}
              disabled={atLinkLimit}
              className="border-border text-muted-foreground hover:text-foreground hover:border-muted-foreground/50 flex w-full items-center gap-2 rounded-md border border-dashed px-4 py-3 transition-colors disabled:pointer-events-none disabled:opacity-50"
            >
              <Plus className="size-4" />
              Add a link
            </button>
          </div>
        </Tooltip>
      </div>

      <div className="flex flex-col gap-3">
        <SizableText weight="bold">Display</SizableText>
        <div className="grid grid-cols-1 items-end gap-4 lg:grid-cols-3">
          <div className="flex flex-col gap-2">
            <SizableText weight="medium">Header layout</SizableText>
            <Select value={layoutValue} onValueChange={setHeaderLayout}>
              <SelectTrigger className="h-10">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {HEADER_LAYOUTS.map((l) => (
                  <SelectItem key={l.value} value={l.value}>
                    {l.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-2">
            <SizableText weight="medium">Content Width</SizableText>
            <Select value={contentWidthValue} onValueChange={(value) => setContentWidth(value as 'S' | 'M' | 'L')}>
              <SelectTrigger className="h-10">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CONTENT_WIDTHS.map((w) => (
                  <SelectItem key={w.value} value={w.value}>
                    {w.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <SettingsToggle
            id="space-show-outline"
            label="Show outline"
            hint="Shows each document's outline beside its content."
            checked={showOutlineValue}
            onCheckedChange={setShowOutline}
          />
        </div>
      </div>

      <div className="flex flex-col gap-3">
        <SizableText weight="bold">Fonts</SizableText>
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <ThemeFontSetting
            label="Heading font"
            hint="Titles and headings of the space's documents."
            value={headingFontValue}
            onValueChange={setHeadingFont}
          />
          <ThemeFontSetting
            label="Body font"
            hint="Text of the space's documents."
            value={bodyFontValue}
            onValueChange={setBodyFont}
          />
        </div>
      </div>

      {dialogItem ? (
        <NavItemDialog
          item={dialogItem}
          isNew={dialogIsNew}
          homeId={siteId}
          filterPresets={(candidate) => !navValue.some((i) => i.id !== dialogItem.id && i.link === candidate.link)}
          onSubmit={submitDialog}
          onClose={() => setDialogItem(null)}
        />
      ) : null}
    </>
  )
}

/** A font setting of the space theme. */
function ThemeFontSetting({
  label,
  hint,
  value,
  onValueChange,
}: {
  label: string
  hint: string
  value: HMThemeFont
  onValueChange: (value: HMThemeFont) => void
}) {
  return (
    <div className="bg-muted flex items-center justify-between gap-4 rounded-md px-4 py-3">
      <div className="flex items-center gap-1.5">
        <Label>{label}</Label>
        <SettingHint label={label} hint={hint} />
      </div>
      <SegmentedControl aria-label={label} value={value} onChange={onValueChange} options={[...THEME_FONT_OPTIONS]} />
    </div>
  )
}

/** The owner's top bar control. Either "Add link" or pencil icon. */
export function HeaderAddLink({
  siteId,
  document,
  updateHome,
}: {
  siteId: UnpackedHypermediaId
  document: HMDocument
  updateHome: SpaceHomeUpdater
}) {
  const placement = useContext(EditNavPanePlacementContext)
  const [dialog, setDialog] = useState<'add' | 'manage' | null>(null)
  const publishedNav = useMemo(() => readPublishedNav(document), [document])
  const hasLinks = publishedNav.length > 0

  async function addLink(item: HMNavigationItem) {
    setDialog(null)
    try {
      await updateHome.mutateAsync({navigation: [...publishedNav, item]})
      toast.success('Link added to the top bar')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to add the link', {
        action: {label: 'Retry', onClick: () => void addLink(item)},
      })
    }
  }

  const label = hasLinks ? 'Edit top bar links' : 'Add link'
  const open = () => setDialog(hasLinks ? 'manage' : 'add')

  return (
    <>
      {placement === 'menu' ? (
        <SmallListItem
          bold
          title={hasLinks ? 'Edit links' : 'Add link'}
          icon={hasLinks ? <Pencil className="size-4" /> : <Plus className="size-4" />}
          disabled={updateHome.isPending}
          onClick={open}
        />
      ) : hasLinks ? (
        <Tooltip content={label}>
          <Button
            variant="ghost"
            size="icon"
            aria-label={label}
            className="text-muted-foreground hover:text-foreground opacity-0 transition-opacity group-hover/nav:opacity-100 focus-visible:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100"
            disabled={updateHome.isPending}
            onClick={open}
          >
            <Pencil className="size-4" />
          </Button>
        </Tooltip>
      ) : (
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground hover:text-foreground"
          disabled={updateHome.isPending}
          onClick={open}
        >
          <Plus className="size-4" />
          Add link
        </Button>
      )}
      {dialog === 'add' ? (
        <NavItemDialog
          item={newNavItem()}
          isNew
          homeId={siteId}
          filterPresets={(candidate) => !publishedNav.some((i) => i.link === candidate.link)}
          onSubmit={addLink}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === 'manage' ? (
        <TopBarLinksDialog
          siteId={siteId}
          publishedNav={publishedNav}
          updateHome={updateHome}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  )
}

function newNavItem(): HMNavigationItem {
  return {id: nanoid(), type: 'Link', text: '', link: ''}
}

/** Lists the top bar's links to rename, reorder, remove and add. Edits stay in the dialog until Done publishes them. */
function TopBarLinksDialog({
  siteId,
  publishedNav,
  updateHome,
  onClose,
}: {
  siteId: UnpackedHypermediaId
  publishedNav: HMNavigationItem[]
  updateHome: SpaceHomeUpdater
  onClose: () => void
}) {
  const [items, setItems] = useState(publishedNav)
  const [newItem, setNewItem] = useState<HMNavigationItem | null>(null)
  const [isConfirmingDiscard, setIsConfirmingDiscard] = useState(false)
  const {draggingOverId, touchDragHandlers} = useNavItemReorder(items, setItems)

  const finalItems = items.map((item) => ({...item, text: item.text.trim()}))
  const isDirty = !navItemsEqual(finalItems, publishedNav)
  const hasUnnamedLink = finalItems.some((item) => !item.text)
  const atLinkLimit = items.length >= MAX_NAV_LINKS

  function requestClose() {
    if (isDirty) setIsConfirmingDiscard(true)
    else onClose()
  }

  function moveItem(index: number, offset: number) {
    const next = [...items]
    next.splice(index + offset, 0, ...next.splice(index, 1))
    setItems(next)
  }

  async function publish() {
    if (!isDirty) return onClose()
    try {
      await updateHome.mutateAsync({navigation: finalItems})
      toast.success('Top bar links updated')
      onClose()
    } catch (error) {
      // The dialog stays open with the edits, so retrying sends them again.
      toast.error(error instanceof Error ? error.message : 'Failed to update the top bar links', {
        action: {label: 'Retry', onClick: () => void publish()},
      })
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && requestClose()}>
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-xl overflow-y-auto"
        // Prevent focus so mobile keyboard doesn't open
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          ;(event.currentTarget as HTMLElement).focus()
        }}
      >
        <DialogHeader>
          <DialogTitle>Top bar links</DialogTitle>
        </DialogHeader>
        <div className="border-border overflow-hidden rounded-lg border dark:border-white/10">
          <div className="bg-muted/40 flex items-center gap-3 px-4 py-3">
            <Home className="text-muted-foreground size-4" />
            <SizableText weight="medium" className="flex-1">
              Home
            </SizableText>
            <SizableText size="sm" color="muted">
              Always first
            </SizableText>
          </div>
          {items.map((item, index) => (
            <TopBarLinkRow
              key={item.id}
              item={item}
              isDraggingOver={draggingOverId === item.id}
              touchDrag={touchDragHandlers(item.id)}
              onRename={(text) => setItems(items.map((i) => (i.id === item.id ? {...i, text} : i)))}
              onMoveUp={index > 0 ? () => moveItem(index, -1) : undefined}
              onMoveDown={index < items.length - 1 ? () => moveItem(index, 1) : undefined}
              onRemove={() => setItems(items.filter((i) => i.id !== item.id))}
            />
          ))}
          {items.length === 0 ? (
            <SizableText
              size="sm"
              color="muted"
              className="border-border block border-t px-4 py-3 dark:border-white/10"
            >
              No links yet. Add the few places members visit most.
            </SizableText>
          ) : null}
        </div>
        <DialogFooter className="flex-row items-center justify-between gap-3 sm:justify-between">
          <Tooltip content={atLinkLimit ? `The top bar holds up to ${MAX_NAV_LINKS} links` : ''}>
            <span>
              <Button variant="outline" disabled={atLinkLimit} onClick={() => setNewItem(newNavItem())}>
                <Plus className="size-4" />
                Add link
              </Button>
            </span>
          </Tooltip>
          <Button variant="default" disabled={hasUnnamedLink || updateHome.isPending} onClick={() => void publish()}>
            {updateHome.isPending ? 'Saving…' : 'Done'}
          </Button>
        </DialogFooter>
        {newItem ? (
          <NavItemDialog
            item={newItem}
            isNew
            homeId={siteId}
            filterPresets={(candidate) => !items.some((i) => i.link === candidate.link)}
            onSubmit={(item) => {
              setItems([...items, item])
              setNewItem(null)
            }}
            onClose={() => setNewItem(null)}
          />
        ) : null}
        <DiscardChangesDialog
          description="Your changes to the top bar links will be lost."
          onDiscard={isConfirmingDiscard ? onClose : null}
          onCancel={() => setIsConfirmingDiscard(false)}
        />
      </DialogContent>
    </Dialog>
  )
}

function TopBarLinkRow({
  item,
  isDraggingOver,
  touchDrag,
  onRename,
  onMoveUp,
  onMoveDown,
  onRemove,
}: {
  item: HMNavigationItem
  isDraggingOver: boolean
  touchDrag: HTMLAttributes<HTMLDivElement>
  onRename: (text: string) => void
  onMoveUp?: () => void
  onMoveDown?: () => void
  onRemove: () => void
}) {
  const {rowRef, handleRef} = useDraggableNavRow(item.id)
  const name = item.text || 'link'

  return (
    <div
      ref={rowRef}
      data-nav-item-id={item.id}
      className={cn(
        'border-border bg-background flex items-center gap-2 border-t px-2 py-2.5 sm:gap-3 dark:border-white/10',
        isDraggingOver && 'ring-primary/60 ring-2 ring-inset',
      )}
    >
      <div
        ref={handleRef}
        aria-hidden
        className="text-muted-foreground hover:text-foreground cursor-grab touch-none p-1 active:cursor-grabbing"
        style={DRAG_HANDLE_STYLE}
        {...touchDrag}
      >
        <GripVertical className="size-4" />
      </div>
      <Input
        aria-label={`Name of ${name}`}
        value={item.text}
        maxLength={NAV_LINK_NAME_MAX_LENGTH}
        aria-invalid={!item.text.trim()}
        onChange={(event) => onRename(event.target.value)}
        className={cn('min-w-0 flex-1 sm:w-40 sm:flex-none', DARK_FIELD_BORDER)}
      />
      <NavLinkTarget link={item.link} />
      <div className="flex shrink-0 items-center">
        <Button variant="ghost" size="icon" aria-label={`Move ${name} up`} disabled={!onMoveUp} onClick={onMoveUp}>
          <ChevronUp className="size-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Move ${name} down`}
          disabled={!onMoveDown}
          onClick={onMoveDown}
        >
          <ChevronDown className="size-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Remove ${name}`}
          className="text-destructive hover:text-destructive"
          onClick={onRemove}
        >
          <Trash2 className="size-4" />
        </Button>
      </div>
    </div>
  )
}

// Where a link goes: the document's title, or the web address it opens in a new tab.
function NavLinkTarget({link}: {link: string}) {
  const docId = unpackHmId(link)
  const resource = useResource(docId)
  const className = 'hidden min-w-0 flex-1 truncate text-sm sm:block'
  if (!docId) {
    return (
      <a href={link} target="_blank" rel="noopener noreferrer" className={cn(className, 'text-muted-foreground')}>
        {link} <ArrowUpRight aria-hidden className="inline size-3.5" />
      </a>
    )
  }
  const title = resource.data?.type === 'document' ? resource.data.document.metadata.name : undefined
  return (
    <SizableText size="sm" color="muted" className={className}>
      {title ? `${title} · Document` : 'Document'}
    </SizableText>
  )
}

// Preview of the site header, reflecting the selected layout.
function HeaderPreview({
  siteId,
  name,
  icon,
  logo,
  items,
  isCenter,
}: {
  siteId: UnpackedHypermediaId
  name?: string
  icon?: string
  logo?: string
  items: HMNavigationItem[]
  isCenter: boolean
}) {
  const imageUrl = useImageUrl()
  const labelItems = useMemo(
    () =>
      getNavigationPreviewItems(items)
        .filter((i) => i.text.trim())
        .map((i) => ({key: i.id, text: i.text})),
    [items],
  )
  // Overflow items collapse into a caret dropdown instead of wrapping.
  const {containerRef, itemRefs, visibleItems, overflowItems} = useResponsiveItems({
    items: labelItems,
    gapWidth: 16,
    reservedWidth: 36,
  })

  // As in the site header, a logo replaces the icon and name.
  const brand = logo ? (
    <img alt={name || 'Space logo'} src={imageUrl(logo, 'M')} className="h-15 min-w-0 object-contain" />
  ) : (
    <>
      <HMIcon id={siteId} name={name} icon={icon} size={40} className="shrink-0" />
      {name ? <SizableText weight="bold">{name}</SizableText> : null}
    </>
  )

  const navRow =
    labelItems.length === 0 ? (
      <div className={cn('flex items-center', isCenter ? 'justify-center' : 'flex-1 justify-end')}>
        <SizableText color="muted" className="italic">
          No links added yet
        </SizableText>
      </div>
    ) : (
      <div
        ref={containerRef}
        className={cn(
          'relative flex items-center gap-4 overflow-hidden',
          isCenter ? 'w-full justify-center' : 'flex-1 justify-end',
        )}
      >
        {/* Hidden measurement container (measures each item's natural width) */}
        <div className="pointer-events-none absolute top-0 left-0 flex items-center gap-4 opacity-0">
          {labelItems.map((item) => (
            <div
              key={`measure-${item.key}`}
              ref={(el) => {
                if (el) itemRefs.current.set(item.key, el)
                else itemRefs.current.delete(item.key)
              }}
            >
              <SizableText weight="medium" className="whitespace-nowrap">
                {item.text}
              </SizableText>
            </div>
          ))}
        </div>
        {visibleItems.map((item) => (
          <SizableText key={item.key} weight="medium" color="muted" className="shrink-0 whitespace-nowrap">
            {item.text}
          </SizableText>
        ))}
        {overflowItems.length > 0 ? (
          <OptionsDropdown
            side="bottom"
            align="end"
            ariaLabel="More navigation items"
            button={
              <button className="text-muted-foreground hover:text-foreground flex size-6 shrink-0 items-center justify-center rounded-full">
                <ChevronDown className="size-4" />
              </button>
            }
            menuItems={overflowItems.map((item) => ({
              key: item.key,
              label: item.text,
              icon: null,
              onClick: () => {},
            }))}
          />
        ) : null}
      </div>
    )

  return (
    <div className="rounded-lg bg-black/5 p-4 dark:bg-black/40">
      {isCenter ? (
        <div className="border-border bg-panel flex flex-col items-center gap-3 rounded-md border p-4">
          <div className="flex items-center gap-2">{brand}</div>
          {navRow}
        </div>
      ) : (
        <div className="border-border bg-panel flex items-center gap-3 rounded-md border p-4">
          {brand}
          {navRow}
        </div>
      )}
    </div>
  )
}

// Reorders a list of links by dragging a row onto another, with a mouse or a finger.
function useNavItemReorder(items: HMNavigationItem[], onReorder: (items: HMNavigationItem[]) => void) {
  const [draggingOverId, setDraggingOverId] = useState<string | null>(null)
  const touchDrag = useRef<{
    id: string
    pointerId: number
    copy: HTMLElement
    startX: number
    startY: number
  } | null>(null)

  function moveItemOnto(fromId: string, toId: string) {
    const from = items.findIndex((i) => i.id === fromId)
    const to = items.findIndex((i) => i.id === toId)
    if (from === -1 || to === -1 || from === to) return
    const next = [...items]
    next.splice(to, 0, ...next.splice(from, 1))
    onReorder(next)
  }

  useEffect(() => {
    return monitorForElements({
      onDrag: ({location}) => setDraggingOverId((location.current.dropTargets[0]?.data.id as string) ?? null),
      onDrop: ({source, location}) => {
        setDraggingOverId(null)
        const over = location.current.dropTargets[0]
        if (over) moveItemOnto(source.data.id as string, over.data.id as string)
      },
    })
  }, [items, onReorder])

  // Drag handlers for touch screens.
  function touchDragHandlers(id: string) {
    const rowAtPointer = (event: PointerEvent<HTMLDivElement>) =>
      document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-nav-item-id]')?.dataset
        .navItemId ?? null
    function stopDragging() {
      touchDrag.current?.copy.remove()
      touchDrag.current = null
      setDraggingOverId(null)
    }
    return {
      onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
        const row = event.currentTarget.closest<HTMLElement>('[data-nav-item-id]')
        // One finger drags at a time; any other finger is ignored until it lifts.
        if (event.pointerType !== 'touch' || !row || touchDrag.current) return
        event.currentTarget.setPointerCapture(event.pointerId)
        const {left, top, width, height} = row.getBoundingClientRect()
        const copy = row.cloneNode(true) as HTMLElement
        copy.className = cn(row.className, 'pointer-events-none fixed z-50 opacity-70 shadow-md')
        copy.setAttribute('aria-hidden', 'true')
        copy.setAttribute('inert', '')
        Object.assign(copy.style, {left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px`})
        document.body.append(copy)
        touchDrag.current = {id, pointerId: event.pointerId, copy, startX: event.clientX, startY: event.clientY}
      },
      onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
        const drag = touchDrag.current
        if (drag?.pointerId !== event.pointerId) return
        drag.copy.style.transform = `translate(${event.clientX - drag.startX}px, ${event.clientY - drag.startY}px)`
        setDraggingOverId(rowAtPointer(event))
      },
      onPointerUp: (event: PointerEvent<HTMLDivElement>) => {
        const drag = touchDrag.current
        if (drag?.pointerId !== event.pointerId) return
        stopDragging()
        const toId = rowAtPointer(event)
        if (toId) moveItemOnto(drag.id, toId)
      },
      onPointerCancel: (event: PointerEvent<HTMLDivElement>) => {
        if (touchDrag.current?.pointerId === event.pointerId) stopDragging()
      },
    }
  }

  return {draggingOverId, touchDragHandlers}
}

// Makes a row draggable by its handle, and a place to drop other rows.
function useDraggableNavRow(id: string) {
  const rowRef = useRef<HTMLDivElement>(null)
  const handleRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!rowRef.current || !handleRef.current) return
    return combine(
      draggable({element: rowRef.current, dragHandle: handleRef.current, getInitialData: () => ({id})}),
      dropTargetForElements({element: rowRef.current, getData: () => ({id})}),
    )
  }, [id])

  return {rowRef, handleRef}
}

// Long-press callouts and text selection would interrupt a finger drag.
const DRAG_HANDLE_STYLE = {userSelect: 'none', WebkitUserSelect: 'none', WebkitTouchCallout: 'none'} as const

function NavItemList({
  items,
  onReorder,
  onEdit,
  onRemove,
}: {
  items: HMNavigationItem[]
  onReorder: (items: HMNavigationItem[]) => void
  onEdit: (item: HMNavigationItem) => void
  onRemove: (id: string) => void
}) {
  const {draggingOverId, touchDragHandlers} = useNavItemReorder(items, onReorder)

  return (
    <div className="flex flex-col gap-2">
      <div className="border-border bg-muted/40 flex items-center gap-3 rounded-md border px-3 py-2.5">
        <Lock className="text-muted-foreground size-4" />
        <SizableText className="flex-1">Home</SizableText>
        <SizableText size="sm" color="muted">
          Fixed
        </SizableText>
      </div>
      {items.map((item) => (
        <NavItemRow
          key={item.id}
          item={item}
          isDraggingOver={draggingOverId === item.id}
          onEdit={() => onEdit(item)}
          onRemove={() => onRemove(item.id)}
          touchDrag={touchDragHandlers(item.id)}
        />
      ))}
    </div>
  )
}

function NavItemRow({
  item,
  isDraggingOver,
  onEdit,
  onRemove,
  touchDrag,
}: {
  item: HMNavigationItem
  isDraggingOver: boolean
  onEdit: () => void
  onRemove: () => void
  touchDrag: HTMLAttributes<HTMLDivElement>
}) {
  const {rowRef, handleRef} = useDraggableNavRow(item.id)

  return (
    <div
      ref={rowRef}
      data-nav-item-id={item.id}
      className={cn(
        'border-border flex items-center gap-3 rounded-md border bg-white px-3 py-2.5 dark:bg-black',
        isDraggingOver && 'ring-primary/60 ring-2',
      )}
    >
      <div
        ref={handleRef}
        className="text-muted-foreground hover:text-foreground cursor-grab touch-none p-1 active:cursor-grabbing"
        style={DRAG_HANDLE_STYLE}
        {...touchDrag}
      >
        <EllipsisVertical className="size-4" />
      </div>
      <button
        type="button"
        onClick={onEdit}
        aria-label={`Edit ${item.text || 'link'}`}
        className="min-w-0 flex-1 text-left"
      >
        <SizableText className={cn('block truncate', !item.text.trim() && 'text-muted-foreground')}>
          {item.text || 'Untitled link'}
        </SizableText>
      </button>
      <Tooltip content="Remove link">
        <Button variant="ghost" size="icon" aria-label={`Remove ${item.text || 'link'}`} onClick={onRemove}>
          <X className="size-4" />
        </Button>
      </Tooltip>
    </div>
  )
}

type NavLinkKind = 'external' | 'document'

const NAV_LINK_NAME_MAX_LENGTH = 20
const DARK_FIELD_BORDER = 'dark:border-white/15'

function NavItemDialog({
  item,
  isNew,
  homeId,
  filterPresets,
  onSubmit,
  onClose,
}: {
  item: HMNavigationItem
  isNew: boolean
  homeId: UnpackedHypermediaId
  filterPresets: (candidate: {link: string}) => boolean
  onSubmit: (item: HMNavigationItem) => void
  onClose: () => void
}) {
  const isDocumentLink = !!unpackHmId(item.link)
  const [kind, setKind] = useState<NavLinkKind>(item.link && !isDocumentLink ? 'external' : 'document')
  const [url, setUrl] = useState(isDocumentLink ? '' : item.link)
  const [docLink, setDocLink] = useState(isDocumentLink ? item.link : '')
  const [text, setText] = useState(item.text)
  // The URL error waits until the owner leaves the field, so it doesn't flag a half-typed address.
  const [isUrlTouched, setIsUrlTouched] = useState(false)

  const trimmedUrl = url.trim()
  const externalHref = /^https?:\/\//i.test(trimmedUrl) ? trimmedUrl : `https://${trimmedUrl}`
  const isUrlValid = URL.canParse(externalHref) && new URL(externalHref).hostname.includes('.')
  const docId = kind === 'document' ? unpackHmId(docLink) : null
  const docResource = useResource(docId)
  const docTitle = docResource.data?.type === 'document' ? docResource.data.document.metadata.name : undefined
  const showUrlError = isUrlTouched && !!trimmedUrl && !isUrlValid
  const nextItem: HMNavigationItem = {
    id: item.id,
    type: 'Link',
    text: text.trim(),
    link: kind === 'external' ? externalHref : docLink,
  }
  const isChanged = isNew || nextItem.text !== item.text || nextItem.link !== item.link
  const canAdd = !!nextItem.text && (kind === 'external' ? isUrlValid : !!docId) && isChanged
  const nameHint =
    kind === 'external'
      ? isUrlValid
        ? `Opens ${externalHref} in a new tab`
        : 'Opens in a new tab'
      : docId
        ? `Opens ${docTitle || 'the selected document'}`
        : 'Pick a document above'

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      {/* Visible overflow lets the document search results float past the dialog's edge. */}
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md overflow-visible"
        // Focusing the first field would open a phone's keyboard before the owner has chosen a link kind.
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          ;(event.currentTarget as HTMLElement).focus()
        }}
      >
        <DialogHeader>
          <DialogTitle>{isNew ? 'Add link to the top bar' : 'Edit link'}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-6">
          <div className="flex flex-col gap-3 rounded-lg bg-black/5 p-4 dark:bg-black/40">
            <SizableText size="sm">What should this link to?</SizableText>
            <RadioGroup value={kind} onValueChange={(value) => setKind(value as NavLinkKind)} className="gap-3">
              <NavLinkKindOption
                value="document"
                icon={FileText}
                label="Existing document"
                selected={kind === 'document'}
              >
                <HMDocURLInput
                  link={docLink}
                  homeId={homeId}
                  filterPresets={filterPresets}
                  overlayResults
                  onUpdate={(nextLink, title) => {
                    setDocLink(nextLink)
                    // Autofill the name from the selected doc's title if it isn't set.
                    if (title)
                      setText((current) => (current.trim() ? current : title.slice(0, NAV_LINK_NAME_MAX_LENGTH)))
                  }}
                />
              </NavLinkKindOption>
              <NavLinkKindOption
                value="external"
                icon={LinkIcon}
                label="External URL link"
                selected={kind === 'external'}
              >
                <div className="flex flex-col gap-2">
                  <div className="relative">
                    <Globe className="text-muted-foreground absolute top-1/2 left-3 size-4 -translate-y-1/2" />
                    <Input
                      id="nav-link-url"
                      aria-label="URL"
                      autoFocus
                      value={url}
                      aria-invalid={showUrlError}
                      onChange={(e) => setUrl(e.target.value)}
                      onBlur={() => setIsUrlTouched(true)}
                      placeholder="https://"
                      className={cn('pl-9', DARK_FIELD_BORDER)}
                    />
                  </div>
                  {showUrlError ? (
                    <SizableText size="sm" color="destructive">
                      Enter a valid web address
                    </SizableText>
                  ) : null}
                </div>
              </NavLinkKindOption>
            </RadioGroup>
          </div>
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="nav-link-name">Link name (shown in the top bar)</Label>
              <SizableText
                id="nav-link-name-count"
                size="sm"
                color={text.length > NAV_LINK_NAME_MAX_LENGTH ? 'destructive' : 'muted'}
                className="tabular-nums"
              >
                {text.length}/{NAV_LINK_NAME_MAX_LENGTH}
              </SizableText>
            </div>
            <Input
              id="nav-link-name"
              value={text}
              maxLength={NAV_LINK_NAME_MAX_LENGTH}
              aria-describedby="nav-link-name-count"
              onChange={(e) => setText(e.target.value)}
              placeholder="e.g. About, Projects, Blog"
              className={DARK_FIELD_BORDER}
            />
            {nameHint ? (
              <SizableText size="sm" color="muted" className="truncate">
                {nameHint}
              </SizableText>
            ) : null}
          </div>
        </div>
        <DialogFooter>
          <Button variant="default" className="w-full" disabled={!canAdd} onClick={() => onSubmit(nextItem)}>
            {isNew ? 'Add link' : 'Save link'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// One of the two link kinds, as a card with its radio on the right. The selected card holds its own field.
function NavLinkKindOption({
  value,
  icon: Icon,
  label,
  selected,
  children,
}: {
  value: NavLinkKind
  icon: LucideIcon
  label: string
  selected: boolean
  children: React.ReactNode
}) {
  const id = `nav-link-kind-${value}`
  return (
    <div
      className={cn(
        'bg-card flex flex-col gap-3 rounded-md border px-4 py-3 transition-colors',
        selected ? 'border-primary' : 'border-border hover:border-muted-foreground/50 dark:border-white/10',
      )}
    >
      <label htmlFor={id} className="flex cursor-pointer items-center gap-3">
        <Icon className={cn('size-4 shrink-0', !selected && 'text-muted-foreground')} />
        <SizableText weight="bold" color={selected ? undefined : 'muted'} className="flex-1">
          {label}
        </SizableText>
        <RadioGroupItem id={id} value={value} />
      </label>
      {selected ? children : null}
    </div>
  )
}
