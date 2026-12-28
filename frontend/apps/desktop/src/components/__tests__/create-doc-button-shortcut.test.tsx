import React from 'react'
import {createRoot, Root} from 'react-dom/client'
;(globalThis as typeof globalThis & {React?: typeof React}).React = React
import {act} from 'react-dom/test-utils'
import {beforeEach, describe, expect, it, vi} from 'vitest'
import {hmId} from '@shm/shared/utils/entity-id-url'

const {createDraftMock, capabilityRoleMock, useResourceMock, draftActionsMock} = vi.hoisted(() => ({
  createDraftMock: vi.fn(async (_params?: unknown) => {}),
  capabilityRoleMock: {role: 'owner' as string | undefined},
  useResourceMock: vi.fn(),
  draftActionsMock: {
    onCreateInlineDraft: vi.fn(async (_parentId: unknown, _options?: unknown) => ({draftId: 'd1', draftPath: ['-d1']})),
  },
}))

vi.mock('@/models/access-control', () => ({
  roleCanWrite: (role?: string) => role === 'owner' || role === 'writer',
  useSelectedAccountCapability: () => ({role: capabilityRoleMock.role}),
}))
vi.mock('@/models/daemon', () => ({useMyAccountIds: () => ({data: ['alice']})}))
vi.mock('@/selected-account', () => ({useSelectedAccountId: () => 'alice'}))
vi.mock('@shm/ui/agents/models', () => ({useAgentServerOptions: () => []}))
vi.mock('@shm/ui/universal-dialog', () => ({useAppDialog: () => ({open: vi.fn(), content: null})}))
vi.mock('@/models/documents', () => ({
  useCreateDraft: () => createDraftMock,
  useChildDrafts: () => [],
}))
vi.mock('@/models/experiments', () => ({useExperiments: () => ({data: {}})}))
vi.mock('@shm/editor/draft-actions-context', () => ({useDraftActions: () => draftActionsMock}))
vi.mock('@/trpc', () => ({
  client: {
    drafts: {get: {query: vi.fn(async () => null)}, write: {mutate: vi.fn(async () => ({id: 'd1'}))}},
  },
}))
vi.mock('@shm/shared/models/query-client', () => ({invalidateQueries: vi.fn()}))
vi.mock('@shm/shared/models/query-keys', () => ({
  queryKeys: {DRAFT: 'draft', DRAFTS_LIST: 'drafts', DRAFTS_LIST_ACCOUNT: 'drafts-account'},
}))
// The New button reads the route (an app's Triggers tab makes a trigger first).
vi.mock('@shm/shared/utils/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@shm/shared/utils/navigation')>()),
  useNavRoute: () => ({key: 'document'}),
}))
vi.mock('@shm/shared/models/entity', () => ({useResource: (id: unknown) => useResourceMock(id)}))
vi.mock('@shm/shared/models/queries', () => ({queryQueryBlock: () => ({queryKey: ['noop'], enabled: false})}))
vi.mock('@shm/shared/routing', () => ({useUniversalClient: () => ({})}))
vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>()
  return {...actual, useQuery: () => ({data: undefined, isLoading: false})}
})
vi.mock('@shm/ui/toast', () => ({toast: {error: vi.fn(), success: vi.fn()}}))
vi.mock('../import-doc-button', () => ({
  useImportDialog: () => ({open: vi.fn(), content: null}),
  useImporting: () => ({content: null}),
}))

import {DesktopDocumentCreateButton} from '../create-doc-button'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

const docId = hmId('alice', {path: ['notes']})

async function renderButton(overrides: Partial<React.ComponentProps<typeof DesktopDocumentCreateButton>> = {}) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(
      <DesktopDocumentCreateButton
        locationId={docId}
        canCreateInline={false}
        hasSelfQuery={false}
        getEditor={() => null}
        setLastCreatedDraftId={() => {}}
        unpublished={false}
        {...overrides}
      />,
    )
  })
  // Let the creation machine's async resolution settle so the button becomes ready.
  await act(async () => {
    await Promise.resolve()
  })
  return {container, root}
}

function cleanup(root: Root, container: HTMLDivElement) {
  act(() => {
    root.unmount()
  })
  container.remove()
}

function pressNewShortcut(init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', {
    key: 'N',
    code: 'KeyN',
    metaKey: true,
    shiftKey: true,
    bubbles: true,
    cancelable: true,
    ...init,
  })
  act(() => {
    window.dispatchEvent(event)
  })
  return event
}

