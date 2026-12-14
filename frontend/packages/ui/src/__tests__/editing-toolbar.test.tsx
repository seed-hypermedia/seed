// @vitest-environment jsdom
import React from 'react'
import {createRoot, Root} from 'react-dom/client'
;(globalThis as typeof globalThis & {React?: typeof React}).React = React
import {act} from 'react-dom/test-utils'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {beforeEach, describe, expect, it, vi} from 'vitest'

const {selectMock, sendMock, unpublishedChangeCountMock, useAccountMock, navMock} = vi.hoisted(() => ({
  navMock: {route: {key: 'document', panel: null} as any},
  selectMock: {
    document: null as any,
    draftId: null as string | null,
    draftHidden: false,
    canToggleDraftHidden: true,
    metadata: {} as Record<string, any>,
    renameState: 'idle' as 'idle' | 'renaming' | 'committing' | 'error',
    renameError: null as string | null,
    publishPath: null as string[] | null,
    effectivePublishPath: [] as string[],
    rebaseConflict: null as {
      conflictedBlockIds: string[]
      author: string | null
      authorId: string | null
      resolving: boolean
    } | null,
    signingAccountId: null as string | null,
  },
  sendMock: vi.fn(),
  unpublishedChangeCountMock: vi.fn(() => 0),
  useAccountMock: vi.fn(),
}))

vi.mock('@shm/shared/models/use-document-machine', () => ({
  useDocumentSelector: (selector: (snapshot: any) => any) => {
    const snapshot = {
      context: {
        document: selectMock.document,
        draftId: selectMock.draftId,
        draftHidden: selectMock.draftHidden,
        metadata: selectMock.metadata,
        signingAccountId: selectMock.signingAccountId,
        pendingRebase: selectMock.rebaseConflict ? {...selectMock.rebaseConflict, kind: 'conflict'} : null,
      },
    }
    return selector(snapshot)
  },
  useDocumentSend: () => sendMock,
  selectDocument: (s: any) => s.context.document,
  selectDraftId: (s: any) => s.context.draftId,
  selectDraftHidden: (s: any) => s.context.draftHidden,
  selectCanToggleDraftHidden: () => selectMock.canToggleDraftHidden,
  selectMetadata: (s: any) => s.context.metadata,
  selectSaveIndicatorStatus: () => 'hidden',
  selectDiscardChildDraftIds: () => [],
  selectRenameState: () => selectMock.renameState,
  selectRenameError: () => selectMock.renameError,
  selectPublishPath: () => selectMock.publishPath,
  selectEffectivePublishPath: () => selectMock.effectivePublishPath,
  selectRebaseConflict: (s: any) =>
    s.context.pendingRebase?.kind === 'conflict'
      ? {
          conflictedBlockIds: s.context.pendingRebase.conflictedBlockIds,
          author: s.context.pendingRebase.author,
          authorId: s.context.pendingRebase.authorId,
          resolving: !!s.context.pendingRebase.resolving,
        }
      : null,
}))

vi.mock('@shm/shared/models/use-unpublished-change-count', () => ({
  useUnpublishedChangeCount: () => unpublishedChangeCountMock(),
}))

vi.mock('@shm/shared/models/entity', () => ({
  useAccount: useAccountMock,
}))

vi.mock('@shm/shared/utils/navigation', () => ({
  useNavRoute: () => navMock.route,
  useNavigate: () => vi.fn(),
}))

vi.mock('../copy-to-clipboard', () => ({copyTextToClipboard: vi.fn(() => Promise.resolve())}))

vi.mock('../toast', () => ({
  toast: {success: vi.fn(), error: vi.fn(), promise: vi.fn()},
}))

vi.mock('../tooltip', async () => {
  const React = await import('react')
  return {
    Tooltip: ({children}: {children: React.ReactNode}) => React.createElement(React.Fragment, null, children),
  }
})

import {PublishButtonWithPopover, PublishPopoverBody, isPublishShortcutTarget} from '../editing-toolbar'
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

function renderNode(node: React.ReactNode) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => {
    root.render(node)
  })
  return {container, root}
}

function cleanup(root: Root, container: HTMLDivElement) {
  act(() => {
    root.unmount()
  })
  container.remove()
}

function findButtonByText(container: HTMLElement, label: string) {
  return Array.from(container.querySelectorAll('button')).find((button) => button.textContent?.trim() === label) as
    | HTMLButtonElement
    | undefined
}

function findInput(container: HTMLDivElement) {
  return container.querySelector('input') as HTMLInputElement | null
}

