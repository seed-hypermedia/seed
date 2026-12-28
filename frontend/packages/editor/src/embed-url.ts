import {type DomainResolverFn, extractCommentIdFromUrl, resolveHypermediaUrl} from '@seed-hypermedia/client'
import {hmDomainUrlToWebUrl} from '@seed-hypermedia/client/hm-resolver'
import {commentIdToHmId, packHmId, unpackHmId} from '@shm/shared/utils/entity-id-url'

export type EmbedResolveResult =
  | {kind: 'direct'; url: string}
  | {kind: 'resolved'; url: string}
  | {kind: 'no-match'}
  | {kind: 'error'; error: unknown}

/**
 * Resolve an arbitrary URL into something usable as an embed reference.
 * - Direct: input was already `hm://` or a public gateway link — normalize and return.
 * - Resolved: arbitrary web URL successfully resolved to a Hypermedia document via the domain resolver / OPTIONS fallback.
 * - No-match: resolver ran without throwing but did not find a Hypermedia hmId.
 * - Error: resolver threw (network failure, CORS, etc).
 */
export async function resolveEmbedUrl(
  url: string,
  opts: {
    gwUrl?: any
    domainResolver?: DomainResolverFn
  } = {},
): Promise<EmbedResolveResult> {
  // A comment URL embeds the comment it names (the selected reply when there is one), not
  // the document it sits on.
  const commentId = url.includes('#') ? null : extractCommentIdFromUrl(url)
  if (commentId) return {kind: 'direct', url: packHmId(commentIdToHmId(commentId))}
  const directHmId = hmDomainUrlToWebUrl(url) ? null : unpackHmId(url)
  if (directHmId) {
    return {kind: 'direct', url: packHmId(directHmId)}
  }
  try {
    const res = await resolveHypermediaUrl(url, {domainResolver: opts.domainResolver})
    if (res?.hmId) {
      return {kind: 'resolved', url: packHmId(res.hmId)}
    }
    return {kind: 'no-match'}
  } catch (error) {
    return {kind: 'error', error}
  }
}
