import {HMMetadata, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {useRouteLink} from '@shm/shared'
import type {ReactNode} from 'react'
import {UIAvatar} from './avatar'
import {useImageUrl} from './get-file-url'
import {useHighlighter} from './highlight-context'
import {HMIcon} from './hm-icon'
import {SpacePrivateBadge} from './space-private-badge'
import {cn} from './utils'

export function SiteLogo({id, metadata}: {id: UnpackedHypermediaId; metadata?: HMMetadata | null}) {
  const imageUrl = useImageUrl()
  const highlighter = useHighlighter()
  const privateBadge = <SpacePrivateBadge uid={id.uid} />
  const homeLinkProps = useRouteLink({
    key: 'document',
    id: {
      ...id,
      latest: true,
      version: null,
    },
  })
  if (metadata?.seedExperimentalLogo) {
    return (
      <div
        className={cn('flex flex-1 items-center justify-center gap-2')}
        style={{height: '60px'}}
        {...highlighter(id)}
      >
        <a {...homeLinkProps} data-resourceid={id.id} className="flex h-full items-center justify-center">
          <img
            alt={metadata?.name || 'Space logo'}
            src={imageUrl(metadata.seedExperimentalLogo, 'M')}
            height={60}
            style={{objectFit: 'contain', height: '100%'}}
          />
        </a>
        {privateBadge}
      </div>
    )
  }
  return (
    <a
      {...homeLinkProps}
      data-resourceid={id.id}
      className={cn('flex min-w-0 items-center justify-center gap-2')}
      {...highlighter(id)}
    >
      <HMIcon size={24} id={id} name={metadata?.name} icon={metadata?.icon} />
      <p
        className={cn(
          'text-foreground min-w-0 truncate overflow-hidden text-center font-bold select-none md:text-left',
        )}
      >
        {metadata?.name}
      </p>
      {privateBadge}
    </a>
  )
}

/**
 * Space logo in the preview box. The logo or the favicon, else the identicon of iconId,
 * else the name's initial when there is no account yet.
 */
export function SpaceLogoPreview({
  name,
  logoUrl,
  faviconUrl,
  iconId,
  children,
}: {
  name: string
  logoUrl?: string
  faviconUrl?: string
  iconId?: string
  children?: ReactNode
}) {
  return (
    <div className="bg-background flex min-h-14 items-center gap-4 rounded-md border px-3 py-2">
      {logoUrl ? (
        <img src={logoUrl} alt="Space logo preview" className="h-10 max-w-48 object-contain" />
      ) : (
        <div className="flex min-w-0 items-center gap-2">
          {faviconUrl ? (
            <UIAvatar size={28} url={faviconUrl} label={name} className="flex-none rounded-full bg-white" />
          ) : iconId ? (
            <UIAvatar size={28} id={iconId} label={name} className="flex-none rounded-full bg-white" />
          ) : (
            <span
              aria-hidden
              className="ring-border flex size-7 flex-none items-center justify-center rounded-full bg-white text-sm font-semibold text-black ring"
            >
              {name.trim()[0]?.toUpperCase() || '?'}
            </span>
          )}
          <span className="text-foreground min-w-0 truncate font-bold select-none">{name}</span>
        </div>
      )}
      {children}
    </div>
  )
}
