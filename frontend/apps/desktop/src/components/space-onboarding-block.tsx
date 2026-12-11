import {holdDomainPublishingInvitation} from '@/models/domain-publishing-invitation'
import {buildDocumentCollectionDraftSeed} from '@/utils/publish-utils'
import {editorBlocksToHMBlockNodes} from '@seed-hypermedia/client/editorblock-to-hmblock'
import {hmId} from '@shm/shared'
import {selectPublishedVersion, useDocumentSelector, useDocumentSend} from '@shm/shared/models/use-document-machine'
import {SpaceOnboardingBlock} from '@shm/ui/space-onboarding-block'
import {toast} from '@shm/ui/toast'
import {nanoid} from 'nanoid'
import {useEffect, useRef} from 'react'
import {appendDraftCardEmbed} from './create-doc-button'
import {createInlineChildDraft} from './desktop-draft-actions-provider'
import {useImportDialog, useImporting} from './import-doc-button'

/** The desktop onboarding guide block at the top of a new space's home doc. */
export function DesktopSpaceOnboardingBlock({
  uid,
  homeUnpublished,
  getEditor,
}: {
  uid: string
  homeUnpublished: boolean
  getEditor: () => any
}) {
  const homeId = hmId(uid)
  const importing = useImporting(homeId)
  const importDialog = useImportDialog()
  const send = useDocumentSend()
  const publishedVersion = useDocumentSelector(selectPublishedVersion)
  const afterPublish = useRef<(() => void) | null>(null)

  useEffect(() => {
    if (!publishedVersion || !afterPublish.current) return
    const run = afterPublish.current
    afterPublish.current = null
    run()
  }, [publishedVersion])

  function publishHomeThen(action: () => void) {
    if (publishedVersion) return action()
    afterPublish.current = action
    // This publish only makes room for the action; "Your space is published" waits for the owner's own publish.
    holdDomainPublishingInvitation(uid)
    send({type: 'edit.start'})
    send({type: 'publish.start'})
  }

  function openImporter() {
    importDialog.open({
      onImportFile: importing.importFile,
      onImportDirectory: importing.importDirectory,
      onImportLatexFile: importing.importLatexFile,
      onImportLatexDirectory: importing.importLatexDirectory,
      onImportWebSite: importing.importWebSite,
      onImportWordPress: importing.importWordPress,
    })
  }

  // The same draft and Card the New menu makes on Home.
  async function createChild(kind: 'document' | 'collection') {
    try {
      const seed = kind === 'collection' ? buildDocumentCollectionDraftSeed(nanoid(8)) : null
      const {draftId} = await createInlineChildDraft(homeId, {
        metadata: seed?.metadata,
        initialContent: seed ? editorBlocksToHMBlockNodes(seed.content) : undefined,
      })
      // Edit Home first: entering editing reloads its saved content, and a change made outside editing is not saved.
      send({type: 'edit.start'})
      appendDraftCardEmbed(getEditor, draftId)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not create document')
    }
  }

  return (
    <>
      {homeUnpublished ? (
        <SpaceOnboardingBlock
          spaceUid={uid}
          onImport={() => publishHomeThen(openImporter)}
          onStartFromScratch={() => getEditor()?.focus()}
          onCreate={(kind) => publishHomeThen(() => void createChild(kind))}
        />
      ) : null}
      {importDialog.content}
      {importing.content}
    </>
  )
}
