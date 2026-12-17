import * as Lightbox from '@ramka/react/lightbox'
import type {LightboxHandle, LightboxTriggerRenderState} from '@ramka/react/lightbox'
import type {ReactNode} from 'react'

const editorMediaLightboxHandles = new WeakMap<object, LightboxHandle>()

/**
 * Returns the stable lightbox handle for one editor instance.
 *
 * Media blocks are rendered inside ProseMirror node views, while the lightbox
 * root lives beside the editor. The handle connects those detached triggers to
 * the editor's root without relying on React context crossing the node-view boundary.
 */
export function getEditorMediaLightboxHandle(editor: object): LightboxHandle {
  let handle = editorMediaLightboxHandles.get(editor)
  if (!handle) {
    handle = Lightbox.createHandle()
    editorMediaLightboxHandles.set(editor, handle)
  }
  return handle
}

/** Intrinsic raster dimensions used by ramka to size the destination fit-box. */
export type MediaDimensions = {
  width: number
  height: number
}

const mediaDimensionsBySrc = new Map<string, MediaDimensions>()

/** Remembers the intrinsic dimensions of media once the browser has decoded them. */
export function recordMediaDimensions(src: string, dimensions: MediaDimensions) {
  if (!src || dimensions.width <= 0 || dimensions.height <= 0) return
  const existing = mediaDimensionsBySrc.get(src)
  if (existing?.width === dimensions.width && existing.height === dimensions.height) return
  mediaDimensionsBySrc.set(src, dimensions)
}

/** Returns previously recorded intrinsic dimensions for a media source. */
export function getRecordedMediaDimensions(src: string): MediaDimensions | undefined {
  return mediaDimensionsBySrc.get(src)
}

/** Props for an image block's detached ramka trigger. */
export type ImageLightboxTriggerProps = {
  /** Editor instance whose lightbox root this trigger belongs to. */
  editor: object
  /** Stable item id shared with the corresponding lightbox slide. */
  itemId: string
  /** Whether click activation is appropriate for the current editing state. */
  interactive: boolean
  /** Accessible name for the interactive trigger. */
  label: string
  /** Image render function receiving ramka's placeholder image ref. */
  children: (state: LightboxTriggerRenderState) => ReactNode
}

/**
 * Registers an image block as a ramka trigger without taking over editor clicks.
 *
 * Read-only images use a real button and open on click. While editing, the same
 * element is registered for morph transitions but renders as a neutral span:
 * block selection, dragging, and caption editing keep their existing behavior,
 * and the editing double-click gesture opens the gallery imperatively.
 */
export function ImageLightboxTrigger({editor, itemId, interactive, label, children}: ImageLightboxTriggerProps) {
  const handle = getEditorMediaLightboxHandle(editor)

  return (
    <Lightbox.Trigger
      handle={handle}
      itemId={itemId}
      aria-label={label}
      className={
        interactive
          ? 'block w-full cursor-zoom-in rounded-xl border-0 bg-transparent p-0 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500'
          : 'block w-full'
      }
      render={(props) => {
        if (interactive) return <button {...props} />

        const {
          onClick: _onClick,
          type: _type,
          'aria-controls': _ariaControls,
          'aria-expanded': _ariaExpanded,
          'aria-haspopup': _ariaHaspopup,
          'aria-label': _ariaLabel,
          ...inertProps
        } = props
        return (
          <span
            {...inertProps}
            onDoubleClick={(event) => {
              event.preventDefault()
              handle.open(itemId)
            }}
          />
        )
      }}
    >
      {children}
    </Lightbox.Trigger>
  )
}

/** Props for a non-interactive morph-only trigger. */
export type MediaLightboxMorphTriggerProps = {
  /** Editor instance whose lightbox root this trigger belongs to. */
  editor: object
  /** Stable item id shared with the corresponding lightbox slide. */
  itemId: string
  /** Optional classes for the morph trigger wrapper. */
  className?: string
  /** Media render function receiving ramka's morph ref. */
  children: (state: LightboxTriggerRenderState) => ReactNode
}

/**
 * Registers media as a ramka morph source without making it clickable.
 *
 * This is used for media with its own pointer interactions, such as video
 * controls. A separate explicit control can open the same item while this
 * wrapper supplies the element and frame used by the morph transition.
 */
export function MediaLightboxMorphTrigger({editor, itemId, className, children}: MediaLightboxMorphTriggerProps) {
  const handle = getEditorMediaLightboxHandle(editor)

  return (
    <Lightbox.Trigger
      handle={handle}
      itemId={itemId}
      className={className || 'contents'}
      tabIndex={-1}
      render={(props) => {
        const {
          onClick: _onClick,
          type: _type,
          'aria-controls': _ariaControls,
          'aria-expanded': _ariaExpanded,
          'aria-haspopup': _ariaHaspopup,
          'aria-label': _ariaLabel,
          ...inertProps
        } = props
        return <span {...inertProps} />
      }}
    >
      {children}
    </Lightbox.Trigger>
  )
}
