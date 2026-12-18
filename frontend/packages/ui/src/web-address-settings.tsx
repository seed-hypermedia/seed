import {ExternalLink, Globe, Server} from 'lucide-react'
import type {ReactNode} from 'react'
import {Button} from './button'
import {Badge} from './components/badge'
import {SeedHost} from './icons'
import {SizableText} from './text'
import {cn} from './utils'

/** Says whether a space is published on a free address of the hosting service. */
export function isFreeWebAddress(siteUrl: string, hostDomain: string) {
  return URL.canParse(siteUrl) && new URL(siteUrl).hostname.endsWith(`.${hostDomain}`)
}

/** Says whether the hosting service reports the domain of this address as working. */
export function isActiveDomain(siteUrl: string, domains: Array<{hostname: string; status?: string}> = []) {
  return (
    URL.canParse(siteUrl) &&
    domains.some((domain) => domain.hostname === new URL(siteUrl).hostname && domain.status === 'Active')
  )
}

/** The two ways to give an unpublished space a web address. */
export function WebAddressChoice({
  hostDomain,
  onFreeAddress,
  onOwnDomain,
}: {
  hostDomain: string
  onFreeAddress: () => void
  onOwnDomain: () => void
}) {
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,20rem),1fr))] gap-4">
      <WebAddressCard
        icon={<SeedHost size={20} color="currentColor" />}
        iconClassName="bg-brand-2 text-brand-7 dark:bg-brand-11 dark:text-brand-6"
        title="Free Hypermedia URL"
        description={`Get a clean address like yourname.${hostDomain}, free and instant.`}
        action={
          <Button variant="default" onClick={onFreeAddress}>
            Get {hostDomain} URL
          </Button>
        }
      />
      <WebAddressCard
        icon={<Server className="size-5" />}
        iconClassName="bg-foreground/10 text-foreground"
        title="Use your own domain"
        description="Connect a domain you already own, like yourbrand.com."
        action={
          <Button
            variant="outline"
            className="border-primary text-primary hover:text-primary dark:border-brand-6 dark:text-brand-6 dark:hover:text-brand-6"
            onClick={onOwnDomain}
          >
            Connect domain
          </Button>
        }
      />
    </div>
  )
}

function WebAddressCard({
  icon,
  iconClassName,
  title,
  description,
  action,
}: {
  icon: ReactNode
  iconClassName: string
  title: string
  description: string
  action: ReactNode
}) {
  return (
    <div className="border-border flex flex-col gap-3 rounded-lg border p-5">
      <div className="flex items-center justify-between gap-3">
        <span
          aria-hidden="true"
          className={cn('flex size-10 shrink-0 items-center justify-center rounded-full', iconClassName)}
        >
          {icon}
        </span>
        {action}
      </div>
      <div className="flex flex-col gap-1">
        <SizableText weight="semibold">{title}</SizableText>
        <SizableText size="sm" color="muted">
          {description}
        </SizableText>
      </div>
    </div>
  )
}

/** One web address of a space: the one it is published at, or a custom domain that is still being set up. */
export function WebAddress({
  label,
  url,
  status,
  onOpen,
  action,
}: {
  label: string
  url: string
  status?: 'connected' | 'not-connected'
  onOpen?: (url: string) => void
  action?: ReactNode
}) {
  const hostname = URL.canParse(url) ? new URL(url).host : url
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <SizableText weight="medium">{label}</SizableText>
          {status === 'connected' ? (
            <Badge className="bg-primary/10 text-primary dark:text-brand-6 px-2 py-0.5">Connected</Badge>
          ) : status === 'not-connected' ? (
            <Badge className="bg-destructive/10 text-destructive px-2 py-0.5">Not connected</Badge>
          ) : null}
        </div>
        {status === 'not-connected' ? (
          <span className="text-xl font-semibold break-all">{hostname}</span>
        ) : (
          <a
            className="text-primary dark:text-brand-6 text-xl font-semibold break-all hover:underline"
            href={url}
            target="_blank"
            rel="noreferrer"
            onClick={(event) => {
              if (!onOpen) return
              event.preventDefault()
              onOpen(url)
            }}
          >
            {hostname}
            <ExternalLink className="ml-2 inline size-4" aria-hidden="true" />
          </a>
        )}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  )
}

/** Red outlined action that takes a space off its web address. */
export function DisconnectWebAddressButton({onClick}: {onClick: () => void}) {
  return (
    <Button
      variant="outline"
      className="border-destructive text-destructive hover:text-destructive dark:border-destructive"
      onClick={onClick}
    >
      Disconnect
    </Button>
  )
}

/** The hosting account that manages the address. */
export function HostingAccount({
  email,
  onLogout,
  logoutBlockedReason,
}: {
  email?: string | null
  onLogout: () => void
  logoutBlockedReason?: string
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span>Seed Hosting: {email}</span>
        <Button variant="ghost" onClick={onLogout} disabled={!!logoutBlockedReason}>
          Log out of Hosting
        </Button>
      </div>
      {logoutBlockedReason ? (
        <SizableText size="sm" color="muted">
          {logoutBlockedReason}
        </SizableText>
      ) : null}
    </div>
  )
}

/** Offers a published space a domain of its own, or another one when it already has one. */
export function ConnectOwnDomain({hasOwnDomain = false, onConnect}: {hasOwnDomain?: boolean; onConnect: () => void}) {
  return (
    <div className="border-border flex flex-col items-start gap-3 border-t pt-6">
      <div className="flex flex-col gap-1">
        <SizableText weight="medium">
          {hasOwnDomain ? 'Want to use a different domain?' : 'Want to use your own domain?'}
        </SizableText>
        <SizableText size="sm" color="muted">
          Use a domain you already own, like yourbrand.com.
        </SizableText>
      </div>
      <Button variant="default" onClick={onConnect}>
        <Globe className="size-4" />
        {hasOwnDomain ? 'Connect another domain' : 'Connect your own domain'}
      </Button>
    </div>
  )
}
