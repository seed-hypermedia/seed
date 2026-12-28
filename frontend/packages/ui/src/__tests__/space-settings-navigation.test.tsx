// @vitest-environment jsdom
import type {HMDocument, HMMetadata, HMNavigationItem} from '@seed-hypermedia/client/hm-types'
import {hmId} from '@shm/shared'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

// The publish call, which each platform supplies, and the search that needs a backend.
const mutateAsync = vi.hoisted(() => vi.fn())
// Picking a document needs search; a button stands in that picks the Team document.
vi.mock('../hm-doc-url-input', () => ({
  HMDocURLInput: ({onUpdate}: {onUpdate: (link: string, title?: string) => void}) => (
    <button type="button" onClick={() => onUpdate('hm://space/team', 'Team')}>
      Pick Team
    </button>
  ),
}))
// Every linked document is titled "Team".
vi.mock('@shm/shared/models/entity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@shm/shared/models/entity')>()),
  useResource: () => ({data: {type: 'document', document: {metadata: {name: 'Team'}}}}),
}))

import {
  getNavigationPreviewItems,
  HeaderAddLink,
  MAX_NAV_LINKS,
  SpaceSettingsNavigation,
} from '../space-settings-navigation'
import {EditNavPanePlacementContext} from '../site-header'
import {TooltipProvider} from '../tooltip'

function navLink(id: string): HMNavigationItem {
  return {id, type: 'Link', text: `Link ${id}`, link: `hm://space/${id}`}
}

function homeWithLinks(items: HMNavigationItem[]) {
  return {
    metadata: {name: 'Space'},
    detachedBlocks: {
      navigation: {
        block: {id: 'navigation', type: 'Group'} as any,
        children: items.map((item) => ({block: {id: item.id, type: 'Link', text: item.text, link: item.link} as any})),
      },
    },
  } as unknown as HMDocument
}

/** The metadata a save would publish, given what is published at that moment. */
function savedMetadata(published: HMMetadata = {name: 'Space'}) {
  return mutateAsync.mock.calls[0]![0].updateMetadata(published)
}

let root: Root
let container: HTMLDivElement

function renderTab(home: HMDocument) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root.render(
      <TooltipProvider>
        <SpaceSettingsNavigation
          siteId={hmId('space')}
          document={home}
          updateHome={{mutateAsync, isPending: false}}
          onDirtyChange={() => {}}
        />
      </TooltipProvider>,
    )
  })
}

function button(label: string) {
  return Array.from(container.querySelectorAll('button')).find(
    (el) => el.textContent?.trim() === label || el.getAttribute('aria-label') === label,
  )!
}

beforeEach(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as any
  mutateAsync.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
})

describe('getNavigationPreviewItems', () => {
  it('prepends Home without modifying persisted navigation items', () => {
    const configured: HMNavigationItem[] = [{id: 'about', type: 'Link', text: 'About', link: 'hm://about'}]

    const preview = getNavigationPreviewItems(configured)

    expect(preview.map((item) => item.text)).toEqual(['Home', 'About'])
    expect(configured.map((item) => item.text)).toEqual(['About'])
  })
})

