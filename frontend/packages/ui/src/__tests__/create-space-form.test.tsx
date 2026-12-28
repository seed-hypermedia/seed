// @vitest-environment jsdom
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {CreateSpaceForm, type CreateSpaceFormState} from '../create-space-form'
import {TooltipProvider} from '../tooltip'
;(globalThis as typeof globalThis & {React?: typeof React}).React = React

function renderForm(props: React.ComponentProps<typeof CreateSpaceForm>) {
  act(() => {
    root.render(
      <TooltipProvider>
        <CreateSpaceForm {...props} />
      </TooltipProvider>,
    )
  })
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  // jsdom has no object URLs; previews of picked images need one.
  URL.createObjectURL = vi.fn(() => 'blob:preview')
  URL.revokeObjectURL = vi.fn()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => {
    root.unmount()
  })
  container.remove()
})

function findButton(label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === label)
  if (!button) throw new Error(`Button "${label}" not found`)
  return button
}

function clickButton(label: string) {
  act(() => {
    findButton(label).dispatchEvent(new MouseEvent('click', {bubbles: true}))
  })
}

describe('CreateSpaceForm', () => {
  it('disables continue button until the space has a name', () => {
    renderForm({onComplete: () => {}})
    expect(findButton('Continue').disabled).toBe(true)

    act(() => {
      root.unmount()
    })
    root = createRoot(container)
    renderForm({onComplete: () => {}, initialState: {name: 'Alberti studio'}})
    expect(findButton('Continue').disabled).toBe(false)
  })

  it('walks through all three steps and completes with the collected state', () => {
    const onComplete = vi.fn()
    renderForm({onComplete, initialState: {name: 'Alberti studio'}})
    expect(container.textContent).toContain('Create your space')
    expect(container.textContent).toContain('Step 1/3')

    clickButton('Continue')
    expect(container.textContent).toContain('Add the main identity elements of your space')
    expect(container.textContent).toContain('Step 2/3')

    clickButton('Skip for now')
    expect(container.textContent).toContain('Collaboration & display')
    expect(container.textContent).toContain('Step 3/3')

    clickButton('Create space')
    expect(onComplete).toHaveBeenCalledOnce()
    const state = onComplete.mock.calls[0]?.[0] as CreateSpaceFormState
    expect(state.name).toBe('Alberti studio')
    expect(state.cover).toBeNull()
    expect(state.logo).toBeNull()
  })

  it('keeps continue on the identity step disabled until an image is added', () => {
    renderForm({onComplete: () => {}, initialState: {name: 'Alberti studio'}})
    clickButton('Continue')
    expect(findButton('Continue').disabled).toBe(true)
    expect(findButton('Skip for now').disabled).toBe(false)
  })

  it('previews the header with the space name until a logo replaces it', () => {
    renderForm({onComplete: () => {}, initialState: {name: 'Alberti studio'}})
    clickButton('Continue')
    expect(container.textContent).toContain('Without a logo, the header shows your space name and its initial.')
    expect(container.querySelector('img[alt="Space logo preview"]')).toBeNull()

    act(() => root.unmount())
    root = createRoot(container)
    const logo = new File(['logo'], 'logo.png', {type: 'image/png'})
    renderForm({onComplete: () => {}, initialState: {name: 'Alberti studio', logo}})
    clickButton('Continue')
    expect(container.textContent).toContain('Your logo replaces the space name in the header.')
    expect(container.querySelector('img[alt="Space logo preview"]')?.getAttribute('src')).toBe('blob:preview')
    expect(findButton('Continue').disabled).toBe(false)
  })

  it("previews a signed-in account's identicon instead of the initial", () => {
    renderForm({onComplete: () => {}, initialState: {name: 'Alberti studio'}, accountUid: 'z6MkOwner'})
    clickButton('Continue')
    expect(container.textContent).toContain('Without a logo, the header shows your space name and its icon.')
    expect(container.querySelector('svg[data-jdenticon-value="hm://z6MkOwner"]')).not.toBeNull()
  })

  it('switches activity tabs off with conversations and collects the display choices', () => {
    const onComplete = vi.fn()
    renderForm({onComplete, initialState: {name: 'Alberti studio'}})
    clickButton('Continue')
    clickButton('Skip for now')

    const toggle = (id: string) =>
      act(() => {
        container.querySelector<HTMLButtonElement>(`#${id}`)!.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })
    toggle('space-conversations')
    expect(container.querySelector<HTMLButtonElement>('#space-activity-tabs')!.disabled).toBe(true)
    toggle('space-show-outline')
    toggle('space-document-browser')
    toggle('space-collection-controls')

    clickButton('Create space')
    expect(onComplete.mock.calls[0]?.[0]).toMatchObject({
      showConversations: false,
      showActivity: false,
      showOutline: false,
      showDocumentBrowser: false,
      showCollectionControls: false,
    })
  })

  it('starts the fonts at the defaults and collects the picked ones', () => {
    const onComplete = vi.fn()
    renderForm({onComplete, initialState: {name: 'Alberti studio'}})
    clickButton('Continue')
    clickButton('Skip for now')

    const group = (label: string) => container.querySelector(`[role="radiogroup"][aria-label="${label}"]`)!
    const checked = (label: string) => group(label).querySelector('[aria-checked="true"]')!.textContent
    expect(checked('Heading font')).toBe('Sans')
    expect(checked('Body font')).toBe('Serif')

    const pick = (label: string, font: string) =>
      act(() => {
        Array.from(group(label).querySelectorAll<HTMLButtonElement>('[role="radio"]'))
          .find((radio) => radio.textContent === font)!
          .click()
      })
    pick('Heading font', 'Serif')
    pick('Body font', 'Sans')
    expect(checked('Heading font')).toBe('Serif')

    clickButton('Create space')
    expect(onComplete.mock.calls[0]?.[0]).toMatchObject({headingFont: 'serif', bodyFont: 'sans'})
  })

  it('goes back to the previous step and keeps what was entered', () => {
    renderForm({onComplete: () => {}, initialState: {name: 'Alberti studio'}})
    clickButton('Continue')
    clickButton('Back')
    expect(container.textContent).toContain('Step 1/3')
    expect(container.querySelector<HTMLInputElement>('#space-name')?.value).toBe('Alberti studio')
    expect(container.textContent).not.toContain('Back')
  })

  it('has no close button, since the panel closes by leaving it', () => {
    renderForm({onComplete: () => {}})
    expect(container.querySelector('[aria-label="Close"]')).toBeNull()
  })
})
