import {type QueryBlockDraftSlotData} from '@shm/shared/query-block-drafts-context'
import {InlineDraftListItem} from './inline-draft-list-item'
import {HMDocumentInfo, type HMQueryTableConfig} from '@seed-hypermedia/client/hm-types'
import {formattedDate, getDocumentTitle, useRouteLink} from '@shm/shared'
import {
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type SortingState,
} from '@tanstack/react-table'
import {ChevronDown, ChevronUp, ChevronsUpDown, FileText, MessageSquare, GitCompareArrows, Plus} from 'lucide-react'
import {useEffect, useMemo, useRef, useState} from 'react'
import {Table, TableBody, TableCell, TableHead, TableHeader, TableRow} from './components/table'
import {DocumentKindIcon, getDocumentKind} from './document-kind-icon'
import {FacePile} from './face-pile'
import {
  getDocumentTags,
  getQueryTableAccountIds,
  getQueryTableSortValue,
  getQueryTableValue,
  queryTableValueToString,
  type QueryTableColumn,
  type QueryTableValueContext,
} from './query-block-table-model'
import {cn} from './utils'

const INITIAL_ROWS = 25
const ROW_CHUNK = 25

export interface QueryBlockTableProps {
  items: HMDocumentInfo[]
  /** Drafts rendered before published rows, with actions in the last column. */
  tableDrafts?: QueryBlockDraftSlotData
  /** Renders a "New document" row as the first body row. */
  onCreateDocument?: () => void
  descriptors: QueryTableColumn[]
  context: QueryTableValueContext
  sorting?: SortingState
  onSortingChange?: (sorting: SortingState) => void
  columnOrder?: string[]
  onColumnOrderChange?: (order: string[]) => void
  columnVisibility?: Record<string, boolean>
  onColumnVisibilityChange?: (visibility: Record<string, boolean>) => void
  columnSizing?: Record<string, number>
  onColumnSizingChange?: (sizing: Record<string, number>) => void
  onColumnSizingCommit?: (sizing: Record<string, number>) => void
  tableConfig?: HMQueryTableConfig
  onTableConfigChange?: (config: HMQueryTableConfig) => void
  isDiscovering?: boolean
}

