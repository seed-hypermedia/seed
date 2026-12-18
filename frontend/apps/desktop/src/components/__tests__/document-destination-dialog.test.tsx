import {deriveDocumentType} from '@shm/shared/models/document-machine'
import React from 'react'
import {createRoot, Root} from 'react-dom/client'
;(globalThis as typeof globalThis & {React?: typeof React}).React = React
import {act} from 'react-dom/test-utils'
import {beforeEach, describe, expect, it, vi} from 'vitest'
import {hmId} from '@shm/shared/utils/entity-id-url'

const {
  createDraftMock,
  moveChildrenAndDeleteMutateAsyncMock,
  moveDraftMutateAsyncMock,
  moveMutateAsyncMock,
  navigateMock,
  republishMutateAsyncMock,
  selectedAccountMock,
  useDirectoryMock,
  useResourceMock,
  useResourcesMock,
  writableDocumentsMock,
} = vi.hoisted(() => ({
  createDraftMock: vi.fn(),
  moveChildrenAndDeleteMutateAsyncMock: vi.fn(),
  moveDraftMutateAsyncMock: vi.fn(),
  moveMutateAsyncMock: vi.fn(),
  navigateMock: vi.fn(),
  republishMutateAsyncMock: vi.fn(),
  selectedAccountMock: {id: {uid: 'alice'}},
  useDirectoryMock: vi.fn(),
  useResourceMock: vi.fn(),
  useResourcesMock: vi.fn(),
  writableDocumentsMock: [] as any[],
}))

vi.mock('@/models/access-control', () => ({
  useSelectedAccountWritableDocuments: () => writableDocumentsMock,
}))

vi.mock('@/models/documents', () => ({
  useMoveDocument: () => ({mutateAsync: moveMutateAsyncMock, isLoading: false}),
  useMoveDraft: () => ({mutateAsync: moveDraftMutateAsyncMock, isLoading: false}),
  useRepublishDocument: () => ({mutateAsync: republishMutateAsyncMock, isLoading: false}),
  useCreateDraft: () => createDraftMock,
}))

vi.mock('@/models/entities', () => ({
  useMoveChildrenAndDeleteDocument: () => ({
    mutateAsync: moveChildrenAndDeleteMutateAsyncMock,
    isLoading: false,
  }),
}))

vi.mock('@/models/gateway-settings', () => ({
  useGatewayUrl: () => ({data: 'https://gateway.test'}),
}))

vi.mock('@/selected-account', () => ({
  useSelectedAccount: () => selectedAccountMock,
}))

vi.mock('@/utils/useNavigate', () => ({
  useNavigate: () => navigateMock,
}))

vi.mock('@shm/shared', async () => {
  const actual = await vi.importActual<typeof import('@shm/shared')>('@shm/shared')
  return {
    ...actual,
    useSearch: () => ({data: {entities: []}, isLoading: false}),
  }
})

vi.mock('@shm/shared/models/entity', () => ({
  useAccount: () => ({data: null}),
  useDirectory: useDirectoryMock,
  useResource: useResourceMock,
  useResources: useResourcesMock,
}))

vi.mock('@shm/ui/components/dialog', () => ({
  DialogTitle: ({children, className}: {children: React.ReactNode; className?: string}) => (
    <h2 className={className}>{children}</h2>
  ),
  DialogDescription: ({children, className}: {children: React.ReactNode; className?: string}) => (
    <p className={className}>{children}</p>
  ),
}))

vi.mock('@shm/ui/components/scroll-area', () => ({
  ScrollArea: ({children, className}: {children: React.ReactNode; className?: string}) => (
    <div className={className}>{children}</div>
  ),
}))

vi.mock('@shm/ui/hm-icon', () => ({
  HMIcon: () => null,
}))

vi.mock('@shm/ui/tooltip', async () => {
  const React = await import('react')
  return {
    Tooltip: ({children}: {children: React.ReactNode}) => React.createElement(React.Fragment, null, children),
  }
})

vi.mock('@shm/ui/toast', () => ({
  toast: {success: vi.fn(), error: vi.fn()},
}))

import {DocumentDestinationDialog} from '../document-destination-dialog'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

function resource(id: ReturnType<typeof hmId>, name: string) {
  return {
    data: {
      type: 'document',
      id,
      document: {
        metadata: {name},
        visibility: 'DEFAULT',
        version: 'v1',
      },
    },
    isLoading: false,
    isError: false,
    error: null,
  }
}

