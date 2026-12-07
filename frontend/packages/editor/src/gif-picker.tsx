import {GIPHY_API_KEY} from '@shm/shared/constants'
import {Popover, PopoverAnchor, PopoverContent} from '@shm/ui/components/popover'
import {Input} from '@shm/ui/components/input'
import {Spinner} from '@shm/ui/spinner'
import {toast} from '@shm/ui/toast'
import {cn} from '@shm/ui/utils'
import {useCallback, useEffect, useMemo, useRef, useState} from 'react'
import {BlockNoteEditor} from './blocknote/core/BlockNoteEditor'
import {createGiphySearch, fetchGifFile, FetchLike, GifResult, GifSearchFunction} from './giphy'
import {createMediaBlock, handleDragMedia} from './utils'

const SEARCH_DEBOUNCE_MS = 350

type PickerState =
  | {status: 'loading'}
  | {status: 'error'}
  | {status: 'ready'; gifs: GifResult[]; nextOffset: number | null; loadingMore: boolean}

/** Searchable GIF grid. Shows trending GIFs until the user types, then debounced search results. */
export function GifPicker({
  search,
  onSelect,
  className,
}: {
  search: GifSearchFunction
  /** Called with the picked GIF; the picker shows a spinner on that tile until the promise settles. */
  onSelect: (gif: GifResult) => Promise<void> | void
  className?: string
}) {
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [state, setState] = useState<PickerState>({status: 'loading'})
  const [pickingId, setPickingId] = useState<string | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const requestRef = useRef(0)

  useEffect(() => {
    const trimmed = query.trim()
    if (trimmed === debouncedQuery) return
    const timer = setTimeout(() => setDebouncedQuery(trimmed), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query, debouncedQuery])

  useEffect(() => {
    const requestId = ++requestRef.current
    const controller = new AbortController()
    setState({status: 'loading'})
    search({query: debouncedQuery, offset: 0, signal: controller.signal})
      .then((page) => {
        if (requestRef.current !== requestId) return
        setState({status: 'ready', gifs: page.gifs, nextOffset: page.nextOffset, loadingMore: false})
      })
      .catch((error) => {
        if (requestRef.current !== requestId || controller.signal.aborted) return
        console.error('GIF search failed', error)
        setState({status: 'error'})
      })
    return () => controller.abort()
  }, [search, debouncedQuery, retryCount])

  const loadMore = useCallback(() => {
    if (state.status !== 'ready' || state.loadingMore || state.nextOffset === null) return
    const requestId = requestRef.current
    setState({...state, loadingMore: true})
    search({query: debouncedQuery, offset: state.nextOffset})
      .then((page) => {
        if (requestRef.current !== requestId) return
        setState((current) => {
          if (current.status !== 'ready') return current
          const seen = new Set(current.gifs.map((gif) => gif.id))
          return {
            status: 'ready',
            gifs: [...current.gifs, ...page.gifs.filter((gif) => !seen.has(gif.id))],
            nextOffset: page.nextOffset,
            loadingMore: false,
          }
        })
      })
      .catch(() => {
        if (requestRef.current !== requestId) return
        setState((current) =>
          current.status === 'ready' ? {...current, loadingMore: false, nextOffset: null} : current,
        )
      })
  }, [state, search, debouncedQuery])

  const handlePick = async (gif: GifResult) => {
    if (pickingId) return
    setPickingId(gif.id)
    try {
      await onSelect(gif)
    } finally {
      setPickingId(null)
    }
  }

  return (
    <div className={cn('flex w-full flex-col gap-2', className)} data-testid="gif-picker">
      <Input
        autoFocus
        type="search"
        placeholder="Search GIPHY"
        aria-label="Search GIFs"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            setDebouncedQuery(query.trim())
          }
        }}
      />
      <div
        className="h-72 overflow-y-auto overscroll-contain"
        onScroll={(event) => {
          const el = event.currentTarget
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) loadMore()
        }}
      >
        {state.status === 'loading' ? (
          <div className="flex h-full items-center justify-center" role="status" aria-label="Loading GIFs">
            <Spinner />
          </div>
        ) : state.status === 'error' ? (
          <div className="text-muted-foreground flex h-full flex-col items-center justify-center gap-2 text-sm">
            <span>Couldn't load GIFs.</span>
            <button type="button" className="text-primary underline" onClick={() => setRetryCount((n) => n + 1)}>
              Try again
            </button>
          </div>
        ) : state.gifs.length === 0 ? (
          <div className="text-muted-foreground flex h-full items-center justify-center text-sm">
            No GIFs found for “{debouncedQuery}”.
          </div>
        ) : (
          <div className="columns-2 gap-1.5" aria-label={debouncedQuery ? 'GIF results' : 'Trending GIFs'}>
            {state.gifs.map((gif) => (
              <button
                key={gif.id}
                type="button"
                title={gif.title}
                aria-label={gif.title}
                disabled={!!pickingId}
                onClick={() => handlePick(gif)}
                className="focus-visible:ring-ring relative mb-1.5 block w-full overflow-hidden rounded-md bg-black/5 outline-none focus-visible:ring-2 disabled:cursor-wait dark:bg-white/5"
                style={{aspectRatio: `${gif.previewWidth} / ${gif.previewHeight}`}}
              >
                <img src={gif.previewUrl} alt="" loading="lazy" className="size-full object-cover" />
                {pickingId === gif.id ? (
                  <span className="absolute inset-0 flex items-center justify-center bg-black/40">
                    <Spinner color="white" />
                  </span>
                ) : null}
              </button>
            ))}
            {state.loadingMore ? (
              <div className="flex justify-center py-2">
                <Spinner />
              </div>
            ) : null}
          </div>
        )}
      </div>
      <div className="text-muted-foreground text-right text-[11px] font-medium tracking-wide">Powered by GIPHY</div>
    </div>
  )
}