describe('editing-toolbar publish disabled states', () => {
  beforeEach(() => {
    selectMock.document = {version: 'bafy123', metadata: {}}
    selectMock.draftId = 'draft-1'
    selectMock.draftHidden = false
    selectMock.canToggleDraftHidden = true
    selectMock.metadata = {}
    selectMock.rebaseConflict = null
    selectMock.signingAccountId = null
    sendMock.mockReset()
    unpublishedChangeCountMock.mockReset()
    unpublishedChangeCountMock.mockReturnValue(0)
    useAccountMock.mockReset()
    useAccountMock.mockReturnValue({data: undefined})
  })

  it.each([
    {published: true, changes: 0, children: 0, action: null},
    {published: true, changes: 0, children: 1, action: 'Discard Changes'},
    {published: true, changes: 1, children: 0, action: 'Discard Changes'},
    {published: true, changes: 1, children: 1, action: 'Discard Changes'},
    {published: false, changes: 0, children: 0, action: 'Delete Draft'},
  ])('shows a draft action only when meaningful: %j', ({published, changes, children, action}) => {
    selectMock.document = {version: published ? 'published-version' : '', metadata: {}}
    unpublishedChangeCountMock.mockReturnValue(changes)
    const {container, root} = renderNode(
      <PublishButtonWithPopover
        docId={hmId('alice', {path: ['doc']})}
        existingMenuItems={[]}
        unpublishedChildCount={children}
      />,
    )
    try {
      const trigger = container.querySelector('[aria-label="Open options"]')!
      act(() => trigger.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true})))
      const labels = Array.from(document.body.querySelectorAll('[role="menuitem"]')).map((item) => item.textContent)
      expect(labels).toEqual(action ? [action] : [])
      const publish = findButtonByText(container, 'Publish')!
      expect(publish.className.includes('bg-muted')).toBe(changes === 0)
      if (action) {
        act(() =>
          document.body.querySelector('[role="menuitem"]')!.dispatchEvent(new MouseEvent('click', {bubbles: true})),
        )
        expect(sendMock).toHaveBeenCalledWith({type: 'edit.discard'})
      }
    } finally {
      cleanup(root, container)
    }
  })

  it.each([
    {published: true, changes: 0, visible: false},
    {published: true, changes: 1, visible: true},
    {published: false, changes: 0, visible: true},
  ])('with hidePublishWhenClean shows Publish only for dirty state: %j', ({published, changes, visible}) => {
    selectMock.document = {version: published ? 'published-version' : '', metadata: {}}
    unpublishedChangeCountMock.mockReturnValue(changes)
    const {container, root} = renderNode(
      <PublishButtonWithPopover
        docId={hmId('alice', {path: ['agent']})}
        existingMenuItems={[{key: 'profile', label: 'Open profile', icon: null, onClick: () => {}}]}
        unpublishedChildCount={0}
        hidePublishWhenClean
      />,
    )
    try {
      expect(!!findButtonByText(container, 'Publish')).toBe(visible)
      // The options dropdown stays so the page menu is still reachable.
      expect(container.querySelector('[aria-label="Open options"]')).toBeTruthy()
      if (!visible) {
        act(() => {
          window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', metaKey: true, bubbles: true}))
        })
        expect(document.body.querySelector('[data-slot="popover-content"]')).toBeNull()
      }
    } finally {
      cleanup(root, container)
    }
  })

  it('greys out the trigger when publish is unavailable', () => {
    const docId = hmId('acct-1', {path: ['my-doc']})
    const {container, root} = renderNode(
      <PublishButtonWithPopover docId={docId} existingMenuItems={[]} unpublishedChildCount={0} />,
    )

    try {
      const publishTrigger = findButtonByText(container, 'Publish')
      expect(publishTrigger).toBeTruthy()
      expect(publishTrigger?.className).toContain('bg-muted')
      expect(publishTrigger?.className).toContain('text-muted-foreground')
    } finally {
      cleanup(root, container)
    }
  })

  it('always shows the Publish label and spaces it from the options trigger', () => {
    const docId = hmId('acct-1', {path: ['my-doc']})
    const {container, root} = renderNode(
      <PublishButtonWithPopover docId={docId} existingMenuItems={[]} unpublishedChildCount={0} />,
    )

    try {
      const publishTrigger = findButtonByText(container, 'Publish')
      expect(publishTrigger).toBeTruthy()
      expect(publishTrigger?.querySelector('svg')).toBeNull()
      expect(container.firstElementChild?.className).toContain('gap-2')
    } finally {
      cleanup(root, container)
    }
  })

  it('keeps the trigger active when changes can be published', () => {
    unpublishedChangeCountMock.mockReturnValue(2)
    const docId = hmId('acct-1', {path: ['my-doc']})
    const {container, root} = renderNode(
      <PublishButtonWithPopover docId={docId} existingMenuItems={[]} unpublishedChildCount={0} />,
    )

    try {
      const publishTrigger = findButtonByText(container, 'Publish')
      expect(publishTrigger).toBeTruthy()
      expect(publishTrigger?.className).not.toContain('bg-muted')
      expect(publishTrigger?.className).not.toContain('text-muted-foreground')
    } finally {
      cleanup(root, container)
    }
  })

  it('keeps Publish enabled with unpublished children and shows the held-card note', () => {
    unpublishedChangeCountMock.mockReturnValue(2)
    const docId = hmId('acct-1', {path: ['my-doc']})
    const {container, root} = renderNode(
      <PublishButtonWithPopover
        docId={docId}
        existingMenuItems={[]}
        unpublishedChildCount={0}
        getUnpublishedChildCount={() => 1}
      />,
    )

    try {
      const publishTrigger = findButtonByText(container, 'Publish')!
      expect(publishTrigger.className).not.toContain('bg-neutral-100')
      act(() => {
        publishTrigger.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })
      expect(document.body.textContent).toContain('An unpublished document stays in your draft until you publish it.')
      const popoverPublishButton = findButtonByText(document.body, 'Publish: Make it live now')
      expect(popoverPublishButton?.disabled).toBe(false)
      act(() => {
        popoverPublishButton?.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })
      expect(sendMock).toHaveBeenCalledWith({type: 'publish.start'})
    } finally {
      cleanup(root, container)
    }
  })

  it('pluralizes the held-card note for several unpublished children', () => {
    unpublishedChangeCountMock.mockReturnValue(2)
    const docId = hmId('acct-1', {path: ['my-doc']})
    const {container, root} = renderNode(
      <PublishButtonWithPopover docId={docId} existingMenuItems={[]} unpublishedChildCount={3} />,
    )

    try {
      const publishTrigger = findButtonByText(container, 'Publish')!
      act(() => {
        publishTrigger.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })
      expect(document.body.textContent).toContain('3 unpublished documents stay in your draft until you publish them.')
    } finally {
      cleanup(root, container)
    }
  })

  it('opens the popover instead of immediately publishing after a previous publish', () => {
    unpublishedChangeCountMock.mockReturnValue(2)
    const docId = hmId('acct-1', {path: ['always-popover']})
    const {container, root} = renderNode(
      <PublishButtonWithPopover docId={docId} existingMenuItems={[]} unpublishedChildCount={0} />,
    )

    try {
      const publishTrigger = findButtonByText(container, 'Publish')!

      act(() => {
        publishTrigger.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })

      const popoverPublishButton = findButtonByText(document.body, 'Publish: Make it live now')
      expect(popoverPublishButton).toBeTruthy()

      act(() => {
        popoverPublishButton?.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })

      expect(sendMock).toHaveBeenCalledWith({type: 'publish.start'})
      sendMock.mockClear()

      act(() => {
        publishTrigger.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })

      expect(findButtonByText(document.body, 'Publish: Make it live now')).toBeTruthy()
      expect(sendMock).not.toHaveBeenCalled()
    } finally {
      cleanup(root, container)
    }
  })

  it('greys out the popover publish action when disabled', () => {
    const docId = hmId('acct-1', {path: ['my-doc']})
    const onPublish = vi.fn()
    const {container, root} = renderNode(
      <PublishPopoverBody
        docId={docId}
        changeCount={0}
        onPublish={onPublish}
        onClose={vi.fn()}
        publishDisabled={true}
      />,
    )

    try {
      const publishButton = findButtonByText(container, 'Publish: Make it live now')
      expect(publishButton).toBeTruthy()
      expect(publishButton?.disabled).toBe(true)
      expect(publishButton?.className).toContain('bg-muted')
      expect(publishButton?.className).toContain('text-muted-foreground')
    } finally {
      cleanup(root, container)
    }
  })

  it('uses a roomier publish popover layout', () => {
    unpublishedChangeCountMock.mockReturnValue(2)
    const docId = hmId('acct-1', {path: ['my-doc']})
    const {container, root} = renderNode(
      <PublishButtonWithPopover docId={docId} existingMenuItems={[]} unpublishedChildCount={0} />,
    )

    try {
      const publishTrigger = findButtonByText(container, 'Publish')!

      act(() => {
        publishTrigger.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })

      const popoverContent = document.body.querySelector('[data-slot="popover-content"]')
      const publishButton = findButtonByText(document.body, 'Publish: Make it live now')
      const body = popoverContent?.firstElementChild
      const title = Array.from(document.body.querySelectorAll('p')).find(
        (node) => node.textContent === 'Your document will be available at',
      )

      expect(popoverContent?.className).toContain('w-[26rem]')
      expect(popoverContent?.className).toContain('p-6')
      expect(body?.className).toContain('gap-5')
      expect(title?.className).toContain('text-base')
      expect(publishButton?.className).toContain('h-11')
    } finally {
      cleanup(root, container)
    }
  })
})

