import {desktopUniversalClient} from '@/desktop-universal-client'
import {reportError} from '@/errors'
import {grpcClient} from '@/grpc-client'
import {client} from '@/trpc'
import {toPlainMessage} from '@bufbuild/protobuf'
import {HMMetadata, HMNavigationItem, UnpackedHypermediaId} from '@seed-hypermedia/client/hm-types'
import {publishSiteUrl} from '@seed-hypermedia/client/profile'
import {hmId, packHmId} from '@shm/shared'
import {useResource} from '@shm/shared/models/entity'
import {invalidateQueries} from '@shm/shared/models/query-client'
import {queryKeys} from '@shm/shared/models/query-keys'
import {getDocAttributeChanges} from '@shm/shared/utils/document-changes'
import {getNavigationChanges} from '@shm/shared/utils/navigation-changes'
import {useMutation} from '@tanstack/react-query'

export function useSiteRegistration(accountUid: string) {
  const accountId = hmId(accountUid)
  return useMutation({
    mutationFn: async (input: {url: string}) => {
      // http://localhost:5175/hm/register?secret=abc
      const url = new URL(input.url)
      const secret = url.searchParams.get('secret')
      const siteUrl = `${url.protocol}//${url.host}`
      const registerUrl = `${siteUrl}/hm/api/register`
      console.log('registerUrl', registerUrl)
      const siteConfig = await client.sites.getConfig.mutate(siteUrl)
      console.log('siteConfig', {
        peerId: siteConfig?.peerId,
        registeredAccountUid: siteConfig?.registeredAccountUid,
      })
      if (!siteConfig) throw new Error('Space is not set up.')

      if (siteConfig.registeredAccountUid && siteConfig.registeredAccountUid !== accountUid) {
        throw new Error('Space already registered to another account')
      }
      const daemonInfo = await grpcClient.daemon.getInfo({})
      if (!siteConfig.registeredAccountUid) {
        const peerInfo = await grpcClient.networking.getPeerInfo({
          deviceId: daemonInfo.peerId,
        })
        const registerPayload = {
          registrationSecret: secret,
          accountUid,
          peerId: daemonInfo.peerId,
          addrs: peerInfo.addrs,
        }
        console.log('Registering site', {siteUrl, accountUid, peerId: daemonInfo.peerId})
        const registerResult = await client.sites.registerSite.mutate({
          url: registerUrl,
          payload: registerPayload,
        })
        console.log('Site registration response received', {siteUrl, received: !!registerResult})
      }

      // The Profile names the site before the push: it makes the site the space's server, so the push
      // carries the areas that aren't open, and members of a private space learn where to sign in.
      await publishSpaceSiteUrl(accountUid, siteUrl)

      // Local development can serve the site from this daemon; its data is already present.
      const isSamePeer = !!daemonInfo.peerId && siteConfig.peerId === daemonInfo.peerId
      if (!isSamePeer) {
        console.log('connecting to site...')
        await grpcClient.networking.connect({
          addrs: siteConfig.addrs,
        })
        console.log('doing force sync from this node...')
        const pushProgress = grpcClient.resources.pushResourcesToPeer({
          addrs: siteConfig.addrs,
          resources: [packHmId(accountId)],
          recursive: true,
        })
        try {
          for await (const progress of pushProgress) {
            console.log(`== publish progress`, JSON.stringify(toPlainMessage(progress)))
          }
          console.log('push progress: done')
        } catch (error) {
          reportError(error, {
            feature: 'site-registration',
            operation: 'push-resources',
            siteUrl,
            accountUid,
          })
          throw error
        }
      }
      return siteUrl
    },
  })
}

/**
 * Publish a new version of a site's home document from site settings page,
 * which edits the published home doc without going through the draft editor.
 */
export function useUpdateHomeDocument(accountUid: string) {
  const accountId = hmId(accountUid)
  const entity = useResource(accountId)
  const document = entity.data?.type === 'document' ? entity.data.document : undefined
  return useMutation({
    mutationFn: async ({
      metadata,
      updateMetadata,
      navigation,
    }: {
      metadata?: HMMetadata
      updateMetadata?: (current: HMMetadata) => HMMetadata
      navigation?: HMNavigationItem[]
    }) => {
      const nextMetadata = updateMetadata ? updateMetadata(document?.metadata ?? {}) : metadata
      const changes = [
        ...(nextMetadata ? getDocAttributeChanges(nextMetadata, document?.metadata) : []),
        ...getNavigationChanges(navigation, document?.detachedBlocks?.navigation),
      ]
      if (!changes.length) return
      await desktopUniversalClient.publishDocument!({
        signerAccountUid: accountUid,
        account: accountUid,
        baseVersion: document?.version,
        genesis: document?.genesis,
        generation: document?.generationInfo?.generation,
        changes,
      })
    },
    onSuccess: () => {
      invalidateQueries([queryKeys.ENTITY, accountId.id])
      invalidateQueries([queryKeys.ACCOUNT, accountId.uid])
      invalidateQueries([queryKeys.RESOLVED_ENTITY, accountId.id])
    },
  })
}

/** Update a moved hosting URL without overwriting a custom domain or a newer publication choice. */
export function updateMovedSitePublication(id: UnpackedHypermediaId, oldUrl: string, newUrl: string) {
  return publishSpaceSiteUrl(id.uid, newUrl, oldUrl)
}

/** Names the space's site in its Profile, signed by the space's own key. */
async function publishSpaceSiteUrl(accountUid: string, siteUrl: string, expectedSiteUrl?: string) {
  await publishSiteUrl(
    desktopUniversalClient,
    desktopUniversalClient.getSigner!(accountUid),
    accountUid,
    siteUrl,
    async () => {
      const home = await desktopUniversalClient.request('Resource', hmId(accountUid))
      return home.type === 'document' ? home.document.metadata?.name : undefined
    },
    expectedSiteUrl,
  )
  invalidateQueries([queryKeys.ACCOUNT, accountUid])
  invalidateQueries([queryKeys.ENTITY, hmId(accountUid).id])
  invalidateQueries([queryKeys.RESOLVED_ENTITY, hmId(accountUid).id])
}