describe('DesktopDocumentCreateButton', () => {
  beforeEach(() => {
    createDraftMock.mockClear()
    draftActionsMock.onCreateInlineDraft.mockClear()
    capabilityRoleMock.role = 'owner'
    useResourceMock.mockReset()
    useResourceMock.mockImplementation(() => ({
      isLoading: false,
      data: {type: 'document', document: {content: [], metadata: {}}},
    }))
  })

  it('creates a document like the Document menu action', async () => {
    const {container, root} = await renderButton()
    try {
      const newButton = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'New')
      expect(newButton?.disabled).toBe(false)

      const event = pressNewShortcut()
      await act(async () => {
        await Promise.resolve()
      })

      expect(event.defaultPrevented).toBe(true)
      expect(createDraftMock).toHaveBeenCalledTimes(1)
      expect(createDraftMock.mock.calls[0]?.[0]).toMatchObject({
        location: {locationUid: 'alice', locationPath: ['notes']},
      })
    } finally {
      cleanup(root, container)
    }
  })

  it('creates an inline child draft when canCreateInline is true', async () => {
    const {container, root} = await renderButton({canCreateInline: true})
    try {
      const newButton = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'New')
      expect(newButton?.disabled).toBe(false)

      pressNewShortcut()
      await act(async () => {
        await Promise.resolve()
      })

      expect(createDraftMock).not.toHaveBeenCalled()
      expect(draftActionsMock.onCreateInlineDraft).toHaveBeenCalledTimes(1)
    } finally {
      cleanup(root, container)
    }
  })

  it.each([
    {label: 'Document', canCreateInline: true, inline: false, destinationPath: ['projects']},
    {label: 'Sub document', canCreateInline: false, inline: false, destinationPath: ['projects', 'one']},
    {label: 'Sub document', canCreateInline: true, inline: true, destinationPath: ['projects', 'one']},
  ])('creates $label at the correct collection-child destination (inline: $inline)', async (testCase) => {
    const collectionId = hmId('alice', {path: ['projects']})
    const childId = hmId('alice', {path: ['projects', 'one']})
    useResourceMock.mockImplementation((id) => ({
      isLoading: false,
      data: {
        type: 'document',
        document: {
          metadata: {},
          content:
            id?.id === collectionId.id
              ? [
                  {
                    block: {
                      id: 'collection-query',
                      type: 'Query',
                      attributes: {query: {includes: [{space: 'alice', path: '/projects', mode: 'Children'}]}},
                    },
                    children: [],
                  },
                ]
              : [],
        },
      },
    }))
    const editor = {topLevelBlocks: [], insertBlocks: vi.fn()}
    const {container, root} = await renderButton({
      locationId: childId,
      canCreateInline: testCase.canCreateInline,
      getEditor: () => editor,
    })
    try {
      act(() => {
        container
          .querySelector('button')!
          .dispatchEvent(new MouseEvent('pointerdown', {bubbles: true, cancelable: true, button: 0}))
      })
      const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      const label = (item: HTMLElement) =>
        document.getElementById(item.getAttribute('aria-labelledby') || '')?.textContent
      expect(items.map(label)).toEqual(['Document', 'Collection', 'Sub document', 'Import'])
      await act(async () => items.find((item) => label(item) === testCase.label)!.click())

      if (testCase.inline) {
        expect(createDraftMock).not.toHaveBeenCalled()
        expect(draftActionsMock.onCreateInlineDraft).toHaveBeenCalledWith(childId, {
          metadata: {},
          initialContent: undefined,
        })
        expect(editor.insertBlocks).toHaveBeenCalledWith(
          [{type: 'embed', props: {draftId: 'd1', url: '', view: 'Card'}}],
          {id: ''},
          'before',
        )
      } else {
        expect(draftActionsMock.onCreateInlineDraft).not.toHaveBeenCalled()
        expect(createDraftMock).toHaveBeenCalledWith({
          initialMetadata: {},
          location: {locationUid: 'alice', locationPath: testCase.destinationPath},
        })
      }
    } finally {
      cleanup(root, container)
    }
  })

  it('disables the New button when the current doc is unpublished', async () => {
    const {container, root} = await renderButton({unpublished: true})
    try {
      const newButton = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'New')
      expect(newButton?.disabled).toBe(true)
    } finally {
      cleanup(root, container)
    }
  })

  it('ignores the shortcut without Shift or when already handled', async () => {
    const {container, root} = await renderButton()
    try {
      pressNewShortcut({shiftKey: false})
      const handled = new KeyboardEvent('keydown', {
        key: 'N',
        code: 'KeyN',
        metaKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
      handled.preventDefault()
      act(() => {
        window.dispatchEvent(handled)
      })
      await act(async () => {
        await Promise.resolve()
      })
      expect(createDraftMock).not.toHaveBeenCalled()
    } finally {
      cleanup(root, container)
    }
  })

  it('is not shown on an agent page', async () => {
    useResourceMock.mockImplementation(() => ({
      isLoading: false,
      data: {type: 'document', document: {content: [], metadata: {type: 'hm://hyper.media/agent'}}},
    }))
    const {container, root} = await renderButton()
    try {
      expect(container.querySelector('button')).toBeNull()
      pressNewShortcut()
      await act(async () => {
        await Promise.resolve()
      })
      expect(createDraftMock).not.toHaveBeenCalled()
    } finally {
      cleanup(root, container)
    }
  })

  it('does nothing when the button is not shown', async () => {
    capabilityRoleMock.role = undefined
    const {container, root} = await renderButton()
    try {
      expect(container.querySelector('button')).toBeNull()
      pressNewShortcut()
      await act(async () => {
        await Promise.resolve()
      })
      expect(createDraftMock).not.toHaveBeenCalled()
    } finally {
      cleanup(root, container)
    }
  })
})
