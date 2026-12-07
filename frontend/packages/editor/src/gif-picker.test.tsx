import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {useBlockNote} from './blocknote'
import {GifPicker, insertGifIntoEditor} from './gif-picker'
import type {GifResult, GifSearchFunction} from './giphy'
import {hmBlockSchema} from './schema'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

const gif = (id: string, title = `GIF ${id}`): GifResult => ({
  id,
  title,
  previewUrl: `https://media.giphy.com/${id}/preview.gif`,
  previewWidth: 200,
  previewHeight: 150,
  url: `https://media.giphy.com/${id}/downsized.gif`,
})

async function flush() {
  await act(async () => {
    await Promise.resolve()
  })
}

describe('GifPicker', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.useFakeTimers()
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.useRealTimers()
  })

  const tiles = () => Array.from(container.querySelectorAll<HTMLButtonElement>('button[title]'))

  function type(value: string) {
    const input = container.querySelector('input')!
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      setter.call(input, value)
      input.dispatchEvent(new Event('input', {bubbles: true}))
    })
  }

  it('shows trending GIFs, then debounced search results, and picks one', async () => {
    const search = vi.fn<GifSearchFunction>(async ({query}) => ({
      gifs: query ? [gif('cat-1', 'Cat'), gif('cat-2')] : [gif('trend')],
      nextOffset: null,
    }))
    const onSelect = vi.fn()
    act(() => root.render(<GifPicker search={search} onSelect={onSelect} />))
    await flush()

    expect(search).toHaveBeenCalledTimes(1)
    expect(search.mock.calls[0]![0]).toMatchObject({query: '', offset: 0})
    expect(tiles().map((t) => t.title)).toEqual(['GIF trend'])
    expect(container.textContent).toContain('Powered by GIPHY')

    type('c')
    type('cats')
    expect(search).toHaveBeenCalledTimes(1)
    await act(async () => {
      vi.advanceTimersByTime(400)
    })
    await flush()

    expect(search).toHaveBeenCalledTimes(2)
    expect(search.mock.calls[1]![0]).toMatchObject({query: 'cats', offset: 0})
    expect(tiles().map((t) => t.title)).toEqual(['Cat', 'GIF cat-2'])

    act(() => tiles()[0]!.click())
    await flush()
    expect(onSelect).toHaveBeenCalledWith(gif('cat-1', 'Cat'))
  })

  it('shows an empty state and recovers from errors with retry', async () => {
    let fail = true
    const search = vi.fn<GifSearchFunction>(async () => {
      if (fail) throw new Error('offline')
      return {gifs: [], nextOffset: null}
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    act(() => root.render(<GifPicker search={search} onSelect={() => {}} />))
    await flush()

    expect(container.textContent).toContain("Couldn't load GIFs.")
    fail = false
    const retry = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Try again')!
    act(() => retry.click())
    await flush()
    expect(container.textContent).toContain('No GIFs found')
  })
})

describe('insertGifIntoEditor', () => {
  function setup(blocks: any[]) {
    let editor!: ReturnType<typeof useBlockNote>
    const handleFileAttachment = vi.fn(async (file: File) => ({
      displaySrc: 'blob:gif-preview',
      fileBinary: new Uint8Array([1, 2, 3]),
      mediaRef: {draftId: 'd', mediaId: 'm', name: file.name, mime: file.type, size: file.size},
    }))
    function Harness() {
      editor = useBlockNote({blockSchema: hmBlockSchema, initialContent: blocks, handleFileAttachment} as any, [])
      return null
    }
    const root = createRoot(document.createElement('div'))
    act(() => root.render(<Harness />))
    const fetchImpl = vi.fn(async () => new Response(new Blob(['GIF89a'], {type: 'image/gif'})))
    return {editor, fetchImpl, handleFileAttachment, root}
  }

  it('turns the "/" block into an animated image block', async () => {
    const {editor, fetchImpl, handleFileAttachment, root} = setup([
      {id: 'slash', type: 'paragraph', content: [{type: 'text', text: '/', styles: {}}]},
    ])
    await act(async () => {
      expect(await insertGifIntoEditor(editor, gif('a', 'Party'), 'slash', fetchImpl)).toBe(true)
    })

    expect(handleFileAttachment.mock.calls[0]![0].type).toBe('image/gif')
    const [block] = editor.topLevelBlocks
    expect(block!.id).toBe('slash')
    expect(block!.type).toBe('image')
    expect(block!.props).toMatchObject({displaySrc: 'blob:gif-preview', name: 'Party.gif'})
    editor._tiptapEditor.destroy()
    act(() => root.unmount())
  })

  it('inserts after a block that already has text', async () => {
    const {editor, fetchImpl, root} = setup([
      {id: 'text', type: 'paragraph', content: [{type: 'text', text: 'Look at this', styles: {}}]},
    ])
    await act(async () => {
      await insertGifIntoEditor(editor, gif('a'), 'text', fetchImpl)
    })
    expect(editor.topLevelBlocks.map((b) => b.type).slice(0, 2)).toEqual(['paragraph', 'image'])
    editor._tiptapEditor.destroy()
    act(() => root.unmount())
  })
})
