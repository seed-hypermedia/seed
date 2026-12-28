import {migrateFromFavorites} from './migrate-favorites'
import {pinInputFromUrl, pinsStateSchema, type PinRecord, type PinsState} from '@shm/shared/models/pins'

export const PINS_STORAGE_KEY = 'Pins-v002'
export const BOOKMARKS_STORAGE_KEY = 'Bookmarks-v001'

export type StoreInterface = {
  get: (key: string) => any
  set: (key: string, value: any) => void
  delete: (key: string) => void
}

type LegacyBookmark = {
  url?: unknown
  title?: unknown
  commentId?: unknown
  targetUrl?: unknown
  authorAccountId?: unknown
}

type LegacyBookmarksState = {
  bookmarks?: unknown
}

function legacyBookmarkToPin(bookmark: LegacyBookmark, index: number, createdAt: string) {
  if (!bookmark || typeof bookmark.url !== 'string') return null
  const hasCommentMetadata =
    typeof bookmark.title === 'string' &&
    typeof bookmark.commentId === 'string' &&
    typeof bookmark.targetUrl === 'string' &&
    typeof bookmark.authorAccountId === 'string'
  const input = pinInputFromUrl(
    bookmark.url,
    null,
    hasCommentMetadata
      ? {
          comment: {
            id: bookmark.commentId as string,
            title: bookmark.title as string,
            targetUrl: bookmark.targetUrl as string,
            authorAccountId: bookmark.authorAccountId as string,
          },
        }
      : typeof bookmark.title === 'string'
        ? {title: bookmark.title}
        : undefined,
  )
  if (!input) return null
  const pin: PinRecord = {...input, createdAt, order: index}
  return pin
}

/** Run the full one-way legacy chain: Favorites-v001 → Bookmarks-v001 → Pins-v002. */
export function migrateLegacyPinStores(store: StoreInterface, now?: () => string): void {
  migrateFromFavorites(store)
  migrateBookmarksToPins(store, now)
}

/**
 * One-way migration from global Bookmarks-v001 into authoritative per-space Pins-v002.
 * The bookmark backup and legacy Pins-v001 are intentionally left untouched.
 */
export function migrateBookmarksToPins(
  store: StoreInterface,
  now: () => string = () => new Date().toISOString(),
): void {
  try {
    const existing = pinsStateSchema.safeParse(store.get(PINS_STORAGE_KEY))
    if (existing.success) return

    const legacyState = (store.get(BOOKMARKS_STORAGE_KEY) as LegacyBookmarksState | undefined) || {bookmarks: []}
    const legacyBookmarks = Array.isArray(legacyState.bookmarks) ? (legacyState.bookmarks as LegacyBookmark[]) : []
    const createdAt = now()
    const deduped = new Map<string, PinRecord>()
    legacyBookmarks.forEach((bookmark, index) => {
      const pin = legacyBookmarkToPin(bookmark, index, createdAt)
      if (!pin) return
      const dedupeKey = `${pin.spaceUid}\0${pin.key}`
      deduped.delete(dedupeKey)
      deduped.set(dedupeKey, pin)
    })

    const pinsBySpace = new Map<string, PinRecord[]>()
    for (const pin of Array.from(deduped.values())) {
      const spacePins = pinsBySpace.get(pin.spaceUid) || []
      spacePins.push(pin)
      pinsBySpace.set(pin.spaceUid, spacePins)
    }
    const pins = Array.from(pinsBySpace.values()).flatMap((spacePins) =>
      spacePins.map((pin, order) => ({...pin, order})),
    )
    const migratedState: PinsState = {pins}

    store.set(PINS_STORAGE_KEY, migratedState)
    const written = pinsStateSchema.safeParse(store.get(PINS_STORAGE_KEY))
    if (!written.success) {
      console.error('Pins migration: verification failed; bookmark backup preserved', written.error)
    }
  } catch (error) {
    console.error('Pins migration failed; bookmark backup preserved:', error)
  }
}
