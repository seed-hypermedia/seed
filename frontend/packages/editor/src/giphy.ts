/** A GIF result normalized from the GIPHY API for the picker. */
export type GifResult = {
  id: string
  title: string
  /** Small animated rendition shown in the picker grid. */
  previewUrl: string
  previewWidth: number
  previewHeight: number
  /** Rendition downloaded and stored when the GIF is picked (GIPHY keeps it under ~2 MB). */
  url: string
}

/** One page of GIF results. `nextOffset` is null when there are no more results. */
export type GifPage = {
  gifs: GifResult[]
  nextOffset: number | null
}

/** Searches GIFs; an empty query returns trending GIFs. */
export type GifSearchFunction = (params: {query: string; offset: number; signal?: AbortSignal}) => Promise<GifPage>

/** Minimal fetch signature, injectable for tests. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

const defaultFetch: FetchLike = (input, init) => fetch(input, init)

const GIPHY_API_URL = 'https://api.giphy.com/v1/gifs'
const PAGE_SIZE = 24

/**
 * Creates a GIPHY search function. Only the search words, paging and content rating are sent; no user or document
 * identifiers.
 */
export function createGiphySearch(apiKey: string, fetchImpl: FetchLike = defaultFetch) {
  const search: GifSearchFunction = async ({query, offset, signal}) => {
    const params = new URLSearchParams({
      api_key: apiKey,
      limit: String(PAGE_SIZE),
      offset: String(offset),
      rating: 'pg-13',
      bundle: 'messaging_non_clips',
    })
    if (query) params.set('q', query)
    const res = await fetchImpl(`${GIPHY_API_URL}/${query ? 'search' : 'trending'}?${params}`, {signal})
    if (!res.ok) throw new Error(`GIPHY request failed (${res.status})`)
    return parseGiphyResponse(await res.json())
  }
  return search
}

type GiphyRendition = {url?: string; width?: string; height?: string}

/** Normalizes a GIPHY search/trending response, dropping entries without usable renditions. */
export function parseGiphyResponse(body: any): GifPage {
  const data: any[] = Array.isArray(body?.data) ? body.data : []
  const gifs: GifResult[] = []
  for (const item of data) {
    const images = item?.images ?? {}
    const preview: GiphyRendition | undefined = images.fixed_width_downsampled ?? images.fixed_width
    const full: GiphyRendition | undefined = images.downsized ?? images.original
    if (!item?.id || !preview?.url || !full?.url) continue
    gifs.push({
      id: String(item.id),
      title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : 'GIF',
      previewUrl: preview.url,
      previewWidth: Number(preview.width) || 200,
      previewHeight: Number(preview.height) || 200,
      url: full.url,
    })
  }
  const pagination = body?.pagination
  const offset = Number(pagination?.offset) || 0
  const count = Number(pagination?.count) || data.length
  const total = Number(pagination?.total_count)
  const nextOffset = count > 0 && (!Number.isFinite(total) || offset + count < total) ? offset + count : null
  return {gifs, nextOffset}
}

/** Downloads the picked GIF so it can be stored like any uploaded image. */
export async function fetchGifFile(gif: GifResult, fetchImpl: FetchLike = defaultFetch) {
  const res = await fetchImpl(gif.url, {mode: 'cors'})
  if (!res.ok) throw new Error(`Could not download GIF (${res.status})`)
  const blob = await res.blob()
  const type = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/gif'
  const extension = type === 'image/webp' ? 'webp' : 'gif'
  const name = `${
    gif.title
      .replace(/[^\w\- ]+/g, '')
      .trim()
      .slice(0, 60) || 'gif'
  }.${extension}`
  return new File([blob], name, {type})
}
