import type {HMBlockNode, HMMetadata, HMListedDraft, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {createContext, useContext} from 'react'

/** Options accepted by DraftActions.onCreateInlineDraft. Used by
 * "Turn into doc" to seed the new draft with the selected blocks and a
 * derived name. */
export type CreateInlineDraftOptions = {
  initialContent?: HMBlockNode[]
  name?: string
  /** Merged over `{name}` into the draft's metadata. Used by the New toolbar
   * to preserve schema metadata from the document creation request. */
  metadata?: HMMetadata
}

/**
 * Callbacks the editor needs for inline draft embeds: create a new child
 * draft, look up an existing draft's metadata, delete draft, and navigate to draft
 * editor route. When the host provides no onCreateInlineDraft (or the context value is null),
 * the "Document" and "Collection" slash items are hidden.
 */
export type DraftActions = {
  onCreateInlineDraft?: (
    parentId: UnpackedHypermediaId,
    options?: CreateInlineDraftOptions,
  ) => Promise<{draftId: string; draftPath: string[]}>
  /** React hook, which returns the draft's reactive query result. */
  useInlineDraft: (id: string | undefined) => {data?: HMListedDraft | null}
  onDeleteDraft: (id: string) => Promise<void>
  onOpenDraft: (draftId: string, draftPath: string[]) => void
  onMoveDraft?: (draftId: string, origin?: {embedBlockId?: string}) => void
  onUpdateDraftName?: (draftId: string, name: string) => Promise<void> | void
  lastCreatedInlineDraftId?: string | null
  clearLastCreatedInlineDraftId?: (draftId: string) => void
}

export const DraftActionsContext = createContext<DraftActions | null>(null)

/** Returns the draft action callbacks, or null
 * when no host provider is mounted. */
export function useDraftActions(): DraftActions | null {
  return useContext(DraftActionsContext)
}
