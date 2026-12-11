// @vitest-environment jsdom
import {afterEach, describe, expect, it} from 'vitest'
// BlockNoteEditor must load before the HM schema, which depends on it through a cycle.
import {BlockNoteEditor} from '../../BlockNoteEditor'
import type {PartialBlock} from '../../Blocks/api/blockTypes'
import {hmBlockSchema} from '../../../../schema'
import {unpackHmId} from '@shm/shared/utils/entity-id-url'
import {StateStream} from '@shm/shared/utils/stream'
import {UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {getLinkMenuItems} from './defaultLinkMenuItems'

const editors: BlockNoteEditor<any>[] = []
afterEach(() => {
  for (const editor of editors) editor._tiptapEditor.destroy()
  editors.length = 0
})

function createEditor(): BlockNoteEditor<any> {
  const emptyParagraph: PartialBlock<any> = {id: 'p-empty', type: 'paragraph', content: undefined}
  const editor = new BlockNoteEditor({initialContent: [emptyParagraph], blockSchema: hmBlockSchema})
  editors.push(editor)
  return editor
}

const gwUrl: StateStream<string> = {get: () => 'https://hyper.media'} as any

function embedUrlAfterExecute(
  hmId: UnpackedHypermediaId,
  sourceUrl: string,
  itemKey: string,
  latestVersion?: string | null,
): string {
  const editor = createEditor()
  editor.setTextCursorPosition('p-empty')
  const items = getLinkMenuItems({
    isLoading: false,
    hmId,
    sourceUrl,
    title: 'Doc',
    type: 'Document',
    gwUrl,
    latestVersion,
  })
  const item = items.find((i) => i.key === itemKey)
  if (!item) throw new Error(`no menu item with key ${itemKey}`)
  item.execute(editor, sourceUrl)
  const embedBlock = editor.topLevelBlocks.find((b: any) => b.type === 'embed')
  if (!embedBlock) throw new Error('no embed block was inserted')
  return (embedBlock as any).props.url
}

describe('getLinkMenuItems embed url versioning', () => {
  it('hm:// paste flow: card/embed/embed-link follow latest with v + l', () => {
    const hmId = unpackHmId('hm://z6Mkuid/restaurant-ontology')!
    const sourceUrl = 'hm://z6Mkuid/restaurant-ontology'
    // The real pasteHandler passes the fetched current version as latestVersion.
    expect(embedUrlAfterExecute(hmId, sourceUrl, 'card', 'bafy-latest')).toBe(
      'hm://z6Mkuid/restaurant-ontology?v=bafy-latest&l',
    )
    expect(embedUrlAfterExecute(hmId, sourceUrl, 'embed', 'bafy-latest')).toBe(
      'hm://z6Mkuid/restaurant-ontology?v=bafy-latest&l',
    )
    expect(embedUrlAfterExecute(hmId, sourceUrl, 'embed-link', 'bafy-latest')).toBe(
      'hm://z6Mkuid/restaurant-ontology?v=bafy-latest&l',
    )
  })

  it('site URL flow: card keeps resolved header version with l', () => {
    const base = unpackHmId('hm://z6Mkuid/restaurant-ontology')!
    const hmId: UnpackedHypermediaId = {
      ...base,
      version: 'bafy-header',
      latest: true,
      hostname: 'https://pizza.hyper.media',
    }
    const sourceUrl = 'https://pizza.hyper.media/restaurant-ontology'
    expect(embedUrlAfterExecute(hmId, sourceUrl, 'card', 'bafy-header')).toBe(
      'hm://z6Mkuid/restaurant-ontology?v=bafy-header&l',
    )
  })

  it('domain-resolver doc: card pins to resolved latest version with l', () => {
    const base = unpackHmId('hm://z6Mkuid/restaurant-ontology')!
    const hmId: UnpackedHypermediaId = {
      ...base,
      version: null,
      latest: true,
      hostname: 'https://pizza.hyper.media',
    }
    const sourceUrl = 'https://pizza.hyper.media/restaurant-ontology'
    expect(embedUrlAfterExecute(hmId, sourceUrl, 'card', 'bafy-latest')).toBe(
      'hm://z6Mkuid/restaurant-ontology?v=bafy-latest&l',
    )
  })

  it('explicitly pinned: card keeps ?v=bafy-pinned without l', () => {
    const hmId = unpackHmId('hm://z6Mkuid/doc?v=bafy-pinned')!
    const sourceUrl = 'hm://z6Mkuid/doc?v=bafy-pinned'
    expect(embedUrlAfterExecute(hmId, sourceUrl, 'card', 'bafy-latest')).toBe('hm://z6Mkuid/doc?v=bafy-pinned')
  })

  it('explicitly pinned with l: card keeps ?v=bafy-pinned&l', () => {
    const hmId = unpackHmId('hm://z6Mkuid/doc?v=bafy-pinned&l')!
    const sourceUrl = 'hm://z6Mkuid/doc?v=bafy-pinned&l'
    expect(embedUrlAfterExecute(hmId, sourceUrl, 'card', 'bafy-latest')).toBe('hm://z6Mkuid/doc?v=bafy-pinned&l')
  })

  it('block ref pinned: embed keeps ?v=bafy-pinned#blk1', () => {
    const hmId = unpackHmId('hm://z6Mkuid/doc?v=bafy-pinned#blk1')!
    const sourceUrl = 'hm://z6Mkuid/doc?v=bafy-pinned#blk1'
    expect(embedUrlAfterExecute(hmId, sourceUrl, 'embed', 'bafy-latest')).toBe('hm://z6Mkuid/doc?v=bafy-pinned#blk1')
  })

  it('domain-resolver site URL block ref: embed pins to resolved latest version', () => {
    const base = unpackHmId('hm://z6Mkuid/doc#blk1')!
    const hmId: UnpackedHypermediaId = {...base, version: null, latest: false, hostname: 'https://site.example'}
    const sourceUrl = 'https://site.example/doc#blk1'
    expect(embedUrlAfterExecute(hmId, sourceUrl, 'embed', 'bafy-latest')).toBe('hm://z6Mkuid/doc?v=bafy-latest#blk1')
  })

  it('gateway/unversioned hm block ref: embed pins to resolved latest version', () => {
    const hmId = unpackHmId('hm://z6Mkuid/doc#blk1')!
    const sourceUrl = 'hm://z6Mkuid/doc#blk1'
    expect(embedUrlAfterExecute(hmId, sourceUrl, 'embed', 'bafy-latest')).toBe('hm://z6Mkuid/doc?v=bafy-latest#blk1')
  })

  it('latest-flagged pinned block ref: embed keeps the pinned version without l', () => {
    const hmId = unpackHmId('hm://z6Mkuid/doc?v=bafy-pinned&l#blk1')!
    const sourceUrl = 'hm://z6Mkuid/doc?v=bafy-pinned&l#blk1'
    expect(embedUrlAfterExecute(hmId, sourceUrl, 'embed', 'bafy-latest')).toBe('hm://z6Mkuid/doc?v=bafy-pinned#blk1')
  })
})
