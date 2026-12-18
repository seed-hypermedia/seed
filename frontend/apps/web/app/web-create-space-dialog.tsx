import {useNavigate} from '@remix-run/react'
import {useUniversalAppContext} from '@shm/shared'
import {DEFAULT_GATEWAY_URL} from '@shm/shared/constants'
import type {UniversalClient} from '@shm/shared/universal-client'
import {hmId} from '@shm/shared/utils/entity-id-url'
import {useQuery} from '@tanstack/react-query'
import {useCallback} from 'react'
import {setPendingIntent} from './local-db'

/** Publishes a signed-in account's home draft while keeping app-level dialogs mounted. */
export function usePublishSpaceDraft() {
  const navigate = useNavigate()
  const {originHomeId} = useUniversalAppContext()
  return useCallback(
    async (draftId: string) => {
      await setPendingIntent({type: 'publish-draft', draftId})
      const {processPendingIntent} = await import('./pending-intent')
      const result = await processPendingIntent(originHomeId ?? undefined)
      // A document reload would discard the invitation opened by publication.
      if (result.type === 'publish-draft') navigate(result.spaceUrl)
    },
    [navigate, originHomeId],
  )
}

/** Whether the account already has a space, plus the site's canonical URL. */
export type ExistingSpaceInfo = {exists: boolean; siteUrl: string | null}

/**
 * Whether the account already has a published home document,
 * and the site's canonical URL (custom domain) the account reports.
 */
export function useHasExistingSpace(accountUid: string | null | undefined, client: UniversalClient) {
  return useQuery<ExistingSpaceInfo>({
    queryKey: ['create-space-existing-home', accountUid],
    enabled: !!accountUid,
    queryFn: async () => {
      if (!accountUid) return {exists: false, siteUrl: null}
      try {
        const res = (await client.request('Resource', hmId(accountUid, {path: []}))) as {
          type?: string
        }
        if (res?.type !== 'document') return {exists: false, siteUrl: null}
        const account = await client.request('Account', accountUid).catch(() => null)
        return {exists: true, siteUrl: (account?.type === 'account' && account.metadata?.siteUrl) || null}
      } catch {
        return {exists: false, siteUrl: null}
      }
    },
  })
}

/**
 * Where web creates a space: this host's `/hm/create-site` on a gateway, else
 * the default gateway's.
 */
export function createSpacePageUrl(isGateway: boolean): string {
  return isGateway ? '/hm/create-site' : `${DEFAULT_GATEWAY_URL}/hm/create-site`
}

/** Opens the create-space page. */
export function useOpenCreateSpacePage() {
  const {isGateway} = useUniversalAppContext()
  return useCallback(() => {
    window.location.href = createSpacePageUrl(!!isGateway)
  }, [isGateway])
}