describe('PublishPopoverBody rename path editing', () => {
  beforeEach(() => {
    selectMock.document = {version: 'bafy123', metadata: {}}
    selectMock.draftId = 'draft-1'
    selectMock.draftHidden = false
    selectMock.canToggleDraftHidden = true
    selectMock.metadata = {}
    selectMock.rebaseConflict = null
    selectMock.signingAccountId = null
    selectMock.renameState = 'idle'
    selectMock.renameError = null
    selectMock.publishPath = null
    selectMock.effectivePublishPath = ['parent', 'my-doc']
    sendMock.mockReset()
    unpublishedChangeCountMock.mockReset()
    unpublishedChangeCountMock.mockReturnValue(1)
    useAccountMock.mockReset()
    useAccountMock.mockReturnValue({data: undefined})
  })

  function renderBody(docId: ReturnType<typeof hmId>) {
    return renderNode(
      <PublishPopoverBody
        docId={docId}
        changeCount={1}
        onPublish={vi.fn()}
        onClose={vi.fn()}
        publishDisabled={false}
        getDocumentUrl={() => 'https://example.com/parent/my-doc'}
      />,
    )
  }

  it('shows a pencil button and no input by default for a published doc', () => {
    const {container, root} = renderBody(hmId('acct-1', {path: ['parent', 'my-doc']}))
    try {
      expect(findInput(container)).toBeNull()
      expect(container.querySelector('button[aria-label="Edit path"]')).toBeTruthy()
    } finally {
      cleanup(root, container)
    }
  })

  it('hides the pencil for home documents', () => {
    const {container, root} = renderBody(hmId('acct-1', {path: []}))
    try {
      expect(container.querySelector('button[aria-label="Edit path"]')).toBeNull()
    } finally {
      cleanup(root, container)
    }
  })

  it('hides the pencil for private documents', () => {
    selectMock.document = {version: 'bafy123', metadata: {}, visibility: 'PRIVATE'}
    const {container, root} = renderBody(hmId('acct-1', {path: ['parent', 'my-doc']}))
    try {
      expect(container.querySelector('button[aria-label="Edit path"]')).toBeNull()
    } finally {
      cleanup(root, container)
    }
  })

  it('sends rename.start when the pencil is clicked', () => {
    const {container, root} = renderBody(hmId('acct-1', {path: ['parent', 'my-doc']}))
    try {
      const pencil = container.querySelector('button[aria-label="Edit path"]') as HTMLButtonElement
      act(() => {
        pencil.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })
      expect(sendMock).toHaveBeenCalledWith({type: 'rename.start'})
    } finally {
      cleanup(root, container)
    }
  })

  it('renders an input with save and cancel buttons while renaming', () => {
    selectMock.renameState = 'renaming'
    const {container, root} = renderBody(hmId('acct-1', {path: ['parent', 'my-doc']}))
    try {
      expect(findInput(container)).toBeTruthy()
      expect(container.querySelector('button[aria-label="Save path"]')).toBeTruthy()
      expect(container.querySelector('button[aria-label="Cancel path edit"]')).toBeTruthy()
    } finally {
      cleanup(root, container)
    }
  })

  it('shows an error and retry button in the error state', () => {
    selectMock.renameState = 'error'
    selectMock.renameError = 'A document already exists at this path.'
    const {container, root} = renderBody(hmId('acct-1', {path: ['parent', 'my-doc']}))
    try {
      expect(container.textContent).toContain('A document already exists at this path.')
      expect(container.querySelector('button[aria-label="Retry rename"]')).toBeTruthy()
    } finally {
      cleanup(root, container)
    }
  })
})

