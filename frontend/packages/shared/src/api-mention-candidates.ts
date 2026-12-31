import type {HMMentionCandidate, HMMentionCandidatesRequest} from '@seed-hypermedia/client/hm-types'
import {Code, ConnectError} from '@connectrpc/connect'
import {loadAccount} from './api-account'
import {UNKNOWN_PROFILE_NAME} from './content'
import {EntityKindFilter} from './client/.generated/entities/v1alpha/entities_pb'
import type {HMRequestImplementation} from './api-types'
import type {GRPCClient} from './grpc-client'
import {Role} from './client/.generated/documents/v3alpha/access_control_pb'
import {FeedOrder} from './client/.generated/activity/v1alpha/activity_pb'
import {hmId, unpackHmId} from './utils/entity-id-url'
import {entityQueryPathToHmIdPath, hmIdPathToEntityQueryPath} from './utils/path-api'

const LIMIT = 100
// Search hits requested per keystroke. The picker resolves at most RESOLUTION_LIMIT of them, and every hit
// the daemon returns costs it a resolution pass and a version check first, so 100 made typing a mention
// several times more expensive than the menu could ever show.
const SEARCH_LIMIT = 30
const RESOLUTION_LIMIT = 20
const caches = new WeakMap<GRPCClient, Map<string, {expires: number; value: Promise<unknown>}>>()

// Public metadata and graph lookups are reused across queries, but never across daemon clients.
function cached<T>(client: GRPCClient, key: string, get: () => Promise<T>, retainVerifiedHead = false): Promise<T> {
  let cache = caches.get(client)
  if (!cache) {
    cache = new Map()
    caches.set(client, cache)
  }
  const existing = cache.get(key)
  if (existing && existing.expires > Date.now()) return existing.value as Promise<T>
  if (cache.size > 500) cache.clear()
  const value = get().catch((error) => {
    if (
      retainVerifiedHead &&
      existing &&
      error instanceof ConnectError &&
      (error.code === Code.Unavailable || error.code === Code.DeadlineExceeded)
    ) {
      return existing.value as Promise<T>
    }
    cache.delete(key)
    throw error
  })
  cache.set(key, {expires: Date.now() + 15_000, value})
  return value
}

/** Whether a document asks to be left out of search, the way the daemon reads it: only the boolean true. */
function isHiddenFromSearch(metadata: {toJson(): unknown} | undefined): boolean {
  return (metadata?.toJson() as {hideFromSearch?: unknown} | undefined)?.hideFromSearch === true
}

