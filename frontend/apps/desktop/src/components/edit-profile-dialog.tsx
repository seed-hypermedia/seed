import {updateProfile} from '@seed-hypermedia/client/blobs'
import {loadProfile} from '@seed-hypermedia/client/profile'
import {fileUpload} from '@/utils/file-upload'
import {queryKeys} from '@shm/shared'
import {useAccount} from '@shm/shared/models/entity'
import {invalidateQueries} from '@shm/shared/models/query-client'
import {AccountProfileForm, type AccountProfileFormValues} from '@shm/ui/components/account-profile-form'
import {DialogTitle} from '@shm/ui/components/dialog'
import {AVATAR_IMAGE_POLICY} from '@shm/ui/image-processing'
import {getDaemonFileUrl} from '@shm/ui/get-file-url'
import {Spinner} from '@shm/ui/spinner'
import {toast} from '@shm/ui/toast'
import {useAppDialog} from '@shm/ui/universal-dialog'

export function useEditProfileDialog() {
  return useAppDialog<{accountUid: string}>(EditProfileDialog)
}

export function EditProfileDialog({onClose, input}: {onClose: () => void; input: {accountUid: string}}) {
  const {accountUid} = input
  const account = useAccount(accountUid)
  const metadata = account.data?.metadata ?? undefined

  async function handleSubmit({name, imageFile}: AccountProfileFormValues) {
    let avatar: string | undefined
    if (imageFile) {
      // A Profile is always public, so its picture goes into the public area.
      const cid = await fileUpload(imageFile, AVATAR_IMAGE_POLICY, {space: accountUid, area: 'public'})
      avatar = `ipfs://${cid}`
    }

    // Loaded here, not up front: the client pulls in the editor.
    const {desktopUniversalClient} = await import('@/desktop-universal-client')
    // The new Profile replaces the current one, so it carries over every field the form doesn't edit.
    const previous = await loadProfile(desktopUniversalClient, accountUid)
    const profile = await updateProfile(
      desktopUniversalClient.getSigner!(accountUid),
      previous,
      {name, ...(avatar ? {avatar} : {})},
      Date.now(),
    )
    await desktopUniversalClient.publish({blobs: [{cid: profile.cid.toString(), data: profile.data}]})

    invalidateQueries([queryKeys.ACCOUNT, accountUid])
    invalidateQueries([queryKeys.LIST_ACCOUNTS])

    toast.success('Profile updated')
    onClose()
  }

  if (account.isLoading) {
    return (
      <>
        <DialogTitle>Edit Profile</DialogTitle>
        <div className="flex items-center justify-center py-8">
          <Spinner />
        </div>
      </>
    )
  }

  return (
    <>
      <DialogTitle>Edit Profile</DialogTitle>
      <AccountProfileForm
        initialName={metadata?.name || ''}
        initialImageUrl={metadata?.icon ? getDaemonFileUrl(metadata.icon) : ''}
        showDescription={false}
        submitLabel="Save"
        onSubmit={handleSubmit}
      />
    </>
  )
}