describe('publish keyboard shortcut', () => {
  beforeEach(() => {
    selectMock.document = {version: 'bafy123', metadata: {}}
    selectMock.draftId = 'draft-1'
    selectMock.draftHidden = false
    selectMock.canToggleDraftHidden = true
    selectMock.metadata = {}
    selectMock.rebaseConflict = null
    selectMock.signingAccountId = null
    selectMock.renameState = 'idle'
    selectMock.renameError = null
    selectMock.publishPath = null
    selectMock.effectivePublishPath = ['my-doc']
    sendMock.mockReset()
    unpublishedChangeCountMock.mockReset()
    unpublishedChangeCountMock.mockReturnValue(2)
    useAccountMock.mockReset()
    useAccountMock.mockReturnValue({data: undefined})
  })

  function pressCmdEnter(init: KeyboardEventInit = {}) {
    const event = new KeyboardEvent('keydown', {key: 'Enter', metaKey: true, bubbles: true, cancelable: true, ...init})
    act(() => {
      window.dispatchEvent(event)
    })
    return event
  }

  it('opens the popover on Cmd+Enter and focuses the publish action', () => {
    const docId = hmId('acct-1', {path: ['my-doc']})
    const {container, root} = renderNode(
      <PublishButtonWithPopover docId={docId} existingMenuItems={[]} unpublishedChildCount={0} />,
    )

    try {
      expect(findButtonByText(document.body, 'Publish: Make it live now')).toBeUndefined()

      const event = pressCmdEnter()

      const publishButton = findButtonByText(document.body, 'Publish: Make it live now')
      expect(publishButton).toBeTruthy()
      expect(event.defaultPrevented).toBe(true)
      expect(document.activeElement).toBe(publishButton)
      expect(sendMock).not.toHaveBeenCalled()
    } finally {
      cleanup(root, container)
    }
  })

  it('focuses the publish action when the popover opens from a click', () => {
    const docId = hmId('acct-1', {path: ['my-doc']})
    const {container, root} = renderNode(
      <PublishButtonWithPopover docId={docId} existingMenuItems={[]} unpublishedChildCount={0} />,
    )

    try {
      act(() => {
        findButtonByText(container, 'Publish')!.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })
      expect(document.activeElement).toBe(findButtonByText(document.body, 'Publish: Make it live now'))
    } finally {
      cleanup(root, container)
    }
  })

  it('publishes on a second Cmd+Enter while the popover is open', () => {
    const docId = hmId('acct-1', {path: ['my-doc']})
    const {container, root} = renderNode(
      <PublishButtonWithPopover docId={docId} existingMenuItems={[]} unpublishedChildCount={0} />,
    )

    try {
      pressCmdEnter()
      pressCmdEnter({ctrlKey: true, metaKey: false})
      expect(sendMock).toHaveBeenCalledWith({type: 'publish.start'})
      expect(findButtonByText(document.body, 'Publish: Make it live now')).toBeUndefined()
    } finally {
      cleanup(root, container)
    }
  })

  it('parks focus on the popover while publishing is unavailable and does not publish', () => {
    unpublishedChangeCountMock.mockReturnValue(0)
    const docId = hmId('acct-1', {path: ['my-doc']})
    const {container, root} = renderNode(
      <PublishButtonWithPopover docId={docId} existingMenuItems={[]} unpublishedChildCount={0} />,
    )

    try {
      pressCmdEnter()
      const publishButton = findButtonByText(document.body, 'Publish: Make it live now')
      expect(publishButton?.disabled).toBe(true)
      expect(document.activeElement).toBe(document.body.querySelector('[data-slot="popover-content"]'))
      pressCmdEnter()
      expect(sendMock).not.toHaveBeenCalled()
    } finally {
      cleanup(root, container)
    }
  })

  it('moves focus to the publish action once publishing becomes possible', async () => {
    unpublishedChangeCountMock.mockReturnValue(0)
    const docId = hmId('acct-1', {path: ['my-doc']})
    // A fresh element each render, otherwise React bails out of re-rendering an identical one.
    const node = () => <PublishButtonWithPopover docId={docId} existingMenuItems={[]} unpublishedChildCount={0} />
    const {container, root} = renderNode(node())

    try {
      pressCmdEnter()
      const publishButton = findButtonByText(document.body, 'Publish: Make it live now')!
      expect(publishButton.disabled).toBe(true)

      // The first autosave lands: the change count ticks up and the action becomes available.
      unpublishedChangeCountMock.mockReturnValue(1)
      act(() => {
        root.render(node())
      })
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
      })

      expect(publishButton.disabled).toBe(false)
      expect(document.activeElement).toBe(publishButton)
    } finally {
      cleanup(root, container)
    }
  })

  it('does not steal focus from a control the user picked inside the popover', async () => {
    unpublishedChangeCountMock.mockReturnValue(0)
    const docId = hmId('acct-1', {path: ['my-doc']})
    // A fresh element each render, otherwise React bails out of re-rendering an identical one.
    const node = () => <PublishButtonWithPopover docId={docId} existingMenuItems={[]} unpublishedChildCount={0} />
    const {container, root} = renderNode(node())

    try {
      pressCmdEnter()
      const cancel = findButtonByText(document.body, 'Cancel')!
      cancel.focus()
      unpublishedChangeCountMock.mockReturnValue(1)
      act(() => {
        root.render(node())
      })
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
      })
      expect(document.activeElement).toBe(cancel)
    } finally {
      cleanup(root, container)
    }
  })

  it('ignores plain or shifted Enter', () => {
    const docId = hmId('acct-1', {path: ['my-doc']})
    const {container, root} = renderNode(
      <PublishButtonWithPopover docId={docId} existingMenuItems={[]} unpublishedChildCount={0} />,
    )

    try {
      pressCmdEnter({metaKey: false})
      pressCmdEnter({shiftKey: true})
      expect(findButtonByText(document.body, 'Publish: Make it live now')).toBeUndefined()
    } finally {
      cleanup(root, container)
    }
  })

  it('wins over a title field that swallows Enter, because it listens in the capture phase', () => {
    const docId = hmId('acct-1', {path: ['my-doc']})
    const {container, root} = renderNode(
      <PublishButtonWithPopover docId={docId} existingMenuItems={[]} unpublishedChildCount={0} />,
    )
    const surface = document.createElement('div')
    surface.setAttribute('data-publish-shortcut', 'allow')
    const title = document.createElement('textarea')
    const titleHandler = vi.fn((event: KeyboardEvent) => {
      if (event.key === 'Enter') event.preventDefault()
    })
    title.addEventListener('keydown', titleHandler)
    surface.appendChild(title)
    document.body.appendChild(surface)

    try {
      title.focus()
      const event = new KeyboardEvent('keydown', {key: 'Enter', metaKey: true, bubbles: true, cancelable: true})
      act(() => {
        title.dispatchEvent(event)
      })
      expect(findButtonByText(document.body, 'Publish: Make it live now')).toBeTruthy()
      expect(titleHandler).not.toHaveBeenCalled()
      expect(event.defaultPrevented).toBe(true)
    } finally {
      surface.remove()
      cleanup(root, container)
    }
  })

  it('leaves Cmd+Enter alone in inputs outside the document editing surface', () => {
    const docId = hmId('acct-1', {path: ['my-doc']})
    const {container, root} = renderNode(
      <PublishButtonWithPopover docId={docId} existingMenuItems={[]} unpublishedChildCount={0} />,
    )
    const composer = document.createElement('textarea')
    document.body.appendChild(composer)

    try {
      composer.focus()
      const event = new KeyboardEvent('keydown', {key: 'Enter', metaKey: true, bubbles: true, cancelable: true})
      act(() => {
        composer.dispatchEvent(event)
      })
      expect(findButtonByText(document.body, 'Publish: Make it live now')).toBeUndefined()
      expect(event.defaultPrevented).toBe(false)
    } finally {
      composer.remove()
      cleanup(root, container)
    }
  })
})

