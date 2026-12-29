import {PRIVATE_SPACE_NOT_COVERED} from '@shm/shared/models/notification-service'
import {APIError} from './server-api'

const COVERAGE_TTL_MS = 30_000

/**
 * Whether this service notifies about the private content of a space. It does when its daemon lets it read the
 * space's private area, which a daemon allows for the spaces whose site it is, and only to a service that holds
 * the site service token. The daemon decides; this only asks, and remembers the answer for a short while.
 */
export function createSpaceCoverage(deps: {
  /** Whether notify reads its daemon as the site server at all. */
  readsClosedContent: () => boolean
  /** Asks the daemon whether this caller reads the private area of the space. */
  checkPrivateAccess: (spaceUid: string) => Promise<boolean>
  now?: () => number
}) {
  const now = deps.now ?? Date.now
  const cache = new Map<string, {at: number; covered: boolean}>()

  async function coversPrivateSpace(spaceUid: string): Promise<boolean> {
    if (!deps.readsClosedContent()) return false
    const cached = cache.get(spaceUid)
    if (cached && now() - cached.at < COVERAGE_TTL_MS) return cached.covered
    const covered = await deps.checkPrivateAccess(spaceUid)
    if (cache.size > 5_000) cache.clear()
    cache.set(spaceUid, {at: now(), covered})
    return covered
  }

  return {
    coversPrivateSpace,

    /**
     * For a request about the inbox of a space the client says is private: fails it when this service does not
     * cover the space, so that an empty inbox always means nothing happened. A daemon that cannot be asked fails
     * the request too, with a different status, because "not covered" must be true when it is said.
     */
    async requireCoverage(spaceUid: string): Promise<void> {
      let covered: boolean
      try {
        covered = await coversPrivateSpace(spaceUid)
      } catch {
        throw new APIError('Could not check whether this service covers the space', 503)
      }
      if (!covered) {
        throw new APIError(
          'This notification service does not cover the private content of this space',
          409,
          PRIVATE_SPACE_NOT_COVERED,
        )
      }
    },
  }
}
