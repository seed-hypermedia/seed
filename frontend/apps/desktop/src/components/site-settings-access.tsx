import {useShareAccessDialog} from '@/components/share-access-dialog'
import {useSelectedAccountId} from '@/selected-account'
import {client} from '@/trpc'
import {useNavigate} from '@/utils/useNavigate'
import type {HMMetadataPayload, HMSiteMember, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {hmId} from '@shm/shared'
import {useIsSiteOwner, useSelectedAccountCapability} from '@shm/shared/models/capabilities'
import {useAccount, useResource, useSiteMembers} from '@shm/shared/models/entity'
import {queryKeys} from '@shm/shared/models/query-keys'
import type {SiteSettingsTab} from '@shm/shared/routes'
import {AccountAvatar} from '@shm/ui/account-avatar'
import {Button} from '@shm/ui/button'
import {SiteEmailSubscribersList} from '@shm/ui/site-email-subscribers'
import {Spinner} from '@shm/ui/spinner'
import {SizableText} from '@shm/ui/text'
import {cn} from '@shm/ui/utils'
import {useQuery} from '@tanstack/react-query'
import {Globe, Lock} from 'lucide-react'
import type {ReactNode} from 'react'

type AccessFilter = 'access' | 'writers' | 'members' | 'email-subscribers'

const FILTERS: {key: AccessFilter; label: string}[] = [
  {key: 'access', label: 'All'},
  {key: 'writers', label: 'Writers'},
  {key: 'members', label: 'Members'},
  {key: 'email-subscribers', label: 'Email Subscribers'},
]

const ROLE_LABELS: Record<HMSiteMember['role'], string> = {owner: 'Owner', writer: 'Can write', member: 'Member'}

/** The Access section of Space Settings: who can see the space, who has access, and sharing it with more people. */
export function AccessSettings({siteId, activeTab}: {siteId: UnpackedHypermediaId; activeTab?: SiteSettingsTab}) {
  const navigate = useNavigate('replace')
  const resource = useResource(siteId)
  const document = resource.data?.type === 'document' ? resource.data.document : undefined
  const {isSiteOwner, isLoading: isOwnerLoading} = useIsSiteOwner(siteId.uid)
  const canShare = !!useSelectedAccountCapability(siteId, 'owner')
  const space = useAccount(siteId.uid)
  const {accounts, grantedMembers, members, isInitialLoading, isError} = useSiteMembers(siteId)
  // Who counts as having access depends on whether the space is private.
  const isLoadingPeople = isInitialLoading || space.isLoading
  const shareDialog = useShareAccessDialog()
  const signAs = useSelectedAccountId()
  const metadataSiteUrl = document?.metadata?.siteUrl

  // Only query when the siteUrl exists
  const subscribers = useQuery({
    queryKey: [queryKeys.SITE_EMAIL_SUBSCRIBERS, metadataSiteUrl ?? null, siteId.uid, signAs],
    queryFn: () =>
      client.sites.getEmailSubscribers.query({siteUrl: metadataSiteUrl, accountUid: siteId.uid, signAs: signAs!}),
    enabled: !!signAs && isSiteOwner && !!metadataSiteUrl,
    retry: false,
  })

  if (resource.isInitialLoading || isOwnerLoading) return <ListSpinner />
  if (!isSiteOwner) {
    return (
      <>
        <AccessTitle />
        <SizableText color="muted">Only the space owner can manage access.</SizableText>
      </>
    )
  }
  if (resource.data?.type === 'not-found') {
    return (
      <>
        <AccessTitle />
        <SizableText color="muted">Publish your space's home first, then share access to it.</SizableText>
      </>
    )
  }

  const isPrivate = !!space.data?.isPrivate
  const writers: HMSiteMember[] = [{account: hmId(siteId.uid), role: 'owner'}, ...grantedMembers]
  // Joining a private space doesn't let anyone in, so its members only count once they are given access.
  const people = isPrivate ? writers : [...writers, ...members]
  const filter: AccessFilter = FILTERS.find(({key}) => key === activeTab)?.key ?? 'access'
  const counts: Record<AccessFilter, number | undefined> = {
    access: isLoadingPeople || isError ? undefined : people.length,
    writers: isLoadingPeople || isError ? undefined : writers.length,
    members: isLoadingPeople || isError ? undefined : members.length,
    'email-subscribers': subscribers.data?.subscribers?.length,
  }
  const shown = filter === 'writers' ? writers : filter === 'members' ? members : people

  return (
    <>
      <AccessTitle />
      {space.data ? <SpacePrivacy isPrivate={isPrivate} /> : null}

      <div className="flex flex-col gap-3">
        <SizableText weight="bold">People with access</SizableText>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div role="group" aria-label="Filter people" className="flex flex-wrap gap-2">
            {FILTERS.map(({key, label}) => (
              <Button
                key={key}
                size="sm"
                variant={filter === key ? 'default' : 'outline'}
                aria-pressed={filter === key}
                className="rounded-full"
                onClick={() => navigate({key: 'site-settings', id: siteId, tab: key})}
              >
                {label}
                {counts[key] !== undefined ? <span className="tabular-nums opacity-70">{counts[key]}</span> : null}
              </Button>
            ))}
          </div>
          {canShare ? (
            <Button variant="default" onClick={() => shareDialog.open({siteId})}>
              Share access
            </Button>
          ) : null}
        </div>

        {filter === 'email-subscribers' ? (
          metadataSiteUrl ? (
            <SiteEmailSubscribersList
              subscribers={subscribers.data?.subscribers}
              isLoading={subscribers.isLoading}
              errorMessage={subscribers.error instanceof Error ? subscribers.error.message : null}
            />
          ) : (
            <SizableText color="muted" className="py-4">
              This space doesn't have a notification service configured, so it can't collect email subscribers yet.
            </SizableText>
          )
        ) : isLoadingPeople ? (
          <ListSpinner />
        ) : isError ? (
          <SizableText color="destructive" className="py-4">
            Couldn't load the people with access.
          </SizableText>
        ) : (
          <>
            {isPrivate && filter === 'members' && members.length ? (
              <SizableText size="sm" color="muted">
                Members joined this space, but can't see it until you give them access.
              </SizableText>
            ) : null}
            {shown.length ? (
              <ul className="flex flex-col">
                {shown.map((member) => (
                  <PersonRow
                    key={member.account.uid}
                    member={member}
                    account={accounts[member.account.uid]}
                    isYou={member.account.uid === signAs}
                    onGiveAccess={
                      canShare && member.role === 'member'
                        ? (name) =>
                            shareDialog.open({
                              siteId,
                              selectedAccounts: [
                                {
                                  id: member.account,
                                  label: name,
                                  icon: accounts[member.account.uid]?.metadata?.icon,
                                },
                              ],
                            })
                        : undefined
                    }
                  />
                ))}
              </ul>
            ) : (
              <SizableText color="muted" className="py-4">
                No members yet.
              </SizableText>
            )}
          </>
        )}
      </div>
      {shareDialog.content}
    </>
  )
}

function AccessTitle() {
  return (
    <SizableText size="2xl" weight="bold">
      Access
    </SizableText>
  )
}

function SpacePrivacy({isPrivate}: {isPrivate: boolean}) {
  const Icon = isPrivate ? Lock : Globe
  return (
    <div className="flex flex-col gap-1">
      <SizableText size="lg" weight="bold" className="flex items-center gap-2">
        <Icon aria-hidden className="size-4 shrink-0" />
        Your space is {isPrivate ? 'Private' : 'Public'}
      </SizableText>
      <SizableText size="sm" color="muted">
        {isPrivate
          ? 'Only people you give access to can see this space and its content.'
          : 'Everyone can see this space. People you give access to can edit it.'}
      </SizableText>
    </div>
  )
}

function PersonRow({
  member,
  account,
  isYou,
  onGiveAccess,
}: {
  member: HMSiteMember
  account?: HMMetadataPayload
  isYou: boolean
  onGiveAccess?: (name: string) => void
}): ReactNode {
  const metadata = account?.metadata
  const name = metadata?.name || `${member.account.uid.slice(0, 10)}…`
  return (
    <li className="border-border flex items-center gap-3 border-b py-3">
      <AccountAvatar id={member.account} name={metadata?.name} icon={metadata?.icon} size={32} />
      <SizableText size="sm" className={cn('flex-1 truncate', metadata?.name ? '' : 'text-muted-foreground')}>
        {name}
        {isYou ? ' (you)' : ''}
      </SizableText>
      {onGiveAccess ? (
        <Button size="xs" variant="outline" aria-label={`Give ${name} access`} onClick={() => onGiveAccess(name)}>
          Give access
        </Button>
      ) : null}
      <SizableText size="sm" color="muted" className="shrink-0">
        {ROLE_LABELS[member.role]}
      </SizableText>
    </li>
  )
}

function ListSpinner() {
  return (
    <div className="flex justify-center py-10">
      <Spinner />
    </div>
  )
}
