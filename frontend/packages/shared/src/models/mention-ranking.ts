import type {HMMentionCandidate} from '@seed-hypermedia/client/hm-types'
import type {RecentsResult} from './recents'

const DAY = 86_400_000
const VISIT_HALF_LIFE = 7 * DAY
const ACTIVITY_HALF_LIFE = 14 * DAY

const accountRoleLabels = {
  'site-owner': 'Space owner',
  'site-editor': 'Space editor',
  'document-editor': 'Document editor',
  'site-follower': 'Space follower',
}

/** Loaded conversation participants used only for account mention relevance. */
export type MentionThreadContext = {
  participants?: {uid: string; latestCommentTime?: number; isThreadAuthor?: boolean}[]
  replyAuthorUid?: string
  /** The acting account is omitted from reply suggestions, including known aliases. */
  selectedAccountUid?: string
}

export function timeAgo(time: number, now: number) {
  const elapsed = Math.max(0, now - time)
  if (elapsed < 60_000) return 'just now'
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m ago`
  if (elapsed < DAY) return `${Math.floor(elapsed / 3_600_000)}h ago`
  if (elapsed < 365 * DAY) return `${Math.floor(elapsed / DAY)}d ago`
  return `${Math.floor(elapsed / (365 * DAY))}y ago`
}

/** Shared desktop/mobile subtitle, keeping account IDs only as a last-resort hint. */
export function mentionCandidateSubtitle(candidate: HMMentionCandidate) {
  const publicName = candidate.petname && candidate.publicName !== candidate.petname ? candidate.publicName : undefined
  const hint = [candidate.hint, publicName].filter(Boolean).join(' · ')
  if (hint) return hint
  if (candidate.type === 'document') return candidate.parentNames.join(' / ')
  const uid = candidate.id.uid
  return uid.length > 16 ? `${uid.slice(0, 8)}…${uid.slice(-6)}` : uid
}

const MAX_BREADCRUMB_SEGMENTS = 3

/** Display label for one slug path segment ("my-note" -> "My note"). */
export function formatPathSegment(segment: string) {
  const [first = '', ...rest] = segment.split('-')
  return [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join(' ')
}

/**
 * Breadcrumb labels for a document mention row: space name followed by ancestor
 * path segments, middle-collapsed with an ellipsis when deeper than the cap.
 */
export function mentionBreadcrumbSegments(candidate: HMMentionCandidate, spaceName?: string) {
  const raw = candidate.parentNames.length
    ? candidate.parentNames
    : [candidate.id.uid, ...(candidate.id.path || []).slice(0, -1)]
  const segments = raw.map((segment, i) => (i === 0 ? spaceName || segment : formatPathSegment(segment)))
  return segments.length > MAX_BREADCRUMB_SEGMENTS ? [segments[0]!, '…', segments[segments.length - 1]!] : segments
}

/** Canonical key distinguishing account profiles from home documents and ignoring versions. */
export function mentionCandidateKey(id: HMMentionCandidate['id'], mode: HMMentionCandidate['type']) {
  return `${mode}:${id.uid}:${mode === 'document' ? JSON.stringify(id.path || []) : ''}`
}

/**
 * How well a set of labels matches the query: 0 exact, 1 prefix, 2 every token contained,
 * 4 no match. No subsequence tier: almost any title holds a three-letter query's letters in order.
 */
function textMatchTier(labels: string[], normalized: string) {
  let tier = normalized ? 4 : 0
  for (const label of labels) {
    if (label === normalized) tier = Math.min(tier, 0)
    else if (label.startsWith(normalized)) tier = Math.min(tier, 1)
    else if (normalized.split(/\s+/).every((token) => label.includes(token))) tier = Math.min(tier, 2)
  }
  return tier
}

/** Deterministic text-first ranking with blended local and public relevance signals. */
export function rankMentionCandidates(
  candidates: HMMentionCandidate[],
  query: string,
  recents: RecentsResult[],
  now = Date.now(),
  thread: MentionThreadContext = {},
): HMMentionCandidate[] {
  const normalized = query.trim().toLocaleLowerCase()
  const visits = new Map(
    recents.map((r) => [mentionCandidateKey(r.id, r.id.path?.[0] === ':profile' ? 'account' : 'document'), r.time]),
  )
  const participants = new Map(thread.participants?.map((participant) => [participant.uid, participant]))
  // Alias and canonical search hits can arrive in either order. Collect identities
  // before deduplicating so the winning row keeps the thread's original author ID.
  const accountIdentities = new Map<string, Set<string>>()
  for (const candidate of candidates) {
    if (candidate.type !== 'account') continue
    const identities = accountIdentities.get(candidate.id.uid) || new Set([candidate.id.uid])
    if (candidate.sourceAccountUid) identities.add(candidate.sourceAccountUid)
    candidate.sourceAccountUids?.forEach((uid) => identities.add(uid))
    accountIdentities.set(candidate.id.uid, identities)
  }
  const seen = new Set<string>()
  return candidates
    .flatMap((candidate) => {
      if (
        candidate.type === 'account' &&
        thread.selectedAccountUid &&
        accountIdentities.get(candidate.id.uid)?.has(thread.selectedAccountUid)
      )
        return []
      const key = mentionCandidateKey(candidate.id, candidate.type)
      if (seen.has(key)) return []
      seen.add(key)
      // An unnamed account carries its ID as title; the ID matches by prefix only, below.
      const labels = [candidate.title, candidate.publicName, candidate.petname, candidate.id.path?.join('/')]
        .filter((v): v is string => !!v && v !== candidate.id.uid)
        .map((v) => v.toLocaleLowerCase())
      let currentTier = textMatchTier(labels, normalized)
      // A base58 ID holds nearly any short word as a subsequence, so a pasted ID matches by prefix only.
      const uid = candidate.id.uid.toLocaleLowerCase()
      if (uid === normalized) currentTier = 0
      else if (uid.startsWith(normalized)) currentTier = Math.min(currentTier, 1)
      // A name the entity no longer has is a legitimate match, but only when nothing current matches,
      // and it sorts after every current-name match below (#1147).
      const formerTier = candidate.formerName
        ? textMatchTier([candidate.formerName.toLocaleLowerCase()], normalized)
        : 4
      const isFormerNameMatch = currentTier === 4 && formerTier < 4
      const tier = isFormerNameMatch ? formerTier : currentTier
      if (tier === 4) return []
      const visit = visits.get(key)
      const visitScore = visit === undefined ? 0 : Math.pow(0.5, Math.max(0, now - visit) / VISIT_HALF_LIFE)
      const activityScore =
        candidate.activityTime === undefined
          ? 0
          : Math.pow(0.5, Math.max(0, now - candidate.activityTime) / ACTIVITY_HALF_LIFE)
      const identities = candidate.type === 'account' ? accountIdentities.get(candidate.id.uid) : undefined
      const matchingParticipants = Array.from(identities || []).flatMap((uid) => participants.get(uid) || [])
      const participant = matchingParticipants.length
        ? {
            isThreadAuthor: matchingParticipants.some((p) => p.isThreadAuthor),
            latestCommentTime: matchingParticipants.reduce<number | undefined>(
              (latest, p) =>
                p.latestCommentTime === undefined
                  ? latest
                  : Math.max(latest ?? p.latestCommentTime, p.latestCommentTime),
              undefined,
            ),
          }
        : undefined
      const directReply = !!thread.replyAuthorUid && !!identities?.has(thread.replyAuthorUid)
      const score =
        2 * visitScore +
        1.5 * activityScore +
        Number(candidate.sameSite) +
        Number(candidate.type === 'account' && candidate.issuedContact) +
        (directReply ? 5 : participant ? 3 : 0)
      const activityHint =
        candidate.activityTime === undefined
          ? undefined
          : `${candidate.activityType === 'comment' ? 'Commented' : 'Published'} ${timeAgo(
              candidate.activityTime,
              now,
            )}`
      const visitHint = visit === undefined ? undefined : `Visited ${timeAgo(visit, now)}`
      let hint: string | undefined
      if (candidate.type === 'account') {
        const relationship = directReply
          ? 'Replying to'
          : participant?.isThreadAuthor
            ? 'Thread author'
            : participant
              ? 'In this thread'
              : candidate.accountRole
                ? accountRoleLabels[candidate.accountRole]
                : candidate.issuedContact
                  ? 'Contact'
                  : undefined
        const activity =
          participant?.latestCommentTime === undefined
            ? activityHint
            : `${participant.isThreadAuthor ? 'Commented' : 'Replied'} ${timeAgo(participant.latestCommentTime, now)}`
        hint =
          [activity || (!relationship ? visitHint : undefined), relationship].filter(Boolean).join(' · ') || undefined
      } else {
        hint = activityHint || visitHint || (candidate.sameSite ? 'In this space' : undefined)
        if (!candidate.id.path?.length) hint = ['Home document', hint].filter(Boolean).join(' · ')
      }
      if (isFormerNameMatch) hint = [`Formerly ${candidate.formerName}`, hint].filter(Boolean).join(' · ')
      return [
        {
          candidate: {...candidate, formerName: isFormerNameMatch ? candidate.formerName : undefined, hint},
          tier,
          score,
          key,
          isFormerNameMatch,
        },
      ]
    })
    .sort(
      (a, b) =>
        Number(a.isFormerNameMatch) - Number(b.isFormerNameMatch) ||
        a.tier - b.tier ||
        b.score - a.score ||
        a.candidate.title.localeCompare(b.candidate.title) ||
        a.key.localeCompare(b.key),
    )
    .map((v) => v.candidate)
}
