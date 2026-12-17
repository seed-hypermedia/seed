// @vitest-environment jsdom
import React from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {act} from 'react-dom/test-utils'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {UniversalAppProvider} from '@shm/shared/routing'
import {DocumentActionsProvider} from '@shm/shared/document-actions-context'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {DocumentCard, useDocumentCardMenuItems} from '../newspaper'
;(globalThis as typeof globalThis & {React?: typeof React; IS_REACT_ACT_ENVIRONMENT?: boolean}).React = React
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@shm/shared/models/interaction-summary', () => ({
  useInteractionSummary: () => ({data: null}),
}))

vi.mock('@shm/shared/models/entity', () => ({
  useResource: () => ({data: null}),
  useAccount: () => ({data: null}),
}))

vi.mock('@shm/shared/utils/navigation', () => ({
  useNavigate: () => vi.fn(),
}))

let container: HTMLDivElement
let root: Root

beforeEach(() => {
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

function renderDocumentCard({
  titleLinkOnly = true,
  parentClick = vi.fn(),
  openRoute = vi.fn(),
  getDraft,
}: {
  titleLinkOnly?: boolean
  parentClick?: () => void
  openRoute?: ReturnType<typeof vi.fn>
  getDraft?: (id: ReturnType<typeof hmId>) => any
} = {}) {
  const docId = hmId('uid-1', {path: ['doc']})
  const entity = {
    type: 'document',
    id: docId,
    document: {
      metadata: {name: 'Embedded document'},
      authors: [],
      content: [
        {
          block: {
            id: 'paragraph-1',
            type: 'Paragraph',
            text: 'Loaded text content',
            annotations: [],
            attributes: {},
          },
          children: [],
        },
      ],
      version: 'version-1',
      visibility: 'DEFAULT',
    },
  } as any

  act(() => {
    root.render(
      <UniversalAppProvider
        openRoute={openRoute as any}
        openUrl={vi.fn()}
        universalClient={{request: vi.fn(), publish: vi.fn()} as any}
      >
        <DocumentActionsProvider getDraft={getDraft}>
          <div data-testid="parent" onClick={parentClick}>
            <DocumentCard
              data-testid="card"
              docId={docId}
              entity={entity}
              navigate={false}
              titleLinkOnly={titleLinkOnly}
            />
          </div>
        </DocumentActionsProvider>
      </UniversalAppProvider>,
    )
  })

  return {docId, openRoute, parentClick}
}

describe('DocumentCard title-only navigation', () => {
  it('does not navigate when the non-title card body is clicked', () => {
    const {openRoute} = renderDocumentCard()
    const card = container.querySelector('[data-testid="card"]') as HTMLElement

    act(() => {
      card.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true}))
    })

    expect(openRoute).not.toHaveBeenCalled()
  })

  it('navigates from the title link and stops propagation to the editor block', () => {
    const {docId, openRoute, parentClick} = renderDocumentCard()
    const titleLink = container.querySelector('a') as HTMLAnchorElement

    act(() => {
      titleLink.dispatchEvent(new MouseEvent('mousedown', {bubbles: true, cancelable: true}))
      titleLink.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true}))
    })

    expect(openRoute).toHaveBeenCalledWith({key: 'document', id: docId}, undefined)
    expect(parentClick).not.toHaveBeenCalled()
  })
})

describe('DocumentCard draft metadata', () => {
  it('prefers the local draft title and shows draft state', () => {
    renderDocumentCard({
      getDraft: () => ({
        id: 'draft-1',
        metadata: {name: 'Draft document title'},
      }),
    })

    expect(container.textContent).toContain('Draft document title')
    expect(container.textContent).not.toContain('Embedded document')
    expect(container.textContent).toContain('Draft')
  })
})

describe('DocumentCard relocation origin', () => {
  it('passes embedded-card origin metadata to move and republish actions', () => {
    const docId = hmId('uid-1', {path: ['doc']})
    const parentDocumentId = hmId('uid-1', {path: ['parent']})
    const origin = {parentDocumentId, embedBlockId: 'embed-block'}
    const onMoveDocument = vi.fn()
    const onRepublishDocument = vi.fn()

    function Probe() {
      const items = useDocumentCardMenuItems(docId, null, origin)
      return (
        <button
          type="button"
          onClick={() => {
            items.find((item) => item.key === 'move')?.onClick?.({stopPropagation: vi.fn()} as any)
            items.find((item) => item.key === 'republish')?.onClick?.({stopPropagation: vi.fn()} as any)
          }}
        >
          run actions
        </button>
      )
    }

    act(() => {
      root.render(
        <UniversalAppProvider
          openRoute={vi.fn() as any}
          openUrl={vi.fn()}
          universalClient={{request: vi.fn(), publish: vi.fn()} as any}
        >
          <DocumentActionsProvider
            selectedAccountUid="uid-1"
            canWriteDocument={() => true}
            onMoveDocument={onMoveDocument}
            onRepublishDocument={onRepublishDocument}
          >
            <Probe />
          </DocumentActionsProvider>
        </UniversalAppProvider>,
      )
    })

    act(() => {
      ;(container.querySelector('button') as HTMLButtonElement).dispatchEvent(
        new MouseEvent('click', {bubbles: true, cancelable: true}),
      )
    })

    expect(onMoveDocument).toHaveBeenCalledWith(docId, origin)
    expect(onRepublishDocument).toHaveBeenCalledWith(docId, origin)
  })
})
