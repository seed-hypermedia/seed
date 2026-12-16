import * as Sentry from '@sentry/bun'

const dsn = process.env.NOTIFY_SENTRY_DSN
const release = process.env.NOTIFY_SENTRY_RELEASE || process.env.SENTRY_RELEASE || undefined
const environment =
  process.env.NOTIFY_SENTRY_ENVIRONMENT || process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || 'production'

// Initialized on import (main.ts imports this module first) when NOTIFY_SENTRY_DSN is set. The Bun SDK needs
// the Bun runtime; route tests import this module under vitest on Node.
const enabled = Boolean(dsn) && typeof Bun !== 'undefined'
if (enabled) {
  Sentry.init({
    dsn,
    release,
    environment,
    tracesSampleRate: 0.1,
    sendDefaultPii: false,
  })
}

/** Reports an unexpected error to Sentry (when initialized). */
export function captureException(error: unknown) {
  if (enabled) Sentry.captureException(error)
}

/** Reports a notable event that is not an exception, with its context (when initialized). */
export function captureMessage(message: string, extra: Record<string, unknown>) {
  if (enabled) Sentry.captureMessage(message, {level: 'warning', extra})
}

// Sentry groups messages by their text, and these carry event ids, account ids and timings. Leaving out every word
// that contains a digit makes one failure on many events one issue.
/** Returns the grouping key for an error report message. */
export function errorReportFingerprint(message: string) {
  return message.replace(/\S*\d\S*/g, '<id>')
}

// A failure that repeats on every 15 second poll would otherwise send thousands of identical events a day.
const errorReportIntervalMs = 10 * 60 * 1000
const lastErrorReportMs = new Map<string, number>()

/** Returns true when a report with this fingerprint may be sent at `nowMs`, and records it as sent. */
export function claimErrorReport(fingerprint: string, nowMs: number) {
  const last = lastErrorReportMs.get(fingerprint)
  if (last !== undefined && nowMs - last < errorReportIntervalMs) return false
  if (lastErrorReportMs.size >= 500) lastErrorReportMs.clear()
  lastErrorReportMs.set(fingerprint, nowMs)
  return true
}

/**
 * Reports an operational problem described by a message (when initialized). Reports that differ only in ids and
 * numbers form one issue, and each issue is sent at most once per ten minutes.
 */
export function captureErrorReport(message: string) {
  if (!enabled) return
  const fingerprint = errorReportFingerprint(message)
  if (!claimErrorReport(fingerprint, Date.now())) return
  Sentry.captureMessage(message, {level: 'error', fingerprint: [fingerprint]})
}
