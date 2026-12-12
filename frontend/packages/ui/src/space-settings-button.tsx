import {Settings} from 'lucide-react'
import {useCallback, useEffect, useState} from 'react'
import {Button} from './button'
import {Popover, PopoverAnchor, PopoverArrow, PopoverContent} from './components/popover'
import {clearSpaceSettingsTip, isSpaceSettingsTipQueued} from './space-settings-tip'
import {Tooltip} from './tooltip'
import {cn} from './utils'

// Shown once, on a space its owner has just created.
function useSpaceSettingsTip(spaceUid: string) {
  // Starts hidden so server and first client render agree. Storage is read after mount.
  const [show, setShow] = useState(false)
  useEffect(() => {
    setShow(isSpaceSettingsTipQueued(spaceUid))
  }, [spaceUid])
  const dismiss = useCallback(() => {
    setShow(false)
    clearSpaceSettingsTip(spaceUid)
  }, [spaceUid])
  return [show, dismiss] as const
}

/** The top bar gear that opens Space settings, for the space's owner. */
export function SpaceSettingsButton({
  spaceUid,
  onOpen,
  isActive,
  className,
}: {
  spaceUid: string
  onOpen: () => void
  isActive?: boolean
  className?: string
}) {
  const [showTip, dismissTip] = useSpaceSettingsTip(spaceUid)
  return (
    <Popover open={showTip}>
      <PopoverAnchor asChild>
        <span className="inline-flex">
          <Tooltip content="Space settings" asChild>
            <Button
              variant="ghost"
              size="icon"
              className={cn('relative size-8 rounded-full p-0', isActive && 'dark:bg-muted bg-black/5', className)}
              aria-label="Space settings"
              aria-pressed={isActive}
              onClick={() => {
                dismissTip()
                onOpen()
              }}
            >
              <Settings className="size-4" />
            </Button>
          </Tooltip>
        </span>
      </PopoverAnchor>
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={8}
        aria-label="Space settings tip"
        className="bg-foreground text-background flex w-64 flex-col gap-3 overflow-visible border-transparent"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={dismissTip}
      >
        <p className="flex items-center gap-2 text-sm font-semibold">
          <Settings className="size-4 shrink-0" aria-hidden />
          Your space settings live here
        </p>
        <Button
          size="sm"
          variant="outline"
          className="border-background/30 hover:bg-background/10 hover:text-background self-end bg-transparent"
          onClick={dismissTip}
        >
          Got it
        </Button>
        <PopoverArrow width={14} height={7} className="fill-foreground" />
      </PopoverContent>
    </Popover>
  )
}
