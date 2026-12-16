import {grpcClient} from '@/grpc-client'

// How long one read answers later askers. Long enough for every window to ask after the same
// invalidation, short enough that a window checking again later gets a fresh read.
const SHARED_READ_MS = 10_000

let shared: {order: Promise<string[]>; at: number} | null = null

/**
 * Every space the node knows, most recently active first.
 *
 * All windows show the same order and are told to refresh it at the same moment, so the read is
 * shared: the daemon lists its accounts once per change however many windows are open.
 */
export function readAccountActivityOrder(): Promise<string[]> {
  if (shared && Date.now() - shared.at < SHARED_READ_MS) return shared.order
  const read = {order: listAccountIds(), at: Date.now()}
  shared = read
  // A failed read is not kept: the next asker tries again.
  read.order.catch(() => {
    if (shared === read) shared = null
  })
  return read.order
}

/**
 * Forgets the shared read, a finished one and one still under way: it may predate the change
 * that windows are about to be told of.
 */
export function dropAccountActivityOrder() {
  shared = null
}

async function listAccountIds(): Promise<string[]> {
  const uids: string[] = []
  let pageToken = ''
  do {
    const response = await grpcClient.documents.listAccounts({pageSize: 1000, pageToken})
    uids.push(...response.accounts.map((account) => account.id))
    pageToken = response.nextPageToken
  } while (pageToken)
  return uids
}
