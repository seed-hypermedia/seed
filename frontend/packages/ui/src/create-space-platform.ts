import type {HMMetadata, HMSpaceThemeFonts} from '@seed-hypermedia/client/hm-types'
import {SPACE_THEME_DEFAULTS} from '@shm/shared/space-theme'
import {CREATE_SPACE_HEADER_LAYOUTS, type CreateSpaceFormState} from './create-space-form'

/**
 * Map the form's collected state to home doc metadata, given the CIDs of
 * any uploaded images. Shared so desktop and web write identical metadata.
 */
export function createSpaceMetadata(
  state: CreateSpaceFormState,
  images: {coverCid?: string; logoCid?: string; faviconCid?: string},
): Partial<HMMetadata> {
  const storedHeaderLayout =
    CREATE_SPACE_HEADER_LAYOUTS.find((layout) => layout.value === state.headerLayout)?.stored ?? ''
  const metadata: Partial<HMMetadata> = {
    name: state.name,
    showConversations: state.showConversations,
    showActivity: state.showActivity,
    showOutline: state.showOutline,
    showDocumentBrowser: state.showDocumentBrowser,
    showCollectionControls: state.showCollectionControls,
    theme: {headerLayout: storedHeaderLayout, contentWidth: state.contentWidth},
  }
  // Fonts left at the defaults stay unwritten, so the space keeps following the defaults, as in space settings.
  const fonts: HMSpaceThemeFonts = {}
  if (state.headingFont !== SPACE_THEME_DEFAULTS.fonts.heading) fonts.heading = state.headingFont
  if (state.bodyFont !== SPACE_THEME_DEFAULTS.fonts.body) fonts.body = state.bodyFont
  if (fonts.heading || fonts.body) metadata.theme = {...metadata.theme, fonts}
  if (images.coverCid) metadata.cover = `ipfs://${images.coverCid}`
  if (images.logoCid) metadata.seedExperimentalLogo = `ipfs://${images.logoCid}`
  if (images.faviconCid) metadata.icon = `ipfs://${images.faviconCid}`
  return metadata
}