describe('isPublishShortcutTarget', () => {
  function mount(html: string) {
    const host = document.createElement('div')
    host.innerHTML = html
    document.body.appendChild(host)
    return host
  }

  it('accepts non-editable targets and non-element targets', () => {
    const host = mount('<button id="b">Go</button>')
    try {
      expect(isPublishShortcutTarget(host.querySelector('#b'))).toBe(true)
      expect(isPublishShortcutTarget(window)).toBe(true)
      expect(isPublishShortcutTarget(null)).toBe(true)
    } finally {
      host.remove()
    }
  })

  it('accepts editable targets only inside an allowed surface', () => {
    const host = mount(
      '<textarea id="outside"></textarea>' +
        '<div data-publish-shortcut="allow"><textarea id="title"></textarea><div contenteditable="true" id="body"><p id="p">x</p></div></div>',
    )
    try {
      expect(isPublishShortcutTarget(host.querySelector('#outside'))).toBe(false)
      expect(isPublishShortcutTarget(host.querySelector('#title'))).toBe(true)
      expect(isPublishShortcutTarget(host.querySelector('#body'))).toBe(true)
    } finally {
      host.remove()
    }
  })

  it('rejects comment editors and code blocks, and honours an explicit ignore', () => {
    const host = mount(
      '<div contenteditable="true" class="is-comment" id="comment"></div>' +
        '<div data-publish-shortcut="allow"><div contenteditable="true" id="editor"><p id="para">y</p><pre><code id="code">x</code></pre></div></div>' +
        '<div data-publish-shortcut="ignore"><button id="ignored">x</button></div>',
    )
    const editor = host.querySelector('#editor') as HTMLElement
    try {
      expect(isPublishShortcutTarget(host.querySelector('#comment'))).toBe(false)
      expect(isPublishShortcutTarget(host.querySelector('#ignored'))).toBe(false)

      // The keydown target is the editor root; the caret position decides whether it is a code block.
      document.getSelection()?.collapse(host.querySelector('#para')!.firstChild, 0)
      expect(isPublishShortcutTarget(editor)).toBe(true)
      document.getSelection()?.collapse(host.querySelector('#code')!.firstChild, 0)
      expect(isPublishShortcutTarget(editor)).toBe(false)
    } finally {
      document.getSelection()?.removeAllRanges()
      host.remove()
    }
  })
})