export function QueryBlockTable({
  items,
  tableDrafts,
  onCreateDocument,
  descriptors,
  context,
  sorting,
  onSortingChange,
  columnOrder,
  onColumnOrderChange,
  columnVisibility,
  onColumnVisibilityChange,
  columnSizing,
  onColumnSizingChange,
  onColumnSizingCommit,
}: QueryBlockTableProps) {
  const [visibleCount, setVisibleCount] = useState(() => Math.min(items.length, INITIAL_ROWS))
  const sentinelRef = useRef<HTMLDivElement>(null)
  const columnSizingRef = useRef(columnSizing ?? {})

  useEffect(() => {
    columnSizingRef.current = columnSizing ?? {}
  }, [columnSizing])

  // Clamp rather than reset.
  useEffect(() => {
    setVisibleCount((count) => Math.min(Math.max(count, INITIAL_ROWS), items.length))
  }, [items])

  useEffect(() => {
    if (visibleCount >= items.length || typeof IntersectionObserver === 'undefined') return
    const sentinel = sentinelRef.current
    if (!sentinel) return
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setVisibleCount((count) => Math.min(items.length, count + ROW_CHUNK))
        }
      },
      {rootMargin: '800px 0px'},
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [items.length, visibleCount])

  const columns = useMemo<ColumnDef<HMDocumentInfo>[]>(
    () =>
      descriptors.map((descriptor) => ({
        id: descriptor.id,
        accessorFn: (item) => getQueryTableSortValue(item, descriptor.id, context),
        header: descriptor.label,
        size: descriptor.id === 'title' ? 240 : descriptor.id === 'tags' ? 180 : 140,
        minSize: descriptor.id === 'title' ? 180 : 100,
        cell: ({row}) => {
          const item = row.original
          if (descriptor.id === 'title') return <TitleCell item={item} />
          if (descriptor.id === 'tags') {
            const tags = getDocumentTags(item)
            return tags.length ? (
              <span className="flex flex-wrap gap-1">
                {tags.map((tag) => (
                  <span
                    key={tag}
                    className="inline-flex items-center rounded-full bg-green-100 px-2 py-0.5 text-xs text-green-800 dark:bg-green-900 dark:text-green-100"
                  >
                    {tag}
                  </span>
                ))}
              </span>
            ) : null
          }
          if (descriptor.id === 'authors')
            return <FacePile accounts={item.authors} accountsMetadata={context.accountsMetadata ?? {}} />
          const value = getQueryTableValue(item, descriptor.id, context)
          const accountIds = getQueryTableAccountIds(value, context)
          if (accountIds.length) {
            return (
              <FacePile
                accounts={accountIds.map((accountId) => accountId.uid)}
                accountsMetadata={context.accountsMetadata ?? {}}
              />
            )
          }
          if (descriptor.id === 'updated' || descriptor.id === 'created') {
            return (
              <span className="whitespace-nowrap" suppressHydrationWarning>
                {formattedDate(value as any)}
              </span>
            )
          }
          if (descriptor.id === 'children' || descriptor.id === 'comments' || descriptor.id === 'citations') {
            const icon =
              descriptor.id === 'children' ? (
                <FileText className="size-4" />
              ) : descriptor.id === 'comments' ? (
                <MessageSquare className="size-4" />
              ) : (
                <GitCompareArrows className="size-4" />
              )
            return (
              <span className="inline-flex items-center gap-1">
                {icon}
                {String(value)}
              </span>
            )
          }
          return <span className="block truncate">{queryTableValueToString(value)}</span>
        },
      })),
    [context, descriptors],
  )

  const activeSorting = sorting ?? []
  const activeColumnOrder = columnOrder ?? descriptors.map((d) => d.id)
  const activeColumnVisibility = columnVisibility ?? {}

  const table = useReactTable({
    data: items,
    columns,
    state: {
      sorting: activeSorting,
      columnOrder: activeColumnOrder,
      columnVisibility: activeColumnVisibility,
      columnSizing: columnSizing ?? {},
    },
    onSortingChange: (updater) => {
      const next = typeof updater === 'function' ? updater(activeSorting) : updater
      onSortingChange?.(next)
    },
    onColumnOrderChange: (updater) => {
      const next = typeof updater === 'function' ? updater(activeColumnOrder) : updater
      onColumnOrderChange?.(next)
    },
    onColumnVisibilityChange: (updater) => {
      const next = typeof updater === 'function' ? updater(activeColumnVisibility) : updater
      onColumnVisibilityChange?.(next)
    },
    onColumnSizingChange: (updater) => {
      const next = typeof updater === 'function' ? updater(columnSizingRef.current) : updater
      columnSizingRef.current = next
      onColumnSizingChange?.(next)
    },
    columnResizeMode: 'onChange',
    // Activity is a server sort, not a visible table column.
    manualSorting: activeSorting[0]?.id === 'activity',
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  })

  const hasDrafts = !!tableDrafts?.drafts.length

  if (items.length === 0 && !hasDrafts) {
    return (
      <div className="text-muted-foreground flex h-28 items-center justify-center rounded-md border text-sm">
        No documents found.
      </div>
    )
  }

  return (
    <div className="border-border max-w-full overflow-x-auto overscroll-x-contain rounded-b-md border-x border-b">
      <Table className="table-fixed" style={{width: '100%', minWidth: table.getTotalSize() + (hasDrafts ? 48 : 0)}}>
        <TableHeader>
          {table.getHeaderGroups().map((group) => (
            <TableRow key={group.id}>
              {group.headers.map((header) => (
                <TableHead
                  key={header.id}
                  className={cn(
                    'text-muted-foreground relative text-xs font-medium tracking-wide uppercase',
                    header.column.id === 'title' && 'bg-background sticky left-0 z-20',
                  )}
                  style={{width: header.getSize()}}
                  aria-sort={
                    header.column.getIsSorted() === 'asc'
                      ? 'ascending'
                      : header.column.getIsSorted() === 'desc'
                        ? 'descending'
                        : 'none'
                  }
                >
                  {header.column.getCanSort() ? (
                    <button
                      type="button"
                      className="absolute inset-0 flex w-full items-center justify-start gap-1 px-2"
                      onClick={header.column.getToggleSortingHandler()}
                    >
                      {flexRender(header.column.columnDef.header, header.getContext())}
                      {header.column.getIsSorted() === 'asc' ? (
                        <ChevronUp className="size-3" />
                      ) : header.column.getIsSorted() === 'desc' ? (
                        <ChevronDown className="size-3" />
                      ) : (
                        <ChevronsUpDown className="size-3" />
                      )}
                    </button>
                  ) : (
                    flexRender(header.column.columnDef.header, header.getContext())
                  )}
                  <button
                    type="button"
                    aria-label={`Resize ${header.column.id} column`}
                    className="absolute top-0 right-0 z-30 h-full w-2 cursor-col-resize touch-none"
                    onMouseDown={(event) => {
                      header.getResizeHandler()(event)
                      document.addEventListener('mouseup', () => onColumnSizingCommit?.(columnSizingRef.current), {
                        once: true,
                      })
                    }}
                    onTouchStart={(event) => {
                      header.getResizeHandler()(event)
                      document.addEventListener('touchend', () => onColumnSizingCommit?.(columnSizingRef.current), {
                        once: true,
                      })
                    }}
                    onDoubleClick={() => header.column.resetSize()}
                  />
                </TableHead>
              ))}
              {hasDrafts ? (
                <TableHead className="bg-background sticky right-0 z-20 w-12">
                  <span className="sr-only">Draft actions</span>
                </TableHead>
              ) : null}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {onCreateDocument ? (
            <TableRow className="hover:bg-muted/30">
              <TableCell colSpan={table.getVisibleLeafColumns().length + (hasDrafts ? 1 : 0)} className="p-0">
                <button
                  type="button"
                  onClick={onCreateDocument}
                  className="text-muted-foreground hover:text-foreground focus-visible:ring-ring flex w-full cursor-pointer items-center p-2 text-left font-medium transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
                >
                  {/* Sticky so the label stays in view while the columns scroll sideways. */}
                  <span className="sticky left-2 flex items-center gap-2">
                    <Plus className="size-4 shrink-0" />
                    New document
                  </span>
                </button>
              </TableCell>
            </TableRow>
          ) : null}
          {tableDrafts?.drafts.map(({draft, autoFocus}) => (
            <InlineDraftListItem
              key={`draft-${draft.id}`}
              draft={draft}
              autoFocus={autoFocus}
              tableColumns={table.getVisibleLeafColumns().map((column) => ({id: column.id, size: column.getSize()}))}
              onOpenDraft={tableDrafts.onOpenDraft!}
              onDeleteDraft={tableDrafts.onDeleteDraft!}
              onMoveDraft={tableDrafts.onMoveDraft}
              onUpdateDraftName={tableDrafts.onUpdateDraftName!}
            />
          ))}
          {table
            .getRowModel()
            .rows.slice(0, visibleCount)
            .map((row) => (
              <TableRow key={row.original.id.id}>
                {row.getVisibleCells().map((cell) => (
                  <TableCell
                    key={cell.id}
                    className={cn('overflow-hidden', cell.column.id === 'title' && 'bg-background sticky left-0 z-10')}
                    style={{width: cell.column.getSize()}}
                  >
                    <div className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </div>
                  </TableCell>
                ))}
                {hasDrafts ? <TableCell className="bg-background sticky right-0 z-10 w-12" /> : null}
              </TableRow>
            ))}
        </TableBody>
      </Table>
      {visibleCount < items.length ? <div ref={sentinelRef} className="h-6" aria-hidden="true" /> : null}
    </div>
  )
}

function TitleCell({item}: {item: HMDocumentInfo}) {
  const linkProps = useRouteLink({key: 'document', id: item.id})
  return (
    <a
      {...linkProps}
      className="flex items-center gap-2 font-medium hover:underline"
      title={getDocumentTitle(item, 'Untitled')}
    >
      <DocumentKindIcon kind={getDocumentKind(item)} className="size-4 shrink-0" />
      <span className="truncate">{getDocumentTitle(item, 'Untitled')}</span>
    </a>
  )
}
