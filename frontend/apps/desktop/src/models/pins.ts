import {useSidebarSpaceUid} from '@/models/sidebar-space'
import {client} from '@/trpc'
import {invalidateQueries} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import {useUniversalClient} from '@shm/shared'
import type {PinActionOptions} from '@shm/shared/document-actions-context'
import {pinInputFromUrl, pinItemsFromStored, type PinComment, type PinItem} from '@shm/shared/models/pins'
import {queryClient} from '@shm/shared/models/query-client'
import {queryResource} from '@shm/shared/models/queries'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {useMutation, useQuery} from '@tanstack/react-query'
import {useCallback, useMemo} from 'react'
import {toast} from 'sonner'

type PinMutationInput = Parameters<typeof client.pins.pin.mutate>[0]

/** Parsed pins in their manual per-space order. */
export function usePins(): PinItem[] {
  const pinsQuery = useQuery({
    queryKey: [queryKeys.PINS],
    queryFn: () => client.pins.get.query(),
  })
  return useMemo(() => {
    const items = pinItemsFromStored(pinsQuery.data?.pins || [])
    return [...items].sort((a, b) => a.spaceUid.localeCompare(b.spaceUid) || a.order - b.order)
  }, [pinsQuery.data])
}

/** Pins for one sidebar space, ordered for display. */
export function useSpacePins(spaceUid: string | null | undefined): PinItem[] {
  const pins = usePins()
  return useMemo(
    () => pins.filter((pin) => pin.spaceUid === spaceUid).sort((a, b) => a.order - b.order),
    [pins, spaceUid],
  )
}

/** Shared desktop pin mutations with consistent invalidation. */
export function usePinMutations() {
  const pin = useMutation({
    mutationFn: (input: PinMutationInput) => client.pins.pin.mutate(input),
    onSuccess: () => {
      invalidateQueries([queryKeys.PINS])
    },
  })
  const unpin = useMutation({
    mutationFn: (input: {spaceUid: string; key: string}) => client.pins.unpin.mutate(input),
    onSuccess: () => {
      invalidateQueries([queryKeys.PINS])
    },
  })
  const reorder = useMutation({
    mutationFn: (input: {spaceUid: string; fromIndex: number; toIndex: number}) => client.pins.reorder.mutate(input),
    onSuccess: () => {
      invalidateQueries([queryKeys.PINS])
    },
  })
  return {pin, unpin, reorder}
}

/** Central desktop pin actions. All pin controls use this owner so identity, feedback, and invalidation stay consistent. */
export function usePinActions() {
  const pins = usePins()
  const mutations = usePinMutations()
  const sidebarSpaceUid = useSidebarSpaceUid()
  const universalClient = useUniversalClient()

  const pinInputFor = useCallback(
    (url: string, options?: PinActionOptions) =>
      pinInputFromUrl(url, options?.currentSpaceUid ?? sidebarSpaceUid, {
        title: options?.title,
        comment: options?.comment,
      }),
    [sidebarSpaceUid],
  )

  const isPinned = useCallback(
    (url: string, options?: PinActionOptions) => {
      const input = pinInputFor(url, options)
      if (!input) return false
      return pins.some((pin) => pin.spaceUid === input.spaceUid && pin.identityKey === input.key)
    },
    [pins, pinInputFor],
  )

  const showOwningSpacePinToast = useCallback(
    async (spaceUid: string) => {
      try {
        const resource = await queryClient.fetchQuery(queryResource(universalClient, hmId(spaceUid)))
        const spaceName = resource?.type === 'document' ? resource.document.metadata?.name : null
        toast.success(
          spaceName
            ? `Pinned in “${spaceName}” because this document belongs there.`
            : 'Pinned in the document’s owning space.',
        )
      } catch {
        toast.success('Pinned in the document’s owning space.')
      }
    },
    [universalClient],
  )

  const pinUrl = useCallback(
    (url: string, options?: PinActionOptions) => {
      const input = pinInputFor(url, options)
      if (!input || isPinned(url, options)) return
      mutations.pin.mutate(input, {
        onSuccess: () => {
          if (sidebarSpaceUid && input.spaceUid !== sidebarSpaceUid) void showOwningSpacePinToast(input.spaceUid)
        },
      })
    },
    [pinInputFor, isPinned, mutations, sidebarSpaceUid, showOwningSpacePinToast],
  )

  const unpinUrl = useCallback(
    (url: string, options?: PinActionOptions) => {
      const input = pinInputFor(url, options)
      if (!input) return
      mutations.unpin.mutate({spaceUid: input.spaceUid, key: input.key})
    },
    [pinInputFor, mutations],
  )

  const togglePin = useCallback(
    (url: string, options?: PinActionOptions) => {
      if (isPinned(url, options)) unpinUrl(url, options)
      else pinUrl(url, options)
    },
    [isPinned, pinUrl, unpinUrl],
  )

  const unpinItem = useCallback(
    (pin: PinItem) => {
      mutations.unpin.mutate({spaceUid: pin.spaceUid, key: pin.identityKey})
    },
    [mutations],
  )

  const reorderPins = useCallback(
    (input: {spaceUid: string; fromIndex: number; toIndex: number}) => {
      mutations.reorder.mutate(input)
    },
    [mutations],
  )

  return {pins, pinInputFor, isPinned, pinUrl, unpinUrl, togglePin, unpinItem, reorderPins}
}

/** Pin state and mutations for one exact URL. `currentSpaceUid` is only used for contextual profile pins. */
export function usePin(
  pinUrl: string | null,
  currentSpaceUid?: string | null,
  metadata?: {title?: string; comment?: PinComment},
) {
  const actions = usePinActions()
  const input = pinUrl ? actions.pinInputFor(pinUrl, {...metadata, currentSpaceUid}) : null

  if (!input) {
    return {
      isPinned: false,
      spaceUid: null,
      pin: () => undefined,
      unpin: () => undefined,
    }
  }

  return {
    isPinned: actions.isPinned(pinUrl!, {...metadata, currentSpaceUid}),
    spaceUid: input.spaceUid,
    pin: () => actions.pinUrl(pinUrl!, {...metadata, currentSpaceUid}),
    unpin: () => actions.unpinUrl(pinUrl!, {...metadata, currentSpaceUid}),
  }
}

export function useReorderPins() {
  return usePinActions().reorderPins
}

/** Unpin an already parsed item without needing to reconstruct its storage input. */
export function useUnpinItem() {
  return usePinActions().unpinItem
}
