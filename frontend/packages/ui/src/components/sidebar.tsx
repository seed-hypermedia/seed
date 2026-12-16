import {Slot} from '@radix-ui/react-slot'
import * as React from 'react'

import {cn} from '../utils'

function SidebarMenu({className, ...props}: React.ComponentProps<'ul'>) {
  return <ul data-slot="sidebar-menu" className={cn('flex w-full min-w-0 flex-col gap-1', className)} {...props} />
}

function SidebarMenuItem({className, ...props}: React.ComponentProps<'li'>) {
  return <li data-slot="sidebar-menu-item" className={cn('group/menu-item relative', className)} {...props} />
}

function SidebarMenuButton({
  asChild = false,
  isActive = false,
  className,
  ...props
}: React.ComponentProps<'button'> & {
  asChild?: boolean
  isActive?: boolean
}) {
  const Comp = asChild ? Slot : 'button'
  return (
    <Comp
      data-slot="sidebar-menu-button"
      data-active={isActive}
      className={cn(
        'hover:bg-sidebar-accent hover:text-sidebar-accent-foreground data-[active=true]:bg-sidebar-accent data-[active=true]:text-sidebar-accent-foreground flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none',
        className,
      )}
      {...props}
    />
  )
}

const SidebarMenuAction = React.forwardRef<HTMLButtonElement, React.ComponentProps<'button'> & {asChild?: boolean}>(
  ({className, asChild = false, ...props}, ref) => {
    const Comp = asChild ? Slot : 'button'
    return (
      <Comp
        ref={ref}
        data-slot="sidebar-menu-action"
        className={cn(
          'text-sidebar-foreground/70 hover:text-sidebar-foreground absolute top-1/2 right-1 flex -translate-y-1/2 items-center justify-center rounded-md p-1 opacity-0 group-hover/menu-item:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100',
          className,
        )}
        {...props}
      />
    )
  },
)
SidebarMenuAction.displayName = 'SidebarMenuAction'
export {SidebarMenu, SidebarMenuItem, SidebarMenuButton, SidebarMenuAction}
