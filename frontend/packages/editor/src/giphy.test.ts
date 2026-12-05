import {describe, expect, it, vi} from 'vitest'
import {createGiphySearch, fetchGifFile, parseGiphyResponse} from './giphy'

const giphyItem = (id: string, title = 'Happy dance') => ({
  id,
  title,
  images: {
    fixed_width_downsampled: {url: `https://media.giphy.com/${id}/200w_d.gif`, width: '200', height: '150'},
    downsized: {url: `https://media.giphy.com/${id}/giphy-downsized.gif`, width: '480', height: '360'},
  },
})

describe('parseGiphyResponse', () => {
  it('normalizes results and computes the next page offset', () => {
    const page = parseGiphyResponse({
      data: [giphyItem('a'), {id: 'broken', images: {}}, giphyItem('b', '  ')],
      pagination: {offset: 0, count: 3, total_count: 10},
    })
    expect(page.gifs).toEqual([
      {
        id: 'a',
        title: 'Happy dance',
        previewUrl: 'https://media.giphy.com/a/200w_d.gif',
        previewWidth: 200,
        previewHeight: 150,
        url: 'https://media.giphy.com/a/giphy-downsized.gif',
      },
      expect.objectContaining({id: 'b', title: 'GIF'}),
    ])
    expect(page.nextOffset).toBe(3)
  })

  it('stops paging at the end of the results', () => {
    expect(
      parseGiphyResponse({data: [giphyItem('a')], pagination: {offset: 9, count: 1, total_count: 10}}).nextOffset,
    ).toBe(null)
    expect(parseGiphyResponse({data: []}).nextOffset).toBe(null)
  })
})

describe('createGiphySearch', () => {
  it('requests trending GIFs for an empty query and search results otherwise', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({data: [giphyItem('a')]})))
    const search = createGiphySearch('test-key', fetchImpl)

    await search({query: '', offset: 0})
    await search({query: 'cats', offset: 24})

    const trending = new URL(fetchImpl.mock.calls[0]![0])
    expect(trending.pathname).toBe('/v1/gifs/trending')
    expect(trending.searchParams.has('q')).toBe(false)

    const searched = new URL(fetchImpl.mock.calls[1]![0])
    expect(searched.pathname).toBe('/v1/gifs/search')
    expect(Object.fromEntries(searched.searchParams)).toEqual({
      api_key: 'test-key',
      q: 'cats',
      limit: '24',
      offset: '24',
      rating: 'pg-13',
      bundle: 'messaging_non_clips',
    })
  })

  it('rejects on HTTP errors', async () => {
    const search = createGiphySearch('k', async () => new Response('nope', {status: 429}))
    await expect(search({query: 'x', offset: 0})).rejects.toThrow('429')
  })
})

describe('fetchGifFile', () => {
  it('downloads the GIF as a named image file', async () => {
    const fetchImpl = vi.fn(async () => new Response(new Blob(['GIF89a'], {type: 'image/gif'})))
    const [gif] = parseGiphyResponse({data: [giphyItem('a', 'Happy dance!')]}).gifs
    const file = await fetchGifFile(gif!, fetchImpl)
    expect(fetchImpl).toHaveBeenCalledWith('https://media.giphy.com/a/giphy-downsized.gif', {mode: 'cors'})
    expect(file.name).toBe('Happy dance.gif')
    expect(file.type).toBe('image/gif')
  })
})
