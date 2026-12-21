import {packHmId, unpackHmId} from '@shm/shared/utils/entity-id-url'
import {Button} from '@shm/ui/button'
import {Input} from '@shm/ui/components/input'
import {Popover, PopoverAnchor, PopoverContent} from '@shm/ui/components/popover'
import {SegmentedControl} from '@shm/ui/components/segmented-control'
import {SwitchField} from '@shm/ui/form-fields'
import {cn} from '@shm/ui/utils'
import {BetweenHorizontalEnd, X} from 'lucide-react'
import {type RefObject, useId, useMemo, useState} from 'react'
import type {PartialBlock} from './blocknote/core'
import {childQueryIncludes} from './embed-insertion'
import {type ResolveUrl, useEmbedTarget} from './embed-search'
import type {DisplayComponentProps} from './media-render'
import {documentMentionUrl} from './mention-menu-machine'
import type {HMBlockSchema} from './schema'

const views = [
  {value: 'Card', label: 'Card', help: 'a compact card with the icon, title and optional image.'},
  {value: 'Content', label: 'Content embed', help: 'shows the document content here.'},
  {value: 'InlineLink', label: 'Link', help: 'a fixed link that keeps the text you write.'},
  {value: 'Mention', label: 'Mention', help: 'a dynamic link that always shows the original title.'},
  {value: 'Button', label: 'Button', help: 'a call to action with the current title.'},
  {value: 'Collection', label: 'Collection', help: 'a live list of the document’s sub-documents.'},
  {value: 'Link', label: 'Embed link', help: 'a separate block showing the document’s current title.'},
  {value: 'Comments', label: 'Discussion', help: 'shows the document’s comments here.'},
] as const
type View = (typeof views)[number]['value']
type Alignment = 'flex-start' | 'center' | 'flex-end'

