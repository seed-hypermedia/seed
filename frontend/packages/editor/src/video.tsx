import {useEditorGate} from '@shm/shared/models/use-editor-gate'
import {Switch} from '@shm/ui/components/switch'
import {isIpfsUrl, useFileProxyUrl} from '@shm/ui/get-file-url'
import {ResizeHandle} from '@shm/ui/resize-handle'
import {toast} from '@shm/ui/toast'
import {Tooltip} from '@shm/ui/tooltip'
import {cn} from '@shm/ui/utils'
import {CheckCircle2, Maximize2} from 'lucide-react'
import {useCallback, useEffect, useRef, useState} from 'react'
import {RiVideoAddLine} from 'react-icons/ri'
import {BlockNoteEditor} from './blocknote/core/BlockNoteEditor'
import {Block} from './blocknote/core/extensions/Blocks/api/blockTypes'
import {defaultProps} from './blocknote/core/extensions/Blocks/api/defaultBlocks'
import {createReactBlockSpec} from './blocknote/react/ReactBlockSpec'
import {MediaLightboxMorphTrigger, getEditorMediaLightboxHandle} from './media-lightbox'
import {MediaContainer} from './media-container'
import {consumeUploaded, DisplayComponentProps, FALLBACK_EDITOR_WIDTH, MediaRender, MediaType} from './media-render'
import {HMBlockSchema} from './schema'
import {isValidUrl, youtubeParser} from './utils'

export const getSourceType = (name: string) => {
  const nameArray = name.split('.')
  const ext = nameArray[nameArray.length - 1]?.toLowerCase()
  if (!ext) return undefined
  // MOV files typically use H.264/AAC codecs that browsers support
  if (ext === 'mov') return 'video/mp4'
  return `video/${ext}`
}

function getVideoIframeSrc(link: string) {
  const url = new URL(link)
  if (url.host.includes('youtube.com')) {
    url.searchParams.set('rel', '0')
    return url.toString()
  }
  return link
}

export const VideoBlock = createReactBlockSpec({
  type: 'video',
  propSchema: {
    ...defaultProps,
    url: {
      default: '',
    },
    fileBinary: {
      default: '',
    },
    displaySrc: {
      default: '',
    },
    mediaRef: {
      default: '', // object with {draftId, mediaId, name, mime, size}
    },
    src: {
      default: '',
    },
    name: {
      default: '',
    },
    width: {
      default: '',
    },
    defaultOpen: {
      values: ['false', 'true'],
      default: 'false',
    },
    autoplay: {
      values: ['false', 'true'],
      default: 'false',
    },
    loop: {
      values: ['false', 'true'],
      default: 'false',
    },
    muted: {
      values: ['false', 'true'],
      default: 'false',
    },
  },
  // No inline content is ever rendered for this block: a leaf node (like
  // query) lets browsers represent its NodeSelection cleanly instead of
  // bouncing the DOM selection into phantom editable positions, and removes
  // the invisible-content merge/caret traps.
  containsInlineContent: false,
  selectable: true,
  render: ({block, editor}: {block: Block<HMBlockSchema>; editor: BlockNoteEditor<HMBlockSchema>}) =>
    Render(block, editor),

  parseHTML: [
    {
      tag: 'video[src]',
      getAttrs: (element) => {
        if (element.closest('[data-content-type="video"]')) return false
        return {src: element.getAttribute('src')}
      },
    },
    {
      tag: 'iframe',
      getAttrs: (element) => {
        if (element.closest('[data-content-type="video"]')) return false
        return {src: element.getAttribute('src')}
      },
    },
  ],
})

