import {useWindowUtils} from '@/app-context'
import {Button} from '@shm/ui/button'
import {X} from 'lucide-react'
import type {WindowUtils} from '@/models/window-utils'

function CloseButtonImpl({windowUtils}: {windowUtils: WindowUtils}) {
  return (
    <ButtonWrapper aria-label="close" tabIndex={-1} onClick={windowUtils.close}>
      <X className="size-3" />
    </ButtonWrapper>
  )
}

function MaximizeOrRestoreButtonImpl({windowUtils}: {windowUtils: WindowUtils}) {
  const {isMaximized, maximize, unmaximize} = windowUtils

  if (isMaximized === undefined) return null

  let name: string
  let path: string
  let cb
  if (isMaximized) {
    name = 'restore'
    path = 'm 2,1e-5 0,2 -2,0 0,8 8,0 0,-2 2,0 0,-8 z m 1,1 6,0 0,6 -1,0 0,-5 -5,0 z m -2,2 6,0 0,6 -6,0 z'
    cb = unmaximize
  } else {
    name = 'maximize'
    path = 'M 0,0 0,10 10,10 10,0 Z M 1,1 9,1 9,9 1,9 Z'
    cb = maximize
  }

  {
  }
  const title = name[0].toUpperCase() + name.substring(1)

  return (
    <ButtonWrapper aria-label={name} title={title} tabIndex={-1} onClick={cb}>
      <svg aria-hidden="true" version="1.1" viewBox="0 0 10 10" className="size-2">
        <path fill="currentColor" d={path} />
      </svg>
    </ButtonWrapper>
  )
}

function MinimizeButtonImpl({windowUtils}: {windowUtils: WindowUtils}) {
  return (
    <ButtonWrapper aria-label="minize" tabIndex={-1} onClick={windowUtils.minimize}>
      <svg aria-hidden="true" viewBox="0 0 10 10" width={10} height={10} className="size-3">
        <path fill="currentColor" d="M 0,5 10,5 10,6 0,6 Z" />
      </svg>
    </ButtonWrapper>
  )
}

function ButtonWrapper(props: any) {
  return <Button size="iconSm" variant="ghost" {...props} />
}

export function CloseButton() {
  return <CloseButtonImpl windowUtils={useWindowUtils()} />
}

export function MaximizeOrRestoreButton() {
  return <MaximizeOrRestoreButtonImpl windowUtils={useWindowUtils()} />
}

export function MinimizeButton() {
  return <MinimizeButtonImpl windowUtils={useWindowUtils()} />
}

/**
 * Presentational Windows/Linux window controls (minimize / maximize-or-restore / close). Takes the
 * window utils as a prop so it can be rendered outside an AppContextProvider (e.g. the startup
 * shell, which mounts before the daemon is ready).
 */
export function WindowControls({windowUtils}: {windowUtils: WindowUtils}) {
  return (
    <div className="no-window-drag flex gap-1 pr-3">
      <MinimizeButtonImpl windowUtils={windowUtils} />
      <MaximizeOrRestoreButtonImpl windowUtils={windowUtils} />
      <CloseButtonImpl windowUtils={windowUtils} />
    </div>
  )
}

export function WindowsLinuxWindowControls() {
  return <WindowControls windowUtils={useWindowUtils()} />
}
