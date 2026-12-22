import {
  type HMBlock,
  type HMBlockQuery,
  type HMCollectionSettings,
  HMCollectionSettingsSchema,
  type HMQuery,
  type UnpackedHypermediaId,
  unpackHmId,
} from './hm-types'

/** Initial settings for inserted collections. Existing queries keep their saved defaults. */
export function defaultCollectionSettings(): HMCollectionSettings {
  return {
    mode: 'Children',
    style: 'Card',
    columnCount: 3,
    banner: false,
    sort: [{term: 'created', reverse: true}],
  }
}

/** A missing space would otherwise be resolved as a query of the containing document. */
export function collectionSource(link?: string): UnpackedHypermediaId | null {
  const id = typeof link === 'string' ? unpackHmId(link) : null
  return id?.uid && id.uid !== 'c' && !/\s/.test(id.uid) ? id : null
}

/** Keep unrecognized structured data intact for the block schema's fallback on save. */
export function decodeCollectionSettings(raw: string | undefined): unknown {
  if (!raw) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

/** Only run a listing when the stored settings are understood. */
export function parseCollectionSettings(raw: string | undefined): HMCollectionSettings | null {
  return HMCollectionSettingsSchema.safeParse(decodeCollectionSettings(raw)).data ?? null
}

/** The stored address can have a version and a block fragment. Listings always follow the whole document. */
export function collectionQuery(id: UnpackedHypermediaId, settings: HMCollectionSettings): HMQuery {
  const {mode, sort, filters, limit} = settings
  return {includes: [{space: id.uid, path: (id.path ?? []).join('/'), mode}], sort, filters, limit}
}

/** Project a live listing for readers only. Never persist this in place of the original embed. */
export function asQueryBlock(block: HMBlock): HMBlockQuery | null {
  if (block.type === 'Query') return block
  if (block.type !== 'Embed' || block.attributes?.view !== 'Collection') return null
  const source = collectionSource(block.link)
  const settings = HMCollectionSettingsSchema.safeParse(block.attributes.collection).data
  if (!source || !settings) return null
  const {style, columnCount, banner, table} = settings
  return {
    id: block.id,
    type: 'Query',
    attributes: {style, columnCount, banner, table, query: collectionQuery(source, settings)},
  }
}
