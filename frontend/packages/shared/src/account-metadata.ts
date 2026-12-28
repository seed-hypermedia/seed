import {Struct} from '@bufbuild/protobuf'
import {HMDocumentMetadataSchema, HMMetadata, hmMetadataJsonCorrection} from '@seed-hypermedia/client/hm-types'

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

function parseDocumentMetadata(metadata: Struct | undefined): HMMetadata {
  const metadataJson = (metadata?.toJson({emitDefaultValues: true, enumAsInteger: false}) || {}) as Record<
    string,
    unknown
  >
  if (metadataJson.theme === '[object Object]') {
    metadataJson.theme = undefined
  }
  const parsedMetadata = HMDocumentMetadataSchema.safeParse(hmMetadataJsonCorrection(metadataJson))
  if (!parsedMetadata.success) {
    return {}
  }
  return parsedMetadata.data
}

function nonEmptyProfileField(value: string | undefined): string | undefined {
  if (!value) {
    return undefined
  }
  if (!value.trim()) {
    return undefined
  }
  return value
}

export function accountMetadataFromAccount(account: AccountMetadataInput): HMMetadata {
  // The space's site comes from the account, whose siteUrl the daemon takes from the Profile, falling back
  // to the home document only for legacy public spaces. The home document's own value may be stale.
  const {siteUrl: _homeSiteUrl, ...metadata} = parseDocumentMetadata(
    account.homeDocumentInfo?.metadata || account.metadata,
  )
  const siteUrl = account.metadata?.fields.siteUrl?.kind

  return {
    ...metadata,
    ...(siteUrl?.case === 'stringValue' && siteUrl.value ? {siteUrl: siteUrl.value} : {}),
    name: nonEmptyProfileField(account.profile?.name),
    icon: nonEmptyProfileField(account.profile?.icon),
    summary: nonEmptyProfileField(account.profile?.description),
  }
}
