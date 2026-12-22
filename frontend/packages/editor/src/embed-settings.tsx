import {collectionSource, defaultCollectionSettings} from '@seed-hypermedia/client/collection-embed'
import {useContainingDocumentId} from '@shm/shared'
import {packHmId, unpackHmId} from '@shm/shared/utils/entity-id-url'
import {Button} from '@shm/ui/button'
import {Input} from '@shm/ui/components/input'
import {Popover, PopoverAnchor, PopoverContent} from '@shm/ui/components/popover'
import {SegmentedControl} from '@shm/ui/components/segmented-control'
import {SwitchField} from '@shm/ui/form-fields'
import {cn} from '@shm/ui/utils'
import {AtSign, BetweenHorizontalEnd, X} from 'lucide-react'
import {type RefObject, useEffect, useId, useMemo, useState, useCallback, useRef} from 'react'
import type {PartialBlock} from './blocknote/core'
import {blockSizeOptions, readBlockSize} from './block-size'
import {readCollection, collectionBlock} from './collection-model'
import {CollectionSettings} from './collection-settings'
import {useEditorPopover} from './blocknote/react/EditorPopover'
import {startEmbedEdit} from './embed-edit'
import {resolveEmbedUrl} from './embed-url'
import {useEmbedTarget} from './embed-search'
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

type SettingsProps = DisplayComponentProps & {
  anchor: RefObject<HTMLDivElement>
  selectedMention?: {url: string; accountUid: string | null; allowBlocks: boolean; from: number}
  editing: boolean
  onDismiss?: () => void
}

export function useOpenEmbedSettings() {
  const open = useEditorPopover()
  return useCallback(
    (props: SettingsProps) => {
      open((close) => <EmbedSettings key={props.block.id} {...props} close={close} />)
    },
    [open],
  )
}