describe('SpaceSettingsNavigation', () => {
  it('lets a link be added below the limit', () => {
    renderTab(homeWithLinks([navLink('a')]))
    expect(button('Add a link').disabled).toBe(false)
  })

  it('stops adding links once the top bar is full', () => {
    renderTab(homeWithLinks(Array.from({length: MAX_NAV_LINKS}, (_, i) => navLink(String(i)))))
    expect(button('Add a link').disabled).toBe(true)
  })

  it('removes a link with its x and saves the bar without it', async () => {
    renderTab(homeWithLinks([navLink('a'), navLink('b')]))

    act(() => button('Remove Link a').click())
    await act(async () => button('Save').click())

    expect(mutateAsync).toHaveBeenCalledTimes(1)
    const {navigation} = mutateAsync.mock.calls[0]![0]
    const metadata = savedMetadata()
    expect(navigation.map((item: HMNavigationItem) => item.id)).toEqual(['b'])
    // Untouched display settings stay unwritten, so they do not start
    // overriding every document in the space.
    expect(metadata).not.toHaveProperty('contentWidth')
    expect(metadata).not.toHaveProperty('showOutline')
  })

  it('saves the outline setting for the whole space when it changes', async () => {
    renderTab(homeWithLinks([]))

    const outline = container.querySelector<HTMLButtonElement>('#space-show-outline')!
    act(() => outline.click())
    await act(async () => button('Save').click())

    expect(savedMetadata()).toMatchObject({showOutline: false})
  })

  describe('fonts', () => {
    const fontGroup = (label: string) => container.querySelector(`[role="radiogroup"][aria-label="${label}"]`)!
    function pickFont(label: string, font: string) {
      const option = Array.from(fontGroup(label).querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
        (el) => el.textContent === font,
      )!
      act(() => option.click())
    }
    const fontShown = (label: string) => fontGroup(label).querySelector('[aria-checked="true"]')!.textContent

    it('shows the default fonts for a space that never picked any', () => {
      renderTab(homeWithLinks([]))
      expect(fontShown('Heading font')).toBe('Sans')
      expect(fontShown('Body font')).toBe('Serif')
    })

    it('shows the fonts the space picked', () => {
      renderTab({...homeWithLinks([]), metadata: {name: 'Space', theme: {fonts: {heading: 'serif', body: 'sans'}}}})
      expect(fontShown('Heading font')).toBe('Serif')
      expect(fontShown('Body font')).toBe('Sans')
    })

    it('saves only the font that was picked, keeping the rest of the theme', async () => {
      const published = {name: 'Space', theme: {headerLayout: 'Center' as const, primaryColor: {light: '#237A66'}}}
      renderTab({...homeWithLinks([]), metadata: published})
      pickFont('Heading font', 'Serif')
      expect(fontShown('Heading font')).toBe('Serif')
      await act(async () => button('Save').click())

      expect(savedMetadata(published).theme).toEqual({
        headerLayout: 'Center',
        primaryColor: {light: '#237A66'},
        fonts: {heading: 'serif'},
      })
    })

    it('writes no fonts when the owner saves other changes', async () => {
      renderTab(homeWithLinks([navLink('a')]))
      act(() => button('Remove Link a').click())
      await act(async () => button('Save').click())
      expect(savedMetadata().theme).not.toHaveProperty('fonts')
    })

    it('has nothing to save once the picked font is back to the current one', () => {
      renderTab(homeWithLinks([]))
      pickFont('Body font', 'Sans')
      expect(button('Save').disabled).toBe(false)
      pickFont('Body font', 'Serif')
      expect(button('Save').disabled).toBe(true)
    })
  })

  describe('content width', () => {
    const widths = ['Small', 'Medium', 'Large']
    const widthTrigger = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('[role="combobox"]')).find((el) =>
        widths.includes(el.textContent ?? ''),
      )!
    async function pickWidth(label: string) {
      act(() => {
        widthTrigger().focus()
        widthTrigger().dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}))
      })
      const option = await vi.waitFor(() => {
        const found = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
          (el) => el.textContent === label,
        )
        if (!found) throw new Error(`no ${label} option`)
        return found
      })
      act(() => option.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true})))
    }

    it("shows the space's theme width over the older top-level one", () => {
      renderTab({...homeWithLinks([]), metadata: {name: 'Space', contentWidth: 'S', theme: {contentWidth: 'L'}}})
      expect(widthTrigger().textContent).toBe('Large')
    })

    it('shows the older top-level width while the theme has none', () => {
      renderTab({...homeWithLinks([]), metadata: {name: 'Space', contentWidth: 'S'}})
      expect(widthTrigger().textContent).toBe('Small')
    })

    it('saves a picked width into the theme and removes the older top-level key', async () => {
      const published = {name: 'Space', contentWidth: 'S' as const, theme: {headerLayout: '' as const}}
      renderTab({...homeWithLinks([]), metadata: published})
      await pickWidth('Large')
      expect(widthTrigger().textContent).toBe('Large')
      await act(async () => button('Save').click())

      const metadata = savedMetadata(published)
      expect(metadata.theme).toEqual({headerLayout: '', contentWidth: 'L'})
      // Present but undefined, so the save publishes the key's removal.
      expect(metadata).toHaveProperty('contentWidth', undefined)
    })
  })

  it('moves a link onto the row a finger drags it to', async () => {
    renderTab(homeWithLinks([navLink('a'), navLink('b'), navLink('c')]))
    const rowC = container.querySelector('[data-nav-item-id="c"]')!
    document.elementFromPoint = () => rowC
    const handle = container.querySelector('[data-nav-item-id="a"] .cursor-grab') as HTMLElement
    handle.setPointerCapture = vi.fn()
    function pointer(type: string, clientX = 0, clientY = 0) {
      const event = new MouseEvent(type, {bubbles: true, clientX, clientY})
      Object.defineProperties(event, {pointerType: {value: 'touch'}, pointerId: {value: 1}})
      act(() => {
        handle.dispatchEvent(event)
      })
    }
    // The floating copy goes on the body, outside the tab.
    const floatingCopy = () => document.querySelector<HTMLElement>('[data-nav-item-id="a"][aria-hidden="true"]')

    pointer('pointerdown', 10, 20)
    expect(floatingCopy()?.textContent).toContain('Link a')
    pointer('pointermove', 15, 60)
    expect(floatingCopy()?.style.transform).toBe('translate(5px, 40px)')
    expect(rowC.className).toContain('ring-2')
    pointer('pointerup', 15, 60)
    expect(floatingCopy()).toBeNull()
    await act(async () => button('Save').click())

    expect(mutateAsync.mock.calls[0]![0].navigation.map((item: HMNavigationItem) => item.id)).toEqual(['b', 'c', 'a'])
  })

  it('keeps dragging with the first finger when a second one touches another row', async () => {
    renderTab(homeWithLinks([navLink('a'), navLink('b'), navLink('c')]))
    const rowC = container.querySelector('[data-nav-item-id="c"]')!
    document.elementFromPoint = () => rowC
    const firstHandle = container.querySelector('[data-nav-item-id="a"] .cursor-grab') as HTMLElement
    const secondHandle = container.querySelector('[data-nav-item-id="b"] .cursor-grab') as HTMLElement
    firstHandle.setPointerCapture = vi.fn()
    secondHandle.setPointerCapture = vi.fn()
    function pointer(handle: HTMLElement, type: string, pointerId: number) {
      const event = new MouseEvent(type, {bubbles: true})
      Object.defineProperties(event, {pointerType: {value: 'touch'}, pointerId: {value: pointerId}})
      act(() => {
        handle.dispatchEvent(event)
      })
    }
    const floatingCopies = () => document.querySelectorAll('[aria-hidden="true"][data-nav-item-id]')

    pointer(firstHandle, 'pointerdown', 1)
    pointer(secondHandle, 'pointerdown', 2)
    expect(floatingCopies()).toHaveLength(1)

    pointer(secondHandle, 'pointerup', 2)
    expect(floatingCopies()).toHaveLength(1)

    pointer(firstHandle, 'pointerup', 1)
    expect(floatingCopies()).toHaveLength(0)
    await act(async () => button('Save').click())

    expect(mutateAsync.mock.calls[0]![0].navigation.map((item: HMNavigationItem) => item.id)).toEqual(['b', 'c', 'a'])
  })

  it('drops the floating row and keeps the order when the system cancels a finger drag', () => {
    renderTab(homeWithLinks([navLink('a'), navLink('b')]))
    const handle = container.querySelector('[data-nav-item-id="a"] .cursor-grab') as HTMLElement
    handle.setPointerCapture = vi.fn()
    function pointer(type: string) {
      const event = new MouseEvent(type, {bubbles: true})
      Object.defineProperties(event, {pointerType: {value: 'touch'}, pointerId: {value: 1}})
      act(() => {
        handle.dispatchEvent(event)
      })
    }

    pointer('pointerdown')
    pointer('pointercancel')

    expect(document.querySelector('[aria-hidden="true"][data-nav-item-id]')).toBeNull()
    expect(button('Save').disabled).toBe(true)
  })

  it('previews the logo in place of the icon and name, as the header shows it', () => {
    renderTab({...homeWithLinks([]), metadata: {name: 'Space', seedExperimentalLogo: 'ipfs://logo'}} as HMDocument)

    expect(container.querySelector('img[alt="Space"]')?.getAttribute('src')).toContain('logo')
    expect(container.textContent).not.toContain('Space')
  })

  it('previews the name when the space has no logo', () => {
    renderTab(homeWithLinks([]))

    expect(container.querySelector('img[alt="Space"]')).toBeNull()
    expect(container.textContent).toContain('Space')
  })

  it('keeps metadata published since the tab opened', async () => {
    renderTab(homeWithLinks([]))

    const outline = container.querySelector<HTMLButtonElement>('#space-show-outline')!
    act(() => outline.click())
    await act(async () => button('Save').click())

    expect(savedMetadata({siteUrl: 'https://concurrent.example', theme: {headerLayout: 'Center'}})).toMatchObject({
      siteUrl: 'https://concurrent.example',
      showOutline: false,
    })
  })

  it('reports unsaved edits, and none once it closes', () => {
    const onDirtyChange = vi.fn()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => {
      root.render(
        <TooltipProvider>
          <SpaceSettingsNavigation
            siteId={hmId('space')}
            document={homeWithLinks([navLink('a')])}
            updateHome={{mutateAsync, isPending: false}}
            onDirtyChange={onDirtyChange}
          />
        </TooltipProvider>,
      )
    })
    act(() => button('Remove Link a').click())
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    act(() => root.unmount())
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
    root = createRoot(container)
  })
})

