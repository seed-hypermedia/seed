import {HostedSiteSettings} from '@/components/hosted-site-settings'
import {usePublishSite} from '@/components/publish-site'
import {useSelectedAccountCapability} from '@/models/access-control'
import {useHostSession} from '@/models/host'
import {useOpenUrl} from '@/open-url'
import type {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {useAccount, useResource} from '@shm/shared/models/entity'
import {Button} from '@shm/ui/button'
import {PublishDomainStatus, PublishError} from '@shm/ui/publish-site'
import {Spinner} from '@shm/ui/spinner'
import {SizableText} from '@shm/ui/text'
import {
  ConnectOwnDomain,
  ChangeWebAddressButton,
  HostingAccount,
  WebAddress,
  WebAddressChoice,
  isActiveDomain,
  isFreeWebAddress,
} from '@shm/ui/web-address-settings'

/** Site settings tab for giving the space a web address, and changing it. */
export function WebDomainSettings({siteId}: {siteId: UnpackedHypermediaId}) {
  const resource = useResource(siteId, {subscribed: true})
  const document = resource.data?.type === 'document' ? resource.data.document : undefined
  const account = useAccount(siteId.uid, {subscribe: true})
  const capability = useSelectedAccountCapability(siteId)
  const host = useHostSession()
  const publishSite = usePublishSite()

  if (resource.isInitialLoading || account.isInitialLoading) {
    return (
      <div className="flex justify-center py-10">
        <Spinner />
      </div>
    )
  }
  if (!document && !account.data?.isPrivate) {
    return <SizableText color="muted">This account doesn't have a space yet.</SizableText>
  }

  const heading = (
    <div className="flex flex-col gap-1">
      <SizableText size="2xl" weight="bold">
        URL address
      </SizableText>
      <SizableText size="sm" color="muted">
        Configure the URL address for your space
      </SizableText>
    </div>
  )
  if (capability?.role !== 'owner') {
    return (
      <>
        {heading}
        <SizableText color="muted">Only the space owner can change its URL address.</SizableText>
      </>
    )
  }

  const siteUrl = account.data?.metadata?.siteUrl
  const hostDomain = host.hostInfo.data?.hostDomain || 'hyper.media'
  // The dialogs render at one stable position: publishing sets siteUrl, and remounting the open
  // publish dialog in the other branch would reset it to its first step instead of the success view.
  return (
    <>
      {heading}
      {siteUrl ? (
        <PublishedWebAddress
          siteId={siteId}
          siteUrl={siteUrl}
          hostDomain={hostDomain}
          onConnectDomain={() => publishSite.open({id: siteId, step: 'seed-host-custom-domain'})}
          onChange={() => publishSite.open({id: siteId})}
        />
      ) : (
        <>
          {account.data?.isPrivate ? (
            <SizableText color="muted">
              You only need a server to share this space with other members. Choose one you trust. It can read your
              documents, but your space stays private.
            </SizableText>
          ) : null}
          <WebAddressChoice
            hostDomain={hostDomain}
            onFreeAddress={() => publishSite.open({id: siteId, step: 'seed-host-subdomain'})}
            onOwnDomain={() => publishSite.open({id: siteId, step: 'custom-domain'})}
          />
          <PendingWebDomain siteId={siteId} />
        </>
      )}
      {host.loggedIn ? (
        <HostingAccount
          email={host.email}
          onLogout={host.logout}
          // Logging out forgets domains that wait for DNS, and nothing would publish the space to them later.
          logoutBlockedReason={
            host.pendingDomains?.length
              ? `To log out, first finish or cancel the setup of ${host.pendingDomains
                  .map((domain) => domain.hostname)
                  .join(', ')}.`
              : undefined
          }
        />
      ) : null}
      {publishSite.content}
    </>
  )
}

function PublishedWebAddress({
  siteId,
  siteUrl,
  hostDomain,
  onConnectDomain,
  onChange,
}: {
  siteId: UnpackedHypermediaId
  siteUrl: string
  hostDomain: string
  onConnectDomain: () => void
  onChange: () => void
}) {
  const host = useHostSession({includeSites: true})
  const openUrl = useOpenUrl()
  const isFree = isFreeWebAddress(siteUrl, hostDomain)
  const sites = host.loggedIn
    ? host.sites.data?.filter((site) => site.activeConfig?.registeredAccountUid === siteId.uid)
    : undefined
  const isConnected = !!sites?.some((site) => isActiveDomain(siteUrl, site.domainDetails))
  const pendingDomain = host.pendingDomains?.find((pending) => pending.siteUid === siteId.uid)
  // A custom domain can replace the free subdomain of the hosting service. Signed out, a free address is
  // enough to offer it: the dialog asks for the hosting account first.
  const canConnectDomain = host.loggedIn
    ? !!sites?.some((site) => site.url === siteUrl)
    : host.isSessionLoaded && isFree
  return (
    <>
      <WebAddress
        label={isFree ? 'Hypermedia domain' : 'Custom domain'}
        url={siteUrl}
        status={isConnected ? 'connected' : undefined}
        onOpen={openUrl}
        action={<ChangeWebAddressButton onClick={onChange} />}
      />
      {pendingDomain ? (
        <PendingWebDomain siteId={siteId} siteUrl={siteUrl} />
      ) : canConnectDomain ? (
        <ConnectOwnDomain onConnect={onConnectDomain} />
      ) : null}
      <HostedSiteSettings siteId={siteId} siteUrl={siteUrl} />
    </>
  )
}

/** A custom domain whose setup is not finished. A space without an address in its Profile can still have one. */
function PendingWebDomain({siteId, siteUrl}: {siteId: UnpackedHypermediaId; siteUrl?: string}) {
  const host = useHostSession()
  const pending = host.pendingDomains?.find((domain) => domain.siteUid === siteId.uid)
  if (!pending) return null
  const error = host.cancelPendingDomain.error instanceof Error ? host.cancelPendingDomain.error.message : null
  const cancel = host.loggedIn ? () => host.cancelPendingDomain.mutate(pending.id) : undefined
  return (
    <>
      <WebAddress
        label="Custom domain"
        url={`https://${pending.hostname}`}
        status="not-connected"
        action={
          !siteUrl && cancel ? (
            <Button variant="outline" loading={host.cancelPendingDomain.isLoading} onClick={cancel}>
              Cancel Domain Setup
            </Button>
          ) : null
        }
      />
      {siteUrl ? (
        <div className="border-border rounded-lg border p-5">
          <PublishDomainStatus
            hostname={pending.hostname}
            siteUrl={siteUrl}
            status={pending.status || 'checking'}
            error={error}
            onCancel={cancel}
            canceling={host.cancelPendingDomain.isLoading}
          />
        </div>
      ) : (
        <PublishError error={error} />
      )}
    </>
  )
}
