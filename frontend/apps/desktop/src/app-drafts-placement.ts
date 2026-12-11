import {placeDraftFiles} from './app-drafts'
import {appStore} from './app-store.mts'

const DRAFT_FILES_PLACED_KEY = 'DraftFilesPlacedInAreas-v1'

/**
 * Places the files of the drafts made before areas into their drafts' areas,
 * once per install. Kept apart from app-drafts so that module doesn't need
 * the Electron store.
 */
export async function placeDraftFilesOnce() {
  if (appStore.get(DRAFT_FILES_PLACED_KEY)) return
  await placeDraftFiles()
  appStore.set(DRAFT_FILES_PLACED_KEY, true)
}
