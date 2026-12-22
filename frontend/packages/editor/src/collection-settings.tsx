import {collectionQuery} from '@seed-hypermedia/client/collection-embed'
import {
  normalizeQuerySort,
  type HMCollectionSettings,
  type HMQuery,
  type UnpackedHypermediaId,
} from '@seed-hypermedia/client/hm-types'
import {queryQueryBlock} from '@shm/shared/models/queries'
import {useUniversalClient} from '@shm/shared/routing'
import {Input} from '@shm/ui/components/input'
import {SegmentedControl} from '@shm/ui/components/segmented-control'
import {Switch} from '@shm/ui/components/switch'
import {useQuery} from '@tanstack/react-query'
import {useId} from 'react'
import {QueryAccountFilterInput} from './query-account-filter-input'

const orders = [
  ['created', 'Last created', 'First created'],
  ['updated', 'Last updated', 'First updated'],
  ['displayTime', 'Latest display time', 'Earliest display time'],
  ['activity', 'Most recent activity', 'Least recent activity'],
  ['title', 'Title (Z–A)', 'Title (A–Z)'],
] as const
const sortOptions = orders.flatMap(([term, desc, asc]) => [
  {term, reverse: true, label: desc},
  {term, reverse: false, label: asc},
])

export function CollectionSettings({
  target,
  additionalSources,
  settings,
  onChange,
  limitEnabled,
  onLimitEnabled,
  limit,
  onLimit,
  invalidLimit,
}: {
  target?: UnpackedHypermediaId
  additionalSources?: HMQuery['includes']
  settings: HMCollectionSettings
  onChange: (next: HMCollectionSettings) => void
  limitEnabled: boolean
  onLimitEnabled: (enabled: boolean) => void
  limit: string
  onLimit: (text: string) => void
  invalidLimit: boolean
}) {
  const client = useUniversalClient()
  const limitId = useId()
  const query = target ? collectionQuery(target, settings) : null
  // Only need the pre-limit match count here. Don't load an unlimited result
  // set or include the viewer's temporary search and filters.
  const count = useQuery({
    ...queryQueryBlock(
      client,
      query ? {query: {...query, includes: [...query.includes, ...(additionalSources ?? [])], limit: 1}} : null,
    ),
    keepPreviousData: false,
  }).data?.totalMatches
  const sort = settings.sort?.[0]
  const order = sortOptions.findIndex((item) => item.term === sort?.term && item.reverse === sort.reverse)
  const selectClass =
    'border-input bg-background focus-visible:ring-ring w-full rounded-lg border px-3 py-2.5 text-sm focus-visible:ring-2'
  return (
    <>
      <div className="space-y-1">
        <div>Default view</div>
        <SegmentedControl
          aria-label="Default view"
          value={settings.style}
          options={[
            {label: 'Cards', value: 'Card'},
            {label: 'List', value: 'List'},
            {label: 'Table', value: 'Table'},
          ]}
          onChange={(style) => onChange({...settings, style})}
          className="bg-foreground/5 [&>button[aria-checked=true]]:bg-popover w-fit rounded-lg [&>button]:px-3 [&>button]:py-1.5"
        />
      </div>
      <label className="space-y-1">
        <span>Sort order</span>
        <select
          className={selectClass}
          value={order}
          onChange={(event) => {
            const option = sortOptions[Number(event.target.value)]
            if (option) onChange({...settings, sort: normalizeQuerySort([option, ...(settings.sort?.slice(1) ?? [])])})
          }}
        >
          {order === -1 && (
            <option value={-1}>
              {sort ? sort.term + ' (' + (sort.reverse ? 'descending' : 'ascending') + ')' : 'Default order'}
            </option>
          )}
          {sortOptions.map((item, index) => (
            <option key={item.label} value={index}>
              {item.label}
            </option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap items-center gap-3 rounded-lg border p-3">
        <Switch
          size="lg"
          id={limitId}
          aria-label="Limit the number of documents"
          checked={limitEnabled}
          onCheckedChange={onLimitEnabled}
        />
        <label htmlFor={limitId} className="min-w-36 flex-1">
          <span className="font-semibold">Limit the number of documents</span>
          <p className="text-muted-foreground text-xs">
            {limitEnabled
              ? 'Show up to this many documents.'
              : count == null
                ? 'Show all matching documents.'
                : 'Showing all ' + count + ' matching ' + (count === 1 ? 'document.' : 'documents.')}
          </p>
        </label>
        {limitEnabled && (
          <Input
            type="number"
            aria-label="Document limit"
            min={1}
            step={1}
            aria-invalid={invalidLimit}
            value={limit}
            onChangeText={onLimit}
            className="w-24"
          />
        )}
        {invalidLimit && (
          <p role="alert" className="text-destructive w-full text-xs">
            Enter a positive whole number.
          </p>
        )}
      </div>
      <details>
        <summary className="text-muted-foreground cursor-pointer font-medium">More options</summary>
        <div className="mt-2 flex flex-col gap-3 rounded-lg border p-3">
          <label className="space-y-1">
            Include
            <select
              className={selectClass}
              value={settings.mode}
              onChange={(event) =>
                onChange({...settings, mode: event.target.value === 'Children' ? 'Children' : 'AllDescendants'})
              }
            >
              <option value="Children">Direct children only</option>
              <option value="AllDescendants">All descendants</option>
            </select>
          </label>
          <QueryAccountFilterInput
            selectedUids={settings.filters?.map((f) => f.uid) ?? []}
            onSelectedUidsChange={(uids) =>
              onChange({...settings, filters: uids.map((uid) => ({type: 'Author', uid}))})
            }
          />
          {settings.style === 'Card' && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                Columns
                <SegmentedControl
                  aria-label="Columns"
                  value={String(settings.columnCount)}
                  options={Array.from(new Set(['1', '2', '3', String(settings.columnCount)])).map((value) => ({
                    value,
                    label: value,
                  }))}
                  onChange={(value) => onChange({...settings, columnCount: Number(value)})}
                />
              </div>
              <label className="flex items-center gap-2">
                Show banner
                <Switch
                  aria-label="Show banner"
                  checked={settings.banner}
                  onCheckedChange={(banner) => onChange({...settings, banner})}
                />
              </label>
            </div>
          )}
        </div>
      </details>
    </>
  )
}