describe('Add link dialog', () => {
  // The dialog renders in a portal, outside the tab's container.
  function dialogButton(label: string) {
    return Array.from(document.body.querySelectorAll('button')).find((el) => el.textContent?.trim() === label)!
  }
  function type(input: HTMLInputElement, value: string) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', {bubbles: true}))
  }
  function addExternalLink(url: string, name: string) {
    act(() => button('Add a link').click())
    act(() => document.querySelector<HTMLButtonElement>('button[role="radio"][value="external"]')!.click())
    act(() => type(document.querySelector<HTMLInputElement>('input[aria-label="URL"]')!, url))
    act(() => type(document.querySelector<HTMLInputElement>('#nav-link-name')!, name))
  }

  it('opens without focusing a field, so a phone keyboard stays closed', () => {
    renderTab(homeWithLinks([]))

    act(() => button('Add a link').click())

    expect(document.activeElement?.tagName).not.toBe('INPUT')
    expect(document.activeElement?.closest('[role="dialog"]')).not.toBeNull()
  })

  it('adds an external link, completing a bare domain to a web address', async () => {
    renderTab(homeWithLinks([]))

    addExternalLink('behance.net/alberti', 'Portfolio')
    act(() => dialogButton('Add link').click())
    await act(async () => button('Save').click())

    expect(mutateAsync.mock.calls[0]![0].navigation).toEqual([
      expect.objectContaining({text: 'Portfolio', link: 'https://behance.net/alberti'}),
    ])
  })

  it('explains an invalid URL once the owner leaves the field', () => {
    renderTab(homeWithLinks([]))

    addExternalLink('not a url', 'Portfolio')
    const input = document.querySelector<HTMLInputElement>('input[aria-label="URL"]')!
    expect(document.body.textContent).not.toContain('Enter a valid web address')

    act(() => {
      input.focus()
      input.blur()
    })

    expect(document.body.textContent).toContain('Enter a valid web address')
  })

  it('enables Save link only once the edited link differs', () => {
    renderTab(homeWithLinks([navLink('a')]))

    act(() => button('Edit Link a').click())
    expect(dialogButton('Save link').disabled).toBe(true)

    act(() => type(document.querySelector<HTMLInputElement>('#nav-link-name')!, 'About'))
    expect(dialogButton('Save link').disabled).toBe(false)
  })

  it('keeps Add link disabled until the URL is a web address', () => {
    renderTab(homeWithLinks([]))

    addExternalLink('not a url', 'Portfolio')

    expect(dialogButton('Add link').disabled).toBe(true)
  })
})

