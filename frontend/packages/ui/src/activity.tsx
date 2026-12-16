import {HMAccountsMetadata, HMActivitySummary, HMComment} from '@seed-hypermedia/client/hm-types'
import {formattedDate, normalizeDate, plainTextOfContent} from '@shm/shared'
import {SizableText} from './text'

export function LibraryEntryUpdateSummary({
  activitySummary,
  accountsMetadata,
  latestComment,
}: {
  activitySummary: HMActivitySummary
  accountsMetadata: HMAccountsMetadata | undefined
  latestComment: HMComment | undefined | null
}) {
  const latestChangeTime = normalizeDate(activitySummary?.latestChangeTime)
  const latestCommentTime = normalizeDate(activitySummary?.latestCommentTime)
  let summaryText = ''
  if (latestChangeTime) {
    summaryText = `Document Changed`
  }
  if (latestCommentTime && latestChangeTime && latestCommentTime > latestChangeTime) {
    const author = latestComment?.author ? accountsMetadata?.[latestComment?.author] : undefined
    const authorName = author?.metadata?.name
    summaryText = `Comment`
    if (authorName && latestComment) {
      summaryText = `${authorName}: ${plainTextOfContent(latestComment.content)}`
    }
  }
  return (
    <div className="flex items-center justify-start gap-2">
      <SizableText size="xs" color="muted" className="line-clamp-1 text-left font-sans" weight="light">
        {summaryText}
      </SizableText>
      <ActivityTime activitySummary={activitySummary} />
    </div>
  )
}

export function ActivityTime({activitySummary}: {activitySummary: HMActivitySummary}) {
  const latestChangeTime = normalizeDate(activitySummary?.latestChangeTime)
  const latestCommentTime = normalizeDate(activitySummary?.latestCommentTime)
  const displayTime =
    latestCommentTime && latestChangeTime && latestCommentTime > latestChangeTime ? latestCommentTime : latestChangeTime
  if (displayTime) {
    return (
      <SizableText
        size="xs"
        color="muted"
        className="line-clamp-1 shrink-0 font-sans opacity-80"
        weight="light"
        suppressHydrationWarning
      >
        ({formattedDate(displayTime)})
      </SizableText>
    )
  }
  return null
}
