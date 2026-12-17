import {type HMDocument, unpackHmId} from '@seed-hypermedia/client/hm-types'
import {useQueries} from '@tanstack/react-query'
import {useMemo} from 'react'
import type {OutlineEmbeds} from '../outline'
import {getEmbedResourceId} from '../utils/entity-id-url'
import {useDomainIdQuery, useResources} from './entity'

/**
 * Loads the documents behind embed links for the outline. It asks for the same resources as the
 * embeds on the page, so both share one request. Links that are not a loaded document are left out.
 * Pass a memoized `links` to get a stable result.
 */
export function useOutlineEmbeds(links: string[]): OutlineEmbeds {
  const queryDomainId = useDomainIdQuery()
  const directIds = links.map((link) => unpackHmId(link))
  const resolutions = useQueries({
    queries: links.map((link, index) => ({
      ...queryDomainId(link),
      enabled: !!directIds[index]?.uid.includes('.'),
      useErrorBoundary: false,
    })),
  })
  const resources = useResources(
    directIds.map((id, index) => getEmbedResourceId(id?.uid.includes('.') ? resolutions[index]?.data : id)),
  )
  const loadedKey = resources.map((resource) => `${resource.dataUpdatedAt}:${resource.isPreviousData}`).join()
  return useMemo(() => {
    const embeds: Record<string, HMDocument> = {}
    links.forEach((link, index) => {
      const {data, isPreviousData} = resources[index]!
      // Data kept from the previous link belongs to another embed until the new one loads.
      if (data?.type === 'document' && !isPreviousData) embeds[link] = data.document
    })
    return embeds
  }, [links, loadedKey])
}
