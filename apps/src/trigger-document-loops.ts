import {PollLoop} from '@/poll-loop'

export function createTriggerDocumentLoops(
  svc: {
    migrateStoredTriggersToDocuments(options: {signal: AbortSignal}): Promise<number>
    syncTriggerDocuments(options: {signal: AbortSignal}): Promise<number>
  },
  {intervalMs, timeoutMs}: {intervalMs: number; timeoutMs: number},
) {
  const sync = new PollLoop({
    label: 'Agents Trigger Documents',
    intervalMs,
    timeoutMs,
    run: async (signal) => {
      const synced = await svc.syncTriggerDocuments({signal})
      if (synced > 0) console.log('[Agents Trigger Documents] Synced trigger documents', {hosts: synced})
    },
  })
  let migrating = false
  const migration = new PollLoop({
    label: 'Agents Trigger Migration',
    intervalMs,
    timeoutMs,
    run: async (signal) => {
      // Some Hypermedia calls cannot be aborted. Do not start a second pass until the first settles.
      if (migrating) return
      migrating = true
      try {
        const migrated = await svc.migrateStoredTriggersToDocuments({signal})
        if (migrated > 0) console.log('[Agents Trigger Migration] Published stored triggers as documents', {migrated})
      } finally {
        migrating = false
      }
    },
  })
  return {
    start() {
      sync.start()
      migration.start()
    },
    stop() {
      sync.stop()
      migration.stop()
    },
  }
}
