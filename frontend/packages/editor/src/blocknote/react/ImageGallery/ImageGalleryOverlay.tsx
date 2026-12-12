import * as Lightbox from '@ramka/react/lightbox'
import type {OptimizedImageSize} from '@shm/shared'
import {useFileProxyUrl} from '@shm/ui/get-file-url'
import {cn} from '@shm/ui/utils'
import {ChevronLeft, ChevronRight, X, ZoomIn, ZoomOut} from 'lucide-react'
import {useCallback, useEffect, useMemo, useRef, useState} from 'react'
import {getEditorMediaLightboxHandle, getRecordedMediaDimensions, recordMediaDimensions} from '../../../media-lightbox'
import {BlockNoteEditor} from '../../core/BlockNoteEditor'
import {BlockSchema} from '../../core/extensions/Blocks/api/blockTypes'
import {imageGalleryPluginKey, type ImageGalleryItem} from '../../core/extensions/ImageGallery/ImageGalleryPlugin'
import {useEditorForceUpdate} from '../hooks/useEditorForceUpdate'

/** Props for the ImageGalleryOverlay component. */
export type ImageGalleryOverlayProps<BSchema extends BlockSchema> = {
  /** The BlockNote editor instance whose plugin state drives the overlay. */
  editor: BlockNoteEditor<BSchema>
  /**
   * Optional resolver that converts an IPFS or internal URL to a displayable
   * HTTP URL. The raw `url` value from the image node is passed in and the
   * return value is used as the `src` on the `<img>` element. When omitted
   * the URL is used as-is.
   */
  resolveImageUrl?: (url: string, optimizedSize?: OptimizedImageSize) => string
}

const chromeGestureHideClass = cn(
  'transition-opacity duration-200',
  'group-data-pulling/lb:pointer-events-none group-data-pulling/lb:opacity-0',
  'group-data-pull-dismissing/lb:pointer-events-none group-data-pull-dismissing/lb:opacity-0',
)

const controlClass = cn(
  'inline-flex size-10 shrink-0 items-center justify-center rounded-full',
  'border border-white/15 bg-white/10 text-white shadow-lg backdrop-blur-md',
  'transition-[background-color,transform,opacity] duration-150',
  'hover:bg-white/20 active:scale-95',
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white',
  'disabled:pointer-events-none disabled:opacity-30',
  '[&_svg]:size-5',
)

/**
 * Full-screen image gallery overlay rendering the `ImageGalleryPlugin` collection.
 *
 * The overlay uses ramka's headless lightbox primitives. Image blocks register
 * themselves as detached triggers through the editor-scoped handle, so click
 * activation in read-only surfaces and image double-clicking while editing share
 * the same gallery, morph targets, keyboard navigation, zoom, and pull-to-dismiss.
 */
export function ImageGalleryOverlay<BSchema extends BlockSchema>({
  editor,
  resolveImageUrl,
}: ImageGalleryOverlayProps<BSchema>) {
  // Re-render whenever the editor emits a transaction (plugin state may change).
  useEditorForceUpdate(editor._tiptapEditor)

  const view = editor.prosemirrorView
  const pluginState = imageGalleryPluginKey.getState(view.state)
  const images = pluginState?.images ?? []
  const handle = getEditorMediaLightboxHandle(editor)
  const resolveFileUrl = useFileProxyUrl()

  const resolveGalleryMediaUrl = useCallback(
    (item: ImageGalleryItem) => {
      const url = item.displaySrc || item.url
      if (!url.startsWith('ipfs://')) return url
      if (item.kind === 'video') return resolveFileUrl(url)
      // Zooming needs more resolution than the document inline image (web's
      // default M size). XL is capped at the source width by the image proxy,
      // and desktop resolves it to the original daemon file.
      return resolveImageUrl ? resolveImageUrl(url, 'XL') : url
    },
    [resolveFileUrl, resolveImageUrl],
  )

  const itemIds = useMemo(() => images.map((image) => image.blockId), [images])
  const hasCaptions = images.some((image) => image.caption)

  return (
    <Lightbox.Root
      handle={handle}
      itemIds={itemIds}
      scrollTriggerIntoView={[
        {type: 'onChange', behavior: 'instant'},
        {type: 'onOpenComplete', behavior: 'instant'},
      ]}
    >
      <Lightbox.Portal>
        <Lightbox.Backdrop
          className={cn(
            'fixed inset-0 z-50 bg-black opacity-0',
            'transition-opacity duration-[var(--lightbox-pull-snap-duration,var(--lightbox-vt-duration,360ms))]',
            'data-open:opacity-[calc(0.95_-_var(--lightbox-pull-progress,0)*0.6)]',
            'data-pulling:transition-none data-open:starting:opacity-0',
          )}
        />
        <Lightbox.Content
          aria-label="Media gallery"
          className={cn(
            'group/lb fixed inset-0 z-50 flex flex-col overscroll-contain opacity-0 outline-none',
            'transition-opacity duration-[var(--lightbox-vt-duration,360ms)]',
            'data-open:opacity-100 data-open:starting:opacity-0',
          )}
        >
          <Lightbox.Slides
            aria-label="Document media"
            aria-roledescription="carousel"
            preload={1}
            className="min-h-0 flex-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {images.map((image, index) => (
              <Lightbox.Slide
                key={image.blockId}
                className="h-full min-w-full flex-[0_0_100%] px-4 pt-16 pb-16 sm:px-10"
              >
                <Lightbox.Item
                  index={index}
                  itemId={image.blockId}
                  caption={image.caption}
                  aria-roledescription="slide"
                  aria-label={`${index + 1} of ${images.length}`}
                >
                  {({active}) => (
                    <Lightbox.Zoom>
                      <GalleryMedia item={image} src={resolveGalleryMediaUrl(image)} active={active} />
                    </Lightbox.Zoom>
                  )}
                </Lightbox.Item>
              </Lightbox.Slide>
            ))}
          </Lightbox.Slides>

          {images.length > 1 && (
            <Lightbox.Counter
              className={cn(
                'absolute top-4 left-4 rounded-full border border-white/15 bg-white/10 px-3 py-1.5',
                'text-sm text-white/90 tabular-nums shadow-lg backdrop-blur-md',
                chromeGestureHideClass,
              )}
            >
              {({current, total}) => `${current} / ${total}`}
            </Lightbox.Counter>
          )}

          <div className={cn('absolute top-4 right-4 flex items-center gap-2', chromeGestureHideClass)}>
            <div className="hidden items-center gap-2 sm:flex">
              <Lightbox.ZoomOut aria-label="Zoom out" className={controlClass}>
                <ZoomOut />
              </Lightbox.ZoomOut>
              <Lightbox.ZoomIn aria-label="Zoom in" className={controlClass}>
                <ZoomIn />
              </Lightbox.ZoomIn>
            </div>
            <Lightbox.Close aria-label="Close media gallery" className={controlClass}>
              <X />
            </Lightbox.Close>
          </div>

          {images.length > 1 && (
            <>
              <Lightbox.Previous
                aria-label="Previous media item"
                className={cn(
                  controlClass,
                  'absolute top-1/2 left-4 -translate-y-1/2 max-sm:hidden',
                  chromeGestureHideClass,
                )}
              >
                <ChevronLeft />
              </Lightbox.Previous>
              <Lightbox.Next
                aria-label="Next media item"
                className={cn(
                  controlClass,
                  'absolute top-1/2 right-4 -translate-y-1/2 max-sm:hidden',
                  chromeGestureHideClass,
                )}
              >
                <ChevronRight />
              </Lightbox.Next>
            </>
          )}

          {hasCaptions && (
            <div
              className={cn(
                'pointer-events-none absolute inset-x-0 bottom-0 flex justify-center px-4 pb-4',
                chromeGestureHideClass,
                'group-data-zoomed/lb:opacity-0',
              )}
            >
              <Lightbox.Caption className="pointer-events-auto max-w-full truncate rounded-full bg-black/55 px-4 py-2 text-sm font-medium text-white shadow-lg backdrop-blur-md select-text" />
            </div>
          )}
        </Lightbox.Content>
      </Lightbox.Portal>
    </Lightbox.Root>
  )
}

