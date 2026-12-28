import {storeBlobsInArea} from '@shm/shared/api-publish-blobs'
import {grpcClient} from '@/client.server'
import {OWNER_KEY_NAME, bearerMatches} from '@/enterprise-bootstrap.server'
import {parseRequest} from '@/request'
import {serverRequest} from '@/server-universal-client'
import {getConfig} from '@/site-config.server'
import type {ActionFunction, LoaderFunction} from '@remix-run/node'
import {json} from '@remix-run/node'
import type {PrincipalSigner} from '@seed-hypermedia/client'
import {publishSiteUrl, type ProfilePublishClient} from '@seed-hypermedia/client/profile'
import {SITE_BASE_URL} from '@shm/shared/constants'
import {base58btc} from 'multiformats/bases/base58'

/**
 * After the site's hostname changed (`seed-deploy set-hostname`), the
 * organization's space still names the old address as its site. This
 * publishes a new Profile of the space with `siteUrl` = this site's base URL,
 * keeping every other field, signed by the daemon-held owner key the bootstrap
 * registered. The Profile is the only place a space's site is recorded; the
 * home document is not touched. Authorized by the vault admin secret, like the
 * bootstrap.
 */
export type EnterpriseSiteUrlResponse = {
  accountUid: string
  siteUrl: string
  /** False when the Profile already named this siteUrl; nothing was published. */
  changed: boolean
  previousSiteUrl: string | null
}

/** The daemon key that signs for the space: the bootstrap's owner key, found by account. */
async function ownerKeyNameFor(accountUid: string): Promise<string> {
  const {keys} = await grpcClient.daemon.listKeys({})
  const owned = (keys || []).filter((key) => key.accountId === accountUid || key.publicKey === accountUid)
  const key = owned.find((candidate) => candidate.name.startsWith(OWNER_KEY_NAME)) ?? owned[0]
  if (!key) throw new Error(`The daemon holds no key for the space ${accountUid}; cannot sign its Profile`)
  return key.name
}

export const action: ActionFunction = async ({request}) => {
  if (request.method !== 'POST') return json({message: 'Method not allowed'}, {status: 405})
  const secret = process.env.SEED_VAULT_ADMIN_SECRET
  if (!secret) return json({message: 'Not found'}, {status: 404})
  if (!bearerMatches(request.headers.get('Authorization'), secret)) {
    return json({message: 'Unauthorized'}, {status: 401})
  }
  const {hostname} = parseRequest(request)
  try {
    const config = await getConfig(hostname)
    if (!config) throw new Error(`No config defined for ${hostname}`)
    const accountUid = config.registeredAccountUid
    if (!accountUid) {
      return json({message: 'This server is not registered to a space yet'}, {status: 409})
    }
    const siteUrl = SITE_BASE_URL
    if (!siteUrl) throw new Error('SEED_BASE_URL is not set')

    const account = await serverRequest('StrictAccount', accountUid)
    const previousSiteUrl = account.type === 'account' ? account.metadata?.siteUrl ?? null : null

    const keyName = await ownerKeyNameFor(accountUid)
    const signer: PrincipalSigner = {
      principal: base58btc.decode(accountUid),
      sign: async (data) => {
        const result = await grpcClient.daemon.signData({signingKeyName: keyName, data: new Uint8Array(data)})
        return new Uint8Array(result.signature)
      },
    }
    const client: ProfilePublishClient = {
      request: serverRequest as ProfilePublishClient['request'],
      publish: (input) => storeBlobsInArea(grpcClient, input),
    }
    const profile = await publishSiteUrl(client, signer, accountUid, siteUrl, async () => {
      const home = await grpcClient.documents.getDocument({account: accountUid, path: '', version: undefined})
      const name = (home.metadata?.toJson() as {name?: unknown} | undefined)?.name
      return typeof name === 'string' ? name : undefined
    })

    const response: EnterpriseSiteUrlResponse = {accountUid, siteUrl, changed: !!profile, previousSiteUrl}
    return json(response)
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    console.error('enterprise site-url update failed:', message)
    return json({message}, {status: 500})
  }
}

export const loader: LoaderFunction = async () => json({message: 'Method not allowed'}, {status: 405})
