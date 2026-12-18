import {HostedSiteSettings} from '@/components/hosted-site-settings'
import {usePublishSite} from '@/components/publish-site'
import {useSelectedAccountCapability} from '@/models/access-control'
import {useHostSession} from '@/models/host'
import {useOpenUrl} from '@/open-url'
import type {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {hostnameStripProtocol} from '@shm/shared'
import {useAccount, useResource} from '@shm/shared/models/entity'
import {Button} from '@shm/ui/button'
import {UploadCloud} from '@shm/ui/icons'
import {Spinner} from '@shm/ui/spinner'
import {SizableText} from '@shm/ui/text'
import {ExternalLink} from 'lucide-react'
import type {ReactNode} from 'react'

/** Site settings tab for publishing the space to a web domain. */
export function WebDomainSettings({siteId}: {siteId: UnpackedHypermediaId}) {
  const resource = useResource(siteId, {subscribed: true})
  const document = resource.data?.type === 'document' ? resource.data.document : undefined
  const account = useAccount(siteId.uid, {subscribe: true})
  const capability = useSelectedAccountCapability(siteId)
  const host = useHostSession({includeSites: true})
  const pendingDomain = host.pendingDomains?.find((pending) => pending.siteUid === siteId.uid)
  const publishSite = usePublishSite()
  const openUrl = useOpenUrl()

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
    <SizableText size="2xl" weight="bold">
      Web Domain
    </SizableText>
  )
  if (capability?.role !== 'owner') {
    return (
      <>
        {heading}
        <SizableText color="muted">Only the space owner can change its web domain.</SizableText>
      </>
    )
  }

  const siteUrl = account.data?.metadata?.siteUrl
  // The dialogs render at one stable position: publishing sets siteUrl, and remounting the open
  // publish dialog in the other branch would reset it to its first step instead of the success view.
  return (
    <>
      {siteUrl ? (
        <PublishedWebDomain
          siteId={siteId}
          siteUrl={siteUrl}
          heading={heading}
          host={host}
          pendingDomain={pendingDomain}
          onOpenUrl={openUrl}
          onPublishCustomDomain={() => publishSite.open({id: siteId, step: 'seed-host-custom-domain'})}
          onChange={() => publishSite.open({id: siteId})}
        />
      ) : (
        <>
          {heading}
          <SizableText color="muted">
            {account.data?.isPrivate
              ? 'You only need a server to share this space with other members. Choose one you trust. It can read your documents, but your space stays private.'
              : 'This space is not published to a web domain yet. Publish it to make it available to anyone with a browser.'}
          </SizableText>
          <Button variant="default" className="self-start" onClick={() => publishSite.open({id: siteId})}>
            Publish to Web Domain
            <UploadCloud className="size-4" />
          </Button>
        </>
      )}
      {publishSite.content}
    </>
  )
}

function PublishedWebDomain({
  siteId,
  siteUrl,
  heading,
  host,
  pendingDomain,
  onOpenUrl,
  onPublishCustomDomain,
  onChange,
}: {
  siteId: UnpackedHypermediaId
  siteUrl: string
  heading: ReactNode
  host: ReturnType<typeof useHostSession>
  pendingDomain: {hostname: string} | undefined
  onOpenUrl: (url: string) => void
  onPublishCustomDomain: () => void
  onChange: () => void
}) {
  // A custom domain can replace the free subdomain of the hosting service.
  const canPublishCustomDomain =
    host.loggedIn &&
    host.sites.data?.some((site) => site.activeConfig?.registeredAccountUid === siteId.uid && site.url === siteUrl) &&
    !pendingDomain
  return (
    <>
      {heading}
      <div className="flex flex-col gap-2">
        <SizableText weight="medium">Published at</SizableText>
        <Button variant="outline" className="self-start" onClick={() => onOpenUrl(siteUrl)}>
          {hostnameStripProtocol(siteUrl)}
          <ExternalLink className="size-4" />
        </Button>
        {pendingDomain ? (
          <SizableText size="xs" color="muted">
            Setting up {pendingDomain.hostname}…
          </SizableText>
        ) : null}
      </div>
      <HostedSiteSettings siteId={siteId} siteUrl={siteUrl} />
      {canPublishCustomDomain ? (
        <div className="flex flex-col gap-2">
          <SizableText weight="medium">Custom domain</SizableText>
          <SizableText size="sm" color="muted">
            Publish this space to a domain that you own.
          </SizableText>
          <Button variant="default" className="self-start" onClick={onPublishCustomDomain}>
            Publish Custom Domain
            <UploadCloud className="size-4" />
          </Button>
        </div>
      ) : null}
      <Button variant="outline" className="self-start" onClick={onChange}>
        Change Web Address
      </Button>
    </>
  )
}
