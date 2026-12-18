import {createContext, PropsWithChildren, useContext, useMemo} from 'react'
import {HMDocument, HMListedDraft, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import type {PinComment, PinItem} from './models/pins'
import type {DocumentCardActionOrigin} from './utils/document-actions'

export type PinActionOptions = {
  title?: string
  comment?: PinComment
  currentSpaceUid?: string | null
}

export type DocumentActionsContextValue = {
  // Account info — card checks ownership/capabilities itself
  selectedAccountUid?: string
  myAccountIds?: string[]
  canWriteDocument?: (id: UnpackedHypermediaId) => boolean

  // Pins (desktop supplies these; web intentionally leaves them undefined)
  pins?: PinItem[]
  isPinned?: (url: string, options?: PinActionOptions) => boolean
  onPinToggle?: (url: string, options?: PinActionOptions) => void
  onUnpinItem?: (pin: PinItem) => void
  onReorderPins?: (input: {spaceUid: string; fromIndex: number; toIndex: number}) => void

  // Document actions — dialogs hoisted to provider
  onEditDocument?: (id: UnpackedHypermediaId, existingDraftId?: string) => void
  onMoveDocument?: (id: UnpackedHypermediaId, origin?: DocumentCardActionOrigin) => void
  onDeleteDocument?: (id: UnpackedHypermediaId, onSuccess?: () => void) => void
  onRepublishDocument?: (id: UnpackedHypermediaId, origin?: DocumentCardActionOrigin) => void
  onDuplicateDocument?: (id: UnpackedHypermediaId) => void
  onRestoreDocumentVersion?: (id: UnpackedHypermediaId, selectedVersion: HMDocument) => Promise<void> | void
  onExportDocument?: (doc: HMDocument) => void
  onCopyLink?: (id: UnpackedHypermediaId) => void
  onSetUpSite?: (id: UnpackedHypermediaId) => void

  // Draft lookup
  getDraftId?: (id: UnpackedHypermediaId) => string | undefined
  getDraft?: (id: UnpackedHypermediaId) => HMListedDraft | undefined
}

const DocumentActionsContext = createContext<DocumentActionsContextValue>({})

export function DocumentActionsProvider({children, ...value}: PropsWithChildren<DocumentActionsContextValue>) {
  const ctx = useMemo(
    () => value,
    [
      value.selectedAccountUid,
      value.myAccountIds,
      value.canWriteDocument,
      value.pins,
      value.isPinned,
      value.onPinToggle,
      value.onUnpinItem,
      value.onReorderPins,
      value.onEditDocument,
      value.onMoveDocument,
      value.onDeleteDocument,
      value.onRepublishDocument,
      value.onDuplicateDocument,
      value.onRestoreDocumentVersion,
      value.onExportDocument,
      value.onCopyLink,
      value.onSetUpSite,
      value.getDraftId,
      value.getDraft,
    ],
  )
  return <DocumentActionsContext.Provider value={ctx}>{children}</DocumentActionsContext.Provider>
}

export function useDocumentActions(): DocumentActionsContextValue {
  return useContext(DocumentActionsContext)
}
