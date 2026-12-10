import * as Sentry from '@sentry/remix'
import {nodeProfilingIntegration} from '@sentry/profiling-node'
import fs from 'node:fs'
import path from 'node:path'
import {sentryTokenScrubOptions} from './app/sentry-scrub.mjs'

const dsn = process.env.SITE_SENTRY_DSN
const release =
  process.env.SITE_SENTRY_RELEASE || process.env.SENTRY_RELEASE || readFileFirstLine('COMMIT_HASH') || undefined
const environment =
  process.env.SITE_SENTRY_ENVIRONMENT || process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || 'production'

if (dsn) {
  Sentry.init({
    dsn,
    release,
    environment,
    autoInstrumentRemix: true,
    integrations: [nodeProfilingIntegration()],
    tracesSampler: (samplingContext) => {
      const url =
        samplingContext?.normalizedRequest?.url ||
        samplingContext?.request?.url ||
        samplingContext?.transactionContext?.name ||
        ''
      if (typeof url === 'string') {
        if (url.includes('/healthz') || url.includes('/health')) return 0
        if (url.endsWith('.map') || url.endsWith('.ico')) return 0
      }
      return 0.1
    },
    profilesSampleRate: 1.0,
    sendDefaultPii: false,
    ...sentryTokenScrubOptions,
    ignoreErrors: ['AbortError', /Unexpected token '<'/, /Loading chunk \d+ failed/],
  })
}

// On SIGTERM remix-serve stops accepting connections, but the process stays alive: connections to the daemon and
// Sentry's timers keep it running. Docker then waits out its stop timeout (30 seconds on our servers) and kills it.
// Give requests in flight a moment to finish, send what Sentry has buffered, and exit.
const shutdownGraceMs = 2000
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, async () => {
    await Promise.all([Sentry.close(shutdownGraceMs), new Promise((resolve) => setTimeout(resolve, shutdownGraceMs))])
    process.exit(0)
  })
}

function readFileFirstLine(name) {
  try {
    const p = path.join(process.cwd(), name)
    return fs.readFileSync(p, 'utf8').trim() || null
  } catch {
    return null
  }
}
