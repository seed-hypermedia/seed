import {WindowControls} from '@/components/window-controls'
import {WindowUtils} from '@/models/window-utils'
import {Spinner} from '@shm/ui/spinner'
import {FooterWrapper} from '@shm/ui/footer'
import {windowContainerStyles} from '@shm/ui/container'
import type {AppInfoType} from '../preload'
import type {GoDaemonState} from '../daemon'

/**
 * The lightweight shell shown before the daemon is ready. Matches the inline HTML skeleton in
 * index.html (which React replaces on mount): a draggable 40px top bar with window controls on
 * non-darwin platforms, an empty body, and a footer with a spinner and "Starting Seed…" (or the
 * migration progress when the daemon is migrating).
 */
export function StartupShell({
  daemonState,
  appInfo,
  windowUtils,
}: {
  daemonState: GoDaemonState | undefined
  appInfo: AppInfoType
  windowUtils: WindowUtils
}) {
  const isMac = appInfo.platform() === 'darwin'
  const migrating = daemonState?.t === 'migrating'
  const footerText = migrating ? `Migrating data… ${daemonState!.completed}/${daemonState!.total}` : 'Starting Seed…'

  return (
    <div className={windowContainerStyles}>
      <div className="flex h-10 items-center justify-end" style={{flex: '0 0 auto'}}>
        {!isMac && <WindowControls windowUtils={windowUtils} />}
      </div>
      <div className="flex-1" />
      <FooterWrapper>
        <div className="flex w-full items-center justify-center gap-2">
          <Spinner size="small" />
          <span className="text-muted-foreground text-xs">{footerText}</span>
        </div>
      </FooterWrapper>
    </div>
  )
}