const Render = (block: Block<HMBlockSchema>, editor: BlockNoteEditor<HMBlockSchema>) => {
  const submitVideo = (url: string, assign: any, setFileName: any) => {
    if (isValidUrl(url)) {
      let embedUrl = 'https://www.youtube.com/embed/'
      if (url.includes('youtu.be') || url.includes('youtube')) {
        let ytId = youtubeParser(url)
        if (ytId) {
          embedUrl = embedUrl + ytId
        } else {
          setFileName({name: `Unsupported Youtube Url:${url}`, color: 'red'})
          return
        }
      } else if (url.includes('vimeo')) {
        const urlArray = url.split('/')
        embedUrl = `https://player.vimeo.com/video/${urlArray[urlArray.length - 1]}`
      } else {
        setFileName({name: 'Unsupported video source.', color: 'red'})
        return
      }
      assign({props: {url: embedUrl}} as MediaType)
    } else setFileName({name: 'The provided URL is invalid.', color: 'red'})
    const cursorPosition = editor.getTextCursorPosition()
    editor.focus()
    if (cursorPosition.block.id === block.id) {
      if (cursorPosition.nextBlock) editor.setTextCursorPosition(cursorPosition.nextBlock, 'start')
      else {
        editor.insertBlocks([{type: 'paragraph', content: ''}], block.id, 'after')
        editor.setTextCursorPosition(editor.getTextCursorPosition().nextBlock!, 'start')
      }
    }
  }

  return (
    <MediaRender
      block={block}
      hideForm={!!block.props.url || !!block.props.displaySrc}
      editor={editor}
      mediaType="video"
      submit={submitVideo}
      DisplayComponent={VideoDisplay}
      icon={<RiVideoAddLine className="text-black dark:text-white" />}
      validateFile={validateFile}
    />
  )
}

function validateFile(file: File) {
  const supportedTypes = ['video/mp4', 'video/webm', 'video/ogg', 'video/quicktime']
  if (file.type && !supportedTypes.includes(file.type)) {
    toast.error('This video file format is not supported. Upload as a file, or convert the video to .mp4')
    return false
  }
  return true
}