describe('PublishPopoverBody hide/show changes toggle', () => {
  beforeEach(() => {
    selectMock.document = {version: 'bafy123', metadata: {}}
    selectMock.draftId = 'draft-1'
    selectMock.draftHidden = false
    selectMock.canToggleDraftHidden = true
    selectMock.metadata = {}
    selectMock.rebaseConflict = null
    selectMock.signingAccountId = null
    navMock.route = {key: 'document', panel: null}
    sendMock.mockReset()
    useAccountMock.mockReset()
    useAccountMock.mockReturnValue({data: undefined})
  })

  function renderPopoverBody(props: Partial<React.ComponentProps<typeof PublishPopoverBody>> = {}) {
    return renderNode(
      <PublishPopoverBody
        docId={hmId('acct-1', {path: ['my-doc']})}
        changeCount={2}
        onPublish={vi.fn()}
        onClose={vi.fn()}
        publishDisabled={false}
        {...props}
      />,
    )
  }

  it('hides the draft, closes the popover, and opens the versions panel', () => {
    const onClose = vi.fn()
    const onGoToVersions = vi.fn()
    const {container, root} = renderPopoverBody({onClose, onGoToVersions})
    const button = container.querySelector('button[aria-label="Hide my changes"]') as HTMLButtonElement
    expect(button).not.toBeNull()

    act(() => {
      button.click()
    })
    expect(sendMock).toHaveBeenCalledWith({type: 'draftHidden.set', hidden: true})
    expect(onClose).toHaveBeenCalled()
    expect(onGoToVersions).toHaveBeenCalledWith(hmId('acct-1', {path: ['my-doc']}))
    cleanup(root, container)
  })

  it('does not reopen the versions panel when it is already open', () => {
    navMock.route = {key: 'document', panel: {key: 'activity', filterEventType: ['Ref']}}
    const onGoToVersions = vi.fn()
    const onClose = vi.fn()
    const {container, root} = renderPopoverBody({onClose, onGoToVersions})
    const button = container.querySelector('button[aria-label="Hide my changes"]') as HTMLButtonElement

    act(() => {
      button.click()
    })
    expect(sendMock).toHaveBeenCalledWith({type: 'draftHidden.set', hidden: true})
    expect(onClose).toHaveBeenCalled()
    expect(onGoToVersions).not.toHaveBeenCalled()
    cleanup(root, container)
  })

  it('opens the versions panel over a different open panel', () => {
    navMock.route = {key: 'document', panel: {key: 'comments'}}
    const onGoToVersions = vi.fn()
    const {container, root} = renderPopoverBody({onGoToVersions})
    const button = container.querySelector('button[aria-label="Hide my changes"]') as HTMLButtonElement

    act(() => {
      button.click()
    })
    expect(sendMock).toHaveBeenCalledWith({type: 'draftHidden.set', hidden: true})
    expect(onGoToVersions).toHaveBeenCalled()
    cleanup(root, container)
  })

  it('restores the draft from the changes row while hidden without opening versions', () => {
    selectMock.draftHidden = true
    const onClose = vi.fn()
    const onGoToVersions = vi.fn()
    const {container, root} = renderPopoverBody({onClose, onGoToVersions})
    expect(container.textContent).toContain('2 changes hidden')
    const button = container.querySelector('button[aria-label="Show my changes"]') as HTMLButtonElement
    expect(button).not.toBeNull()

    act(() => {
      button.click()
    })
    expect(sendMock).toHaveBeenCalledWith({type: 'draftHidden.set', hidden: false})
    expect(onClose).toHaveBeenCalled()
    expect(onGoToVersions).not.toHaveBeenCalled()
    cleanup(root, container)
  })

  it('closes the popover after toggling from the changes row', () => {
    unpublishedChangeCountMock.mockReturnValue(2)
    const {container, root} = renderNode(
      <PublishButtonWithPopover
        docId={hmId('acct-1', {path: ['my-doc']})}
        existingMenuItems={[]}
        unpublishedChildCount={0}
      />,
    )
    try {
      act(() => {
        findButtonByText(container, 'Publish')!.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })
      const button = document.body.querySelector('button[aria-label="Hide my changes"]') as HTMLButtonElement
      expect(button).not.toBeNull()

      act(() => {
        button.click()
      })
      expect(sendMock).toHaveBeenCalledWith({type: 'draftHidden.set', hidden: true})
      expect(document.body.querySelector('[data-slot="popover-content"]')).toBeNull()
    } finally {
      cleanup(root, container)
    }
  })

  it('offers no toggle when the draft cannot be hidden', () => {
    selectMock.canToggleDraftHidden = false
    const {container, root} = renderPopoverBody()
    expect(container.querySelector('button[aria-label="Hide my changes"]')).toBeNull()
    expect(container.querySelector('button[aria-label="Show my changes"]')).toBeNull()
    cleanup(root, container)
  })
})

