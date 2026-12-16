/**
 * Finding a document this server's Hypermedia node does not hold.
 *
 * Documents are published through whichever node their author uses (a desktop, another site), and
 * nothing sends them to this one. A node therefore answers "not found" for a document that exists
 * elsewhere on the network until it is asked to look. `DiscoveryStatus` starts that search and
 * reports on it, so a miss here is answered by asking the network before it is believed.
 */
import type {createSeedClient} from '@seed-hypermedia/client'
import {packHmId, type UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'

type SeedClient = Pick<ReturnType<typeof createSeedClient>, 'request'>

/** How long a request waits for this server's node to find a document it does not hold. */
export const DISCOVERY_TIMEOUT_MS = 25_000
const DISCOVERY_POLL_MS = 1_500
/** How long a search the network did not answer is trusted before a caller waits for one again. */
const DISCOVERY_MISS_TTL_MS = 60_000

/**
 * How a search ended: the node now holds the document (`found`), the network was searched and has
 * no such document (`failed`), the search was still running when the wait ended (`pending`), or
 * the node could not be asked (`unavailable`).
 */
export type DiscoveryOutcome = 'found' | 'failed' | 'pending' | 'unavailable'

/** Test seams: the clock and the wait between polls. */
export type DiscoveryDeps = {now?: () => number; sleep?: (ms: number) => Promise<void>}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const missedAt = new Map<string, {at: number; outcome: DiscoveryOutcome}>()

/**
 * Asks this server's node to find a document on the network and waits for it. A version in the id
 * is searched for as that version; otherwise any version counts.
 */
export async function discoverDocument(
  client: SeedClient,
  id: UnpackedHypermediaId,
  timeoutMs = DISCOVERY_TIMEOUT_MS,
  deps: DiscoveryDeps = {},
): Promise<DiscoveryOutcome> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? realSleep
  const input = id.version
    ? {uid: id.uid, path: id.path ?? [], version: id.version, latest: id.latest === true}
    : {uid: id.uid, path: id.path ?? [], latest: true}
  const deadline = now() + timeoutMs
  for (;;) {
    const status = await client.request('DiscoveryStatus', input).catch(() => null)
    if (status?.state === 'found' || status?.state === 'failed') return status.state
    if (status?.state !== 'pending') return 'unavailable'
    if (now() + DISCOVERY_POLL_MS > deadline) return 'pending'
    await sleep(DISCOVERY_POLL_MS)
  }
}

/**
 * {@link discoverDocument} for a caller that may be asked for the same missing address again and
 * again (an agent re-reading a mistyped path): a search that did not find the document is
 * remembered for a minute, during which the node is still asked to look but the caller is not held.
 */
export async function discoverMissingDocument(
  client: SeedClient,
  id: UnpackedHypermediaId,
  timeoutMs = DISCOVERY_TIMEOUT_MS,
  deps: DiscoveryDeps = {},
): Promise<DiscoveryOutcome> {
  const now = deps.now ?? Date.now
  const key = packHmId(id)
  const missed = missedAt.get(key)
  const recentlyMissed = missed !== undefined && now() - missed.at < DISCOVERY_MISS_TTL_MS
  const outcome = await discoverDocument(client, id, recentlyMissed ? 0 : timeoutMs, deps)
  if (outcome === 'found') {
    missedAt.delete(key)
    return outcome
  }
  if (!recentlyMissed) {
    missedAt.set(key, {at: now(), outcome})
    return outcome
  }
  // The re-asked node reports a fresh search as running; the search that just ended is the answer.
  return outcome === 'pending' ? missed.outcome : outcome
}

/** Forgets every remembered miss (tests). */
export function resetDocumentDiscovery(): void {
  missedAt.clear()
}

/**
 * What to tell an agent about a document its server could not get: that this is a statement about
 * this server and the network it can reach, not proof that the document does not exist.
 */
export function describeMissingDocument(address: string, serverUrl: string, outcome: DiscoveryOutcome): string {
  const elsewhere =
    'It may still exist on a node this server cannot reach (its author’s device, or another site). ' +
    'If the user is looking at it, tell them this server cannot load it; do not answer about it from other sources.'
  if (outcome === 'pending')
    return `${serverUrl} does not hold ${address} yet and is still searching the network for it. Read it again in a moment. ${elsewhere}`
  if (outcome === 'failed')
    return `${serverUrl} does not hold ${address}, and its search of the network did not find it. ${elsewhere}`
  return `${serverUrl} does not hold ${address} and could not search the network for it. ${elsewhere}`
}
