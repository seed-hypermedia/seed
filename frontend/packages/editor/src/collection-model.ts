import {collectionQuery, collectionSource, parseCollectionSettings} from '@seed-hypermedia/client/collection-embed'
import {
  HMCollectionSettingsSchema,
  HMBlockQuerySchema,
  type HMCollectionSettings,
  type HMQuery,
  type UnpackedHypermediaId,
} from '@seed-hypermedia/client/hm-types'
import {entityQueryPathToHmIdPath} from '@shm/shared'
import {hmId} from '@shm/shared/utils/entity-id-url'
import type {DisplayComponentProps} from './media-render'
import {defaultQueryIncludes, getQueryBlockInput} from './query-block-input'

type Block = DisplayComponentProps['block']
type Id = UnpackedHypermediaId

// The original Query schema allowed arbitrary column counts, including on
// tables. Enforce the new 1–3 range only on new Collection embeds.
const legacySettingsSchema = HMCollectionSettingsSchema.extend({
  columnCount: HMBlockQuerySchema.shape.attributes.shape.columnCount,
})

// The query renderer reads one format. Editing a legacy query must retain its
// raw (possibly implicit, relative or multi-source) includes.
export function readCollection(block: Block, container?: Id | null) {
  const {props} = block
  if (block.type === 'embed') {
    const target = collectionSource(props.url)
    const settings = parseCollectionSettings(props.collection)
    if (!settings) return null
    if (!target) return {target: null, settings, includes: [], input: null}
    const query = collectionQuery(target, settings)
    return {
      target,
      settings,
      includes: query.includes,
      input: getQueryBlockInput(
        {
          queryIncludes: JSON.stringify(query.includes),
          querySort: JSON.stringify(query.sort ?? []),
          queryLimit: String(query.limit ?? ''),
          queryFilters: JSON.stringify(query.filters ?? []),
        },
        container,
      ),
    }
  }
  try {
    const input = getQueryBlockInput(props, container)
    const include = input?.query.includes[0]
    const includes: HMQuery['includes'] = JSON.parse(props.queryIncludes || defaultQueryIncludes) ?? []
    const target = include?.space ? hmId(include.space, {path: entityQueryPathToHmIdPath(include.path)}) : null
    const settings = legacySettingsSchema.parse({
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

export function collectionBlock(
  block: Block,
  source: ReturnType<typeof readCollection>,
  id: Id,
  settings: HMCollectionSettings,
  url: string,
) {
  if (block.type !== 'query')
    return {
      type: 'embed' as const,
      props: {view: 'Collection', url, collection: JSON.stringify(settings), size: '', defaultOpen: 'false'},
    }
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
  return {type: 'query' as const, props}
}
