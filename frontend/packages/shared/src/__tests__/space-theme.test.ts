import {HMDocumentMetadataSchema} from '@seed-hypermedia/client/hm-types'
import {describe, expect, it} from 'vitest'
import {getSpaceThemeCssVars, resolveSpaceTheme, SPACE_THEME_DEFAULTS, THEME_FONT_STACKS} from '../space-theme'

describe('space theme metadata', () => {
  it('accepts the heading and body fonts', () => {
    const metadata = HMDocumentMetadataSchema.parse({theme: {fonts: {heading: 'serif', body: 'sans'}}})
    expect(metadata.theme).toEqual({fonts: {heading: 'serif', body: 'sans'}})
  })

  it('reads a font it does not know as unset, without failing the document', () => {
    const metadata = HMDocumentMetadataSchema.parse({name: 'Space', theme: {fonts: {heading: 'mono', body: 'serif'}}})
    expect(metadata.name).toBe('Space')
    expect(metadata.theme?.fonts?.heading).toBeUndefined()
    expect(metadata.theme?.fonts?.body).toBe('serif')
  })

  it('reads fonts that are not a map as unset, without failing the document', () => {
    const metadata = HMDocumentMetadataSchema.parse({name: 'Space', theme: {headerLayout: 'Center', fonts: 'serif'}})
    expect(metadata.name).toBe('Space')
    expect(metadata.theme).toEqual({headerLayout: 'Center', fonts: undefined})
  })

  it('keeps theme settings it does not know, so saving the theme does not drop them', () => {
    const metadata = HMDocumentMetadataSchema.parse({
      theme: {headerLayout: 'Center', fonts: {heading: 'serif', mono: 'plex'}, primaryColor: {light: '#237A66'}},
    })
    expect(metadata.theme).toEqual({
      headerLayout: 'Center',
      fonts: {heading: 'serif', mono: 'plex'},
      primaryColor: {light: '#237A66'},
    })
  })
})

describe('resolveSpaceTheme', () => {
  it('uses the defaults for a space with no theme', () => {
    expect(resolveSpaceTheme(undefined)).toEqual(SPACE_THEME_DEFAULTS)
    expect(resolveSpaceTheme(null)).toEqual(SPACE_THEME_DEFAULTS)
    expect(resolveSpaceTheme({headerLayout: 'Center'})).toEqual({fonts: {heading: 'sans', body: 'serif'}})
  })

  it('takes each setting the space chose and the default for the rest', () => {
    expect(resolveSpaceTheme({fonts: {heading: 'serif'}})).toEqual({fonts: {heading: 'serif', body: 'serif'}})
    expect(resolveSpaceTheme({fonts: {body: 'sans'}})).toEqual({fonts: {heading: 'sans', body: 'sans'}})
  })
})

describe('getSpaceThemeCssVars', () => {
  it('sets no variables for a space with no theme, so it renders as before', () => {
    expect(getSpaceThemeCssVars(undefined)).toEqual({})
    expect(getSpaceThemeCssVars({headerLayout: 'Center'})).toEqual({})
    expect(getSpaceThemeCssVars({fonts: {}})).toEqual({})
  })

  it('sets a variable only for each font the space chose', () => {
    expect(getSpaceThemeCssVars({fonts: {heading: 'serif'}})).toEqual({'--font-heading': THEME_FONT_STACKS.serif})
    expect(getSpaceThemeCssVars({fonts: {heading: 'serif', body: 'sans'}})).toEqual({
      '--font-heading': THEME_FONT_STACKS.serif,
      '--font-body': THEME_FONT_STACKS.sans,
    })
  })
})
