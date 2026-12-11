import {areaOfBlobs, type HMArea} from '@seed-hypermedia/client/areas'
import type {HMPublishBlobsInput} from '@seed-hypermedia/client/hm-types'
import {DAEMON_FILE_UPLOAD_URL} from './constants'

// The area uploads go into while a document is being edited. The daemon needs
// one on every upload, and the editor's upload paths don't know which document
// they're for, so the screen that edits a document sets it.
let current: HMArea | null = null

/** Sets the area uploads go into, or clears it with null. */
export function setUploadArea(area: HMArea | null) {
  current = area
}

/** The area uploads go into, if a screen set one. */
export function getUploadArea(): HMArea | null {
  return current
}

/** The daemon's upload URL for the area, by default the one a screen set. */
export function daemonFileUploadUrl(area: HMArea | null = current): string {
  if (!area) throw new Error('Uploads need an area: open the document the file is for')
  return `${DAEMON_FILE_UPLOAD_URL}?${new URLSearchParams({space: area.space, area: area.area})}`
}

/**
 * Wraps a publish so that blobs naming no area of their own, such as files and
 * data a document links, go into the area a screen set. Publishes that name an
 * area, or carry claims that do, pass through unchanged.
 */
export function publishInUploadArea<R>(publish: (input: HMPublishBlobsInput) => Promise<R>) {
  return (input: HMPublishBlobsInput): Promise<R> => {
    if ((input.space && input.area) || !current || areaOfBlobs(input.blobs)) return publish(input)
    return publish({...input, space: current.space, area: current.area})
  }
}
