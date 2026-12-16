import {Fragment, Schema, Slice} from '@tiptap/pm/model'
import {EditorState, Plugin} from '@tiptap/pm/state'
import {describe, expect, it} from 'vitest'
import {autolink} from './autolink'
import {PENDING_LINK_CLASS, pasteHandler, restoreBlockRangeSuffix} from './pasteHandler'

const schema = new Schema({
  nodes: {
    doc: {content: 'text*'},
    text: {group: 'inline'},
  },
  marks: {
    link: {
      attrs: {href: {default: null}},
      parseDOM: [{tag: 'a[href]'}],
      toDOM(mark) {
        return ['a', {href: mark.attrs.href}, 0]
      },
    },
  },
})

function createPasteView(...plugins: Plugin[]) {
  let state = EditorState.create({schema, plugins})
  const view = {
    get state() {
      return state
    },
    dispatch(tr: any) {
      state = state.apply(tr)
    },
  }
  return view as any
}

async function flushPasteHandler() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('restoreBlockRangeSuffix', () => {
  it('reattaches a [start:end] block range linkifyjs truncates', () => {
    const href = 'https://site.example/doc?v=ver#blockId'
    const full = 'https://site.example/doc?v=ver#blockId[20:52]'
    expect(restoreBlockRangeSuffix(href, full)).toBe(full)
  })

  it('reattaches a + expanded block-range marker', () => {
    const href = 'https://site.example/doc#blockId'
    const full = 'https://site.example/doc#blockId+'
    expect(restoreBlockRangeSuffix(href, full)).toBe(full)
  })

  it('is a no-op when href already has the full range', () => {
    const href = 'https://site.example/doc#blockId[20:52]'
    expect(restoreBlockRangeSuffix(href, href)).toBe(href)
  })

  it('does not pull trailing brackets into URLs without a fragment', () => {
    const href = 'https://site.example/doc'
    const full = 'https://site.example/doc[stuff]'
    expect(restoreBlockRangeSuffix(href, full)).toBe(href)
  })

  it('ignores trailing text that is not a block range', () => {
    const href = 'https://site.example/doc#blockId'
    const full = 'https://site.example/doc#blockId rest of paste'
    expect(restoreBlockRangeSuffix(href, full)).toBe(href)
  })

  it('returns href unchanged when fullText does not start with it', () => {
    const href = 'https://site.example/doc#blockId'
    const full = 'see https://site.example/doc#blockId[20:52]'
    expect(restoreBlockRangeSuffix(href, full)).toBe(href)
  })

  it('only consumes the block range, leaving following text untouched', () => {
    const href = 'https://site.example/doc#blockId'
    const full = 'https://site.example/doc#blockId[20:52] (was great!)'
    expect(restoreBlockRangeSuffix(href, full)).toBe('https://site.example/doc#blockId[20:52]')
  })
})

