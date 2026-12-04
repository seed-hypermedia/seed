// pkg:discuss — the sources app.contract's discuss resources and mutation ask. `epoch` (discussEpoch + readEpoch)
// drops the server's cached listings, so pull to refresh re-reads; a post drops its document's listing itself.
import type {Sources} from '../../app.contract.d.ts'
import {forget, loadDiscussions, loadThreads, postComment} from './load'

const epochs = new Map<string, number>()
function epochSeen(server: string, epoch: number) {
  if (epoch !== (epochs.get(server) ?? 0)) {
    forget(server)
  }
  epochs.set(server, epoch)
}

export const sources: Partial<Sources> = {
  discussList: async ([server, targets, epoch]) => {
    epochSeen(server, epoch)
    return loadDiscussions(server, targets)
  },
  discussThreadList: async ([server, ids, epoch]) => {
    epochSeen(server, epoch)
    return loadThreads(server, ids)
  },
  discussPost: async ([server, account, target, parent, text, nowMs], store) =>
    postComment(store, server, account, target, parent, text, nowMs),
}
