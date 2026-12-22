import type {HMQueryBlockInput, HMCollectionSettings} from '@seed-hypermedia/client/hm-types'
import {useContainingDocumentId} from '@shm/shared'
import {queryQueryBlock} from '@shm/shared/models/queries'
import {useEditorGate} from '@shm/shared/models/use-editor-gate'
import {QueryBlockDraftSlotData, useQueryBlockDrafts} from '@shm/shared/query-block-drafts-context'
import {useUniversalClient} from '@shm/shared/routing'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {useDebounce} from '@shm/shared/utils/use-debounce'
import {LazyViewportMount} from '@shm/ui/lazy-viewport-mount'
import {QueryBlockContent} from '@shm/ui/query-block-content'
import {buildSlotItems} from '@shm/ui/query-block-draft-items'
import {useQueryBlockFrontendPerf} from '@shm/ui/query-block-frontend-perf'
import {useSpaceSettings} from '@shm/ui/space-settings'
import {useQuery} from '@tanstack/react-query'
import {FocusEvent, Profiler, useMemo, useState} from 'react'
import {BlockSelectionWrapper} from './block-selection-wrapper'
import {readCollection} from './collection-model'
import {BlockActions} from './embed-actions'
import type {DisplayComponentProps} from './media-render'

/** One results surface for Collection embeds and existing Query blocks. */
export function CollectionView({block, editor}: DisplayComponentProps) {
  const client = useUniversalClient()
  const container = useContainingDocumentId()
  const source = useMemo(() => readCollection(block, container), [block, container])
  const baseQueryBlockInput = source?.input ?? null
  // Draft permissions and document actions follow the same live document
  // as the listing. The popover retains the original version and fragment.
  const queryTargetId = useMemo(
    () => (source?.target ? hmId(source.target.uid, {path: source.target.path, latest: true}) : null),
    [source],
  )
  const style = source?.settings.style ?? 'Card'
  const banner = source?.settings.banner ?? false
  const tableConfig = source?.settings.table
  const querySort = source?.settings.sort ?? []
  const [viewerSearch, setViewerSearch] = useState('')
  const [viewerFilters, setViewerFilters] = useState<NonNullable<NonNullable<HMQueryBlockInput['viewer']>['filters']>>(
    [],
  )
  const debouncedViewerSearch = useDebounce(viewerSearch.trim(), 250)
  const queryBlockInput = useMemo<HMQueryBlockInput | null>(() => {
    if (!baseQueryBlockInput) return null
    const filters = viewerFilters.filter((filter) => filter.value.trim())
    if (!debouncedViewerSearch && !filters.length) return baseQueryBlockInput
    return {
      ...baseQueryBlockInput,
      viewer: {
        ...(debouncedViewerSearch ? {search: debouncedViewerSearch} : {}),
        ...(filters.length ? {filters} : {}),
      },
    }
  }, [baseQueryBlockInput, debouncedViewerSearch, viewerFilters])
  const queryBlock = useQuery(queryQueryBlock(client, queryBlockInput))
  const sortedItems = queryBlock.data?.results ?? []

  const gate = useEditorGate()
  const canEdit = gate.canEdit && editor.renderType === 'document' && !editor.commentEditor
  const showControls = useSpaceSettings(container?.uid).showCollectionControls || canEdit
  const [isSelected, setIsSelected] = useState(false)
  const [isFocusedWithin, setIsFocusedWithin] = useState(false)

  function updateTable(changes: Pick<HMCollectionSettings, 'table' | 'sort'>) {
    if (!canEdit || !source) return
    gate.beginEditIfNeeded()
    const props =
      block.type === 'embed'
        ? {collection: JSON.stringify({...source.settings, ...changes})}
        : changes.table
          ? {tableConfig: JSON.stringify(changes.table)}
          : {querySort: JSON.stringify(changes.sort)}
    editor.updateBlock(block.id, {props})
  }

  const interactionSummaries = queryBlock.data?.interactionSummaries ?? {}
  const itemContributors = useMemo(() => {
    const contributors: Record<string, string[]> = {}
    sortedItems.forEach((item) => {
      const uids = new Set(item.authors)
      interactionSummaries[item.id.id]?.authorUids.forEach((uid) => uids.add(uid))
      contributors[item.id.id] = Array.from(uids)
    })
    return contributors
  }, [sortedItems, interactionSummaries])

  const accountsMetadata = queryBlock.data?.accountsMetadata ?? {}
  const {DraftSlot} = useQueryBlockDrafts()

  const renderContent = (slot: QueryBlockDraftSlotData | null) => {
    const {prependItems, bannerContent, tableDrafts} = buildSlotItems(slot, style, banner)
    return (
      <QueryBlockContent
        showControls={showControls}
        blockActions={
          <BlockActions
            canEdit={canEdit}
            editor={editor}
            block={block}
            target={queryTargetId}
            label="Collection options"
          />
        }
        items={sortedItems}
        style={style}
        columnCount={source?.settings.columnCount}
        banner={bannerContent ? false : banner}
        accountsMetadata={accountsMetadata}
        itemContributors={itemContributors}
        interactionSummaries={interactionSummaries}
        // A block without a target (no includes) has a disabled query, which
        // React Query still reports as loading: it would spin forever.
        isDiscovering={!!queryBlockInput && queryBlock.isLoading}
        emptyMessage={
          queryBlock.isError
            ? 'Could not load this collection.'
            : queryBlockInput
              ? undefined
              : 'Choose a source in the collection settings.'
        }
        onCreateDocument={slot?.onCreateDraft}
        prependItems={prependItems}
        tableDrafts={tableDrafts}
        bannerContent={bannerContent}
        // Unlike a standalone embed card (which IS the selectable block),
        // the cards inside a query block are not individually selectable —
        // the QUERY block is. So every card links on the FIRST click, in
        // read and edit mode alike; the whole-card <a> is an interactive
        // target that all block-selection click paths already skip.
        // Selecting the query block still works via its padding/frame.
        navigateCards
        tableConfig={tableConfig}
        onTableConfigChange={canEdit ? (table) => updateTable({table}) : undefined}
        tableSorting={querySort.map(({term, reverse}) => ({id: term, desc: reverse}))}
        onTableSortingChange={
          canEdit
            ? (sorting) => updateTable({sort: sorting.map(({id, desc}) => ({term: id, reverse: desc}))})
            : undefined
        }
        viewerSearch={viewerSearch}
        onViewerSearchChange={setViewerSearch}
        viewerFilters={viewerFilters}
        onViewerFiltersChange={setViewerFilters}
        totalMatches={queryBlock.data?.totalMatches}
        filterOptions={queryBlock.data?.filterOptions}
        isUpdating={queryBlock.isFetching && !queryBlock.isLoading}
        viewerQueryApplied={queryBlock.data?.totalMatches !== undefined}
      />
    )
  }

  const isActive = isSelected || isFocusedWithin
  const {onRender} = useQueryBlockFrontendPerf({
    source: 'editor',
    blockId: block.id,
    queryInput: queryBlockInput,
    style,
    banner,
    active: isActive,
    status: queryBlock.status,
    fetchStatus: queryBlock.fetchStatus,
    data: queryBlock.data,
    error: queryBlock.error,
  })

  const handleBlurCapture = (e: FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setIsFocusedWithin(false)
    }
  }

  return (
    <BlockSelectionWrapper editor={editor} block={block} onSelectionChange={setIsSelected} selectOnMouseDown>
      <div
        className="group relative -mx-4 flex flex-col px-4 select-none"
        onFocusCapture={() => setIsFocusedWithin(true)}
        onBlurCapture={handleBlurCapture}
      >
        {/* Stop mousedown propagation so ProseMirror doesn't intercept clicks on item links */}
        <div onMouseDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
          <LazyViewportMount active={isActive || style === 'Table'}>
            <Profiler id={`query-block-${block.id}`} onRender={onRender}>
              {DraftSlot && queryTargetId ? (
                <DraftSlot targetId={queryTargetId}>{(data) => renderContent(data)}</DraftSlot>
              ) : (
                renderContent(null)
              )}
            </Profiler>
          </LazyViewportMount>
        </div>
      </div>
    </BlockSelectionWrapper>
  )
}
