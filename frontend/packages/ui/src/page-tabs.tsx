import {NavRoute, useRouteLink} from '@shm/shared'
import {ArrowUpRight, LucideIcon} from 'lucide-react'
import {cloneElement, isValidElement, ReactNode} from 'react'
import {Button, ButtonProps} from './button'
import {Tooltip} from './tooltip'
import {cn} from './utils'

/**
 * Tab item definition for PageTabs.
 */
export interface PageTabItem {
  /** Unique key for the tab (used for matching active state) */
  key: string
  /** Tab label text */
  label: string
  /** Navigation route */
  route: NavRoute
  /** Tooltip text */
  tooltip?: string
  /** Optional icon */
  icon?: LucideIcon
  /** Optional count badge */
  count?: number
  /** Optional background class */
  bg?: string
}

/**
 * Props for individual PageTab component.
 * Renders a navigable tab button with optional icon, label, and count.
 */
export interface PageTabProps extends Omit<ButtonProps, 'variant' | 'asChild'> {
  /** Navigation route for the tab */
  route: NavRoute
  /** Tab label text */
  label?: string
  /** Tooltip text shown on hover (when not active) */
  tooltip?: string
  /** Optional count badge (e.g., comments count); null while pending. */
  count?: number | null
  /** Count shown when labels are collapsed and the full label already includes it. */
  collapsedCount?: number
  /** Whether to render the count when it is zero. */
  showZeroCount?: boolean
  /** When true, reserve space for a 1-digit count badge with an invisible "0" so a pending count does not pop in and widen the chip. */
  countPending?: boolean
  /** Optional icon component from lucide-react */
  icon?: LucideIcon
  /** Whether this tab is currently active */
  active?: boolean
  /** Whether to show the label (used for responsive hiding) */
  showLabel?: boolean
  /** Optional background color class override */
  bg?: string
  /**
   * Optional node rendered inside the active tab pill, to the right of label/count.
   * Only rendered when `active` is true. Receives `nested` prop via cloneElement so
   * the action can adapt its styling to sit inside the accent pill.
   */
  trailingAction?: ReactNode
  /** Compact outlined document-tool style. */
  appearance?: 'default' | 'document-tool'
  /** Optional identity avatars in place of the icon. */
  leading?: ReactNode
  /** Shows that this expanded view can be moved into the right panel. */
  moveToPanel?: boolean
}

/**
 * Individual tab button with navigation support.
 * Renders as a rounded-full button with accent/ghost variants based on active state.
 */
export function PageTab({
  route,
  label,
  tooltip,
  count,
  showZeroCount = false,
  countPending = false,
  collapsedCount,
  icon: Icon,
  active = false,
  showLabel = true,
  bg,
  trailingAction,
  appearance = 'default',
  leading,
  moveToPanel = false,
  className,
  ...props
}: PageTabProps) {
  const linkProps = useRouteLink(route)
  const documentTool = appearance === 'document-tool'

  const linkContent = (
    <>
      {leading || (Icon && <Icon className={cn('size-4', documentTool && 'text-muted-foreground')} />)}
      {label && (showLabel || documentTool) ? (
        <span className={cn('truncate text-sm', documentTool ? !showLabel && 'sr-only' : 'hidden md:block')}>
          {label}
        </span>
      ) : null}
      {documentTool && !showLabel && collapsedCount !== undefined && (
        <span className="text-sm tabular-nums" aria-hidden="true">
          {collapsedCount}
        </span>
      )}
      {count || (showZeroCount && count === 0) ? (
        <span
          className={cn(
            'text-sm',
            documentTool && 'flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-xs tabular-nums',
            documentTool && (active ? 'bg-card' : 'bg-background'),
          )}
        >
          {count}
        </span>
      ) : countPending ? (
        <span
          aria-hidden="true"
          className={cn(
            'text-transparent',
            documentTool && 'flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-xs tabular-nums',
            documentTool && (active ? 'bg-card' : 'bg-background'),
          )}
        >
          0
        </span>
      ) : null}
      {moveToPanel && <ArrowUpRight className="text-muted-foreground size-4" aria-hidden="true" />}
    </>
  )

  if (active && trailingAction) {
    const nestedAction = isValidElement(trailingAction)
      ? cloneElement(trailingAction as React.ReactElement<{nested?: boolean}>, {nested: true})
      : trailingAction
    return (
      <Tooltip content="">
        <div
          className={cn(
            'bg-accent text-accent-foreground inline-flex items-center rounded-full shadow-xs',
            bg,
            className,
          )}
        >
          <a
            {...linkProps}
            data-tab={route.key}
            className="inline-flex h-9 items-center gap-2 rounded-l-full pr-2 pl-4 transition-colors hover:bg-black/5 dark:hover:bg-white/10"
          >
            {linkContent}
          </a>
          {nestedAction}
        </div>
      </Tooltip>
    )
  }

  const btn = (
    <Button
      className={cn(
        'rounded-full',
        documentTool
          ? 'border-border bg-card text-foreground hover:bg-background active:bg-muted h-9 flex-none gap-1.5 border px-3 font-semibold shadow-none transition-colors duration-(--duration-normal) ease-(--ease-out-smooth) motion-reduce:transition-none'
          : 'flex-1',
        documentTool && active && 'bg-background',
        bg,
        className,
      )}
      asChild
      variant={documentTool ? 'ghost' : active ? 'accent' : 'ghost'}
      {...props}
    >
      <a {...linkProps} data-tab={route.key}>
        {linkContent}
      </a>
    </Button>
  )
  return <Tooltip content={moveToPanel ? 'Move to right panel' : active ? '' : tooltip || ''}>{btn}</Tooltip>
}

/**
 * Props for the PageTabs container component.
 */
export interface PageTabsProps {
  /** Array of tab items to render */
  tabs: PageTabItem[]
  /** ID of the currently active tab */
  activeTab?: string
  /** Whether to show labels (for responsive layouts) */
  showLabels?: boolean
  /** Additional className for the container */
  className?: string
}

/**
 * Container component for rendering a group of PageTab buttons.
 * Provides consistent layout with flex gap.
 */
export function PageTabs({tabs, activeTab, showLabels = true, className}: PageTabsProps) {
  return (
    <div className={cn('flex items-center gap-2 md:gap-4', className)}>
      {tabs.map((tab) => (
        <PageTab
          key={tab.key}
          active={activeTab === tab.key}
          route={tab.route}
          label={tab.label}
          tooltip={tab.tooltip}
          icon={tab.icon}
          count={tab.count}
          bg={tab.bg}
          showLabel={showLabels}
        />
      ))}
    </div>
  )
}
