import {expect, test} from 'bun:test'
import {createTriggerDocumentLoops} from '@/trigger-document-loops'
import {withTimeout} from '@/poll-loop'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

test('syncs documents in the same tick as a slow, failing migration', async () => {
  const migration = Promise.withResolvers<number>()
  let syncs = 0
  const loops = createTriggerDocumentLoops(
    {
      migrateStoredTriggersToDocuments: () => migration.promise,
      syncTriggerDocuments: async () => {
        syncs++
        return 0
      },
    },
    {intervalMs: 1000, timeoutMs: 20},
  )
  loops.start()
  try {
    // The real poll starts its first tick inline. Leave the migration pending past that tick's budget.
    await sleep(40)
    expect(syncs).toBe(1)
  } finally {
    loops.stop()
    migration.reject(new Error('migration failed'))
  }
})

test('later sync ticks still run without overlapping a timed-out migration', async () => {
  const migration = Promise.withResolvers<number>()
  const laterSync = Promise.withResolvers<void>()
  let syncs = 0
  let migrations = 0
  let signal: AbortSignal | undefined
  const loops = createTriggerDocumentLoops(
    {
      migrateStoredTriggersToDocuments: (options) => {
        migrations++
        signal = options.signal
        return migration.promise
      },
      syncTriggerDocuments: async () => {
        if (++syncs === 3) laterSync.resolve()
        return 0
      },
    },
    {intervalMs: 30, timeoutMs: 10},
  )
  loops.start()
  try {
    await withTimeout(laterSync.promise, 1000, 'third sync tick')
    expect(signal?.aborted).toBe(true)
    expect(migrations).toBe(1)
  } finally {
    loops.stop()
    migration.resolve(0)
  }
})
