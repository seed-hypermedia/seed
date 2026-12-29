/**
 * The peer ID of the daemon whose private content this service knows, or null when it knows none: no site service
 * token, or a daemon that refuses it. A daemon answers a site service for the spaces whose site it is, so an app
 * compares this with the peer a space's own site reports to tell whether the space's private activity is notified.
 * Set by the notifier at the start of a pass; null until the daemon has answered once.
 */
let peerId: string | null = null

export function privateContentPeerId(): string | null {
  return peerId
}

export function setPrivateContentPeerId(next: string | null) {
  peerId = next
}
