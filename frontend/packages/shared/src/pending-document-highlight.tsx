import type {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {createContext, useContext} from 'react'

// Presentation only: the loaded document's NavContext route must not change before the loader commits.
export const PendingDocumentHighlightContext = createContext<UnpackedHypermediaId | null>(null)
export const usePendingDocumentHighlight = () => useContext(PendingDocumentHighlightContext)
