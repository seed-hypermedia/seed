// @vitest-environment jsdom
import {CBOR_VALUE_RULES, ObjectEditor, ValueEditorProvider} from '@shm/ui/value-editor'
import {createRoot, Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  // Clean up any scratch contenteditable left on document.body between tests.
  document.querySelectorAll('[data-testid="scratch-contenteditable"]').forEach((el) => el.remove())
})

function render(spy: (value: unknown) => void, value: Record<string, unknown> = {owner: 'Eric'}) {
  act(() => {
    root.render(
      <ValueEditorProvider>
        <ObjectEditor value={value} onValue={spy} rules={CBOR_VALUE_RULES} path={[]} />
      </ValueEditorProvider>,
    )
  })
}

function rowFor(key: string): HTMLElement {
  return Array.from(container.querySelectorAll('[role="treeitem"]')).find(
    (el) => el.querySelector('span')?.textContent?.trim() === key,
  ) as HTMLElement
}

/**
 * jsdom has no ClipboardEvent/DataTransfer, so build a plain `paste` event and
 * attach a `clipboardData` stub with `getData(type)`.
 */
function dispatchPaste(target: HTMLElement, text: string) {
  const event = new Event('paste', {bubbles: true, cancelable: true})
  Object.defineProperty(event, 'clipboardData', {
    value: {getData: (type: string) => (type === 'text/plain' ? text : '')},
    configurable: true,
  })
  act(() => {
    target.dispatchEvent(event)
  })
  return event
}

describe('value editor clipboard paste', () => {
  it('a paste the document editor already handled does not overwrite the selected attribute', () => {
    const spy = vi.fn()
    render(spy)
    // Select the owner row by focusing its input (selection follows focus).
    const ownerInput = rowFor('owner').querySelector('input') as HTMLInputElement
    act(() => ownerInput.focus())
    expect(rowFor('owner').getAttribute('aria-selected')).toBe('true')

    // A contenteditable "document editor" outside the React root, with an
    // empty paragraph the editor will replace on paste.
    const editor = document.createElement('div')
    editor.setAttribute('contenteditable', 'true')
    editor.setAttribute('data-testid', 'scratch-contenteditable')
    const p = document.createElement('p')
    p.textContent = ''
    editor.appendChild(p)
    document.body.appendChild(editor)

    // Mimic ProseMirror: on paste it replaces the empty paragraph (detaching
    // the <p> that is e.target) and calls preventDefault.
    editor.addEventListener('paste', (e) => {
      p.remove()
      e.preventDefault()
    })

    // Focus the editor (the row stays selected) and paste into the paragraph.
    act(() => editor.focus())
    dispatchPaste(p, 'pasted-code-snippet')

    expect(spy).not.toHaveBeenCalled()
  })

  it('a paste the document editor handled in place does not overwrite the selected attribute', () => {
    const spy = vi.fn()
    render(spy)
    const ownerInput = rowFor('owner').querySelector('input') as HTMLInputElement
    act(() => ownerInput.focus())

    const editor = document.createElement('div')
    editor.setAttribute('contenteditable', 'true')
    editor.setAttribute('data-testid', 'scratch-contenteditable')
    const span = document.createElement('span')
    editor.appendChild(span)
    document.body.appendChild(editor)

    // No preventDefault: the target stays attached inside the contenteditable.
    // The provider's isEditableTarget guard must still recognize the contenteditable
    // ancestor and leave the selected row alone.
    act(() => editor.focus())
    dispatchPaste(span, 'pasted-code-snippet')

    expect(spy).not.toHaveBeenCalled()
  })

  it('pasting with a row selected and nothing else handling it still replaces the row value', () => {
    const spy = vi.fn()
    render(spy)
    const ownerInput = rowFor('owner').querySelector('input') as HTMLInputElement
    act(() => ownerInput.focus())
    expect(rowFor('owner').getAttribute('aria-selected')).toBe('true')

    // Move focus away to document.body (selection persists) and paste there.
    act(() => document.body.focus())
    dispatchPaste(document.body, 'pasted-code-snippet')

    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith({owner: 'pasted-code-snippet'})
  })

  it('a Backspace the document editor already handled does not remove the selected attribute', () => {
    const spy = vi.fn()
    // ObjectEditor field rows are removable by default; under CBOR rules
    // removing `owner` would call onValue with the remaining fields.
    render(spy, {owner: 'Eric', other: 'x'})
    const ownerInput = rowFor('owner').querySelector('input') as HTMLInputElement
    act(() => ownerInput.focus())
    expect(rowFor('owner').getAttribute('aria-selected')).toBe('true')

    const editor = document.createElement('div')
    editor.setAttribute('contenteditable', 'true')
    editor.setAttribute('data-testid', 'scratch-contenteditable')
    const p = document.createElement('p')
    p.textContent = ''
    editor.appendChild(p)
    document.body.appendChild(editor)

    // Mimic the document editor handling Backspace: it removes the empty
    // paragraph (detaching the <p> that is e.target) and calls preventDefault.
    editor.addEventListener('keydown', (e) => {
      if (e.key !== 'Backspace') return
      p.remove()
      e.preventDefault()
    })

    act(() => editor.focus())
    act(() => {
      p.dispatchEvent(new KeyboardEvent('keydown', {key: 'Backspace', bubbles: true, cancelable: true}))
    })

    expect(spy).not.toHaveBeenCalled()
  })
})
