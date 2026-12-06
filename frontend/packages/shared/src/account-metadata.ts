import {Struct} from '@bufbuild/protobuf'
import {HMMetadata} from '@seed-hypermedia/client/hm-types'

type AccountMetadataInput = {
  metadata?: Struct
  homeDocumentInfo?: {
    metadata?: Struct
  } | null
  profile?: {
    name?: string
    icon?: string
    description?: string
  } | null
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

/**
 * What an account shows as its identity: the name, icon and description of its Profile.
 *
 * The home document is not a fallback for any of them. An account without a profile name has no
 * name. The one thing still taken from the home document is `siteUrl`, which says where the
 * account's site is served and is not part of the Profile.
 */
export function accountMetadataFromAccount(account: AccountMetadataInput): HMMetadata {
  const homeMetadata = (account.homeDocumentInfo?.metadata || account.metadata)?.toJson() as
    | Record<string, unknown>
    | undefined
  const metadata: HMMetadata = {
    name: nonEmpty(account.profile?.name),
    icon: nonEmpty(account.profile?.icon),
    summary: nonEmpty(account.profile?.description),
  }
  const siteUrl = nonEmpty(homeMetadata?.siteUrl)
  if (siteUrl) metadata.siteUrl = siteUrl
  return metadata
}
