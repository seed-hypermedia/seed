// @vitest-environment jsdom
import {describe, expect, it} from 'vitest'
import {defaultCreateSpaceFormState, type CreateSpaceFormState} from '../create-space-form'
import {createSpaceMetadata} from '../create-space-platform'

function stateWith(overrides: Partial<CreateSpaceFormState>): CreateSpaceFormState {
  return {...defaultCreateSpaceFormState, ...overrides}
}

describe('createSpaceMetadata', () => {
  it('maps the collected form fields onto home-doc metadata', () => {
    const metadata = createSpaceMetadata(
      stateWith({
        name: 'My Space',
        contentWidth: 'M',
        showConversations: false,
        showActivity: false,
        showOutline: false,
        showDocumentBrowser: false,
        showCollectionControls: false,
      }),
      {},
    )
    expect(metadata).toEqual({
      name: 'My Space',
      showConversations: false,
      showActivity: false,
      showOutline: false,
      showDocumentBrowser: false,
      showCollectionControls: false,
      theme: {headerLayout: '', contentWidth: 'M'},
    })
  })

  it('writes the content width into the theme, not the older top-level key', () => {
    const metadata = createSpaceMetadata(stateWith({contentWidth: 'L'}), {})
    expect(metadata.theme?.contentWidth).toBe('L')
    expect(metadata).not.toHaveProperty('contentWidth')
  })

  it('stores the header-layout value from the layout table, not the form value', () => {
    expect(createSpaceMetadata(stateWith({headerLayout: 'horizontal'}), {}).theme).toEqual({
      headerLayout: '',
      contentWidth: 'M',
    })
    expect(createSpaceMetadata(stateWith({headerLayout: 'center'}), {}).theme).toEqual({
      headerLayout: 'Center',
      contentWidth: 'M',
    })
  })

  it('writes no fonts when they stay at the defaults, so the space keeps following them', () => {
    expect(createSpaceMetadata(stateWith({}), {}).theme).toEqual({headerLayout: '', contentWidth: 'M'})
  })

  it('writes only the fonts that differ from the defaults', () => {
    expect(createSpaceMetadata(stateWith({headingFont: 'serif'}), {}).theme).toEqual({
      headerLayout: '',
      contentWidth: 'M',
      fonts: {heading: 'serif'},
    })
    expect(
      createSpaceMetadata(stateWith({headerLayout: 'center', headingFont: 'serif', bodyFont: 'sans'}), {}).theme,
    ).toEqual({headerLayout: 'Center', contentWidth: 'M', fonts: {heading: 'serif', body: 'sans'}})
  })

  it('maps cover, logo and favicon from their CIDs', () => {
    const withImages = createSpaceMetadata(stateWith({}), {
      coverCid: 'bafcover',
      logoCid: 'bafylogo',
      faviconCid: 'bafyfav',
    })
    expect(withImages.cover).toBe('ipfs://bafcover')
    expect(withImages.seedExperimentalLogo).toBe('ipfs://bafylogo')
    expect(withImages.icon).toBe('ipfs://bafyfav')

    const withoutImages = createSpaceMetadata(stateWith({}), {})
    expect(withoutImages).not.toHaveProperty('cover')
    expect(withoutImages).not.toHaveProperty('seedExperimentalLogo')
    expect(withoutImages).not.toHaveProperty('icon')
  })

  it('adds only the image that has a CID', () => {
    const coverOnly = createSpaceMetadata(stateWith({}), {coverCid: 'bafcover'})
    expect(coverOnly.cover).toBe('ipfs://bafcover')
    expect(coverOnly).not.toHaveProperty('seedExperimentalLogo')
    expect(coverOnly).not.toHaveProperty('icon')
  })
})