/** Where a picked GIF goes: replace this block if it is still empty, otherwise insert after the cursor block. */
export type GifPickerTarget = {
  /** Screen rect the picker is anchored to. */
  anchor: {top: number; left: number; bottom: number; right: number}
  /** Block to fill with the GIF (for example the block where "/gif" was typed). */
  blockId?: string
}

type GifPickerListener = (target: GifPickerTarget | null) => void
const pickerListeners = new WeakMap<object, GifPickerListener>()

/** Opens the GIF picker for an editor. Requires a `GifPickerPositioner` rendered for that editor. */
export function openGifPicker(editor: BlockNoteEditor<any>, target: GifPickerTarget) {
  pickerListeners.get(editor)?.(target)
}

/** Whether GIF search is configured for this build. */
export function isGifSearchAvailable() {
  return !!GIPHY_API_KEY
}

function isEmptyBlock(block: any) {
  if (!block || block.type !== 'paragraph' || block.children?.length) return false
  const content = block.content ?? []
  return (
    content.length === 0 ||
    (content.length === 1 && content[0].type === 'text' && ['', '/'].includes(content[0].text?.trim()))
  )
}

/** Downloads a GIF and inserts it as an image block, stored the same way as an uploaded image. */
export async function insertGifIntoEditor(
  editor: BlockNoteEditor<any>,
  gif: GifResult,
  blockId: string | undefined,
  fetchImpl?: FetchLike,
) {
  const file = await fetchGifFile(gif, fetchImpl)
  const props = await handleDragMedia(file, editor.handleFileAttachment)
  const mediaBlock = createMediaBlock(file, props)
  if (!mediaBlock) return false
  const target = (blockId && editor.getBlock(blockId)) || editor.getTextCursorPosition().block
  if (isEmptyBlock(target)) {
    editor.updateBlock(target, {type: mediaBlock.type, props: mediaBlock.props} as any)
  } else {
    editor.insertBlocks([mediaBlock as any], target, 'after')
  }
  return true
}

/** Hosts the GIF picker popover for an editor; opened by `openGifPicker`. */
export function GifPickerPositioner({
  editor,
  search: searchOverride,
}: {
  editor: BlockNoteEditor<any>
  search?: GifSearchFunction
}) {
  const [target, setTarget] = useState<GifPickerTarget | null>(null)
  const search = useMemo(() => searchOverride ?? createGiphySearch(GIPHY_API_KEY), [searchOverride])

  useEffect(() => {
    pickerListeners.set(editor, setTarget)
    return () => {
      if (pickerListeners.get(editor) === setTarget) pickerListeners.delete(editor)
    }
  }, [editor])

  const close = () => {
    setTarget(null)
    editor.focus()
  }

  if (!target) return null
  const {anchor} = target
  return (
    <Popover open onOpenChange={(open) => !open && close()}>
      <PopoverAnchor asChild>
        <span
          aria-hidden
          style={{
            position: 'fixed',
            top: anchor.top,
            left: anchor.left,
            width: Math.max(0, anchor.right - anchor.left),
            height: Math.max(0, anchor.bottom - anchor.top),
            pointerEvents: 'none',
          }}
        />
      </PopoverAnchor>
      <PopoverContent
        align="start"
        className="w-[min(92vw,22rem)] overflow-hidden p-2"
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <GifPicker
          search={search}
          onSelect={async (gif) => {
            try {
              const inserted = await insertGifIntoEditor(editor, gif, target.blockId)
              if (inserted) close()
            } catch (error) {
              console.error('Failed to insert GIF', error)
              toast.error("Couldn't add this GIF. Try another one.")
            }
          }}
        />
      </PopoverContent>
    </Popover>
  )
}
