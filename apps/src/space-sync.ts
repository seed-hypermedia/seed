/**
 * Keeping this server's Hypermedia node current with a space an agent works in.
 *
 * An agent reads grants through this server's node, but its user publishes them through their own
 * (their desktop, another site). Nothing sends a grant made in the People tab to this node, so it
 * can hold an agent's document and still not know the agent may write: the write is refused for
 * access the owner already gave. Asking the node to discover the space's home with its descendants
 * pulls the space's capabilities along, so a miss here is answered by asking the network first.
 */
import {resolveCapability} from '@seed-hypermedia/client/capability'
import type {createSeedClient} from '@seed-hypermedia/client'

type SeedClient = ReturnType<typeof createSeedClient>

/**
 * How long a write waits for a grant this server's node does not hold yet. Tests do not wait: most
 * of them refuse a signer on purpose, against a stubbed node that will never learn otherwise.
 */
const GRANT_SYNC_TIMEOUT_MS = process.env.NODE_ENV === 'test' ? 0 : 12_000
const GRANT_SYNC_POLL_MS = 1_500
/** How long a miss that the network did not answer is trusted before a write waits again. */
const GRANT_MISS_TTL_MS = 60_000
/** The least time between two discovery requests for one space. */
const POKE_INTERVAL_MS = 5_000

const lastPokeAt = new Map<string, number>()
const missedAt = new Map<string, number>()

/** Test seams: the clock, the wait between polls, and how long a miss waits for the network. */
export type SpaceSyncDeps = {now?: () => number; sleep?: (ms: number) => Promise<void>; timeoutMs?: number}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Asks this server's node to fetch the space's latest state from the network (its home document,
 * what is under it, and its capabilities). Returns at once: the node searches in the background,
 * and a node that cannot be asked is not an error here.
 */
export function pokeSpaceSync(client: SeedClient, space: string, deps: SpaceSyncDeps = {}): void {
  const now = (deps.now ?? Date.now)()
  const last = lastPokeAt.get(space)
  if (last !== undefined && now - last < POKE_INTERVAL_MS) return
  lastPokeAt.set(space, now)
  void client.request('DiscoveryStatus', {uid: space, path: [], latest: true}).catch(() => null)
}

/**
 * {@link resolveCapability}, except that a miss asks the network for the space's grants and waits
 * for one to arrive before answering. A signer that really has no access costs one wait: the miss
 * is then remembered for a minute, during which the node is still asked but the caller is not held.
 */
export async function resolveCapabilitySynced(
  client: SeedClient,
  space: string,
  signer: string,
  path: string,
  deps: SpaceSyncDeps = {},
): Promise<string | undefined> {
  const capability = await resolveCapability(client, space, signer, path)
  if (capability || space === signer) return capability
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? realSleep
  const key = `${space}\n${signer}\n${path}`
  const missed = missedAt.get(key)
  pokeSpaceSync(client, space, deps)
  if (missed !== undefined && now() - missed < GRANT_MISS_TTL_MS) return undefined
  const deadline = now() + (deps.timeoutMs ?? GRANT_SYNC_TIMEOUT_MS)
  while (now() + GRANT_SYNC_POLL_MS <= deadline) {
    await sleep(GRANT_SYNC_POLL_MS)
    const found = await resolveCapability(client, space, signer, path).catch(() => undefined)
    if (found) {
      missedAt.delete(key)
      return found
    }
    pokeSpaceSync(client, space, deps)
  }
  missedAt.set(key, now())
  return undefined
}

/** Forgets every remembered miss and discovery request (tests). */
export function resetSpaceSync(): void {
  lastPokeAt.clear()
  missedAt.clear()
}
