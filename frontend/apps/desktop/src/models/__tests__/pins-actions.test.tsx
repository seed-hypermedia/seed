// @vitest-environment jsdom
import React from 'react'
import {act} from 'react-dom/test-utils'
import {createRoot, type Root} from 'react-dom/client'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

const state = vi.hoisted(() => ({
  pins: [] as any[],
  pinMutate: vi.fn(),
  unpinMutate: vi.fn(),
  reorderMutate: vi.fn(),
  fetchQuery: vi.fn(),
  toastSuccess: vi.fn(),
}))

vi.mock('@/trpc', () => ({
  client: {
    pins: {
      get: {query: vi.fn()},
      pin: {mutate: state.pinMutate},
      unpin: {mutate: state.unpinMutate},
      reorder: {mutate: state.reorderMutate},
    },
  },
}))
vi.mock('@/models/sidebar-space', () => ({useSidebarSpaceUid: () => 'space-a'}))
vi.mock('@shm/shared/models/query-client', () => ({
  invalidateQueries: vi.fn(),
  queryClient: {fetchQuery: state.fetchQuery},
}))
vi.mock('@shm/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shm/shared')>()
  return {...actual, useUniversalClient: () => ({})}
})
vi.mock('sonner', () => ({toast: {success: state.toastSuccess}}))
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({data: {pins: state.pins}}),
  useMutation: (options: any) => ({
    mutate: (input: any, mutationOptions?: any) => {
      Promise.resolve(options.mutationFn(input)).then(() => {
        mutationOptions?.onSuccess?.()
        options.onSuccess?.()
      })
    },
  }),
}))

import {pinKeyFromUrl} from '@shm/shared/models/pins'
import {usePinActions} from '../pins'
;(globalThis as typeof globalThis & {React?: typeof React; IS_REACT_ACT_ENVIRONMENT?: boolean}).React = React
;(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true

describe('usePinActions', () => {
  let container: HTMLDivElement
  let root: Root
  let actions: ReturnType<typeof usePinActions>

  function Harness() {
    actions = usePinActions()
    return null
  }

  beforeEach(() => {
    state.pins = []
    state.pinMutate.mockReset()
    state.unpinMutate.mockReset()
    state.reorderMutate.mockReset()
    state.fetchQuery.mockReset()
    state.toastSuccess.mockReset()
    state.fetchQuery.mockResolvedValue({
      type: 'document',
      document: {metadata: {name: 'Space B'}},
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => root.render(<Harness />))
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  async function flushMutations() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  it('files document-like pins in their owning space and explains cross-space creation', async () => {
    act(() => actions.pinUrl('hm://space-b/doc?v=bafy1&l'))
    await flushMutations()

    expect(state.pinMutate).toHaveBeenCalledWith({
      key: 'hm://space-b/doc',
      url: 'hm://space-b/doc?v=bafy1&l',
      spaceUid: 'space-b',
    })
    expect(state.toastSuccess).toHaveBeenCalledWith('Pinned in “Space B” because this document belongs there.')
  })

  it('does not toast for a contextual profile pin in the current sidebar space', async () => {
    act(() => actions.pinUrl('hm://account-b/:profile'))
    await flushMutations()

    expect(state.pinMutate).toHaveBeenCalledWith({
      key: 'hm://account-b/:profile',
      url: 'hm://account-b/:profile',
      spaceUid: 'space-a',
    })
    expect(state.toastSuccess).not.toHaveBeenCalled()
  })

  it('does not write a duplicate pin for the same versionless target in a space', async () => {
    state.pins = [
      {
        key: 'hm://space-b/doc',
        identityKey: 'hm://space-b/doc',
        url: 'hm://space-b/doc?v=old&l',
        spaceUid: 'space-b',
        createdAt: 'now',
        order: 0,
        type: 'document',
        id: {uid: 'space-b', path: ['doc']},
        contextId: {uid: 'space-b', path: ['doc']},
        viewTerm: null,
      },
    ]

    act(() => root.render(<Harness />))
    act(() => actions.pinUrl('hm://space-b/doc?v=new&l'))
    await flushMutations()

    expect(state.pinMutate).not.toHaveBeenCalled()
    expect(pinKeyFromUrl('hm://space-b/doc?v=new&l')).toBe('hm://space-b/doc')
  })
})