/** Destination media for one gallery slide. */
function GalleryMedia({item, src, active}: {item: ImageGalleryItem; src: string; active: boolean}) {
  if (item.kind === 'video') return <GalleryVideo item={item} src={src} active={active} />
  return <GalleryImage item={item} src={src} />
}

/** Returns dimensions cached by the inline media element and updates them when the source changes. */
function useMediaDimensions(cacheKey: string) {
  const [dimensions, setDimensions] = useState(() => getRecordedMediaDimensions(cacheKey))

  useEffect(() => {
    setDimensions(getRecordedMediaDimensions(cacheKey))
  }, [cacheKey])

  return {dimensions, setDimensions}
}

/** Destination image for one gallery slide, sized once its intrinsic dimensions are known. */
function GalleryImage({item, src}: {item: ImageGalleryItem; src: string}) {
  const cacheKey = item.url || item.displaySrc || src
  const {dimensions, setDimensions} = useMediaDimensions(cacheKey)

  return (
    <Lightbox.Media
      width={dimensions?.width}
      height={dimensions?.height}
      className="overflow-hidden rounded-xl shadow-2xl [&_img]:select-none"
    >
      <img
        width={dimensions?.width}
        height={dimensions?.height}
        src={src}
        alt={item.caption || item.name || ''}
        loading="eager"
        decoding="async"
        draggable={false}
        onLoad={(event) => {
          const {naturalWidth, naturalHeight} = event.currentTarget
          if (!naturalWidth || !naturalHeight) return
          const next = {width: naturalWidth, height: naturalHeight}
          recordMediaDimensions(cacheKey, next)
          setDimensions(next)
        }}
      />
    </Lightbox.Media>
  )
}

/** Destination video for one gallery slide, with playback paused while its slide is inactive. */
function GalleryVideo({item, src, active}: {item: ImageGalleryItem; src: string; active: boolean}) {
  const cacheKey = item.url || item.displaySrc || src
  const {dimensions, setDimensions} = useMediaDimensions(cacheKey)
  const videoRef = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    if (!active) {
      video.pause()
      return
    }
    if (item.autoplay) video.play().catch(() => {})
  }, [active, item.autoplay, src])

  return (
    <Lightbox.Media
      width={dimensions?.width}
      height={dimensions?.height}
      className="overflow-hidden rounded-xl shadow-2xl [&_video]:select-none"
    >
      <video
        key={src}
        ref={videoRef}
        width={dimensions?.width}
        height={dimensions?.height}
        src={src}
        controls
        playsInline
        loop={item.loop}
        muted={item.muted}
        preload={active ? 'auto' : 'metadata'}
        aria-label={item.name || 'Video'}
        onLoadedMetadata={(event) => {
          const {videoWidth, videoHeight} = event.currentTarget
          if (!videoWidth || !videoHeight) return
          const next = {width: videoWidth, height: videoHeight}
          recordMediaDimensions(cacheKey, next)
          setDimensions(next)
        }}
      />
    </Lightbox.Media>
  )
}