function emptyResource() {
  return {
    data: null,
    isLoading: false,
    isError: false,
    error: null,
  }
}

function renderDialog(input: React.ComponentProps<typeof DocumentDestinationDialog>['input']) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)

  act(() => {
    root.render(<DocumentDestinationDialog input={input} onClose={vi.fn()} />)
  })

  return {container, root}
}

function cleanup(root: Root, container: HTMLDivElement) {
  act(() => {
    root.unmount()
  })
  container.remove()
}

function findButtonExact(container: HTMLDivElement, label: string) {
  return Array.from(container.querySelectorAll('button')).find((button) => button.textContent?.trim() === label) as
    | HTMLButtonElement
    | undefined
}

describe('DocumentDestinationDialog', () => {
  beforeEach(() => {
    createDraftMock.mockReset()
    moveChildrenAndDeleteMutateAsyncMock.mockReset()
    moveDraftMutateAsyncMock.mockReset()
    moveMutateAsyncMock.mockReset()
    navigateMock.mockReset()
    republishMutateAsyncMock.mockReset()
    writableDocumentsMock.splice(0, writableDocumentsMock.length, {
      entity: {
        id: hmId('alice'),
        document: {metadata: {name: 'Alice Site'}, visibility: 'DEFAULT', version: 'v1'},
      },
      accountsWithWrite: ['alice'],
    })

    useResourceMock.mockImplementation((id?: ReturnType<typeof hmId> | null) => {
      if (!id) return emptyResource()
      const pathKey = id.path?.join('/') || ''
      if (id.uid === 'alice' && pathKey === '') return resource(id, 'Alice Site')
      if (id.uid === 'alice' && pathKey === 'docs') return resource(id, 'Docs')
      if (id.uid === 'alice' && pathKey === 'docs/api') return resource(id, 'API')
      return emptyResource()
    })
    useResourcesMock.mockImplementation((ids: ReturnType<typeof hmId>[]) =>
      ids.map((id) => {
        const pathKey = id.path?.join('/') || ''
        if (pathKey === '') return resource(id, 'Alice Site')
        if (pathKey === 'docs') return resource(id, 'Docs')
        return resource(id, id.path?.at(-1) || id.uid)
      }),
    )
    useDirectoryMock.mockImplementation((id?: ReturnType<typeof hmId> | null) => {
      const pathKey = id?.path?.join('/') || ''
      if (pathKey === '') {
        return {
          data: [
            {
              id: hmId('alice', {path: ['docs']}),
              path: ['docs'],
              metadata: {name: 'Docs'},
              visibility: 'DEFAULT',
              version: 'v1',
            },
          ],
          isLoading: false,
        }
      }
      if (pathKey === 'docs/api') {
        return {
          data: [
            {
              id: hmId('alice', {path: ['docs', 'api', 'child']}),
              path: ['docs', 'api', 'child'],
              metadata: {name: 'Child'},
              visibility: 'DEFAULT',
              version: 'v1',
            },
          ],
          isLoading: false,
        }
      }
      if (pathKey === 'docs') {
        return {
          data: [
            {
              id: hmId('alice', {path: ['docs', 'guide']}),
              path: ['docs', 'guide'],
              metadata: {name: 'Guide'},
              visibility: 'DEFAULT',
              version: 'v1',
            },
          ],
          isLoading: false,
        }
      }
      return {data: [], isLoading: false}
    })
  })

  it.each(['new-typed-collection', 'new-typed-document'] as const)(
    'creates %s from the schema dialog',
    async (mode) => {
      const previous = useResourceMock.getMockImplementation()!
      useResourceMock.mockImplementation((id, options) =>
        id?.path?.join('/') === 'docs/tasks'
          ? {data: {type: 'not-found', id}, isLoading: false}
          : previous(id, options),
      )
      const {container, root} = renderDialog({
        id: hmId('alice', {path: ['docs', 'api']}),
        mode,
        typed: {schemaUrl: 'hm://alice/types/task'},
      })
      try {
        const name = container.querySelector('input[placeholder="New API"]')!
        act(() => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'Tasks')
          name.dispatchEvent(new Event('input', {bubbles: true}))
        })
        const submit = findButtonExact(container, 'Create Draft')
        expect(submit?.disabled).toBe(false)
        await act(async () => {
          submit?.click()
        })
        expect(createDraftMock).toHaveBeenCalledOnce()
        const draft = createDraftMock.mock.calls[0]![0]
        expect(draft.initialMetadata).toEqual({
          name: 'Tasks',
          [mode === 'new-typed-collection' ? 'childAttributesSchema' : 'attributesSchema']: 'hm://alice/types/task',
        })
        expect(deriveDocumentType(draft.initialContent, hmId('alice', {path: ['docs', 'tasks']}))).toBe(
          mode === 'new-typed-collection' ? 'collection' : 'document',
        )
        expect(navigateMock).not.toHaveBeenCalled()
      } finally {
        cleanup(root, container)
      }
    },
  )

  it.each([
    ['own move redirect', 'redirect', false, 'docs/api', true],
    ['unrelated move redirect', 'redirect', false, 'docs/other', false],
    ['republish redirect', 'redirect', true, 'docs/api', false],
    ['occupied document', 'document', false, 'docs/api', false],
  ])('checks the raw destination and handles %s', (_label, type, republish, target, allowed) => {
    const previous = useResourceMock.getMockImplementation()!
    useResourceMock.mockImplementation((id, options) => {
      if (id?.path?.join('/') === 'docs/old') {
        expect(options).toEqual({followRedirects: false})
        return {
          data: {type, id, redirectTarget: hmId('alice', {path: String(target).split('/')}), republish, document: {}},
          isLoading: false,
        }
      }
      return previous(id, options)
    })
    const {container, root} = renderDialog({id: hmId('alice', {path: ['docs', 'api']}), mode: 'move'})
    try {
      const input = container.querySelector('input[placeholder="url-path"]')!
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'old')
        input.dispatchEvent(new Event('input', {bubbles: true}))
      })
      expect(findButtonExact(container, 'Move')?.disabled).toBe(!allowed)
      expect(container.textContent?.includes('A document already exists')).toBe(!allowed)
    } finally {
      cleanup(root, container)
    }
  })

  it('opens nested documents at the source parent with the current slug selected', () => {
    const {container, root} = renderDialog({id: hmId('alice', {path: ['docs', 'api']}), mode: 'republish'})
    try {
      expect(container.textContent).toContain('Location')
      expect(container.textContent).toContain('Alice Site')
      expect(container.textContent).toContain('Docs')
      expect(container.textContent).toContain('Guide')
      expect(findButtonExact(container, 'Back')).toBeTruthy()
      expect(container.querySelector('input[placeholder="url-path"]')).toHaveProperty('value', 'api')
      expect(container.textContent).toContain('Choose a new location or URL path.')
    } finally {
      cleanup(root, container)
    }
  })

  it('submits move-children with the target parent, moving roots and deleting only the parent', async () => {
    const previousResources = useResourcesMock.getMockImplementation()!
    useResourcesMock.mockImplementation((ids: ReturnType<typeof hmId>[]) =>
      ids.map((id) => ({data: {type: 'not-found', id}, isLoading: false})),
    )
    const {container, root} = renderDialog({id: hmId('alice', {path: ['docs', 'api']}), mode: 'move-children'})
    try {
      // The URL Path section is replaced by the destination list.
      expect(container.querySelector('input[placeholder="url-path"]')).toBeNull()
      expect(container.textContent).toContain('1 document will move')
      const showButton = findButtonExact(container, 'Show')
      expect(showButton).toBeTruthy()
      await act(async () => {
        showButton?.click()
      })
      expect(container.textContent).toContain('docs/child')

      const submit = findButtonExact(container, 'Move and delete')
      expect(submit?.disabled).toBe(false)
      await act(async () => {
        submit?.click()
      })
      expect(moveChildrenAndDeleteMutateAsyncMock).toHaveBeenCalledWith({
        parent: hmId('alice', {path: ['docs', 'api']}),
        target: hmId('alice', {path: ['docs']}),
        signingAccountId: 'alice',
      })
      expect(moveMutateAsyncMock).not.toHaveBeenCalled()
    } finally {
      useResourcesMock.mockImplementation(previousResources)
      cleanup(root, container)
    }
  })

  it('opens top-level documents at the site root instead of the writable-root chooser', () => {
    const {container, root} = renderDialog({id: hmId('alice', {path: ['docs']}), mode: 'move'})
    try {
      expect(container.textContent).toContain('Location')
      expect(container.textContent).not.toContain('Choose a site')
      expect(findButtonExact(container, 'Back')).toBeTruthy()
      expect(container.querySelector('input[placeholder="url-path"]')).toHaveProperty('value', 'docs')
      expect(container.textContent).toContain('Choose a new location or URL path.')
    } finally {
      cleanup(root, container)
    }
  })
})
