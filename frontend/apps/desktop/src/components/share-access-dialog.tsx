import {domainResolver} from '@/grpc-client'
import type {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {useAddCapabilities, useSelectedAccountCapability} from '@shm/shared/models/capabilities'
import {useAccount, useSiteMembers} from '@shm/shared/models/entity'
import {Button} from '@shm/ui/button'
import {AccountSearchInput, getInviteAccountLabel, type SearchResult} from '@shm/ui/collaborators-page'
import {DialogDescription, DialogFooter, DialogHeader, DialogTitle} from '@shm/ui/components/dialog'
import {SizableText} from '@shm/ui/text'
import {toast} from '@shm/ui/toast'
import {useAppDialog} from '@shm/ui/universal-dialog'
import {Users} from 'lucide-react'
import {useMemo, useState} from 'react'

type ShareAccessInput = {
  siteId: UnpackedHypermediaId
  selectedAccounts?: SearchResult[]
}

/** The dialog that gives people access to a space. */
export function useShareAccessDialog() {
  return useAppDialog<ShareAccessInput>(ShareAccessDialog, {className: 'w-[calc(100%-2rem)] max-w-lg'})
}

function ShareAccessDialog({input, onClose}: {input: ShareAccessInput; onClose: () => void}) {
  const {siteId} = input
  const myCapability = useSelectedAccountCapability(siteId, 'owner')
  const addCapabilities = useAddCapabilities(siteId)
  const isPrivate = !!useAccount(siteId.uid).data?.isPrivate
  const {grantedMembers} = useSiteMembers(siteId)
  const uidsWithAccess = [siteId.uid, ...grantedMembers.map((member) => member.account.uid)]
  const [picked, setPicked] = useState<SearchResult[]>(input.selectedAccounts ?? [])
  const accessKey = uidsWithAccess.join()
  // When only some grants go through, the people who got theirs drop out, so a retry skips them.
  // Memoized because the search field clears its text whenever it gets a new list.
  const selectedAccounts = useMemo(
    () => picked.filter((person) => !accessKey.split(',').includes(person.id.uid)),
    [picked, accessKey],
  )

  // The search leaves out people who have access, but a pasted address can still name one.
  function pick(next: SearchResult[]) {
    const known = next.find((person) => uidsWithAccess.includes(person.id.uid))
    if (known) toast(`${known.unresolved ? 'This person' : getInviteAccountLabel(known)} already has access`)
    setPicked(next.filter((person, index) => next.findIndex((other) => other.id.uid === person.id.uid) === index))
  }

  async function giveAccess() {
    if (!myCapability || !selectedAccounts.length) return
    try {
      await addCapabilities.mutateAsync({
        myCapability,
        collaboratorAccountIds: selectedAccounts.map((account) => account.id.uid),
        role: 'WRITER',
      })
      toast.success(
        selectedAccounts.length === 1 ? 'Access given' : `Access given to ${selectedAccounts.length} people`,
      )
      onClose()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not give access')
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <Users className="size-4" aria-hidden />
          Share access
        </DialogTitle>
        <DialogDescription>
          {isPrivate
            ? 'People you add can see and edit everything in this space.'
            : 'People you add can edit everything in this space.'}{' '}
          You can't remove their access later.
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-2">
        <SizableText size="sm" weight="medium">
          Add people who already have a Seed account
        </SizableText>
        <div className="border-border focus-within:border-ring flex rounded-md border dark:border-white/15">
          <AccountSearchInput
            label="People"
            placeholder="Search by name"
            values={selectedAccounts}
            onValuesChange={pick}
            excludeUids={uidsWithAccess}
            domainResolver={domainResolver}
            siteUid={siteId.uid}
            listPosition="below"
          />
        </div>
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="default"
          disabled={!myCapability || !selectedAccounts.length || addCapabilities.isLoading}
          onClick={() => void giveAccess()}
        >
          {addCapabilities.isLoading ? 'Giving access…' : 'Give access'}
        </Button>
      </DialogFooter>
    </>
  )
}
