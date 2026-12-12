import {useLocalKeyPair} from '@/auth'
import {useUpdateHomeDocument} from '@/models/site'
import {hmId} from '@shm/shared'
import {useNavigate, useNavRoute} from '@shm/shared/utils/navigation'
import {isPendingSpaceUid} from '@shm/shared/utils/pending-space'
import {DropdownMenuItem} from '@shm/ui/components/dropdown-menu'
import {SpaceSettingsButton} from '@shm/ui/space-settings-button'
import {useSpaceHome} from '@shm/ui/space-settings'
import {HeaderAddLink} from '@shm/ui/space-settings-navigation'
import {PanelsTopLeft} from 'lucide-react'

/** Space Settings is offered only for the space owned by the active delegated identity. */
export function useCanOpenSpaceSettings(siteUid: string) {
  const identity = useLocalKeyPair()
  return identity?.delegatedAccountUid === siteUid && !isPendingSpaceUid(siteUid)
}

/** The Space Settings entry of both account menus. */
export function WebSpaceSettingsMenuItem({
  siteUid,
  mobile,
  onSelect,
}: {
  siteUid: string
  mobile?: boolean
  onSelect: () => void
}) {
  if (!useCanOpenSpaceSettings(siteUid)) return null
  return mobile ? (
    <button className="hover:bg-accent flex min-h-11 w-full items-center gap-3 px-4 py-2 text-left" onClick={onSelect}>
      <PanelsTopLeft className="size-4" />
      <span className="text-sm">Space settings</span>
    </button>
  ) : (
    <DropdownMenuItem onSelect={onSelect}>
      <PanelsTopLeft className="size-4" />
      Space settings
    </DropdownMenuItem>
  )
}

/** The top bar gear that opens Space Settings, offered to the same owners as the menu entry. */
export function WebSpaceSettingsButton({siteUid}: {siteUid: string}) {
  const canOpen = useCanOpenSpaceSettings(siteUid)
  const route = useNavRoute()
  const navigate = useNavigate()
  if (!canOpen) return null
  return (
    <SpaceSettingsButton
      spaceUid={siteUid}
      isActive={route.key === 'site-settings'}
      onOpen={() => navigate({key: 'site-settings', id: hmId(siteUid)})}
    />
  )
}

/** The top bar's link controls (Add link, or the pencil for Top bar links), offered to the same owners as Space Settings. */
export function WebHeaderAddLink({siteUid}: {siteUid: string}) {
  const canManage = useCanOpenSpaceSettings(siteUid)
  const home = useSpaceHome(siteUid)
  const updateHome = useUpdateHomeDocument(siteUid)
  if (!canManage || !home) return null
  return <HeaderAddLink siteId={hmId(siteUid)} document={home} updateHome={updateHome} />
}
