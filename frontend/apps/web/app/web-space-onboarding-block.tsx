import {editorBlocksToHMBlockNodes} from '@seed-hypermedia/client'
import {useDraftActions} from '@shm/editor/draft-actions-context'
import {hmId, useUniversalClient} from '@shm/shared'
import {buildCollectionDraftSeed} from '@shm/shared/collection'
import {createDefaultCollectionQueryBlock} from '@shm/shared/models/document-machine'
import {useDocumentSend} from '@shm/shared/models/use-document-machine'
import {useNavigate} from '@shm/shared/utils/navigation'
import {SpaceOnboardingBlock} from '@shm/ui/space-onboarding-block'
import {toast} from '@shm/ui/toast'
import {nanoid} from 'nanoid'
import {useEffect, useRef} from 'react'
import {createWebDocumentDraftFromMarkdownFile} from './document-edit/web-create-draft'
import {usePublishSpaceDraft} from './web-create-space-dialog'
import {appendWebDraftCardEmbed} from './web-utils'

type StartingPoint = 'document' | 'collection'

// Publishing home moves to the published page, so the starting point picked on the draft is carried over here.
const nextStepKey = (uid: string) => `seed.space-start-next.${uid}`

function rememberStartingPoint(uid: string, kind: StartingPoint) {
  try {
    sessionStorage.setItem(nextStepKey(uid), kind)
  } catch {
    // Without storage, home still publishes; the document is then made from the New menu.
  }
}

function takeStartingPoint(uid: string): StartingPoint | null {
  try {
    const kind = sessionStorage.getItem(nextStepKey(uid))
    sessionStorage.removeItem(nextStepKey(uid))
    return kind === 'document' || kind === 'collection' ? kind : null
  } catch {
    return null
  }
}

/** The web guide onboarding block for a new space's home doc, for its signed-in owner. */
export function WebSpaceOnboardingBlock({
  uid,
  homeDraftId,
  signingAccountId,
  capabilityCid,
  getEditor,
  editorReady,
}: {
  uid: string
  homeDraftId: string | null
  signingAccountId: string
  capabilityCid?: string
  getEditor: () => any
  editorReady: boolean
}) {
  const client = useUniversalClient()
  const navigate = useNavigate()
  const publishSpaceDraft = usePublishSpaceDraft()
  const draftActions = useDraftActions()
  const importInputRef = useRef<HTMLInputElement>(null)
  const onCreateInlineDraft = draftActions?.onCreateInlineDraft
  const send = useDocumentSend()

  useEffect(() => {
    if (homeDraftId || !editorReady || !onCreateInlineDraft) return
    const kind = takeStartingPoint(uid)
    if (!kind) return
    void (async () => {
      try {
        // The same draft and Card the web New menu makes on Home.
        const seed = kind === 'collection' ? buildCollectionDraftSeed(crypto.randomUUID()) : null
        const {draftId} = await onCreateInlineDraft(hmId(uid), {
          metadata: seed?.metadata,
          initialContent: seed ? editorBlocksToHMBlockNodes([createDefaultCollectionQueryBlock(nanoid(8))]) : undefined,
        })
        // Edit Home first: entering editing reloads its saved content, and a change made outside editing is not saved.
        send({type: 'edit.start'})
        appendWebDraftCardEmbed(getEditor, draftId)
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Could not create document')
      }
    })()
  }, [homeDraftId, editorReady, onCreateInlineDraft, uid, getEditor, send])

  if (!homeDraftId) return null
  return (
    <>
      <SpaceOnboardingBlock
        spaceUid={uid}
        // The file picker only opens from the click itself, so Home publishes once a file is chosen.
        onImport={() => importInputRef.current?.click()}
        onStartFromScratch={() => getEditor()?.focus()}
        onCreate={(kind) => {
          rememberStartingPoint(uid, kind)
          void publishSpaceDraft(homeDraftId).catch((error) => {
            toast.error(error instanceof Error ? error.message : 'Could not publish Home')
          })
        }}
      />
      <input
        ref={importInputRef}
        type="file"
        accept=".md,.markdown,text/markdown,text/plain"
        className="hidden"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (!file) return
          toast.promise(
            (async () => {
              await publishSpaceDraft(homeDraftId)
              return createWebDocumentDraftFromMarkdownFile({
                client,
                file,
                locationId: hmId(uid),
                signingAccountId,
                capabilityCid,
                navigate: (route) => navigate(route),
              })
            })(),
            {loading: 'Importing Markdown…', success: 'Markdown imported.', error: 'Failed to import Markdown.'},
          )
        }}
      />
    </>
  )
}