export function EmbedSettings({
  anchor,
  block,
  editor,
  resolveUrl,
  onClose,
}: DisplayComponentProps & {
  anchor: RefObject<HTMLDivElement>
  resolveUrl: ResolveUrl
  onClose: (selection?: PartialBlock<HMBlockSchema>) => void
}) {
  const editing = !!block.props.url
  const heading = editing ? 'Edit Embed' : 'Insert Embed'
  const switchId = useId()
  // A resize or scroll may leave the trigger entirely outside the viewport.
  // Radix caps its reported available height, so pin that anchor to the edge.
  const visibleAnchor = useMemo(
    () => ({
      current: {
        get contextElement() {
          return anchor.current ?? undefined
        },
        getBoundingClientRect() {
          const rect = anchor.current?.getBoundingClientRect()
          if (!rect) return new DOMRect()
          const y = Math.max(-rect.height + 12, Math.min(rect.y, window.innerHeight - 12))
          return new DOMRect(rect.x, y, rect.width, rect.height)
        },
      },
    }),
    [anchor],
  )
  const {fields, from, viewSelector, target, title, isComment, version, loading, chooseDocument} = useEmbedTarget(
    editing ? unpackHmId(block.props.url) : null,
    resolveUrl,
  )
  const [view, setView] = useState<View>(
    block.props.view === 'Content' || block.props.view === 'Link' || block.props.view === 'Comments'
      ? block.props.view
      : 'Card',
  )
  const [name, setName] = useState('')
  const [alignment, setAlignment] = useState<Alignment>('flex-start')
  const [color, setColor] = useState('#237a66')
  const selectedView = views.find((v) => v.value === (isComment ? 'Content' : view))!
  const mention = target && documentMentionUrl(target.id, target.id.version || version)
  const needsVersion = selectedView.value === 'Mention' && !mention
  function save() {
    if (!target) return
    const url = packHmId(target.id)
    // The insertion command already split any surrounding paragraph. Replace
    // just the placeholder so its ID, children and neighboring text survive.
    switch (selectedView.value) {
      case 'InlineLink':
        return onClose({type: 'paragraph', content: [{type: 'link', href: url, content: title || url}]})
      case 'Mention':
        if (mention)
          onClose({type: 'paragraph', content: [{type: 'inline-embed', link: mention, mentionKind: 'document'}]})
        return
      case 'Button':
        return onClose({type: 'button', props: {url, name: name.trim(), alignment, color, defaultOpen: 'false'}})
      case 'Collection':
        return onClose({
          type: 'query',
          props: {style: 'List', queryIncludes: childQueryIncludes(target.id), defaultOpen: 'false'},
        })
      default:
        return onClose({type: 'embed', props: {url, view: selectedView.value, defaultOpen: 'false'}})
    }
  }

  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <PopoverAnchor virtualRef={visibleAnchor} />
      <PopoverContent
        aria-label={heading}
        contentEditable={false}
        align={editing ? 'end' : 'center'}
        sticky="always"
        collisionPadding={12}
        sideOffset={8}
        className={cn(
          'flex max-h-[calc(100dvh-24px)] w-[min(600px,calc(100vw-24px))] flex-col gap-3.5 overflow-y-auto rounded-xl p-5 text-sm shadow-xl [&>*]:shrink-0 [@media(max-height:575px)]:gap-2 [@media(max-height:575px)]:p-3',
          // Radix flips to the larger side. When neither side fits, slide over
          // the anchor before making the form itself scroll.
          'data-[side=bottom]:translate-y-[min(0px,calc(var(--radix-popover-content-available-height)-100%))]',
          'data-[side=top]:translate-y-[max(0px,calc(100%-var(--radix-popover-content-available-height)))]',
        )}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          from.current?.focus()
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          if (!editor._tiptapEditor.isDestroyed && document.activeElement === document.body) editor.focus()
        }}
        onKeyDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => {
          event.stopPropagation()
          // Blurring a search field collapses its results. Keep buttons in place
          // between pointer down and click, even when the popover flips sides.
          if ((event.target as Element).closest('button')) event.preventDefault()
        }}
        onClick={(event) => {
          event.stopPropagation()
          ;(event.target as Element).closest<HTMLElement>('[role=radio]')?.focus()
        }}
        onPaste={(event) => event.stopPropagation()}
      >
        <div className="flex items-center gap-3">
          <BetweenHorizontalEnd className="size-5" />
          <h2 className="flex-1 text-lg font-bold">{heading}</h2>
          <Button size="icon" variant="ghost" aria-label="Close" onClick={() => onClose()}>
            <X className="size-5" />
          </Button>
        </div>
        {fields}
        <div className="space-y-1" ref={viewSelector}>
          <div>Show as</div>
          <SegmentedControl
            aria-label="Show as"
            value={selectedView.value}
            options={[...views]}
            onChange={setView}
            disabled={isComment}
            className="bg-foreground/5 [&>button[aria-checked=true]]:bg-popover grid grid-cols-2 rounded-lg sm:grid-cols-4 [&>button]:justify-center [&>button]:rounded-md [&>button]:px-1 [&>button]:py-1.5 [&>button[aria-checked=true]]:font-semibold"
          />
        </div>
        {selectedView.value === 'Button' && (
          <div className="flex flex-col gap-2 rounded-lg border p-3">
            <label className="space-y-1">
              <span>Button text</span>
              <Input value={name} onChangeText={setName} placeholder={title} />
            </label>
            <p className="text-muted-foreground text-xs">Leave empty to follow the document title when it changes.</p>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                Align
                <SegmentedControl
                  aria-label="Align"
                  value={alignment}
                  onChange={setAlignment}
                  options={[
                    {value: 'flex-start', label: 'Left'},
                    {value: 'center', label: 'Center'},
                    {value: 'flex-end', label: 'Right'},
                  ]}
                  className="[&>button]:px-2"
                />
              </div>
              <label className="flex items-center gap-2">
                Colour
                <input
                  type="color"
                  aria-label="Colour"
                  className="size-7 cursor-pointer"
                  value={color}
                  onChange={(event) => setColor(event.target.value)}
                />
                <span className="text-muted-foreground text-xs">{color.toUpperCase()}</span>
              </label>
            </div>
          </div>
        )}
        {selectedView.value === 'Content' && target?.id.blockRef && target.id.blockRange?.start == null && (
          <SwitchField
            id={switchId}
            label="Include Children"
            aria-label="Include Children"
            checked={!!target.id.blockRange?.expanded}
            onCheckedChange={(expanded) => chooseDocument({...target, id: {...target.id, blockRange: {expanded}}})}
          />
        )}
        {selectedView.value === 'Content' && target?.id.version && !target.id.blockRef && (
          <SwitchField
            id={switchId}
            label="Show Latest Version"
            aria-label="Show Latest Version"
            checked={target.id.latest !== false}
            onCheckedChange={(latest) => chooseDocument({...target, id: {...target.id, latest}})}
          />
        )}
        {needsVersion && target && !loading && (
          <p role="alert" className="text-destructive text-xs">
            Could not load a published version for this mention.
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-muted-foreground min-w-40 flex-1 text-xs">
            <p>
              {selectedView.label}: {selectedView.help}
            </p>
            <p>You can change the embed later.</p>
          </div>
          <Button
            variant="brand"
            size="lg"
            className="rounded-lg px-4"
            disabled={!target || needsVersion}
            onClick={save}
          >
            {editing ? 'Save changes' : 'Insert Embed'}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
