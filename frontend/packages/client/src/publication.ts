/** Strict writers prepare all writes before submission; actors persist follow-ups before submission. */
export type PublicationProfile = 'strict' | 'durable-follow-up'

export type PublicationMaintenance = {
  status: 'not-required' | 'submitted' | 'pending' | 'needs-attention'
  jobIds: string[]
  error?: string
}

export type PublicationOutcome<Receipt> =
  | {status: 'not-published'; profile: PublicationProfile; error: unknown}
  | {status: 'unconfirmed'; profile: PublicationProfile; error: unknown; jobIds: string[]}
  | {status: 'published'; profile: PublicationProfile; receipt: Receipt; maintenance: PublicationMaintenance}

/**
 * Publication and maintenance are separate outcomes. A failed durable save stops submission.
 * After submission succeeds its receipt is retained even if releasing maintenance fails.
 * Strict submission does not claim atomicity or verified parent visibility.
 */
export async function executePublication<Receipt>(
  options: {
    publish: () => Promise<Receipt>
  } & (
    | {profile: 'strict'; prepare: () => Promise<void>}
    | {
        profile: 'durable-follow-up'
        prepare: () => Promise<string[]>
        release: (jobId: string, receipt: Receipt) => Promise<unknown>
      }
  ),
): Promise<PublicationOutcome<Receipt>> {
  let receipt: Receipt
  let jobIds: string[] = []
  try {
    if (options.profile === 'durable-follow-up') jobIds = await options.prepare()
    else await options.prepare()
  } catch (error) {
    return {status: 'not-published', profile: options.profile, error}
  }
  try {
    receipt = await options.publish()
  } catch (error) {
    // A lost response is not proof that the server rejected the write. Held jobs retain
    // their primary-action proof so recovery can verify it without recreating the child.
    return {status: 'unconfirmed', profile: options.profile, error, jobIds}
  }
  const errors: string[] = []
  if (options.profile === 'durable-follow-up') {
    for (const id of jobIds) {
      try {
        await options.release(id, receipt)
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error))
      }
    }
  }
  return {
    status: 'published',
    profile: options.profile,
    receipt,
    maintenance: {
      status: errors.length
        ? 'needs-attention'
        : options.profile === 'strict'
          ? 'submitted'
          : jobIds.length
            ? 'pending'
            : 'not-required',
      jobIds,
      ...(errors.length ? {error: errors.join('; ')} : {}),
    },
  }
}