describe('Publish button while the draft is hidden', () => {
  beforeEach(() => {
    selectMock.document = {version: 'bafy123', metadata: {}}
    selectMock.draftId = 'draft-1'
    selectMock.draftHidden = false
    selectMock.canToggleDraftHidden = true
    selectMock.metadata = {}
    selectMock.rebaseConflict = null
    selectMock.signingAccountId = null
    navMock.route = {key: 'document', panel: null}
    sendMock.mockReset()
    unpublishedChangeCountMock.mockReset()
    unpublishedChangeCountMock.mockReturnValue(3)
    useAccountMock.mockReset()
    useAccountMock.mockReturnValue({data: undefined})
  })

  function renderPublishButton() {
    return renderNode(
      <PublishButtonWithPopover
        docId={hmId('acct-1', {path: ['my-doc']})}
        existingMenuItems={[]}
        unpublishedChildCount={0}
      />,
    )
  }

  it('keeps Publish enabled while changes are visible and renders no split toggle', () => {
    const {container, root} = renderPublishButton()
    try {
      expect(container.querySelector('[data-testid="draft-visibility-toggle"]')).toBeNull()
      expect(findButtonByText(container, 'Publish')!.disabled).toBe(false)
    } finally {
      cleanup(root, container)
    }
  })

  it('disables the Publish trigger while the draft is hidden', () => {
    selectMock.draftHidden = true
    const {container, root} = renderPublishButton()
    try {
      expect(container.querySelector('[data-testid="draft-visibility-toggle"]')).toBeNull()
      expect(findButtonByText(container, 'Publish')!.disabled).toBe(true)
    } finally {
      cleanup(root, container)
    }
  })

  it('disables the popover publish action while the draft is hidden', () => {
    selectMock.draftHidden = true
    const {container, root} = renderPublishButton()
    try {
      // The Publish trigger is disabled while hidden; Cmd+Enter still opens the popover.
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', metaKey: true, bubbles: true}))
      })
      const publishButton = findButtonByText(document.body, 'Publish: Make it live now')
      expect(publishButton).toBeTruthy()
      expect(publishButton!.disabled).toBe(true)
    } finally {
      cleanup(root, container)
    }
  })
})

