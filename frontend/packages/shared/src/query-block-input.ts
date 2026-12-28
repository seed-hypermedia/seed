/**
 * Query-block request-input derivation, in a dependency-free module so the
 * web loader and the UI package can import it without entering the editor
 * block-spec import cycle. The QueryBlock component and the loader prefetch
 * must compute the EXACT same input — it is the React Query cache key; any
 * drift means prefetched data is never found (SSR renders an empty query block
 * and the client refetches after mount).
 */

import {normalizeQuerySort} from '@seed-hypermedia/client/hm-types'
import {queryIncludesOrImplicit, resolveQueryInclude} from '@seed-hypermedia/client/document-placement'

export const defaultQueryIncludes = '[{"space":"","path":"","mode":"Children"}]'
// Newest-first (updated descending), matching the previous UpdateTime default.
export const defaultQuerySort = '[{"term":"updated","reverse":true}]'
export const defaultQueryFilters = '[]'

export type QueryBlockInputProps = {
  queryIncludes?: string
  querySort?: string
  queryLimit?: string
  queryFilters?: string
}

/** The document a query block sits in; empty targets resolve to this document. */
export type QueryBlockContainer = {uid: string; path?: string[] | null}

/** Resolves implicit and relative targets with the same rules as publication placement. */
export function resolveQueryIncludes(includes: any[], container: QueryBlockContainer | null | undefined): any[] {
  if (!container) return includes
  return queryIncludesOrImplicit(includes).map((include) => {
    const target = resolveQueryInclude(include, {uid: container.uid, path: container.path ?? null})
    if (!target) return include
    return {
      ...(include as object),
      space: target.uid,
      path: (target.path ?? []).join('/'),
      mode: (include as {mode?: string}).mode || 'Children',
    }
  })
}

export function getQueryBlockInput(
  props: QueryBlockInputProps,
  container?: QueryBlockContainer | null,
): {
  query: {includes: any[]; sort: {term: string; reverse: boolean}[]; limit: number | undefined; filters: any[]}
} | null {
  const queryIncludes = resolveQueryIncludes(JSON.parse(props.queryIncludes || defaultQueryIncludes), container)
  const parsedSort = JSON.parse(props.querySort || defaultQuerySort)
  const querySort = normalizeQuerySort(parsedSort)
  const queryFilters = JSON.parse(props.queryFilters || defaultQueryFilters)
  const parsedLimit = parseInt(props.queryLimit || '', 10)
  if (!queryIncludes?.[0]?.space) return null
  return {
    query: {
      includes: queryIncludes,
      sort: querySort,
      limit: parsedLimit > 0 ? parsedLimit : undefined,
      filters: queryFilters,
    },
  }
}
