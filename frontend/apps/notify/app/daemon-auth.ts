/**
 * The secret this deployment shares between the daemon and its own services (the daemon's
 * `-site-service-token`). With it the daemon answers notify as it answers the site server: the feed and
 * the documents include the closed areas of the spaces this server is the site of. Without it notify is
 * an anonymous caller and sees open content only, which is how the hosted service runs.
 */
const siteServiceToken = (process.env.SEED_SITE_SERVICE_TOKEN || '').trim()

/** Whether notify reads closed content from its daemon, and so has to apply the rules for it. */
export const daemonReadsClosedContent = siteServiceToken.length > 0

/** Headers for every request to the daemon: gRPC-web, and direct HTTP reads such as `/ipfs/<cid>`. */
export const daemonAuthHeaders: Record<string, string> = daemonReadsClosedContent
  ? {Authorization: `Bearer ${siteServiceToken}`}
  : {}
