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
import {SpaceStartQuestion} from '@shm/ui/space-onboarding-block'
import {queueSpaceSettingsTip} from '@shm/ui/space-settings-tip'
import {Spinner} from '@shm/ui/spinner'
import {SizableText} from '@shm/ui/text'
import {toast} from '@shm/ui/toast'
import {Home as HomeIcon, Info, MessageSquare, PanelLeft, Users, Waypoints} from 'lucide-react'
import {useEffect, useState} from 'react'

// The home document lives in the space's default area, and so do its images.
const homeArea = (accountUid: string | null) => () =>
  accountUid ? {space: accountUid, area: 'default' as const} : null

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
 * A blurred preview of the new space's home doc behind the panel.
 */
function EmptySpaceBackdrop() {
  return (
    <div
      aria-hidden
      ref={(element) => element?.setAttribute('inert', '')}
      className="pointer-events-none absolute inset-0 overflow-hidden select-none"
    >
      <div className="border-border flex h-14 items-center gap-4 border-b px-4">
        <PanelLeft className="text-muted-foreground size-4" />
        <span className="bg-brand/20 size-7 rounded-full" />
        <span className="font-semibold">Your space</span>
        <span className="text-muted-foreground ml-2 font-medium">Home</span>
        <span className="text-muted-foreground text-sm">+ Add link</span>
      </div>
      <div className="border-border flex h-12 items-center border-b px-5">
        <HomeIcon className="text-muted-foreground size-3.5" />
      </div>
      <div className="md:pr-[440px]">
        <div className="mx-auto flex max-w-2xl flex-col px-8 pt-16">
          <div className="text-muted-foreground text-5xl font-bold">Introduce your space here</div>
          <div className="text-muted-foreground mt-2 text-xl">Add a summary of what your space is about</div>
          <div className="mt-4 mb-8 flex flex-wrap gap-2">
            {[
              {icon: MessageSquare, label: 'Comments'},
              {icon: Users, label: '1 person'},
              {icon: Waypoints, label: 'Connections'},
              {icon: Info, label: 'Attributes'},
            ].map(({icon: Icon, label}) => (
              <span
                key={label}
                className="bg-muted flex items-center gap-2 rounded-full px-3 py-1.5 text-sm font-medium"
              >
                <Icon className="size-4" />
                {label}
              </span>
            ))}
          </div>
          <SpaceStartQuestion onImport={() => {}} onStartFromScratch={() => {}} />
          <div className="text-muted-foreground flex items-center gap-3 italic">
            <span className="bg-muted flex size-7 items-center justify-center rounded-full not-italic">+</span>
            Write, or press + / type / to add images, videos, a document or an embed
          </div>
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
        state.cover
          ? makeWebFileUpload(webUniversalClient, COVER_IMAGE_POLICY, homeArea(accountUid))(state.cover)
          : Promise.resolve(undefined),
        state.logo
          ? makeWebFileUpload(webUniversalClient, AVATAR_IMAGE_POLICY, homeArea(accountUid))(state.logo)
          : Promise.resolve(undefined),
        state.favicon
          ? makeWebFileUpload(webUniversalClient, AVATAR_IMAGE_POLICY, homeArea(accountUid))(state.favicon)
          : Promise.resolve(undefined),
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
