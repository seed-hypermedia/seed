import {describe, expect, it} from 'vitest'
import {editorBlockToHMBlock} from './editorblock-to-hmblock'
import {HMBlockEmbedSchema, HMCollectionSettingsSchema} from './hm-types'
import {asQueryBlock, defaultCollectionSettings, parseCollectionSettings} from './collection-embed'
import {HM_SCHEMAS, validate} from './schema-engine'
import {hmBlockToEditorBlock} from './hmblock-to-editorblock'

const collection = {
  mode: 'Children',
  style: 'Card',
  columnCount: 3,
  banner: false,
  sort: [{term: 'created', reverse: true}],
  limit: 10,
  filters: [{type: 'Author', uid: 'alice'}],
  table: {columns: [{id: 'title', visible: true}]},
} as const

function originalEmbed() {
  return HMBlockEmbedSchema.parse({
    id: 'assets01',
    type: 'Embed',
    link: 'hm://studio/assets',
    attributes: {view: 'Collection', collection},
  })
}

describe('Collection embeds', () => {
  it('accepts the same saved block in the generated schema library', () => {
    expect(validate(HM_SCHEMAS['block/embed']!, originalEmbed())).toEqual([])
  })

  it('defaults to three columns of recently created children and keeps the address out of settings', () => {
    const defaults = defaultCollectionSettings()
    expect(defaults).toEqual({
      mode: 'Children',
      style: 'Card',
      columnCount: 3,
      banner: false,
      sort: [{term: 'created', reverse: true}],
    })
    expect(HMCollectionSettingsSchema.parse({...defaults, includes: [{}]})).toEqual(defaults)
    for (const columnCount of [0, 1.5, 4]) {
      expect(parseCollectionSettings(JSON.stringify({...defaults, columnCount}))).toBeNull()
    }
  })

  it('projects a live Query without modifying the saved block or a legacy Query', () => {
    const original = originalEmbed()
    original.link += '?v=old#block'
    const query = asQueryBlock(original)!
    expect(query).toMatchObject({
      id: original.id,
      type: 'Query',
      attributes: {
        style: 'Card',
        columnCount: 3,
        banner: false,
        table: collection.table,
        query: {
          includes: [{space: 'studio', path: 'assets', mode: 'Children'}],
          sort: collection.sort,
          limit: 10,
          filters: collection.filters,
        },
      },
    })
    expect(original.link).toBe('hm://studio/assets?v=old#block')
    expect(asQueryBlock(query)).toBe(query)
  })

  it('never applies an implicit source to an invalid embed', () => {
    const original = originalEmbed()
    for (const link of ['', 'hm:///assets', 'hm://c/reply', 'not a URL']) {
      expect(asQueryBlock({...original, link})).toBeNull()
    }
    expect(asQueryBlock({...original, attributes: {view: 'Collection'}})).toBeNull()
    expect(parseCollectionSettings('{')).toBeNull()
  })

  it('lets an editor recover from malformed collection JSON without running a query', () => {
    const editor = hmBlockToEditorBlock(originalEmbed())
    if (editor.type !== 'embed') throw new Error('Expected embed')
    editor.props.collection = '{'
    const restored = editorBlockToHMBlock(editor)
    expect(restored).toMatchObject({type: 'Embed', link: 'hm://studio/assets', attributes: {view: 'Collection'}})
    expect(asQueryBlock(restored)).toBeNull()
  })

  it('stores the source in the link and round trips the nested settings through a JSON editor prop', () => {
    const original = originalEmbed()
    const editor = hmBlockToEditorBlock(original)
    if (editor.type !== 'embed') throw new Error('Expected an embed')
    expect(JSON.parse(editor.props.collection!)).toEqual(collection)
    const restored = editorBlockToHMBlock(editor)
    expect(restored).toMatchObject(original)
    expect(restored).not.toHaveProperty('attributes.collection.includes')
  })

  it('keeps grid columns separate and drops collection settings when switching views', () => {
    const original = originalEmbed()
    original.attributes.childrenType = 'Grid'
    original.attributes.columnCount = 2
    const editor = hmBlockToEditorBlock(original)
    if (editor.type !== 'embed') throw new Error('Expected an embed')
    expect(editorBlockToHMBlock(editor)).toMatchObject(original)
    editor.props.view = 'Card'
    expect(editorBlockToHMBlock(editor)).not.toHaveProperty('attributes.collection')
    original.attributes.view = 'Card'
    expect(hmBlockToEditorBlock(original)).not.toHaveProperty('props.collection')
  })
})
