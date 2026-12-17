import {pinCommentSchema, pinsStateSchema, type PinsState} from '@shm/shared/models/pins'
import z from 'zod'
import {appStore} from './app-store.mts'
import {t} from './app-trpc'
import {migrateLegacyPinStores, PINS_STORAGE_KEY} from './migrate-pins'
import {pinRecord, reorderPins, unpinRecord} from './pin-store'

function loadPins(): PinsState {
  migrateLegacyPinStores(appStore)
  const stored = appStore.get(PINS_STORAGE_KEY)
  const parsed = pinsStateSchema.safeParse(stored)
  if (!parsed.success) {
    if (stored !== undefined) console.error('Failed to parse pins', parsed.error)
    return {pins: []}
  }
  return parsed.data
}

let state: PinsState = loadPins()

async function writePins(newState: PinsState) {
  state = newState
  appStore.set(PINS_STORAGE_KEY, newState)
  return undefined
}

const pinInputSchema = z
  .object({
    key: z.string(),
    url: z.string(),
    spaceUid: z.string(),
    title: z.string().optional(),
    comment: pinCommentSchema.optional(),
  })
  .strict()

/** Desktop tRPC router for per-space pins persisted in the Electron app store. */
export const pinsApi = t.router({
  get: t.procedure.query(async () => state),
  pin: t.procedure.input(pinInputSchema).mutation(async ({input}) => {
    await writePins(
      pinRecord(state, {
        ...input,
        createdAt: new Date().toISOString(),
        order: 0,
      }),
    )
  }),
  unpin: t.procedure
    .input(
      z
        .object({
          spaceUid: z.string(),
          key: z.string(),
        })
        .strict(),
    )
    .mutation(async ({input}) => {
      await writePins(unpinRecord(state, input))
    }),
  reorder: t.procedure
    .input(
      z
        .object({
          spaceUid: z.string(),
          fromIndex: z.number(),
          toIndex: z.number(),
        })
        .strict(),
    )
    .mutation(async ({input}) => {
      await writePins(reorderPins(state, input))
    }),
})