describe('PublishPopoverBody rebase conflict', () => {
  beforeEach(() => {
    selectMock.document = {version: 'bafy123', metadata: {}}
    selectMock.draftId = 'draft-1'
    selectMock.draftHidden = false
    selectMock.canToggleDraftHidden = true
    selectMock.metadata = {}
    selectMock.rebaseConflict = null
    selectMock.signingAccountId = 'z6Mkme'
    navMock.route = {key: 'document', panel: null}
    sendMock.mockReset()
    unpublishedChangeCountMock.mockReset()
    unpublishedChangeCountMock.mockReturnValue(2)
    useAccountMock.mockReset()
    useAccountMock.mockReturnValue({data: undefined})
  })

  function renderPublishButton() {
    return renderNode(
      <PublishButtonWithPopover
        docId={hmId('acct-1', {path: ['my-doc']})}
        existingMenuItems={[]}
        unpublishedChildCount={0}
      />,
    )
  }

  it('shows the conflict notice and Publish anyway / Reload latest instead of the normal publish button', () => {
    selectMock.rebaseConflict = {
      conflictedBlockIds: ['b1', 'b2'],
      author: 'Alice',
      authorId: 'z6Mkalice',
      resolving: false,
    }
    const {container, root} = renderPublishButton()
    try {
      act(() => {
        findButtonByText(container, 'Publish')!.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })
      expect(findButtonByText(document.body, 'Publish: Make it live now')).toBeUndefined()
      expect(document.body.textContent).toContain('Alice also changed 2 blocks you edited.')
      expect(findButtonByText(document.body, 'Publish anyway')).toBeTruthy()
      expect(findButtonByText(document.body, 'Reload latest')).toBeTruthy()
    } finally {
      cleanup(root, container)
    }
  })

  it('clicking Publish anyway sends rebase.dismiss then publish.start', () => {
    selectMock.rebaseConflict = {
      conflictedBlockIds: ['b1'],
      author: 'Alice',
      authorId: 'z6Mkalice',
      resolving: false,
    }
    const {container, root} = renderPublishButton()
    try {
      act(() => {
        findButtonByText(container, 'Publish')!.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })
      act(() => {
        findButtonByText(document.body, 'Publish anyway')!.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })
      expect(sendMock).toHaveBeenCalledWith({type: 'rebase.dismiss'})
      expect(sendMock).toHaveBeenCalledWith({type: 'publish.start'})
    } finally {
      cleanup(root, container)
    }
  })

  it('clicking Reload latest sends rebase.resolveWithLatest and keeps the popover open', () => {
    selectMock.rebaseConflict = {
      conflictedBlockIds: ['b1'],
      author: 'Alice',
      authorId: 'z6Mkalice',
      resolving: false,
    }
    const {container, root} = renderPublishButton()
    try {
      act(() => {
        findButtonByText(container, 'Publish')!.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })
      act(() => {
        findButtonByText(document.body, 'Reload latest')!.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })
      expect(sendMock).toHaveBeenCalledWith({type: 'rebase.resolveWithLatest'})
      expect(document.body.querySelector('[data-slot="popover-content"]')).toBeTruthy()
    } finally {
      cleanup(root, container)
    }
  })

  it('shows the own-window copy when authorId matches the signing account', () => {
    selectMock.signingAccountId = 'z6Mkme'
    selectMock.rebaseConflict = {
      conflictedBlockIds: ['b1'],
      author: 'Me',
      authorId: 'z6Mkme',
      resolving: false,
    }
    const {container, root} = renderPublishButton()
    try {
      act(() => {
        findButtonByText(container, 'Publish')!.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })
      expect(document.body.textContent).toContain(
        'This draft is open in another window, where 1 block was also changed and published.',
      )
    } finally {
      cleanup(root, container)
    }
  })

  it('disables both buttons and shows Reloading latest… while resolving', () => {
    selectMock.rebaseConflict = {
      conflictedBlockIds: ['b1'],
      author: 'Alice',
      authorId: 'z6Mkalice',
      resolving: true,
    }
    const {container, root} = renderPublishButton()
    try {
      act(() => {
        findButtonByText(container, 'Publish')!.dispatchEvent(new MouseEvent('click', {bubbles: true}))
      })
      const publishAnyway = findButtonByText(document.body, 'Publish anyway')!
      const reloadLatest = findButtonByText(document.body, 'Reloading latest…')!
      expect(publishAnyway.disabled).toBe(true)
      expect(reloadLatest.disabled).toBe(true)
    } finally {
      cleanup(root, container)
    }
  })
})