describe('Top bar links control', () => {
  function renderControl(home: HMDocument, placement: 'header' | 'menu' = 'header') {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => {
      root.render(
        <TooltipProvider>
          <EditNavPanePlacementContext.Provider value={placement}>
            <HeaderAddLink siteId={hmId('space')} document={home} updateHome={{mutateAsync, isPending: false}} />
          </EditNavPanePlacementContext.Provider>
        </TooltipProvider>,
      )
    })
  }
  // Dialogs render in a portal, outside the control's container. The last match is in the topmost dialog.
  function dialogButton(label: string) {
    return Array.from(document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button'))
      .filter((el) => el.textContent?.trim() === label || el.getAttribute('aria-label') === label)
      .at(-1) as HTMLButtonElement
  }
  function dialogTitles() {
    return Array.from(document.querySelectorAll('[role="dialog"] h2, [role="alertdialog"] h2')).map(
      (h) => h.textContent,
    )
  }
  function type(input: HTMLInputElement, value: string) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', {bubbles: true}))
  }
  function addExternalLink(url: string, name: string) {
    act(() => document.querySelector<HTMLButtonElement>('button[role="radio"][value="external"]')!.click())
    act(() => type(document.querySelector<HTMLInputElement>('input[aria-label="URL"]')!, url))
    act(() => type(document.querySelector<HTMLInputElement>('#nav-link-name')!, name))
  }
  function publishedIds() {
    return mutateAsync.mock.calls[0]![0].navigation.map((item: HMNavigationItem) => item.id)
  }

  it('offers Add link on an empty bar, and publishes the new link straight away', async () => {
    renderControl(homeWithLinks([]))

    act(() => button('Add link').click())
    addExternalLink('example.com', 'Example')
    await act(async () => dialogButton('Add link').click())

    expect(mutateAsync).toHaveBeenCalledTimes(1)
    expect(mutateAsync.mock.calls[0]![0].navigation).toEqual([
      expect.objectContaining({text: 'Example', link: 'https://example.com'}),
    ])
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('starts a new link at a document, and says where each kind of link opens', () => {
    renderControl(homeWithLinks([]))
    act(() => button('Add link').click())

    expect(document.querySelector('button[role="radio"][value="document"]')?.getAttribute('aria-checked')).toBe('true')
    expect(document.body.textContent).toContain('Pick a document above')
    act(() => dialogButton('Pick Team').click())
    expect(document.body.textContent).toContain('Opens Team')

    act(() => document.querySelector<HTMLButtonElement>('button[role="radio"][value="external"]')!.click())
    expect(document.body.textContent).toContain('Opens in a new tab')

    addExternalLink('example.com', 'Example')
    expect(document.body.textContent).toContain('Opens https://example.com in a new tab')
    expect(document.body.textContent).toContain('7/20')
    expect(document.querySelector<HTMLInputElement>('#nav-link-name')!.maxLength).toBe(20)
  })

  it('always shows Add link, while the pencil waits for the pointer on desktop', () => {
    renderControl(homeWithLinks([]))
    expect(button('Add link')!.className).not.toContain('opacity-0')
    act(() => root.unmount())
    container.remove()

    renderControl(homeWithLinks([navLink('a')]))
    const pencil = button('Edit top bar links')!
    expect(pencil.className).toContain('opacity-0')
    expect(pencil.className).toContain('group-hover/nav:opacity-100')
    expect(pencil.className).toContain('[@media(hover:none)]:opacity-100')
  })

  it('becomes a pencil once the bar has links, opening the links with Home first', () => {
    renderControl(homeWithLinks([navLink('a'), {id: 'b', type: 'Link', text: 'Web', link: 'https://alberti.studio'}]))

    expect(button('Add link')).toBeUndefined()
    act(() => button('Edit top bar links').click())

    expect(dialogTitles()).toEqual(['Top bar links'])
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('Always first')
    expect(dialog.textContent).toContain('Team · Document')
    expect(dialog.querySelector('a[href="https://alberti.studio"]')?.getAttribute('target')).toBe('_blank')
  })

  it('says the bar is empty once every link is removed', () => {
    renderControl(homeWithLinks([navLink('a')]))
    act(() => button('Edit top bar links').click())
    expect(document.body.textContent).not.toContain('No links yet')

    act(() => dialogButton('Remove Link a').click())

    expect(document.querySelector('[role="dialog"]')!.textContent).toContain(
      'No links yet. Add the few places members visit most.',
    )
  })

  it('publishes renames, moves and removals together on Done', async () => {
    renderControl(homeWithLinks([navLink('a'), navLink('b'), navLink('c')]))
    act(() => button('Edit top bar links').click())

    act(() => dialogButton('Move Link c up').click())
    act(() => dialogButton('Remove Link a').click())
    act(() => type(document.querySelector<HTMLInputElement>('input[aria-label="Name of Link b"]')!, ' About '))
    expect(mutateAsync).not.toHaveBeenCalled()

    await act(async () => dialogButton('Done').click())

    expect(mutateAsync).toHaveBeenCalledTimes(1)
    expect(publishedIds()).toEqual(['c', 'b'])
    expect(mutateAsync.mock.calls[0]![0].navigation[1].text).toBe('About')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('closes on Done without publishing when nothing changed', async () => {
    renderControl(homeWithLinks([navLink('a')]))
    act(() => button('Edit top bar links').click())

    await act(async () => dialogButton('Done').click())

    expect(mutateAsync).not.toHaveBeenCalled()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('keeps Done off while a link has no name', () => {
    renderControl(homeWithLinks([navLink('a')]))
    act(() => button('Edit top bar links').click())

    act(() => type(document.querySelector<HTMLInputElement>('input[aria-label="Name of Link a"]')!, '  '))

    expect(dialogButton('Done').disabled).toBe(true)
  })

  it('asks before closing with unsaved changes, and discards them only when told', () => {
    renderControl(homeWithLinks([navLink('a'), navLink('b')]))
    act(() => button('Edit top bar links').click())
    act(() => dialogButton('Remove Link a').click())

    act(() => dialogButton('Close').click())
    expect(document.body.textContent).toContain('Your changes to the top bar links will be lost.')

    act(() => dialogButton('Keep editing').click())
    expect(dialogTitles()).toEqual(['Top bar links'])

    act(() => dialogButton('Close').click())
    act(() => dialogButton('Discard').click())
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(mutateAsync).not.toHaveBeenCalled()
  })

  it('adds a link to the list, published with the rest on Done', async () => {
    renderControl(homeWithLinks([navLink('a')]))
    act(() => button('Edit top bar links').click())

    act(() => dialogButton('Add link').click())
    addExternalLink('example.com', 'Example')
    act(() => dialogButton('Add link').click())

    expect(mutateAsync).not.toHaveBeenCalled()
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Name of Example"]')).not.toBeNull()

    await act(async () => dialogButton('Done').click())
    expect(mutateAsync.mock.calls[0]![0].navigation).toEqual([
      navLink('a'),
      expect.objectContaining({text: 'Example', link: 'https://example.com'}),
    ])
  })

  it('stops adding links once the top bar is full', () => {
    renderControl(homeWithLinks(Array.from({length: MAX_NAV_LINKS}, (_, i) => navLink(String(i)))))
    act(() => button('Edit top bar links').click())

    expect(dialogButton('Add link').disabled).toBe(true)
  })

  it('appears in the phone menu as Add link, then as Edit links', () => {
    renderControl(homeWithLinks([]), 'menu')
    expect(button('Add link').className).toContain('w-full')
    act(() => root.unmount())
    container.remove()

    renderControl(homeWithLinks([navLink('a')]), 'menu')
    act(() => button('Edit links').click())
    expect(dialogTitles()).toEqual(['Top bar links'])
  })
})
