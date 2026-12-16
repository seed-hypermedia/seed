import type {HMMetadata} from '@seed-hypermedia/client/hm-types'

/** Maximum column widths for ordinary documents, in CSS pixels. */
export const documentWidthValues = {S: 600, M: 700, L: 900}

/** Home columns give introductions and cards more room at each width setting. */
export const homeDocumentWidthValues = {S: 700, M: 900, L: 1100}

/** Resolves the width setting consistently for client layouts and server-rendered media. */
export function getDocumentContentWidth(contentWidth: HMMetadata['contentWidth'], isHomeDocument = false): number {
  const widths = isHomeDocument ? homeDocumentWidthValues : documentWidthValues
  if (contentWidth === 'S') return widths.S
  if (contentWidth === 'L') return widths.L
  return widths.M
}
