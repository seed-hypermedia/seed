// @vitest-environment jsdom
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import type {HMDocumentInfo} from '@seed-hypermedia/client/hm-types'
import {DocumentActionsProvider, type DocumentActionsContextValue} from '@shm/shared/document-actions-context'
import {UniversalAppProvider} from '@shm/shared/routing'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {DocumentListItem} from '../document-list-item'
import {TooltipProvider} from '../tooltip'
;(globalThis as typeof globalThis & {React?: typeof React; IS_REACT_ACT_ENVIRONMENT?: boolean}).React = React
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

if (!('PointerEvent' in window)) {
  ;(window as any).PointerEvent = MouseEvent
}
if (!HTMLElement.prototype.hasPointerCapture) {
  HTMLElement.prototype.hasPointerCapture = () => false
}
if (!HTMLElement.prototype.setPointerCapture) {
  HTMLElement.prototype.setPointerCapture = () => {}
}
if (!HTMLElement.prototype.releasePointerCapture) {
  HTMLElement.prototype.releasePointerCapture = () => {}
}

vi.mock('@shm/shared/models/interaction-summary', () => ({
  useInteractionSummary: () => ({data: null}),
}))

vi.mock('@shm/shared/utils/navigation', () => ({
  useNavigate: () => vi.fn(),
}))

const privateSpaces = vi.hoisted(() => new Set<string>())

vi.mock('@shm/shared/models/entity', () => ({
  useAccount: (uid: string | null | undefined) => ({data: uid ? {isPrivate: privateSpaces.has(uid)} : null}),
}))

const copyUrlToClipboardWithFeedbackMock = vi.hoisted(() => vi.fn(async () => undefined))

vi.mock('../copy-to-clipboard', () => ({
  copyUrlToClipboardWithFeedback: copyUrlToClipboardWithFeedbackMock,
}))

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  window.history.pushState({}, '', 'http://localhost:3000/current')
  copyUrlToClipboardWithFeedbackMock.mockClear()
  privateSpaces.clear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => {
    root.unmount()
  })
  container.remove()
  document.body.querySelectorAll('[data-slot="dropdown-menu-content"]').forEach((node) => node.remove())
})

function makeItem(name: string, visibility: HMDocumentInfo['visibility'] = 'DEFAULT'): HMDocumentInfo {
  const id = hmId('uid-1', {path: ['doc']})
  return {
    type: 'document',
    id,
    path: id.path,
    authors: ['uid-1'],
    createTime: '2024-01-01T00:00:00Z',
    updateTime: '2024-01-01T00:00:00Z',
    sortTime: new Date('2024-01-01T00:00:00Z'),
    genesis: 'genesis',
    version: 'version-1',
    metadata: {name},
    visibility,
  } as HMDocumentInfo
}

function renderDocumentListItem(
  options: {
    getDraft?: (id: ReturnType<typeof hmId>) => any
    origin?: string | null
    onCopyLink?: () => void
    itemName?: string
    pinDocument?: DocumentActionsContextValue['pinDocument']
    pinState?: React.ComponentProps<typeof DocumentListItem>['pinState']
    visibility?: HMDocumentInfo['visibility']
  } = {},
) {
  const item = makeItem(options.itemName ?? 'Published title', options.visibility)
  act(() => {
    root.render(
      <UniversalAppProvider
        openRoute={vi.fn()}
        openUrl={vi.fn()}
        origin={options.origin}
        universalClient={{request: vi.fn()} as any}
      >
        <DocumentActionsProvider
          getDraft={options.getDraft}
          onCopyLink={options.onCopyLink}
          pinDocument={options.pinDocument}
        >
          <TooltipProvider>
            <DocumentListItem item={item} pinState={options.pinState} />
          </TooltipProvider>
        </DocumentActionsProvider>
      </UniversalAppProvider>,
    )
  })
}

describe('DocumentListItem draft metadata', () => {
  it('prefers the local draft title and shows draft state', () => {
    renderDocumentListItem({
      getDraft: () => ({
        id: 'draft-1',
        metadata: {name: 'Draft list title'},
      }),
    })

    expect(container.textContent).toContain('Draft list title')
    expect(container.textContent).not.toContain('Published title')
    expect(container.textContent).toContain('Draft')
  })
})

describe('DocumentListItem privacy', () => {
  const spaceLock = () =>
    container.querySelector('[aria-label="Only this space\'s members can see it, because the space is private."]')

  it('shows a lock on a default-area document of a private space', () => {
    privateSpaces.add('uid-1')
    renderDocumentListItem()

    expect(spaceLock()).not.toBeNull()
    expect(container.textContent).not.toContain('Private')
  })

  it('shows no lock on a document of a public space', () => {
    renderDocumentListItem()

    expect(spaceLock()).toBeNull()
  })

  it('shows no lock on a public-area document of a private space', () => {
    privateSpaces.add('uid-1')
    renderDocumentListItem({visibility: 'PUBLIC'})

    expect(spaceLock()).toBeNull()
  })

  it('shows only the Private badge on a private document', () => {
    privateSpaces.add('uid-1')
    renderDocumentListItem({visibility: 'PRIVATE'})

    expect(container.textContent).toContain('Private')
    expect(spaceLock()).toBeNull()
  })
})

describe('DocumentListItem pins', () => {
  it('displays and saves the slug when pinning a document without a title', () => {
    const pinDocument = vi.fn()
    renderDocumentListItem({itemName: '', pinDocument})

    expect(container.textContent).not.toContain('Untitled')
    expect(container.querySelector('span.truncate')?.textContent).toBe('doc')
    act(() => container.querySelector<HTMLButtonElement>('button')!.click())
    expect(pinDocument).toHaveBeenCalledWith(makeItem('').id, 'doc', 'version-1')
  })

  it('preserves the unavailable pin styling with the slug fallback', () => {
    renderDocumentListItem({itemName: '', pinState: {isPinned: true, isDeleted: true}})

    expect(container.querySelector('.line-through')?.textContent).toBe('doc')
  })
})

describe('DocumentListItem copy link', () => {
  it('uses the current browser origin for gateway links', async () => {
    renderDocumentListItem({
      origin: 'horaciohdev.dev.hyper.media',
      onCopyLink: () => {},
    })

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-slot="dropdown-menu-trigger"]')
        ?.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, cancelable: true, button: 0, ctrlKey: false}))
    })

    const copyLinkItem = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent?.includes('Copy Link'),
    )
    expect(copyLinkItem).toBeDefined()

    await act(async () => {
      copyLinkItem?.click()
    })

    expect(copyUrlToClipboardWithFeedbackMock).toHaveBeenCalled()
    const copiedUrl = (copyUrlToClipboardWithFeedbackMock.mock.calls as any[])[0]?.[0]
    expect(copiedUrl).toMatch(/^http:\/\/localhost:3000\/hm\/uid-1\/doc/)
  })
})
