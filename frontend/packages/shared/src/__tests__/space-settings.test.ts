import {describe, expect, it} from 'vitest'
import {HMDocumentMetadataSchema} from '@seed-hypermedia/client/hm-types'
import {readSpaceContentWidth, readSpaceSettings, resolveDocumentDisplay} from '../space-settings'

describe('readSpaceSettings', () => {
  it('treats every absent key as on, so spaces published before the keys existed are unchanged', () => {
    expect(readSpaceSettings({})).toEqual({
      showConversations: true,
      showActivity: true,
      showDocumentBrowser: true,
      showCollectionControls: true,
    })
    expect(readSpaceSettings(undefined)).toEqual(readSpaceSettings({}))
  })

  it('only false turns a setting off', () => {
    expect(readSpaceSettings({showDocumentBrowser: false}).showDocumentBrowser).toBe(false)
    expect(readSpaceSettings({showDocumentBrowser: true}).showDocumentBrowser).toBe(true)
  })
})

describe('resolveDocumentDisplay', () => {
  it("applies the space's content width and outline over a document's older values", () => {
    const display = resolveDocumentDisplay(
      {contentWidth: 'S', showOutline: false},
      {contentWidth: 'L', showOutline: true},
    )
    expect(display.contentWidth).toBe('L')
    expect(display.showOutline).toBe(true)
  })

  it("reads the space's width from its theme first, then from the older top-level key", () => {
    const home = {theme: {contentWidth: 'L' as const}, contentWidth: 'S' as const}
    expect(readSpaceContentWidth(home)).toBe('L')
    expect(resolveDocumentDisplay({contentWidth: 'S'}, home).contentWidth).toBe('L')
    expect(readSpaceContentWidth({contentWidth: 'S'})).toBe('S')
    expect(readSpaceContentWidth({theme: {headerLayout: ''}})).toBeUndefined()
    expect(readSpaceContentWidth(undefined)).toBeUndefined()
  })

  it('reads an unknown theme width as unset, so the older key still applies', () => {
    const home = HMDocumentMetadataSchema.parse({theme: {contentWidth: 'XL'}, contentWidth: 'S'})
    expect(readSpaceContentWidth(home)).toBe('S')
  })

  it("keeps a document's own values where the space never set any", () => {
    const display = resolveDocumentDisplay({contentWidth: 'S', showOutline: false}, {name: 'Space'})
    expect(display.contentWidth).toBe('S')
    expect(display.showOutline).toBe(false)
  })

  it('shows activity tabs only when neither the document nor the space hides them', () => {
    expect(resolveDocumentDisplay({}, {}).showActivity).toBe(true)
    expect(resolveDocumentDisplay({}, {showActivity: false}).showActivity).toBe(false)
    expect(resolveDocumentDisplay({showActivity: false}, {showActivity: true}).showActivity).toBe(false)
  })

  it('falls back to the defaults before the home document loads', () => {
    expect(resolveDocumentDisplay(undefined, undefined)).toEqual({
      contentWidth: undefined,
      showOutline: true,
      showActivity: true,
    })
  })
})
