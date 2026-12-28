import type {HMContentWidth, HMMetadata} from '@seed-hypermedia/client/hm-types'

/** Space-wide reader settings, as stored on the space's home document. */
export type SpaceSettings = {
  showConversations: boolean
  showActivity: boolean
  showDocumentBrowser: boolean
  showCollectionControls: boolean
}

/** The settings keys, in the order the General section shows them. */
export const SPACE_SETTING_KEYS = [
  'showConversations',
  'showActivity',
  'showDocumentBrowser',
  'showCollectionControls',
] as const satisfies readonly (keyof SpaceSettings)[]

/** Reads the space settings out of a space home document's metadata. */
export function readSpaceSettings(metadata: HMMetadata | null | undefined): SpaceSettings {
  return {
    showConversations: metadata?.showConversations !== false,
    showActivity: metadata?.showActivity !== false,
    showDocumentBrowser: metadata?.showDocumentBrowser !== false,
    showCollectionControls: metadata?.showCollectionControls !== false,
  }
}

/** The content width a space's home document sets for the space, set in theme, with fallback to old top level attribute. */
export function readSpaceContentWidth(home: HMMetadata | null | undefined): HMContentWidth | undefined {
  return home?.theme?.contentWidth ?? home?.contentWidth
}

/** How a document is laid out once its space's settings apply. */
export function resolveDocumentDisplay(
  document: HMMetadata | null | undefined,
  home: HMMetadata | null | undefined,
): {contentWidth: HMContentWidth | undefined; showOutline: boolean; showActivity: boolean} {
  return {
    contentWidth: readSpaceContentWidth(home) ?? document?.contentWidth,
    showOutline: (home?.showOutline ?? document?.showOutline) !== false,
    showActivity: document?.showActivity !== false && home?.showActivity !== false,
  }
}