describe('pasteHandler', () => {
  it('uses the universal client to insert a pasted hm:// document URL as a titled link', async () => {
    const url = 'hm://abc/path'
    const universalClient = {
      request: async () => ({
        type: 'document',
        document: {
          content: [],
          metadata: {name: 'Doc Title'},
          path: '/path',
          version: 'version-cid',
        },
      }),
    }
    const plugin = pasteHandler({
      editor: {schema} as any,
      type: schema.marks.link,
      universalClient: universalClient as any,
      gwUrl: {get: () => 'https://hyper.media'} as any,
      checkWebUrl: async () => null,
    })
    const view = createPasteView(plugin)

    const handled = plugin.props.handlePaste?.(view, {} as any, new Slice(Fragment.from(schema.text(url)), 0, 0))

    expect(handled).toBe(true)
    await flushPasteHandler()
    expect(view.state.doc.textContent).toBe('Doc Title')
    expect(view.state.doc.nodeAt(0)?.marks[0]?.attrs.href).toBe(url)
  })

  it('does not treat multiple pasted hm:// URLs as one document link', async () => {
    const text = 'hm://abc/avatar-options\nhm://abc/autoplay-videos'
    const plugin = pasteHandler({
      editor: {schema} as any,
      type: schema.marks.link,
      universalClient: {
        request: async () => {
          throw new Error('multiple URLs should not resolve through the single-link paste flow')
        },
      } as any,
      gwUrl: {get: () => 'https://hyper.media'} as any,
      checkWebUrl: async () => null,
    })
    const view = createPasteView(plugin)

    const handled = plugin.props.handlePaste?.(view, {} as any, new Slice(Fragment.from(schema.text(text)), 0, 0))

    expect(handled).toBe(false)
    expect(view.state.doc.textContent).toBe('')
  })

  it('uses the universal client to insert a pasted hm:// comment URL as a titled link', async () => {
    const url = 'hm://commenter/comment-id'
    const universalClient = {
      request: async (_key: string, input: any) => {
        if (!input.path?.length) {
          return {
            type: 'document',
            document: {
              content: [],
              metadata: {name: 'Alice'},
              path: '',
              version: 'author-version',
            },
          }
        }
        return {
          type: 'comment',
          comment: {
            author: 'commenter',
            content: [{block: {type: 'Paragraph', text: 'Comment body text'}, children: []}],
            version: 'comment-version',
          },
        }
      },
    }
    const plugin = pasteHandler({
      editor: {schema} as any,
      type: schema.marks.link,
      universalClient: universalClient as any,
      gwUrl: {get: () => 'https://hyper.media'} as any,
      checkWebUrl: async () => null,
    })
    const view = createPasteView(plugin)

    const handled = plugin.props.handlePaste?.(view, {} as any, new Slice(Fragment.from(schema.text(url)), 0, 0))

    expect(handled).toBe(true)
    await flushPasteHandler()
    expect(view.state.doc.textContent).toBe('Comment from Alice')
    expect(view.state.doc.nodeAt(0)?.marks[0]?.attrs.href).toBe(url)
  })

  it('does not fall back to a shortened author UID for comment links', async () => {
    const url = 'hm://commenter/comment-id'
    const universalClient = {
      request: async (_key: string, input: any) => {
        if (!input.path?.length) {
          return {type: 'not-found'}
        }
        return {
          type: 'comment',
          comment: {
            author: 'z6Mklongauthoruid',
            content: [],
            version: 'comment-version',
          },
        }
      },
    }
    const plugin = pasteHandler({
      editor: {schema} as any,
      type: schema.marks.link,
      universalClient: universalClient as any,
      gwUrl: {get: () => 'https://hyper.media'} as any,
      checkWebUrl: async () => null,
    })
    const view = createPasteView(plugin)

    const handled = plugin.props.handlePaste?.(view, {} as any, new Slice(Fragment.from(schema.text(url)), 0, 0))

    expect(handled).toBe(true)
    await flushPasteHandler()
    expect(view.state.doc.textContent).toBe('Comment')
    expect(view.state.doc.nodeAt(0)?.marks[0]?.attrs.href).toBe(url)
  })

  it('resolves a site URL when no gateway-url stream is supplied', async () => {
    const url = 'https://seedteamtalks.hyper.media/design'
    const universalClient = {
      request: async () => ({
        type: 'document',
        document: {
          content: [],
          metadata: {name: 'Design'},
          path: '/design',
          version: 'design-version',
        },
      }),
    }
    const plugin = pasteHandler({
      editor: {schema} as any,
      type: schema.marks.link,
      universalClient: universalClient as any,
      domainResolver: async () => 'z6MksiteUid',
      checkWebUrl: async () => null,
    } as any)
    const view = createPasteView(plugin)

    const handled = plugin.props.handlePaste?.(view, {} as any, new Slice(Fragment.from(schema.text(url)), 0, 0))

    expect(handled).toBe(true)
    await flushPasteHandler()
    expect(view.state.doc.textContent).toBe('Design')
    expect(view.state.doc.nodeAt(0)?.marks[0]?.attrs.href).toBe('hm://z6MksiteUid/design')
  })

  it('resolves a custom-domain profile URL locally and inserts the profile name', async () => {
    const url = 'https://dream-machines-2.hyper.media/:profile/z6MkfopTfn1vwUZiPsFK82w8BTuV4ewV6zZKaU4sTtnuU5bt'
    const universalClient = {
      request: async (_key: string, input: any) => {
        expect(input.uid).toBe('z6MkfopTfn1vwUZiPsFK82w8BTuV4ewV6zZKaU4sTtnuU5bt')
        expect(input.path).toBeNull()
        return {
          type: 'document',
          document: {
            content: [],
            metadata: {name: 'Profile Name'},
            path: '',
            version: 'profile-version',
          },
        }
      },
    }
    const plugin = pasteHandler({
      editor: {schema} as any,
      type: schema.marks.link,
      universalClient: universalClient as any,
      domainResolver: async () => 'z6MksiteUid',
      gwUrl: {get: () => 'https://hyper.media'} as any,
      checkWebUrl: async () => null,
    })
    const view = createPasteView(plugin)

    const handled = plugin.props.handlePaste?.(view, {} as any, new Slice(Fragment.from(schema.text(url)), 0, 0))

    expect(handled).toBe(true)
    await flushPasteHandler()
    expect(view.state.doc.textContent).toBe('Profile Name')
    expect(view.state.doc.nodeAt(0)?.marks[0]?.attrs.href).toBe(
      'hm://z6MkfopTfn1vwUZiPsFK82w8BTuV4ewV6zZKaU4sTtnuU5bt/:profile',
    )
  })

  it('inserts a comment permalink as a link to the selected reply, not the document', async () => {
    // Real pasted-URL shape from the bug report: a site URL with ?panel=comments/<root>&reply=<reply>.
    const url =
      'https://seedteamtalks.hyper.media/tasks/something-s-wrong-with-navbar-alignment?panel=comments/z6Mkrootuid/z6FCroottsid&reply=z6Mkreplyuid/z6FCreplytsid'
    const universalClient = {
      request: async (_key: string, input: any) => {
        // The paste resolves to the reply comment hmId, so the request carries the
        // reply author uid and the reply tsid as its path.
        if (!input.path?.length) {
          return {
            type: 'document',
            document: {
              content: [],
              metadata: {name: 'Replier'},
              path: '',
              version: 'author-version',
            },
          }
        }
        return {
          type: 'comment',
          comment: {
            author: 'z6Mkreplyuid',
            content: [{block: {type: 'Paragraph', text: 'Reply body text'}, children: []}],
            version: 'reply-version',
          },
        }
      },
    }
    const plugin = pasteHandler({
      editor: {schema} as any,
      type: schema.marks.link,
      universalClient: universalClient as any,
      // No domainResolver: the comment id is self-contained and must resolve without site resolution.
      gwUrl: {get: () => 'https://hyper.media'} as any,
      checkWebUrl: async () => null,
    })
    const view = createPasteView(plugin)

    const handled = plugin.props.handlePaste?.(view, {} as any, new Slice(Fragment.from(schema.text(url)), 0, 0))

    expect(handled).toBe(true)
    await flushPasteHandler()
    expect(view.state.doc.textContent).toBe('Comment from Replier')
    // The link href is the reply comment, not the thread root and not the document.
    expect(view.state.doc.nodeAt(0)?.marks[0]?.attrs.href).toBe('hm://z6Mkreplyuid/z6FCreplytsid')
  })

  describe('pending links', () => {
    function deferred<T>() {
      let resolve!: (value: T) => void
      let reject!: (error: unknown) => void
      const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
      })
      return {promise, resolve, reject}
    }

    function pendingRanges(view: any, plugin: Plugin) {
      const decorations = plugin.getState(view.state) as any
      return decorations
        .find()
        .filter((d: any) => d.type.attrs?.class === PENDING_LINK_CLASS)
        .map((d: any) => [d.from, d.to])
    }

    function paste(plugin: Plugin, view: any, text: string) {
      return plugin.props.handlePaste?.(view, {} as any, new Slice(Fragment.from(schema.text(text)), 0, 0))
    }

    it('inserts a pasted web URL before the domain check finishes, marked as pending', async () => {
      const url = 'https://example.com/page'
      const check = deferred<null>()
      const plugin = pasteHandler({
        editor: {schema} as any,
        type: schema.marks.link,
        domainResolver: () => check.promise,
        gwUrl: {get: () => 'https://hyper.media'} as any,
        checkWebUrl: async () => null,
      })
      const view = createPasteView(plugin)
      const originalFetch = globalThis.fetch
      globalThis.fetch = (async () => new Response(null, {status: 200})) as any
      try {
        expect(paste(plugin, view, url)).toBe(true)

        // Synchronously visible as a link, before any network answer.
        expect(view.state.doc.textContent).toBe(url)
        expect(view.state.doc.nodeAt(0)?.marks[0]?.attrs.href).toBe(url)
        expect(pendingRanges(view, plugin)).toEqual([[0, url.length]])

        check.resolve(null)
        await flushPasteHandler()
        await flushPasteHandler()
        expect(view.state.doc.textContent).toBe(url)
        expect(pendingRanges(view, plugin)).toEqual([])
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    it('resolves a pasted web URL only once', async () => {
      const url = 'https://example.com/page'
      let resolverCalls = 0
      const plugin = pasteHandler({
        editor: {schema} as any,
        type: schema.marks.link,
        domainResolver: async () => {
          resolverCalls++
          return null
        },
        gwUrl: {get: () => 'https://hyper.media'} as any,
        checkWebUrl: async () => null,
      })
      const view = createPasteView(plugin)
      const originalFetch = globalThis.fetch
      let fetchCalls = 0
      globalThis.fetch = (async () => {
        fetchCalls++
        return new Response(null, {status: 200})
      }) as any
      try {
        paste(plugin, view, url)
        for (let i = 0; i < 5; i++) await flushPasteHandler()
        expect(resolverCalls).toBe(1)
        expect(fetchCalls).toBe(1)
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    it('upgrades a pending web URL in place once it resolves to a Hypermedia document', async () => {
      const url = 'https://site.example/design'
      const check = deferred<string>()
      const plugin = pasteHandler({
        editor: {schema} as any,
        type: schema.marks.link,
        universalClient: {
          request: async () => ({
            type: 'document',
            document: {content: [], metadata: {name: 'Design'}, path: '/design', version: 'v1'},
          }),
        } as any,
        domainResolver: () => check.promise,
        gwUrl: {get: () => 'https://hyper.media'} as any,
        checkWebUrl: async () => null,
      })
      const view = createPasteView(plugin)
      paste(plugin, view, url)
      // Text typed after the pasted link while it is pending stays after it.
      view.dispatch(view.state.tr.insertText(' and more', view.state.doc.content.size))

      check.resolve('z6MksiteUid')
      await flushPasteHandler()
      await flushPasteHandler()

      expect(view.state.doc.textContent).toBe('Design and more')
      expect(view.state.doc.nodeAt(0)?.marks[0]?.attrs.href).toBe('hm://z6MksiteUid/design')
      expect(pendingRanges(view, plugin)).toEqual([])
    })

    it('keeps the whole resolved title linked alongside the autolink plugin', async () => {
      // Autolink treats URL text turning into non-URL text as a link being edited away and
      // unlinks its last character, unless the replacement opts out.
      const blockSchema = new Schema({
        nodes: {
          doc: {content: 'paragraph+'},
          paragraph: {content: 'text*', group: 'block'},
          text: {group: 'inline'},
        },
        marks: {link: {attrs: {href: {default: null}}}},
      })
      const url = 'https://site.example/design'
      const plugin = pasteHandler({
        editor: {schema: blockSchema} as any,
        type: blockSchema.marks.link,
        universalClient: {
          request: async () => ({type: 'document', document: {content: [], metadata: {name: 'Design'}, version: 'v1'}}),
        } as any,
        domainResolver: async () => 'z6MksiteUid',
        gwUrl: {get: () => 'https://hyper.media'} as any,
        checkWebUrl: async () => null,
      })
      let state = EditorState.create({schema: blockSchema, plugins: [plugin, autolink({type: blockSchema.marks.link})]})
      const view = {
        get state() {
          return state
        },
        dispatch(tr: any) {
          state = state.apply(tr)
        },
      } as any
      plugin.props.handlePaste?.(view, {} as any, new Slice(Fragment.from(blockSchema.text(url)), 0, 0))
      await flushPasteHandler()
      await flushPasteHandler()

      const runs: string[] = []
      state.doc.firstChild!.forEach((node) => runs.push(`${node.text}|${node.marks[0]?.attrs.href ?? ''}`))
      expect(runs).toEqual(['Design|hm://z6MksiteUid/design'])
    })

    it('leaves a pending link alone when the user edited it before it resolved', async () => {
      const url = 'https://site.example/design'
      const check = deferred<string>()
      const plugin = pasteHandler({
        editor: {schema} as any,
        type: schema.marks.link,
        domainResolver: () => check.promise,
        gwUrl: {get: () => 'https://hyper.media'} as any,
        checkWebUrl: async () => null,
      })
      const view = createPasteView(plugin)
      paste(plugin, view, url)
      // Delete the last character of the pasted link.
      view.dispatch(view.state.tr.delete(url.length - 1, url.length))

      check.resolve('z6MksiteUid')
      await flushPasteHandler()
      await flushPasteHandler()

      expect(view.state.doc.textContent).toBe(url.slice(0, -1))
      expect(view.state.doc.nodeAt(0)?.marks[0]?.attrs.href).toBe(url)
      expect(pendingRanges(view, plugin)).toEqual([])
    })

    it('shows a pasted hm:// URL immediately and replaces it with the title', async () => {
      const url = 'hm://abc/path'
      const resource = deferred<any>()
      const plugin = pasteHandler({
        editor: {schema} as any,
        type: schema.marks.link,
        universalClient: {request: () => resource.promise} as any,
        gwUrl: {get: () => 'https://hyper.media'} as any,
        checkWebUrl: async () => null,
      })
      const view = createPasteView(plugin)
      paste(plugin, view, url)
      expect(view.state.doc.textContent).toBe(url)
      expect(pendingRanges(view, plugin)).toEqual([[0, url.length]])

      resource.resolve({type: 'document', document: {content: [], metadata: {name: 'Doc Title'}, version: 'v1'}})
      await flushPasteHandler()
      expect(view.state.doc.textContent).toBe('Doc Title')
      expect(view.state.doc.nodeAt(0)?.marks[0]?.attrs.href).toBe(url)
      expect(pendingRanges(view, plugin)).toEqual([])
    })

    it('keeps a pasted hm:// URL as a plain link when its resource cannot be loaded', async () => {
      const url = 'hm://abc/path'
      const plugin = pasteHandler({
        editor: {schema} as any,
        type: schema.marks.link,
        universalClient: {request: async () => Promise.reject(new Error('offline'))} as any,
        gwUrl: {get: () => 'https://hyper.media'} as any,
        checkWebUrl: async () => null,
      })
      const view = createPasteView(plugin)
      paste(plugin, view, url)
      await flushPasteHandler()
      expect(view.state.doc.textContent).toBe(url)
      expect(view.state.doc.nodeAt(0)?.marks[0]?.attrs.href).toBe(url)
      expect(pendingRanges(view, plugin)).toEqual([])
    })
  })
})
