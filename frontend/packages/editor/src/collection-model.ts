import {
  HMBlockQuerySchema,
  HMQueryInclusionSchema,
  HMQuerySchema,
  type HMQuery,
  type UnpackedHypermediaId,
} from '@seed-hypermedia/client/hm-types'
import {entityQueryPathToHmIdPath} from '@shm/shared'
import {hmId} from '@shm/shared/utils/entity-id-url'
import type {DisplayComponentProps} from './media-render'
import {defaultQueryIncludes, getQueryBlockInput} from './query-block-input'

type Block = DisplayComponentProps['block']
type Id = UnpackedHypermediaId

// The picker edits the primary include. Preserve existing Query settings,
// including column counts outside the 1–3 choices offered by the picker.
const {style, columnCount, banner, table} = HMBlockQuerySchema.shape.attributes.shape
const settingsSchema = HMQuerySchema.omit({includes: true}).extend({
  mode: HMQueryInclusionSchema.shape.mode,
  style,
  columnCount,
  banner,
  table,
})
export type CollectionSettingsValue = ReturnType<typeof settingsSchema.parse>

export function defaultCollectionSettings(): CollectionSettingsValue {
  return {
    mode: 'Children',
    style: 'Card',
    columnCount: 3,
    banner: false,
    sort: [{term: 'created', reverse: true}],
  }
}

export function collectionQuery(id: Id, settings: CollectionSettingsValue): HMQuery {
  const {mode, sort, filters, limit} = settings
  return {includes: [{space: id.uid, path: (id.path ?? []).join('/'), mode}], sort, filters, limit}
}

export function readCollection(block: Block, container?: Id | null) {
  if (block.type !== 'query') return null
  const {props} = block
  try {
    const input = getQueryBlockInput(props, container)
    const include = input?.query.includes[0]
    const includes: HMQuery['includes'] = JSON.parse(props.queryIncludes || defaultQueryIncludes) ?? []
    const target = include?.space ? hmId(include.space, {path: entityQueryPathToHmIdPath(include.path)}) : null
    const settings = settingsSchema.parse({
      style: props.style || 'Card',
      columnCount: Number(props.columnCount || 3),
      banner: props.banner === 'true',
      mode: includes[0]?.mode || 'Children',
      sort: input?.query.sort,
      filters: input?.query.filters,
      limit: input?.query.limit,
      table: props.tableConfig ? JSON.parse(props.tableConfig) : undefined,
    })
    return {target, settings, includes, input}
  } catch {
    return null
  }
}

export function collectionBlock(source: ReturnType<typeof readCollection>, id: Id, settings: CollectionSettingsValue) {
  const includes = source?.includes ?? []
  const sameTarget = source?.target?.id === id.id
  const first = sameTarget
    ? {...(includes[0] ?? {space: '', path: ''}), mode: settings.mode}
    : collectionQuery(id, settings).includes[0]
  const props: Record<string, string> = {}
  // Only write changed fields. A layout change must not rewrite older sorts,
  // author filters, or unresolved source paths.
  const prev = source?.settings
  if (!sameTarget || prev?.mode !== settings.mode) props.queryIncludes = JSON.stringify([first, ...includes.slice(1)])
  if (prev?.style !== settings.style) props.style = settings.style
  if (prev?.columnCount !== settings.columnCount) props.columnCount = String(settings.columnCount)
  if (prev?.banner !== settings.banner) props.banner = String(settings.banner)
  if (prev?.limit !== settings.limit) props.queryLimit = String(settings.limit ?? '')
  if (prev?.sort !== settings.sort) props.querySort = JSON.stringify(settings.sort ?? [])
  if (prev?.filters !== settings.filters) props.queryFilters = JSON.stringify(settings.filters ?? [])
  if (prev?.table !== settings.table) props.tableConfig = settings.table ? JSON.stringify(settings.table) : ''
  return {type: 'query' as const, props}
}
