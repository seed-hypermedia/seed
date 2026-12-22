import type {PlainMessage} from '@bufbuild/protobuf'
import type {Event} from '@shm/shared'

/**
 * Whether everyone may read the content behind a feed event. A closed event comes from an area only the private
 * members of its space and its site server read: a private space, or a private document. `cid` names the blob the
 * daemon answers reader questions about.
 */
export type EventAccess = {closed: false} | {closed: true; cid: string}

/** What notify asks its daemon about the readers of a blob (`AccessControl.CheckBlobReaders`). */
export type CheckBlobReaders = (input: {cid: string; accounts: string[]}) => Promise<{open: boolean; readers: string[]}>

/** The blob a feed event is about: the new blob itself, or the blob that holds a mention. */
export function getEventBlobCid(event: PlainMessage<Event>): string | null {
  if (event.data.case === 'newBlob') return event.data.value?.cid || null
  if (event.data.case === 'newMention') return event.data.value?.sourceBlob?.cid || null
  return null
}

/**
 * Says whether an event is closed. A notify service that reads its daemon anonymously is only ever shown open
 * events, so it asks nothing. One that reads as the site server asks the daemon about every event, and an event it
 * cannot place is not notified about at all: treating it as open would send private content to anybody.
 */
export async function resolveEventAccess(
  event: PlainMessage<Event>,
  deps: {readsClosedContent: boolean; checkBlobReaders: CheckBlobReaders},
): Promise<EventAccess | null> {
  if (!deps.readsClosedContent) return {closed: false}
  const cid = getEventBlobCid(event)
  if (!cid) return null
  const {open} = await deps.checkBlobReaders({cid, accounts: []})
  return open ? {closed: false} : {closed: true, cid}
}

/** The accounts, among those given, that may read a closed blob: the private members of its space. */
export async function filterBlobReaders(
  cid: string,
  accountIds: string[],
  checkBlobReaders: CheckBlobReaders,
): Promise<Set<string>> {
  const accounts = [...new Set(accountIds)]
  if (!accounts.length) return new Set()
  const {readers} = await checkBlobReaders({cid, accounts})
  // Keep only answers to what was asked, whatever the daemon returns.
  return new Set(readers.filter((reader) => accounts.includes(reader)))
}

/**
 * The page an email about closed content links to: the space itself. The link to the comment or document would
 * carry its path, which is private.
 */
export function getSpaceUrlForClosedContent(contentUrl: string, spaceUid: string): string {
  const url = new URL(contentUrl)
  return url.pathname === `/hm/${spaceUid}` || url.pathname.startsWith(`/hm/${spaceUid}/`)
    ? `${url.origin}/hm/${spaceUid}`
    : url.origin
}
