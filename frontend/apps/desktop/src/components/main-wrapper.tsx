import {ScrollArea} from '@shm/ui/components/scroll-area'
import {HTMLAttributes} from 'react'

export function MainWrapper({
  children,
  scrollable = false,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement> & {scrollable?: boolean}) {
  return (
    <div {...props} className={`flex h-full w-full flex-1 ${className || ''}`}>
      {/* TODO: we cannot remove this ID here because the SlashMenu is referencing
      this! */}
      <div className="h-full flex-1">
        {scrollable ? <ScrollArea id="scroll-page-wrapper">{children}</ScrollArea> : children}
      </div>
    </div>
  )
}