function EmbedSettings({
  anchor,
  block,
  selectedMention,
  editor,
  editing,
  onDismiss,
  close,
}: SettingsProps & {close: () => void}) {
  const tiptap = editor._tiptapEditor
  const [session] = useState(() => startEmbedEdit(tiptap.view, block.id, !editing, selectedMention?.from))
  const pending = useRef(false)
  function change<T>(set: (value: T) => void) {
    return (value: T) => {
      pending.current = true
      set(value)
    }
  }
  function onClose() {
    close()
    if (!tiptap.isDestroyed && session.current && editor.isEditable) onDismiss?.()
  }
  useEffect(() => {
    // Undo or an external edit invalidates the positions captured on open.
    const check = () =>
      queueMicrotask(() => {
        if (!tiptap.isDestroyed && (!session.current || !editor.isEditable)) close()
      })
    tiptap.on('transaction', check)
    return () => {
      tiptap.off('transaction', check)
    }
  }, [close, editor, session, tiptap])
  const container = useContainingDocumentId()
  const resolveUrl = useCallback(
    (url: string) => resolveEmbedUrl(url, {domainResolver: editor.domainResolver}),
    [editor],
  )
  const heading = selectedMention ? 'Edit mention' : editing ? 'Edit Embed' : 'Insert Embed'
  const switchId = useId()
  // A resize or scroll may leave the trigger entirely outside the viewport.
  // Radix caps its reported available height, so pin that anchor to the edge.
  // The old trigger unmounts on a view change. Follow the replacement
  // menu, retaining the last anchor for inline views without a trigger.
  const visibleAnchor = useMemo(() => {
    let last = anchor.current?.getBoundingClientRect() ?? new DOMRect()
    return {
      current: {
        contextElement: tiptap.view.dom,
        getBoundingClientRect() {
          const trigger =
            anchor.current ??
            tiptap.view.dom.querySelector('[data-id="' + CSS.escape(block.id) + '"] [data-embed-actions]')
          if (trigger?.isConnected) last = trigger.getBoundingClientRect()
          const y = Math.max(-last.height + 12, Math.min(last.y, window.innerHeight - 12))
          return new DOMRect(last.x, y, last.width, last.height)
        },
      },
    }
  }, [anchor, block.id, tiptap])
  // The edit session keeps its original source across view changes.
  const [source] = useState(() =>
    editing && (block.type === 'query' || block.props.view === 'Collection') ? readCollection(block, container) : null,
  )
  const initialId = selectedMention
    ? unpackHmId(selectedMention.url)
    : source?.target ??
      (editing && block.props.url
        ? block.props.view === 'Collection'
          ? collectionSource(block.props.url)
          : unpackHmId(block.props.url)
        : null)
  const initialView: View = selectedMention
    ? 'Mention'
    : block.type === 'button' || block.props.defaultOpen === 'button'
      ? 'Button'
      : block.type === 'query'
        ? 'Collection'
        : views.find((item) => item.value === block.props.view)?.value ?? 'Card'
  const [view, setView] = useState<View>(initialView)
  const {
    fields,
    pendingUrl,
    from,
    viewSelector,
    target,
    title,
    isComment,
    isCollection,
    version,
    loading,
    chooseDocument,
  } = useEmbedTarget(
    initialId,
    resolveUrl,
    view === 'Collection',
    () => {
      pending.current = true
    },
    selectedMention?.accountUid,
  )
  const [settings, setSettings] = useState(() => source?.settings ?? defaultCollectionSettings())
  const [limitEnabled, setLimitEnabled] = useState(!!settings.limit)
  const [limit, setLimit] = useState(String(settings.limit ?? 10))
  const invalidLimit = limitEnabled && (!Number.isSafeInteger(Number(limit)) || Number(limit) < 1)
  const [size, setSize] = useState(() => readBlockSize(block.props.size))
  const [name, setName] = useState(block.type === 'button' ? block.props.name || '' : '')
  const [alignment, setAlignment] = useState<Alignment>(
    block.type === 'button' && (block.props.alignment === 'center' || block.props.alignment === 'flex-end')
      ? block.props.alignment
      : 'flex-start',
  )
  const [color, setColor] = useState(block.type === 'button' ? block.props.color || '' : '#237a66')
  const [web, setWeb] = useState(
    !initialId && (block.type === 'button' || (initialView === 'Link' && !!block.props.url)),
  )
  const [webUrl, setWebUrl] = useState(web ? block.props.url || '' : '')
  const webInput = useRef<HTMLInputElement>(null)
  const selectedView = views.find((v) => v.value === (!web && isComment && view !== 'Button' ? 'Content' : view))!
  const availableViews = views.filter((v) => {
    if (editor.commentEditor && v.value === 'Collection') return false
    if (selectedMention && !selectedMention.allowBlocks) return v.value === 'Mention' || v.value === 'InlineLink'
    if (selectedMention?.accountUid) return v.value === 'Mention' || v.value === 'InlineLink' || v.value === 'Button'
    if (web) return v.value === 'Button' || v.value === 'Link'
    return (
      !isCollection ||
      v.value === view ||
      (editing && v.value === initialView) ||
      (v.value !== 'Content' && v.value !== 'Comments')
    )
  })
  // Editing an existing mention must not silently switch a pinned version to latest.
  const preserveMention =
    selectedMention &&
    (selectedMention.accountUid || target?.id.version || (!initialId?.version && target?.id.id === initialId?.id))
  const mention =
    target && (preserveMention ? packHmId(target.id) : documentMentionUrl(target.id, target.id.version || version))
  const needsVersion = selectedView.value === 'Mention' && !mention
  const canSave = web
    ? /^https?:\/\//i.test(webUrl.trim()) && URL.canParse(webUrl.trim())
    : !!target?.id.uid && !needsVersion && !(selectedView.value === 'Collection' && invalidLimit)
  function selection(): PartialBlock<HMBlockSchema> | undefined {
    if (!canSave) return
    const url = web ? webUrl.trim() : target && packHmId(target.id)
    if (!url) return
    switch (selectedView.value) {
      case 'InlineLink':
        return {type: 'paragraph', content: [{type: 'link', href: url, content: title || url}]}
      case 'Mention':
        if (!mention) return
        return {
          type: 'paragraph',
          content: [
            {type: 'inline-embed', link: mention, mentionKind: selectedMention?.accountUid ? 'account' : 'document'},
          ],
        }
      case 'Button':
        return {
          type: 'button',
          props: {
            url,
            name: name.trim() || (selectedMention?.accountUid ? title : ''),
            alignment,
            size: size ?? '',
            color,
            defaultOpen: 'false',
          },
        }
      case 'Collection':
        if (!target) return
        return collectionBlock(
          block,
          source,
          target.id,
          {...settings, limit: limitEnabled ? Number(limit) : undefined},
          url,
        )
      default:
        return {
          type: 'embed',
          props: {
            url,
            view: selectedView.value,
            size: selectedView.value === 'Card' ? size ?? '' : '',
            collection: '',
            defaultOpen: 'false',
          },
        }
    }
  }

  // Only a user change can write to the document. Loading a title or a
  // newer version must never rewrite an existing embed on open. A URL in
  // the search box is still a suggestion until chosen or confirmed.
  useEffect(() => {
    if (!pending.current || (!web && pendingUrl)) return
    const value = selection()
    if (value) {
      pending.current = false
      // Tiptap flushes React node views synchronously. Dispatch after the
      // current React commit so switching views never nests a flushSync.
      queueMicrotask(() => session.apply(value))
    }
  })

  function done() {
    if (!web && pendingUrl) {
      const value = selection()
      if (value) session.apply(value)
    }
    onClose()
  }

  const sizeControl = (
    <div className="flex items-center gap-2">
      Size
      <SegmentedControl
        aria-label="Size"
        value={size ?? 'M'}
        options={blockSizeOptions}
        onChange={change(setSize)}
        className="grid grid-cols-3 [&>button]:min-w-8 [&>button]:justify-center [&>button]:px-2"
      />
    </div>
  )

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
        data-media-container-ignore-select=""
        contentEditable={false}
        align={editing ? 'end' : 'center'}
        sticky="always"
        collisionPadding={12}
        sideOffset={8}
        className={cn(
          'flex max-h-[calc(100dvh-24px)] w-[min(600px,calc(100vw-24px))] flex-col gap-3.5 overflow-y-auto rounded-xl p-5 text-sm shadow-xl [&>*]:shrink-0 [@media(max-height:575px)]:gap-2 [@media(max-height:575px)]:p-3',
          selectedMention && 'link-preview-toolbar z-[10000]',
          // Radix flips to the larger side. When neither side fits, slide over
          // the anchor before making the form itself scroll.
          'data-[side=bottom]:translate-y-[min(0px,calc(var(--radix-popover-content-available-height)-100%))]',
          'data-[side=top]:translate-y-[max(0px,calc(100%-var(--radix-popover-content-available-height)))]',
        )}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          ;(web ? webInput : from).current?.focus()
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
          {selectedMention ? <AtSign className="size-5" /> : <BetweenHorizontalEnd className="size-5" />}
          <h2 className="flex-1 text-lg font-bold">{heading}</h2>
          <Button size="icon" variant="ghost" aria-label="Close" onClick={() => onClose()}>
            <X className="size-5" />
          </Button>
        </div>
        {web ? (
          <label className="space-y-1">
            <span>{view === 'Button' ? 'Button URL' : 'Embed link URL'}</span>
            <Input
              ref={webInput}
              type="url"
              value={webUrl}
              onChangeText={change(setWebUrl)}
              placeholder="https://example.com"
            />
          </label>
        ) : (
          fields
        )}
        {!selectedMention?.accountUid && (selectedView.value === 'Button' || selectedView.value === 'Link') && (
          <button
            type="button"
            className="text-brand w-fit text-sm hover:underline"
            onClick={() => change(setWeb)(!web)}
          >
            {web ? 'Choose a Seed document' : 'Use a web address'}
          </button>
        )}
        {source && source.includes.length > 1 && (
          <p className="text-muted-foreground text-xs">
            This query has {source.includes.length} sources. Only its first source is shown. Switching away from
            Collection keeps only that source.
          </p>
        )}
        <div className="space-y-1" ref={viewSelector}>
          <div>Show as</div>
          <SegmentedControl
            aria-label="Show as"
            value={selectedView.value}
            options={availableViews}
            onChange={change(setView)}
            disabled={!web && isComment}
            className={cn(
              'bg-foreground/5 [&>button[aria-checked=true]]:bg-popover grid rounded-lg [&>button]:justify-center [&>button]:rounded-md [&>button]:px-1 [&>button]:py-1.5 [&>button[aria-checked=true]]:font-semibold',
              availableViews.length <= 3 ? 'auto-cols-fr grid-flow-col' : 'grid-cols-2 sm:grid-cols-4',
            )}
          />
        </div>
        {selectedView.value === 'Card' && <div className="rounded-lg border p-3">{sizeControl}</div>}
        {selectedView.value === 'Collection' && (
          <CollectionSettings
            target={target?.id}
            additionalSources={source?.input?.query.includes.slice(1)}
            settings={settings}
            onChange={change(setSettings)}
            limitEnabled={limitEnabled}
            onLimitEnabled={change(setLimitEnabled)}
            limit={limit}
            onLimit={change(setLimit)}
            invalidLimit={invalidLimit}
          />
        )}
        {selectedView.value === 'Button' && (
          <div className="flex flex-col gap-2 rounded-lg border p-3">
            <label className="space-y-1">
              <span>Button text</span>
              <Input value={name} onChangeText={change(setName)} placeholder={web ? 'Button Text' : title} />
            </label>
            {!web && (
              <p className="text-muted-foreground text-xs">
                {selectedMention?.accountUid
                  ? 'Leave empty to use the account name.'
                  : 'Leave empty to follow the document title when it changes.'}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              {sizeControl}
              <div className="flex items-center gap-2">
                Align
                <SegmentedControl
                  aria-label="Align"
                  value={alignment}
                  onChange={change(setAlignment)}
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
                  value={color || '#237a66'}
                  onChange={(event) => change(setColor)(event.target.value)}
                />
                <span className="text-muted-foreground text-xs">{color ? color.toUpperCase() : 'Theme default'}</span>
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
        {(selectedView.value === 'Content' ||
          (selectedView.value === 'Mention' && selectedMention && !selectedMention.accountUid)) &&
          target?.id.version &&
          !target.id.blockRef && (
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
              {selectedMention?.accountUid && selectedView.value === 'Mention'
                ? 'Mention: shows the account name and links to the profile.'
                : web && selectedView.value === 'Link'
                  ? 'Embed link: show the web address in its own block.'
                  : web && selectedView.value === 'Button'
                    ? 'Button: a call to action that opens the web address.'
                    : selectedView.label + ': ' + selectedView.help}
            </p>
            <p>{selectedMention ? 'You can change the mention later.' : 'You can change the embed later.'}</p>
          </div>
          <Button variant="brand" size="lg" className="rounded-lg px-4" disabled={!canSave} onClick={done}>
            Done
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
