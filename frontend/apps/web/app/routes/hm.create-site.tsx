import {logout, redirectToVaultSignIn, useLocalKeyPair} from '@/auth'
import {createSpaceHomeDraft} from '@/document-edit/web-create-space-draft'
import {makeWebFileUpload} from '@/document-edit/web-image-upload'
import {webUniversalClient} from '@/universal-client'
import {useHasExistingSpace} from '@/web-create-space-dialog'
import {useNavigate} from '@remix-run/react'
import {WEB_IDENTITY_ORIGIN} from '@shm/shared/constants'
import {Button} from '@shm/ui/button'
import {SPACE_EXISTS_BODY, SPACE_EXISTS_TITLE} from '@shm/ui/create-space-context'
import {CreateSpaceForm, type CreateSpaceFormState} from '@shm/ui/create-space-form'
import {createSpaceMetadata} from '@shm/ui/create-space-platform'
import {AVATAR_IMAGE_POLICY, COVER_IMAGE_POLICY} from '@shm/ui/image-processing'
import {queueSpaceSettingsTip} from '@shm/ui/space-settings-tip'
import {Spinner} from '@shm/ui/spinner'
import {SizableText} from '@shm/ui/text'
import {toast} from '@shm/ui/toast'
import {useEffect, useState} from 'react'

const uploadSiteCover = makeWebFileUpload(webUniversalClient, COVER_IMAGE_POLICY)
const uploadSiteIcon = makeWebFileUpload(webUniversalClient, AVATAR_IMAGE_POLICY)

/**
 * Track the visual viewport height and size the panel to it for mobile form.
 */
function useVisualViewportHeight(): number | null {
  const [height, setHeight] = useState<number | null>(null)
  useEffect(() => {
    if (typeof window === 'undefined') return
    const vv = window.visualViewport
    const update = () => setHeight(vv ? vv.height : window.innerHeight)
    update()
    vv?.addEventListener('resize', update)
    vv?.addEventListener('scroll', update)
    window.addEventListener('resize', update)
    return () => {
      vv?.removeEventListener('resize', update)
      vv?.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [])
  return height
}

function Panel({children}: {children: React.ReactNode}) {
  const viewportHeight = useVisualViewportHeight()
  return (
    <div
      className="bg-background relative flex w-full justify-end overflow-hidden"
      style={viewportHeight ? {height: viewportHeight} : {height: '100dvh'}}
    >
      <EmptySpaceBackdrop />
      <div className="bg-background relative flex h-full w-full max-w-[440px] flex-col shadow-xl">{children}</div>
    </div>
  )
}

/**
 * A blurred outline of a new space's home behind the panel.
 * TODO: Replace with a blurred onboarding page.
 */
function EmptySpaceBackdrop() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 select-none">
      <div className="flex flex-col gap-7 px-20 py-8">
        <div className="text-muted-foreground flex gap-10 font-semibold">
          <span className="text-foreground">Home</span>
          <span>+ Add link</span>
        </div>
        <div className="max-w-3xl rounded-2xl border border-emerald-200 p-8 dark:border-emerald-900">
          <div className="text-lg font-bold">Welcome to your new space</div>
          <div className="mt-4 text-4xl font-bold">Introduce your space here</div>
          <div className="text-muted-foreground mt-3 text-xl">Add a summary of what your space is about</div>
        </div>
        <div className="text-2xl font-bold">Add your first content</div>
        <div className="grid max-w-4xl grid-cols-3 gap-5">
          <div className="bg-muted h-36 rounded-xl" />
          <div className="bg-muted h-36 rounded-xl" />
          <div className="bg-muted h-36 rounded-xl" />
        </div>
      </div>
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" />
    </div>
  )
}

/**
 * "Create a space" entry point. The form writes a local home draft (anonymous
 * pending draft when signed out, or a real draft under the account when signed
 * in) and opens the editor; publishing that draft creates the space. Cover/logo
 * images are uploaded to IPFS here and referenced in the draft metadata.
 */
export default function CreateSiteRoute() {
  const navigate = useNavigate()
  const userKeyPair = useLocalKeyPair()
  const accountUid = userKeyPair?.delegatedAccountUid ?? userKeyPair?.id ?? null
  const [busy, setBusy] = useState(false)

  // When signed in, check whether this account already has a space.
  const existingSpace = useHasExistingSpace(accountUid, webUniversalClient)

  // Log out, then reopen the vault so the user can sign in
  // with a different identity and create a space there.
  async function switchAccount() {
    await logout()
    const origin = window.location.origin
    const vaultUrl = `${WEB_IDENTITY_ORIGIN || origin}/vault/delegate`
    await redirectToVaultSignIn({origin, vaultUrl})
  }

  async function handleComplete(state: CreateSpaceFormState) {
    setBusy(true)
    try {
      // Upload cover/logo to IPFS and reference the resulting CIDs
      // in the metadata, mirroring the web draft image flow.
      const [coverCid, logoCid, faviconCid] = await Promise.all([
        state.cover ? uploadSiteCover(state.cover) : Promise.resolve(undefined),
        state.logo ? uploadSiteIcon(state.logo) : Promise.resolve(undefined),
        state.favicon ? uploadSiteIcon(state.favicon) : Promise.resolve(undefined),
      ])
      const metadata = createSpaceMetadata(state, {coverCid, logoCid, faviconCid})
      const {webPath} = await createSpaceHomeDraft(metadata, accountUid)
      // Someone not signed in yet has no space id here. Their space is marked once
      // they sign up and it is published under their account.
      if (accountUid) queueSpaceSettingsTip(accountUid)
      navigate(webPath)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Failed to create space')
      setBusy(false)
    }
  }

  if (accountUid && existingSpace.isLoading) {
    return (
      <Panel>
        <div className="flex flex-1 items-center justify-center p-6">
          <Spinner />
        </div>
      </Panel>
    )
  }

  if (accountUid && existingSpace.data?.exists) {
    const existingSiteUrl = existingSpace.data.siteUrl
    return (
      <Panel>
        <div className="flex h-full flex-col p-6">
          <div className="flex flex-col gap-4">
            <SizableText size="2xl" weight="bold" asChild>
              <h2>{SPACE_EXISTS_TITLE}</h2>
            </SizableText>
            <SizableText className="text-muted-foreground">{SPACE_EXISTS_BODY}</SizableText>
          </div>
          <div className="mt-auto flex gap-2 pt-6">
            <Button variant="outline" size="lg" className="flex-1" onClick={() => void switchAccount()}>
              Use a different account
            </Button>
            <Button
              variant="default"
              size="lg"
              className="flex-1"
              onClick={() => {
                // Prefer the site's canonical custom domain. Fall back to the
                // gateway path only when the site has no custom domain.
                if (existingSiteUrl) window.location.href = existingSiteUrl
                else navigate(`/hm/${accountUid}`)
              }}
            >
              Go to your space
            </Button>
          </div>
        </div>
      </Panel>
    )
  }

  return (
    <Panel>
      <CreateSpaceForm onComplete={handleComplete} accountUid={accountUid} />
      {busy ? <div className="fixed inset-0 z-50 cursor-progress" aria-hidden /> : null}
    </Panel>
  )
}
