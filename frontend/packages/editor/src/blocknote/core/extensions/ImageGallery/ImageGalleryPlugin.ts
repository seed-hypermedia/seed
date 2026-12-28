import {Node} from 'prosemirror-model'
import {Plugin, PluginKey} from 'prosemirror-state'

/** ProseMirror plugin key for the image gallery plugin. */
export const imageGalleryPluginKey = new PluginKey<ImageGalleryState>('imageGalleryPlugin')

/** Media kinds rendered by the document gallery. */
export type GalleryMediaKind = 'image' | 'video'

/** A single media item collected from the document. */
export type ImageGalleryItem = {
  /** Whether this item is an image or a directly playable video file. */
  kind: GalleryMediaKind
  /** The block identifier from the parent blockNode's `id` attribute. */
  blockId: string
  /** The canonical media URL (may be an IPFS URI or an HTTP URL). */
  url: string
  /** Local draft display URL, when the media has not been published yet. */
  displaySrc?: string
  /** Optional display name for the media. */
  name?: string
  /** Caption text stored in an image node's inline content. */
  caption?: string
  /** Whether the video is configured to autoplay in read-only mode. */
  autoplay?: boolean
  /** Whether the video is configured to loop in read-only mode. */
  loop?: boolean
  /** Whether the video is configured to mute in read-only mode. */
  muted?: boolean
}

/** Plugin state managed by the image gallery plugin. */
export type ImageGalleryState = {
  /** All gallery media blocks collected from the document in DFS order. */
  images: ImageGalleryItem[]
}

/**
 * Traverses a ProseMirror document in DFS order and collects gallery media blocks.
 *
 * The expected node structure is:
 *   blockNode (attrs: {id}) > image/video (attrs: {url, name})
 *
 * Only image nodes with a non-empty `url` are included. Video nodes are included
 * only when they represent directly playable files; YouTube and Vimeo iframe
 * embeds already provide their own fullscreen playback and are excluded.
 */
export function collectImageBlocks(doc: Node): ImageGalleryItem[] {
  const result: ImageGalleryItem[] = []

  doc.descendants((node, _pos, parent) => {
    if (node.type.name === 'image') {
      const url: string = node.attrs.url ?? ''
      if (!url) return false

      const blockId: string = parent?.attrs?.id ?? ''
      const name: string | undefined = node.attrs.name || undefined
      const caption: string | undefined = node.textContent || undefined
      const displaySrc: string | undefined = node.attrs.displaySrc || undefined

      result.push({kind: 'image', blockId, url, displaySrc, name, caption})
      // Do not descend into image nodes.
      return false
    }

    if (node.type.name === 'video') {
      const url: string = node.attrs.url ?? ''
      const displaySrc: string | undefined = node.attrs.displaySrc || undefined
      if (!displaySrc && !url.startsWith('ipfs://')) return false

      const blockId: string = parent?.attrs?.id ?? ''
      const name: string | undefined = node.attrs.name || undefined

      result.push({
        kind: 'video',
        blockId,
        url,
        displaySrc,
        name,
        autoplay: node.attrs.autoplay === 'true',
        loop: node.attrs.loop === 'true',
        muted: node.attrs.muted === 'true',
      })
      return false
    }
    return true
  })

  return result
}

/**
 * ProseMirror plugin that keeps the gallery's media list in sync with the document.
 *
 * Ramka owns lightbox opening and navigation. Media node views register their
 * own triggers; this plugin only provides the ordered document collection
 * rendered by the overlay.
 */
export const ImageGalleryPlugin = new Plugin<ImageGalleryState>({
  key: imageGalleryPluginKey,

  state: {
    init(_config, state): ImageGalleryState {
      return {images: collectImageBlocks(state.doc)}
    },

    apply(tr, pluginState): ImageGalleryState {
      if (!tr.docChanged) return pluginState
      return {images: collectImageBlocks(tr.doc)}
    },
  },
})
