import {extractCommentIdFromUrl, resolveHypermediaUrl, type DomainResolverFn} from '@seed-hypermedia/client'
import {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {getDocumentTitle} from '@shm/shared/content'
import type {UniversalClient} from '@shm/shared/universal-client'
import {
  commentIdToHmId,
  hmId,
  isHypermediaScheme,
  isPublicGatewayLink,
  packHmId,
  unpackHmId,
} from '@shm/shared/utils/entity-id-url'
import {StateStream} from '@shm/shared/utils/stream'
import {Editor} from '@tiptap/core'
import {Fragment, Mark, MarkType, Node as ProseMirrorNode, Slice} from '@tiptap/pm/model'
import {EditorState, Plugin, PluginKey} from '@tiptap/pm/state'
import {Decoration, DecorationSet, EditorView} from '@tiptap/pm/view'
import {find} from 'linkifyjs'
import {nanoid} from 'nanoid'
import {getLinkMenuItems} from '../../blocknote/core/extensions/LinkMenu/defaultLinkMenuItems'
import {linkMenuPluginKey} from '../../blocknote/core/extensions/LinkMenu/LinkMenuPlugin'

type PasteHandlerOptions = {
  universalClient?: UniversalClient
  domainResolver?: DomainResolverFn
  editor: Editor
  type: MarkType
  linkOnPaste?: boolean
  gwUrl: StateStream<string>
  checkWebUrl: (url: string) => Promise<any>
  /** When provided and a `hm://…#blockId[...]` URL is pasted into an empty
   * selection, this callback receives the resolved hm URL (with the resolved
   * version filled in when needed) so the host editor can insert an Embed
   * block instead of falling back to a link mark. */
  onPasteHypermediaBlockFragment?: (resolvedHmUrl: string) => void | boolean
}

/** Builds the hmId for a pasted comment URL, carrying the site origin as `hostname` so the
 * comment can be discovered from the site it was copied from. Gateway `/hm/…` URLs carry no
 * site identity, so their hostname stays null. */
function pastedCommentHmId(commentId: string, text: string): UnpackedHypermediaId {
  const commentHmId = commentIdToHmId(commentId)
  let hostname: string | null = null
  if (text.startsWith('http://') || text.startsWith('https://')) {
    try {
      const url = new URL(text)
      if (!url.pathname.startsWith('/hm/')) hostname = url.origin
    } catch {
      // ignore parse errors; hostname stays null
    }
  }
  return {...commentHmId, hostname}
}

const pastePluginKey = new PluginKey<DecorationSet>('handlePasteLink')

/** Class of the inline decoration on a pasted link whose Hypermedia resolution is still running. */
export const PENDING_LINK_CLASS = 'link-pending'

/** Finds the current range of a pending pasted link, following any edits made since the paste. */
function findPendingLink(state: EditorState, id: string): {from: number; to: number} | null {
  const deco = pastePluginKey.getState(state)?.find(undefined, undefined, (spec) => spec.pendingLinkId === id)[0]
  return deco ? {from: deco.from, to: deco.to} : null
}

export function pasteHandler(options: PasteHandlerOptions): Plugin {
  let pastePlugin = new Plugin({
    key: pastePluginKey,
    state: {
      init() {
        return DecorationSet.empty
      },
      apply(tr, set) {
        // Adjust pending-link decorations to changes made by the transaction
        set = set.map(tr.mapping, tr.doc)
        const pending = tr.getMeta(pastePluginKey)?.pendingLink
        if (pending?.add) {
          const {id, from, to} = pending.add
          set = set.add(tr.doc, [Decoration.inline(from, to, {class: PENDING_LINK_CLASS}, {pendingLinkId: id})])
        } else if (pending?.remove) {
          set = set.remove(set.find(undefined, undefined, (spec) => spec.pendingLinkId === pending.remove))
        }
        return set
      },
    },
    props: {
      decorations(state) {
        return this.getState(state)
      },
      transformPasted: (slice, view) => {
        // Add link marks to the pasted slice and return it to paste handlers
        const schema = view.state.schema
        const linkMarkType = options.type

        function addLinkMarksToFragment(fragment: Fragment, inCodeBlock: boolean = false): Fragment {
          const nodes: any[] = []

          fragment.forEach((node: any) => {
            const isCodeBlock = !!node.type?.spec?.code || node.type?.name === 'code-block'

            const isInCode = inCodeBlock || isCodeBlock

            if (node.type.name === 'text') {
              const text = node.text || ''

              if (isInCode) {
                nodes.push(schema.text(text)) // Don't add link marks to code blocks
                return
              }

              const links = find(text) || []

              if (links.length === 0) {
                nodes.push(node)
                return
              }

              // Build the content array with link marks
              let lastIndex = 0

              links.forEach((link: any) => {
                // Add text before the link to the content array
                if (link.start > lastIndex) {
                  const beforeText = text.slice(lastIndex, link.start)
                  if (beforeText) {
                    nodes.push(schema.text(beforeText, node.marks))
                  }
                }

                // Add the link to the content array
                const linkText = text.slice(link.start, link.end)
                if (linkText) {
                  const linkMark = linkMarkType.create({
                    href: link.href,
                  })
                  nodes.push(schema.text(linkText, [...node.marks, linkMark]))
                }

                lastIndex = link.end
              })

              // Add text after the link to the content array
              if (lastIndex < text.length) {
                const afterText = text.slice(lastIndex)
                if (afterText) {
                  nodes.push(schema.text(afterText, node.marks))
                }
              }
            } else if (node.content && node.content.size > 0) {
              // Process child content
              const transformedContent = addLinkMarksToFragment(node.content, isInCode)
              nodes.push(node.copy(transformedContent))
            } else {
              nodes.push(node)
            }
          })

          return Fragment.from(nodes)
        }

        // Return the transformed slice
        const transformedSlice = addLinkMarksToFragment(slice.content)
        return new Slice(transformedSlice, slice.openStart, slice.openEnd)
      },
      handlePaste: (view, _event, slice) => {
        const {state} = view
        const {selection} = state

        // Do not proceed if in code block.
        if (state.doc.resolve(selection.from).parent.type.spec.code) {
          return false
        }

        const pastedLinkMarks: Mark[] = []
        let textContent = ''

        slice.content.forEach((node) => {
          textContent += node.textContent

          node.marks.forEach((mark) => {
            if (mark.type.name === options.type.name) {
              pastedLinkMarks.push(mark)
            }
          })
        })

        textContent = textContent.trim()

        if (!textContent) {
          return false
        }

        const hasPastedLink = pastedLinkMarks.length > 0
        // const link = find(textContent).find(
        //   (item) => item.isLink && item.value === textContent,
        // )
        const matches = find(textContent)

        const candidate =
          matches.length === 1 &&
          // @ts-ignore
          matches[0].isLink &&
          // @ts-ignore
          textContent.trim().startsWith(matches[0].href)
            ? matches[0]
            : null
        const link = candidate
          ? {
              ...candidate,
              href: restoreBlockRangeSuffix(candidate.href, textContent.trim()),
            }
          : null

        const isSingleUrlText = !/\s/.test(textContent)
        // A comment URL names the comment, not the document it sits on, so pasting one links and
        // embeds the comment — the selected reply when the URL has one. A fragment means the URL
        // points at a block of the document itself, which stays the subject of the paste.
        const pastedCommentId =
          isSingleUrlText && !textContent.includes('#') ? extractCommentIdFromUrl(textContent) : null
        const unpackedHmId = pastedCommentId
          ? pastedCommentHmId(pastedCommentId, textContent)
          : isSingleUrlText && (isHypermediaScheme(textContent) || isPublicGatewayLink(textContent, options.gwUrl))
            ? unpackHmId(textContent)
            : null

        if (!selection.empty && options.linkOnPaste) {
          const pastedLink = unpackedHmId
            ? packHmId(unpackedHmId)
            : hasPastedLink
              ? // @ts-ignore
                pastedLinkMarks[0].attrs.href
              : link?.href || null
          if (pastedLink) {
            if (unpackedHmId) {
              options.editor
                .chain()
                .setMark(options.type, {
                  href: pastedLink,
                })
                .run()
            } else {
              let id = nanoid(8)
              options.editor
                .chain()
                .command(({tr}) => {
                  tr.setMeta('hmPlugin:uncheckedLink', id)
                  return true
                })
                .setMark(options.type, {
                  href: pastedLink,
                  id,
                })
                .run()
            }
            return true
          }
        }

        const firstChildIsText = slice.content.firstChild?.type.name === 'text'
        const firstChildContainsLinkMark = slice.content.firstChild?.marks.some(
          (mark) => mark.type.name === options.type.name,
        )

        // If transformPasted already added a link mark, skip further processing
        // unless we have a link that might need special handling (twitter, instagram, video, etc)
        // or a hypermedia URL that should be canonicalized into an hm:// link.
        if (
          firstChildIsText &&
          firstChildContainsLinkMark &&
          !(link && selection.empty && !unpackedHmId) &&
          !(selection.empty && unpackedHmId)
        ) {
          return false
        }

        if (selection.empty && unpackedHmId?.uid) {
          const normalizedHmUrl = packHmId(hmId(unpackedHmId.uid, unpackedHmId))
          if (!options.universalClient) {
            insertLink(view, normalizedHmUrl, normalizedHmUrl)
            showHmLinkMenu(view, normalizedHmUrl, {hmId: unpackHmId(normalizedHmUrl)})
            return true
          }

          // Show the link right away and swap in the title once the resource loads.
          const pendingId = insertLink(view, normalizedHmUrl, normalizedHmUrl, {pending: true})
          fetchResourceTitle(unpackedHmId, options.universalClient, unpackedHmId.blockRef)
            .then(({title, version, type}) => {
              // When blockRef is present, use the fetched version to ensure
              // we reference the specific version containing the block
              const resolvedVersion = unpackedHmId.blockRef && !unpackedHmId.version ? version : unpackedHmId.version
              const resolvedHmUrl = packHmId(hmId(unpackedHmId.uid, {...unpackedHmId, version: resolvedVersion}))
              // Block-fragment links → host can land them as Embed blocks.
              if (unpackedHmId.blockRef && options.onPasteHypermediaBlockFragment) {
                if (embedPendingLink(view, pendingId, normalizedHmUrl, resolvedHmUrl, options)) return
              }
              const displayText = title || resolvedHmUrl
              if (!settlePendingLink(view, pendingId, normalizedHmUrl, {text: displayText, href: resolvedHmUrl})) return
              showHmLinkMenu(view, resolvedHmUrl, {
                hmId: unpackHmId(resolvedHmUrl),
                title: title || undefined,
                type,
                latestVersion: version,
              })
            })
            .catch(() => {
              // Fallback: keep the link as pasted, without a resolved version or title.
              if (unpackedHmId.blockRef && options.onPasteHypermediaBlockFragment) {
                if (embedPendingLink(view, pendingId, normalizedHmUrl, normalizedHmUrl, options)) return
              }
              if (!settlePendingLink(view, pendingId, normalizedHmUrl, null)) return
              showHmLinkMenu(view, normalizedHmUrl, {hmId: unpackHmId(normalizedHmUrl)})
            })
          return true
        }

        // A web URL that may belong to a Hypermedia site. Insert it immediately as a pending
        // link; resolution runs in the background and upgrades it in place when it is a
        // Hypermedia resource. Typing never waits on the network.
        if (selection.empty && link && !unpackedHmId) {
          const pendingId = insertLink(view, link.href, link.href, {pending: true})
          view.dispatch(
            view.state.tr.scrollIntoView().setMeta(linkMenuPluginKey, {
              activate: true,
              link: link.href,
              items: getLinkMenuItems({isLoading: true, gwUrl: options.gwUrl}),
            }),
          )
          ;(async () => {
            try {
              const linkMetaResult = await resolveHypermediaUrl(link.href, {domainResolver: options.domainResolver})
              if (linkMetaResult?.hmId) {
                const fullHmUrl = packHmId(linkMetaResult.hmId)

                // If title or version is missing (e.g. domain store
                // resolution), fetch the resource for them.
                let title = linkMetaResult.title
                let type: 'Comment' | 'Document' = linkMetaResult.type === 'Comment' ? 'Comment' : 'Document'
                let latestVersion = linkMetaResult.hmId.version ?? null
                if ((!title || !latestVersion) && options.universalClient) {
                  try {
                    const fetched = await fetchResourceTitle(
                      linkMetaResult.hmId,
                      options.universalClient,
                      linkMetaResult.hmId.blockRef,
                    )
                    title = title || fetched.title
                    type = fetched.type || type
                    latestVersion = latestVersion ?? fetched.version
                  } catch {
                    // The link is still a Hypermedia link without its title.
                  }
                }

                if (!settlePendingLink(view, pendingId, link.href, {text: title || fullHmUrl, href: fullHmUrl})) return
                view.dispatch(
                  view.state.tr.setMeta(linkMenuPluginKey, {
                    activate: true,
                    ref: fullHmUrl,
                    items: getLinkMenuItems({
                      isLoading: false,
                      hmId: linkMetaResult.hmId,
                      sourceUrl: fullHmUrl,
                      title,
                      type,
                      gwUrl: options.gwUrl,
                      latestVersion,
                    }),
                  }),
                )
                return
              }
            } catch (err) {
              console.log('Error checking for hypermedia site:', err)
            }
            if (!settlePendingLink(view, pendingId, link.href, null)) return
            showWebLinkMenu(view, link, options)
          })()

          return true
        }

        return false
      },
    },
  })

  function checkMediaUrl(url: string): ['file' | 'image' | 'video' | 'web' | 'twitter' | 'instagram', string] {
    const matchResult = url.match(/[^/\\&\?]+\.\w{3,4}(?=([\?&].*$|$))/)
    if (matchResult) {
      const extensionArray = matchResult[0].split('.')
      const extension = extensionArray[extensionArray.length - 1]?.toLowerCase()

      if (extension && ['png', 'jpg', 'jpeg'].includes(extension)) {
        return ['image', matchResult[0]]
      } else if (extension && ['pdf', 'xml', 'csv'].includes(extension)) {
        return ['file', matchResult[0]]
      } else if (extension && ['mp4', 'webm', 'ogg'].includes(extension)) {
        return ['video', matchResult[0]]
      }
    } else if (['youtu.be', 'youtube', 'vimeo'].some((value) => url.includes(value))) {
      return ['video', '']
    } else if (['twitter', 'x.com'].some((value) => url.includes(value))) {
      return ['twitter', '']
    } else if (['instagram'].some((value) => url.includes(value))) {
      return ['instagram', '']
    }

    return ['web', '']
  }

  /** Shows the link menu for a pasted URL that is not a Hypermedia resource. */
  function showWebLinkMenu(view: EditorView, link: {href: string}, options: PasteHandlerOptions) {
    const [mediaCase, fileName] = checkMediaUrl(link.href)
    const media = mediaCase === 'web' ? undefined : mediaCase
    view.dispatch(
      view.state.tr.setMeta(linkMenuPluginKey, {
        link: link.href,
        items: getLinkMenuItems({
          isLoading: false,
          media,
          sourceUrl: mediaCase === 'image' || mediaCase === 'file' ? undefined : link.href,
          fileName: media ? fileName : undefined,
          gwUrl: options.gwUrl,
        }),
      }),
    )
  }

  /** Shows the link menu for a link that has been inserted as a Hypermedia link. */
  function showHmLinkMenu(
    view: EditorView,
    hmUrl: string,
    extra: {
      hmId: UnpackedHypermediaId | null
      title?: string
      type?: 'Comment' | 'Document'
      latestVersion?: string | null
    },
  ) {
    view.dispatch(
      view.state.tr.scrollIntoView().setMeta(linkMenuPluginKey, {
        activate: true,
        ref: hmUrl,
        items: getLinkMenuItems({
          isLoading: false,
          sourceUrl: hmUrl,
          gwUrl: options.gwUrl,
          ...extra,
        }),
      }),
    )
  }

  /** Inserts `text` linked to `href` at the cursor. With `pending`, the link is decorated as
   * unresolved and the returned id is later passed to {@link settlePendingLink}. */
  function insertLink(view: EditorView, text: string, href: string, opts?: {pending?: boolean}): string {
    const id = nanoid(8)
    const from = view.state.selection.from
    const to = from + text.length
    const tr = view.state.tr.insertText(text, from).addMark(from, to, options.type.create({href}))
    if (opts?.pending) tr.setMeta(pastePluginKey, {pendingLink: {add: {id, from, to}}})
    view.dispatch(tr.scrollIntoView())
    return id
  }

  /** Ends the pending state of a pasted link. When `replacement` is given and the user has not
   * edited or removed the link in the meantime, its text and href are replaced. Returns whether
   * the link is still in the document as pasted, so callers know whether to show its menu. */
  function settlePendingLink(
    view: EditorView,
    id: string,
    pastedHref: string,
    replacement: {text: string; href: string} | null,
  ): boolean {
    const range = findPendingLink(view.state, id)
    // The autolink plugin would treat URL text turning into a title as a link being edited away
    // and strip the mark from its last character.
    const tr = view.state.tr.setMeta(pastePluginKey, {pendingLink: {remove: id}}).setMeta('preventAutolink', true)
    const intact = !!range && isLinkIntact(view.state.doc, range, pastedHref)
    if (range && intact && replacement) {
      const marks = (view.state.doc.nodeAt(range.from)?.marks ?? []).filter((m) => m.type !== options.type)
      tr.replaceWith(
        range.from,
        range.to,
        view.state.schema.text(replacement.text, [...marks, options.type.create({href: replacement.href})]),
      )
    }
    view.dispatch(tr)
    return intact
  }

  /** Replaces an intact pending block-fragment link with an Embed block through the host editor.
   * Returns true when the paste is fully handled (embedded, or the link is gone). */
  function embedPendingLink(
    view: EditorView,
    id: string,
    pastedHref: string,
    resolvedHmUrl: string,
    options: PasteHandlerOptions,
  ): boolean {
    const range = findPendingLink(view.state, id)
    if (!range || !isLinkIntact(view.state.doc, range, pastedHref)) {
      view.dispatch(view.state.tr.setMeta(pastePluginKey, {pendingLink: {remove: id}}))
      return true
    }
    view.dispatch(view.state.tr.delete(range.from, range.to).setMeta(pastePluginKey, {pendingLink: {remove: id}}))
    if (options.onPasteHypermediaBlockFragment?.(resolvedHmUrl) !== false) return true
    insertLink(view, resolvedHmUrl, resolvedHmUrl)
    return true
  }

  /** True when the text in `range` is still exactly the pasted link, carrying its link mark. */
  function isLinkIntact(doc: ProseMirrorNode, range: {from: number; to: number}, href: string): boolean {
    if (doc.textBetween(range.from, range.to) !== href) return false
    let intact = true
    doc.nodesBetween(range.from, range.to, (node) => {
      if (node.isText && !node.marks.some((m) => m.type === options.type && m.attrs.href === href)) intact = false
    })
    return intact
  }

  return pastePlugin
}

// List normalization function
function getPastedNodes(parent: any, editor: any): any[] {
  const nodes: any[] = []

  parent.forEach((node: any) => {
    if (node.type.name === 'blockChildren') {
      const prevContainer = nodes.pop()
      if (prevContainer) {
        const container = editor.schema.nodes['blockNode'].create(
          prevContainer.attrs,
          prevContainer.content.addToEnd(node),
        )
        nodes.push(container)
      }
    } else if (node.type.name !== 'blockNode') {
      let nodeToInsert = node
      if (node.type.name === 'text') {
        nodeToInsert = editor.schema.nodes.paragraph.create({}, node)
      }
      const container = editor.schema.nodes['blockNode'].create(null, nodeToInsert)
      nodes.push(container)
    } else if (node.firstChild?.type.name === 'blockChildren') {
      const prevContainer = nodes.pop()
      if (prevContainer) {
        const container = editor.schema.nodes['blockNode'].create(
          prevContainer.attrs,
          prevContainer.content.addToEnd(node.firstChild!),
        )
        nodes.push(container)
      } else {
        nodes.push(node.firstChild!)
      }
    } else {
      nodes.push(node)
    }
  })

  return nodes
}

/**
 * Recover the trailing block-range fragment (`[start:end]` or `+`) that
 * linkifyjs drops when it tokenizes a Hypermedia URL.
 *
 * Hypermedia encodes a block range as `#blockId[start:end]` or `#blockId+`,
 * but `[`/`]` are RFC 3986 gen-delims and aren't allowed in a URL fragment
 * unencoded — linkifyjs ends the URL token at the `[`. Without this, pasting
 * `https://site.example/path#blockId[20:52]` resolves to a link/embed scoped
 * to the whole block instead of the highlighted range.
 *
 * Only re-attaches when `href` already has a fragment, so unrelated trailing
 * brackets in plain web URLs (e.g. markdown-style references) aren't pulled
 * into the URL.
 */
export function restoreBlockRangeSuffix(href: string, fullText: string): string {
  if (!fullText.startsWith(href)) return href
  if (href.indexOf('#') === -1) return href
  const remainder = fullText.slice(href.length)
  const match = remainder.match(/^(\[\d+:\d+\]|\+)/)
  return match ? href + match[0] : href
}

async function fetchResourceTitle(
  hmId: UnpackedHypermediaId,
  universalClient: UniversalClient,
  blockRef?: string | null,
) {
  const isProfile = hmId.path?.[0] === ':profile'
  const resource = await universalClient.request('Resource', isProfile ? {...hmId, path: null} : hmId)

  if (resource.type === 'document') {
    const doc = resource.document
    let title
    if (blockRef) {
      const block = doc.content.find((blockNode) => blockNode.block?.id === blockRef)
      if (block?.block?.type === 'Heading') {
        title = block.block.text
      }
    }
    return {
      title: title || getDocumentTitle(doc),
      version: doc.version || null,
      type: 'Document' as const,
    }
  }

  if (resource.type === 'comment') {
    const authorName = await fetchAuthorName(resource.comment.author, universalClient)
    return {
      title: authorName ? `Comment from ${authorName}` : 'Comment',
      version: resource.comment.version || null,
      type: 'Comment' as const,
    }
  }

  return {title: null, version: null, type: undefined}
}

async function fetchAuthorName(authorUid: string, universalClient: UniversalClient) {
  try {
    const authorResource = await universalClient.request('Resource', hmId(authorUid))
    if (authorResource.type !== 'document') return null
    const name = getDocumentTitle(authorResource.document)
    return name || null
  } catch (error) {
    return null
  }
}
