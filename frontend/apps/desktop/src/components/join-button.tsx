import {useAccount} from '@shm/shared/models/entity'
import {useJoinSite} from '@shm/shared/models/join-site'
import {JoinButton as JoinButtonUI} from '@shm/ui/join-button'
import {useJoinSiteIntent} from './desktop-intents'

export function JoinButton({siteUid}: {siteUid: string}) {
  const {isJoined, isPending, siteName} = useJoinSite({
    siteUid,
  })
  const joinIntent = useJoinSiteIntent(siteUid, siteName)
  const account = useAccount(siteUid)

  if (isJoined) return null
  // Joining signs a public Contact naming the space, which would tell everyone
  // about a private one. Members get in by invitation instead.
  if (account.data?.isPrivate) return null

  return (
    <>
      <JoinButtonUI onClick={joinIntent.join} disabled={isPending || joinIntent.isPending} />
      {joinIntent.content}
    </>
  )
}