function SegmentedToggle({
  options,
  value,
  onChange,
  disabled,
}: {
  options: {label: string; value: string}[]
  value: string
  onChange: (value: string) => void
  disabled?: boolean
}) {
  return (
    <div
      className={cn(
        'bg-muted inline-flex items-center rounded-lg border border-black/10 p-0.5 dark:border-white/10',
        disabled && 'opacity-50',
      )}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          disabled={disabled}
          className={cn(
            'cursor-default rounded-md px-3 py-1 text-xs font-medium transition-colors select-none',
            value === option.value ? 'bg-brand text-white shadow-sm' : 'text-muted-foreground hover:text-foreground',
            disabled && 'pointer-events-none',
          )}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}

function VideoOptions({
  autoplay,
  setAutoplay,
  loop,
  setLoop,
  muted,
  setMuted,
}: {
  autoplay: boolean
  setAutoplay: (v: boolean) => void
  loop: boolean
  setLoop: (v: boolean) => void
  muted: boolean
  setMuted: (v: boolean) => void
}) {
  return (
    <div
      className="flex w-full cursor-default flex-col gap-2 px-2 py-2 text-sm select-none"
      onSelect={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div className="text-muted-foreground px-1 text-xs font-medium tracking-wide uppercase">Video settings</div>
      <div className="flex items-center justify-between gap-2 px-1">
        <span className="cursor-default text-sm select-none">Autoplay</span>
        <Switch checked={autoplay} onCheckedChange={setAutoplay} />
      </div>
      <div className="flex items-center justify-between gap-2 px-1">
        <span className="cursor-default text-sm select-none">Loop</span>
        <SegmentedToggle
          options={[
            {label: 'Once', value: 'once'},
            {label: 'Loop', value: 'loop'},
          ]}
          value={loop ? 'loop' : 'once'}
          onChange={(v) => setLoop(v === 'loop')}
        />
      </div>
      {autoplay ? (
        <Tooltip content="Autoplay videos must be muted" side="top">
          <div className="flex items-center justify-between gap-2 px-1 opacity-50">
            <span className="cursor-default text-sm select-none">Sound</span>
            <SegmentedToggle
              options={[
                {label: 'Off', value: 'off'},
                {label: 'On', value: 'on'},
              ]}
              value="off"
              onChange={() => {}}
              disabled
            />
          </div>
        </Tooltip>
      ) : (
        <div className="flex items-center justify-between gap-2 px-1">
          <span className="cursor-default text-sm select-none">Sound</span>
          <SegmentedToggle
            options={[
              {label: 'Off', value: 'off'},
              {label: 'On', value: 'on'},
            ]}
            value={muted ? 'off' : 'on'}
            onChange={(v) => setMuted(v === 'off')}
          />
        </div>
      )}
    </div>
  )
}

/** Inline video element, paused while its lightbox representation is open. */
function InlineVideo({
  videoSrc,
  name,
  autoplay,
  loop,
  muted,
  morphRef,
  pausePlayback,
}: {
  videoSrc: string
  name?: string
  autoplay: boolean
  loop: boolean
  muted: boolean
  morphRef?: (node: HTMLElement | null) => void
  pausePlayback?: boolean
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null)

  useEffect(() => {
    if (pausePlayback) videoRef.current?.pause()
  }, [pausePlayback])

  return (
    <video
      ref={(node) => {
        videoRef.current = node
        morphRef?.(node)
      }}
      contentEditable={false}
      playsInline
      controls
      preload="metadata"
      autoPlay={autoplay}
      loop={loop}
      muted={muted}
      className="absolute top-0 left-0 h-full w-full"
    >
      <source
        src={videoSrc}
        // @ts-ignore
        type={getSourceType(name || '')}
      />
      <p className="font-sans">Error with the video file.</p>
    </video>
  )
}

const VideoDisplay = ({editor, block, assign}: DisplayComponentProps) => {
  const getFileUrl = useFileProxyUrl()
  const {canEdit} = useEditorGate()
  const autoplay = block.props.autoplay === 'true'
  const loop = block.props.loop === 'true'
  const muted = block.props.muted === 'true'

  /** Re-embed handler for the selection menu's "Insert from URL" item. */
  const handleMenuUrl = useCallback(
    (url: string) => {
      if (!isValidUrl(url)) {
        toast.error('The provided URL is invalid.')
        return
      }
      let embedUrl = ''
      if (url.includes('youtu.be') || url.includes('youtube')) {
        const ytId = youtubeParser(url)
        if (!ytId) {
          toast.error(`Unsupported YouTube URL: ${url}`)
          return
        }
        embedUrl = `https://www.youtube.com/embed/${ytId}`
      } else if (url.includes('vimeo')) {
        const urlArray = url.split('/')
        embedUrl = `https://player.vimeo.com/video/${urlArray[urlArray.length - 1]}`
      } else {
        toast.error('Unsupported video source. Use a YouTube or Vimeo URL.')
        return
      }
      assign({props: {url: embedUrl, displaySrc: '', mediaRef: ''}} as unknown as MediaType)
    },
    [assign],
  )
  const [showSuccess, setShowSuccess] = useState(() => consumeUploaded(block.id))

  useEffect(() => {
    if (!showSuccess) return
    const timer = setTimeout(() => setShowSuccess(false), 4000)
    return () => clearTimeout(timer)
  }, [showSuccess])

  const setAutoplay = (v: boolean) => {
    if (v) {
      assign({props: {autoplay: 'true', muted: 'true'}})
    } else {
      assign({props: {autoplay: 'false'}})
    }
  }
  const setLoop = (v: boolean) => assign({props: {loop: v ? 'true' : 'false'}})
  const setMuted = (v: boolean) => assign({props: {muted: v ? 'true' : 'false'}})

  // Determine video source
  const videoSrc = (() => {
    const displaySrc = block.props.displaySrc
    const url = block.props.url

    if (displaySrc) {
      return displaySrc
    }
    if (url) {
      // Skip invalid blob URLs from old drafts
      if (url.startsWith('blob:')) {
        console.warn('Skipping invalid blob URL from old draft:', url)
        return ''
      }
      if (isIpfsUrl(url)) {
        return getFileUrl(url)
      }
      return url
    }
    return ''
  })()

  // Min video width in px.
  const minWidth = 256
  let width: number =
    // @ts-ignore
    parseFloat(block.props.width) || editor.domElement?.firstElementChild?.clientWidth || FALLBACK_EDITOR_WIDTH
  const [currentWidth, setCurrentWidth] = useState(width)
  const [showHandle, setShowHandle] = useState(false)
  const resizeParamsRef = useRef<{
    handleUsed: 'left' | 'right'
    initialWidth: number
    initialClientX: number
  } | null>(null)

  useEffect(() => {
    if (block.props.width) {
      width = parseFloat(block.props.width)
      setCurrentWidth(parseFloat(block.props.width))
    } else {
      width = editor.domElement.firstElementChild!.clientWidth
      setCurrentWidth(width)
    }
  }, [block.props.width])

  const windowMouseMoveHandler = (event: MouseEvent) => {
    if (!resizeParamsRef.current) {
      return
    }

    const {handleUsed, initialClientX, initialWidth} = resizeParamsRef.current

    let newWidth: number
    if (handleUsed === 'left') {
      newWidth = initialWidth + (initialClientX - event.clientX) * 2
    } else {
      newWidth = initialWidth + (event.clientX - initialClientX) * 2
    }

    // Ensures the video is not wider than the editor and not smaller than a
    // predetermined minimum width.
    if (newWidth < minWidth) {
      width = minWidth
      setCurrentWidth(minWidth)
    } else if (newWidth > editor.domElement.firstElementChild!.clientWidth) {
      width = editor.domElement.firstElementChild!.clientWidth
      setCurrentWidth(editor.domElement.firstElementChild!.clientWidth)
    } else {
      width = newWidth
      setCurrentWidth(newWidth)
    }
  }

  // Stops mouse movements from resizing the video and updates the block's
  // `width` prop to the new value.
  const windowMouseUpHandler = () => {
    setShowHandle(false)

    if (!resizeParamsRef.current) {
      return
    }
    resizeParamsRef.current = null

    assign({
      props: {
        width: width.toString(),
      },
    })
  }
  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => windowMouseMoveHandler(e)
    const handleMouseUp = () => windowMouseUpHandler()

    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)
    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
    }
  }, [])

  // Hides the resize handles when the cursor leaves the video
  const videoMouseLeaveHandler = () => {
    if (resizeParamsRef.current) {
      return
    }

    setShowHandle(false)
  }

  // Sets the resize params, allowing the user to begin resizing the video by
  // moving the cursor left or right.
  const leftResizeHandleMouseDownHandler = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault()

    setShowHandle(true)

    resizeParamsRef.current = {
      handleUsed: 'left',
      // @ts-ignore
      initialWidth: width || parseFloat(block.props.width),
      initialClientX: event.clientX,
    }
    editor.setTextCursorPosition(block.id, 'start')
  }

  const rightResizeHandleMouseDownHandler = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault()

    setShowHandle(true)

    resizeParamsRef.current = {
      handleUsed: 'right',
      // @ts-ignore
      initialWidth: width || parseFloat(block.props.width),
      initialClientX: event.clientX,
    }
    editor.setTextCursorPosition(block.id, 'start')
  }

  const isDirectVideo = !!(block.props.displaySrc || isIpfsUrl(block.props.url || ''))
  const canAuthor = editor.renderType !== 'viewer' && (canEdit || editor.isEditable)
  const supportsVideoLightbox =
    isDirectVideo && !!videoSrc && (editor.renderType === 'viewer' || editor.renderType === 'document')
  const videoLabel = block.props.name ? `Open video in gallery: ${block.props.name}` : 'Open video in gallery'
  const renderVideo = (morphRef?: (node: HTMLElement | null) => void, lightboxOpen = false) => (
    <InlineVideo
      key={videoSrc}
      videoSrc={videoSrc}
      name={block.props.name}
      autoplay={!editor.isEditable && autoplay}
      loop={!editor.isEditable && loop}
      muted={!editor.isEditable && muted}
      morphRef={morphRef}
      pausePlayback={lightboxOpen}
    />
  )
  const videoLightboxButton = supportsVideoLightbox ? (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-label={videoLabel}
      className={cn(
        'absolute top-2 z-20 inline-flex size-9 items-center justify-center rounded-full',
        'border border-white/20 bg-black/55 text-white shadow-lg backdrop-blur-md transition-opacity',
        'hover:bg-black/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white',
        canAuthor ? 'right-12' : 'right-2',
        editor.isEditable
          ? 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
          : 'opacity-90 hover:opacity-100',
      )}
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        getEditorMediaLightboxHandle(editor).open(block.id)
      }}
    >
      <Maximize2 aria-hidden className="size-4" />
    </button>
  ) : null

  return (
    <MediaContainer
      editor={editor}
      block={block}
      mediaType="video"
      assign={assign}
      onHoverIn={() => {
        // Suppress resize handles in viewer render type (discussion panel)
        if (editor.renderType !== 'viewer' && (canEdit || editor.isEditable)) {
          setShowHandle(true)
        }
      }}
      onHoverOut={videoMouseLeaveHandler}
      width={currentWidth}
      validateFile={validateFile}
      onSubmitUrl={handleMenuUrl}
      urlMenuLabel={
        <>
          Embed <span className="text-muted-foreground">(YouTube or Vimeo)</span>
        </>
      }
      urlInputPlaceholder="Paste a YouTube or Vimeo URL"
      deleteLabel="Delete video"
      extraMenuContent={
        // Always show the settings while a video is loaded.
        block.props.displaySrc || isIpfsUrl(block.props.url || '') ? (
          <VideoOptions
            autoplay={autoplay}
            setAutoplay={setAutoplay}
            loop={loop}
            setLoop={setLoop}
            muted={muted}
            setMuted={setMuted}
          />
        ) : undefined
      }
    >
      <div className="relative aspect-[16/9] w-full">
        {showHandle && (
          <>
            <ResizeHandle style={{left: 4}} onMouseDown={leftResizeHandleMouseDownHandler} />
            <ResizeHandle style={{right: 4}} onMouseDown={rightResizeHandleMouseDownHandler} />
          </>
        )}
        {isDirectVideo ? (
          supportsVideoLightbox ? (
            <MediaLightboxMorphTrigger editor={editor} itemId={block.id} className="absolute inset-0">
              {({morphRef, open, active}) => (
                <>
                  {renderVideo(morphRef, open || active)}
                  {videoLightboxButton}
                </>
              )}
            </MediaLightboxMorphTrigger>
          ) : (
            renderVideo()
          )
        ) : block.props.url ? (
          <iframe
            contentEditable={false}
            className={cn(
              'video-iframe absolute top-0 right-0 bottom-0 left-0',
              (!editor.isEditable || !canEdit) && 'pointer-events-auto',
              editor.isEditable && canEdit && 'pointer-events-none',
            )}
            src={getVideoIframeSrc(block.props.url)}
            allowFullScreen
            title="Embedded video player"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
            referrerPolicy="strict-origin-when-cross-origin"
          />
        ) : null}
      </div>
      {editor.isEditable && showSuccess && block.props.name && (
        <div className="flex w-full items-center gap-2 rounded-sm bg-green-50 px-3 py-2 dark:bg-green-950/30">
          <CheckCircle2 className="size-4 shrink-0 text-green-600 dark:text-green-400" />
          <span className="font-sans text-sm text-green-800 dark:text-green-300">
            {block.props.name} uploaded successfully
          </span>
        </div>
      )}
    </MediaContainer>
  )
}
