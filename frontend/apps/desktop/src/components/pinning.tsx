import {usePin} from '@/models/pins'
import {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {pinUrlForResource, pinUrlFromRoute} from '@shm/shared/utils/entity-id-url'
import {useNavRoute} from '@shm/shared/utils/navigation'
import {Button} from '@shm/ui/button'
import {Tooltip} from '@shm/ui/tooltip'
import {cn} from '@shm/ui/utils'
import {Pin} from 'lucide-react'

export function PinButton({
  id,
  hideUntilItemHover,
  active,
  className,
  version,
}: {
  id: UnpackedHypermediaId
  hideUntilItemHover?: boolean
  active?: boolean
  className?: string
  /** Exact currently loaded target version, used when a latest route does not carry one in its URL. */
  version?: string | null
}) {
  const route = useNavRoute()
  const isInspectorRoute = route.key === 'inspect' || route.key === 'inspect-ipfs'
  const routeWithVersion =
    version && 'id' in route && route.id && typeof route.id === 'object' && 'uid' in route.id
      ? ({...route, id: {...route.id, version, latest: true}} as typeof route)
      : route
  const routePinUrl = isInspectorRoute ? null : pinUrlFromRoute(routeWithVersion)
  // Use the route-derived URL (including its view) only when this button belongs to the resource on screen.
  // In list contexts the route is the parent page, so fall back to the target's base document ID.
  const isCurrentDoc = 'id' in route && (route as any).id?.id === id.id
  const pinUrl = isInspectorRoute ? null : isCurrentDoc && routePinUrl ? routePinUrl : pinUrlForResource(id, version)
  const pin = usePin(pinUrl)
  if (!pinUrl) return null

  return (
    <Tooltip content={pin.isPinned ? 'Unpin' : 'Pin'}>
      <Button
        size="icon"
        variant={active ? 'default' : 'ghost'}
        aria-label={pin.isPinned ? 'Unpin' : 'Pin'}
        className={cn(
          'no-window-drag',
          hideUntilItemHover && 'opacity-0 group-hover:opacity-100',
          'bg-transparent shadow-none',
          className,
        )}
        onClick={(e) => {
          e.stopPropagation()
          if (pin.isPinned) pin.unpin()
          else pin.pin()
        }}
      >
        <Pin
          className={cn(
            'stroke-foreground text-foreground size-3.5 dark:stroke-white dark:text-white',
            pin.isPinned && 'fill-current',
          )}
        />
      </Button>
    </Tooltip>
  )
}