/** Mode-specific bounded mention discovery, using raw search types and current published heads. */
export const MentionCandidates: HMRequestImplementation<HMMentionCandidatesRequest> = {
  async getData(client, input) {
    const query = input.query.trim()
    const [search, contacts, members, capabilities, events, directory, knownAccounts] = await Promise.all([
      query
        ? client.entities.searchEntities({
            query,
            loggedAccountUid: input.perspectiveAccountUid,
            includeBody: false,
            pageSize: SEARCH_LIMIT,
            entityKindFilter:
              input.mode === 'account'
                ? [EntityKindFilter.ENTITY_KIND_SPACE, EntityKindFilter.ENTITY_KIND_CONTACT]
                : [EntityKindFilter.ENTITY_KIND_SPACE, EntityKindFilter.ENTITY_KIND_DOCUMENT],
          })
        : undefined,
      input.perspectiveAccountUid
        ? cached(client, `contacts:${input.perspectiveAccountUid}`, () =>
            client.documents.listContacts({
              filter: {case: 'account', value: input.perspectiveAccountUid!},
              pageSize: LIMIT,
            }),
          ).catch(() => undefined)
        : undefined,
      input.siteUid
        ? cached(client, `members:${input.siteUid}`, () =>
            client.documents.listContacts({filter: {case: 'subject', value: input.siteUid!}, pageSize: LIMIT}),
          ).catch(() => undefined)
        : undefined,
      input.siteUid
        ? cached(client, `caps:${input.siteUid}:${input.documentId?.path?.join('/') || ''}`, () =>
            client.accessControl.listCapabilities({
              account: input.siteUid!,
              path: hmIdPathToEntityQueryPath(input.documentId?.path ?? null),
              pageSize: LIMIT,
            }),
          ).catch(() => undefined)
        : undefined,
      cached(client, 'mention-activity', () =>
        client.activityFeed.listEvents({
          pageSize: LIMIT,
          filterEventType: ['Ref', 'Comment'],
          order: FeedOrder.CLAIMED_TIME,
        }),
      ).catch(() => undefined),
      input.mode === 'document'
        ? cached(client, `mention-documents:${input.siteUid || ''}`, () =>
            client.documents.listDocuments({account: input.siteUid, pageSize: LIMIT}),
          ).catch(() => undefined)
        : undefined,
      input.mode === 'account' && !query
        ? cached(client, 'mention-known-accounts', () => client.documents.listAccounts({pageSize: LIMIT})).catch(
            () => undefined,
          )
        : undefined,
    ])
    const contactNames = new Map(contacts?.contacts.map((c) => [c.subject, c.name]))
    // Search can find a matching issued contact beyond the bounded first contacts page.
    if (input.perspectiveAccountUid)
      search?.entities.forEach((entity) => {
        if (entity.type !== 'contact') return
        const id = unpackHmId(entity.id)
        if (id && !contactNames.has(id.uid)) contactNames.set(id.uid, entity.content)
      })
    const accountRoles = new Map<string, NonNullable<HMMentionCandidate['accountRole']>>()
    if (input.siteUid) accountRoles.set(input.siteUid, 'site-owner')
    members?.contacts.forEach((c) => {
      if ((c.metadata?.toJson() as {subscribe?: {site?: boolean}})?.subscribe?.site && !accountRoles.has(c.account))
        accountRoles.set(c.account, 'site-follower')
    })
    capabilities?.capabilities.forEach((c) => {
      if (c.role !== Role.WRITER) return
      const current = accountRoles.get(c.delegate)
      if (current === 'site-owner' || current === 'site-editor') return
      accountRoles.set(c.delegate, c.path || c.isExact ? 'document-editor' : 'site-editor')
    })
    const siteMembers = new Set(accountRoles.keys())
    const activity = new Map<string, {time: number; type: 'publication' | 'comment'}>()
    const ids = new Map<string, ReturnType<typeof hmId>>()
    // Search leaves these documents out by itself. The other sources do not, so documents the directory
    // already shows as hidden are skipped here, before they take one of the few places that get resolved.
    // `directory` is only listed for documents: an account is still offered when its home document is hidden.
    const hidden = new Set(
      directory?.documents
        .filter((doc) => isHiddenFromSearch(doc.metadata))
        .map((doc) => hmId(doc.account, {path: entityQueryPathToHmIdPath(doc.path)}).id),
    )
    const add = (id: ReturnType<typeof hmId>) => {
      if (hidden.has(hmId(id.uid, {path: id.path}).id)) return
      const key = input.mode === 'account' ? id.uid : `${id.uid}:${JSON.stringify(id.path || [])}`
      if (!ids.has(key)) ids.set(key, id)
    }
    // Matches enter the bounded pool before contextual candidates. A hit on a name the entity no
    // longer has is kept, but remembered as historical so ranking can demote it and the row can
    // explain why it matched (#1147). The daemon tags such hits; a title hit it could not carry to the
    // document's current version (a version without the latest marker) is one as well, which also
    // covers daemons that predate the tag.
    type SearchMatch = {kind: 'current' | 'former'; matchedName: string}
    const searchMatches = new Map<string, SearchMatch>()
    const candidateKey = (id: ReturnType<typeof hmId>) =>
      input.mode === 'account' ? id.uid : `${id.uid}:${JSON.stringify(id.path || [])}`
    ;(search?.entities ?? []).forEach((entity) => {
      const unpacked = unpackHmId(entity.id)
      if (!unpacked) return
      const eligible =
        input.mode === 'account'
          ? entity.type === 'profile' ||
            entity.type === 'contact' ||
            (!unpacked.path?.length && entity.type === 'title')
          : ['document', 'title', 'profile'].includes(entity.type)
      if (!eligible) return
      const id = input.mode === 'account' ? hmId(unpacked.uid) : hmId(unpacked.uid, {path: unpacked.path})
      const former = entity.isFormerName || (!!unpacked.version && !unpacked.latest)
      const key = candidateKey(id)
      const existing = searchMatches.get(key)
      // A current-name hit wins over a former-name hit on the same entity.
      if (!existing || (existing.kind === 'former' && !former)) {
        searchMatches.set(key, {kind: former ? 'former' : 'current', matchedName: entity.content})
      }
      add(id)
    })
    input.seedIds?.slice(0, 20).forEach((id) => {
      add(id)
    })
    if (input.mode === 'account') {
      contactNames.forEach((_name, uid) => add(hmId(uid)))
      siteMembers.forEach((uid) => add(hmId(uid)))
    }
    events?.events.forEach((event) => {
      if (event.data.case !== 'newBlob') return
      const blob = event.data.value
      if (blob.blobType !== 'Ref' && blob.blobType !== 'Comment') return
      const author = event.account || blob.author
      const time = event.eventTime?.toDate().getTime()
      if (author && time !== undefined && (!activity.has(author) || activity.get(author)!.time < time))
        activity.set(author, {time, type: blob.blobType === 'Comment' ? 'comment' : 'publication'})
      if (input.mode === 'account' && author) add(hmId(author))
      if (input.mode === 'document' && blob.blobType === 'Ref') {
        const id = unpackHmId(blob.resource)
        if (id) add(id)
      }
    })
    directory?.documents.forEach((doc) => add(hmId(doc.account, {path: entityQueryPathToHmIdPath(doc.path)})))
    knownAccounts?.accounts.forEach((account) => add(hmId(account.id)))
    // Interleave contextual sources so a large following list cannot exclude activity/site seeds.
    const all = Array.from(ids.values())
    const groups = [
      all.filter((id) => searchMatches.has(candidateKey(id))),
      all.filter(
        (id) =>
          input.seedIds?.some(
            (seed) =>
              seed.uid === id.uid &&
              (input.mode === 'account' || JSON.stringify(seed.path || []) === JSON.stringify(id.path || [])),
          ),
      ),
      all
        .filter((id) => contactNames.has(id.uid))
        .sort(
          (a, b) =>
            Number(contactNames.get(b.uid)?.toLocaleLowerCase().startsWith(query.toLocaleLowerCase())) -
            Number(contactNames.get(a.uid)?.toLocaleLowerCase().startsWith(query.toLocaleLowerCase())),
        ),
      all.filter((id) => siteMembers.has(id.uid) || id.uid === input.siteUid),
      all.filter((id) => activity.has(id.uid)),
      all,
    ]
    const selected = new Map<string, ReturnType<typeof hmId>>()
    for (let round = 0; round < LIMIT && selected.size < LIMIT; round++) {
      for (const group of groups) {
        const id = group[round]
        if (id && selected.size < LIMIT) selected.set(input.mode === 'account' ? id.uid : id.id, id)
      }
    }
    // Resolve only the first page the picker can display. Resolving every discovered
    // entity made opening the menu proportional to the user's entire contact graph.
    const matches = groups[0] || []
    // Only contacts whose petname holds the query get resolved ahead of the search matches. Putting
    // every contact first let a large contact list take the whole budget, so matches never loaded.
    const needle = query.toLocaleLowerCase()
    const namedContacts = (groups[2] || []).filter(
      (id) => contactNames.get(id.uid)?.toLocaleLowerCase().includes(needle),
    )
    // The same entity reaches here as distinct id objects from several groups: keep one per key.
    const pendingByKey = new Map<string, ReturnType<typeof hmId>>()
    for (const id of query
      ? [...namedContacts, ...matches, ...Array.from(selected.values())]
      : Array.from(selected.values())) {
      const key = input.mode === 'account' ? id.uid : id.id
      if (!pendingByKey.has(key)) pendingByKey.set(key, id)
    }
    const pending = Array.from(pendingByKey.values()).slice(0, RESOLUTION_LIMIT)
    // matchPriority: 2 = the query names the entity today, 1 = it named it once, 0 = contextual seed.
    const results: Array<{candidate: HMMentionCandidate; matchPriority: number}> = []
    let index = 0
    await Promise.all(
      Array.from({length: Math.min(8, pending.length)}, async () => {
        while (index < pending.length) {
          const id = pending[index++]!
          try {
            if (input.mode === 'account') {
              const account = await cached(client, `account:${id.uid}`, () => loadAccount(client, id.uid))
              if (account.type !== 'account') continue
              const uid = account.id.uid
              const metadata = account.metadata || {}
              const petname = contactNames.get(uid) ?? contactNames.get(id.uid)
              const searchMatch = searchMatches.get(candidateKey(id))
              // The matched text is historical when the daemon says so, or when it is none of the
              // names the row will show (an alias resolved to an account named differently now).
              const currentNames = [petname, metadata.name, uid]
                .filter((name): name is string => !!name)
                .map((name) => name.trim().toLocaleLowerCase())
              const formerName =
                searchMatch &&
                (searchMatch.kind === 'former' ||
                  !currentNames.includes(searchMatch.matchedName.trim().toLocaleLowerCase()))
                  ? searchMatch.matchedName
                  : undefined
              results.push({
                matchPriority: searchMatch ? (formerName ? 1 : 2) : 0,
                candidate: {
                  id: hmId(uid),
                  type: 'account',
                  sourceAccountUid: id.uid,
                  sourceAccountUids: [id.uid],
                  title: petname || metadata.name || UNKNOWN_PROFILE_NAME,
                  publicName: metadata.name,
                  petname,
                  formerName,
                  icon: metadata.icon || '',
                  parentNames: [],
                  searchQuery: query,
                  sameSite: siteMembers.has(uid) || siteMembers.has(id.uid),
                  accountRole: accountRoles.get(uid) ?? accountRoles.get(id.uid),
                  issuedContact: contactNames.has(uid) || contactNames.has(id.uid),
                  activityTime: activity.get(uid)?.time,
                  activityType: activity.get(uid)?.type,
                },
              })
            } else {
              const doc = await cached(
                client,
                `document:${id.uid}:${JSON.stringify(id.path || [])}`,
                () => client.documents.getDocumentInfo({account: id.uid, path: hmIdPathToEntityQueryPath(id.path)}),
                true,
              )
              if (!doc.version || isHiddenFromSearch(doc.metadata)) continue
              const metadata = doc.metadata?.toJson() as {name?: string; icon?: string} | undefined
              const searchMatch = searchMatches.get(candidateKey(id))
              results.push({
                matchPriority: searchMatch?.kind === 'current' ? 2 : searchMatch?.kind === 'former' ? 1 : 0,
                candidate: {
                  id: hmId(doc.account, {
                    path: entityQueryPathToHmIdPath(doc.path),
                    version: doc.version,
                    latest: true,
                  }),
                  type: 'document',
                  title: metadata?.name || doc.path || 'Home document',
                  formerName: searchMatch?.kind === 'former' ? searchMatch.matchedName : undefined,
                  icon: metadata?.icon || '',
                  parentNames: [doc.account, ...(id.path || []).slice(0, -1)],
                  searchQuery: query,
                  sameSite: doc.account === input.siteUid,
                  issuedContact: false,
                  activityTime: doc.updateTime?.toDate().getTime() ?? doc.createTime?.toDate().getTime(),
                  activityType: 'publication',
                },
              })
            }
          } catch {
            // An unavailable or unpublished target must never become a different mention kind.
          }
        }
      }),
    )
    // Several source keys (an alias, a delegated agent key) can resolve to one account. Keep one
    // row per entity, preferring a current-name hit over a historical one and that over a
    // contextual seed, and remember every identity it was reached by.
    const merged = new Map<string, {candidate: HMMentionCandidate; matchPriority: number}>()
    for (const result of results) {
      const key = mentionCandidateResultKey(result.candidate)
      const existing = merged.get(key)
      const sourceAccountUids = Array.from(
        new Set([...(existing?.candidate.sourceAccountUids || []), ...(result.candidate.sourceAccountUids || [])]),
      )
      const preferResult =
        !existing ||
        result.matchPriority > existing.matchPriority ||
        (result.matchPriority === existing.matchPriority &&
          result.candidate.issuedContact &&
          !existing.candidate.issuedContact)
      if (preferResult) {
        merged.set(key, {...result, candidate: {...result.candidate, sourceAccountUids}})
      } else {
        existing.candidate.sourceAccountUids = sourceAccountUids
      }
    }
    // Resolution order is a race between workers; return a deterministic order with every
    // current-name match ahead of every former-name match.
    return Array.from(merged.values())
      .sort(
        (a, b) =>
          b.matchPriority - a.matchPriority ||
          a.candidate.title.localeCompare(b.candidate.title) ||
          mentionCandidateResultKey(a.candidate).localeCompare(mentionCandidateResultKey(b.candidate)),
      )
      .map((result) => result.candidate)
  },
}

function mentionCandidateResultKey(candidate: HMMentionCandidate) {
  return candidate.type === 'account'
    ? candidate.id.uid
    : `${candidate.id.uid}:${JSON.stringify(candidate.id.path || [])}`
}
