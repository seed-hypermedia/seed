import {Code, ConnectError, type Interceptor} from '@connectrpc/connect'
import {AsyncLocalStorage} from 'node:async_hooks'

/**
 * The secret this deployment shares between the daemon and its own services (the daemon's
 * `-site-service-token`). With it the daemon answers notify as it answers the site server: the feed and
 * the documents include the closed areas of the spaces this server is the site of. Without it notify is
 * an anonymous caller and sees open content only.
 *
 * A daemon that does not know the token answers 401 to every request that carries it: an older daemon
 * image, or one started without the token. Notify must not go dark because of that, so it then reads
 * anonymously, as a service with no token does, and offers the token again every few minutes.
 *
 * That step back is taken only while the daemon has never accepted the token. Once it has, notify may
 * hold events from closed areas, and reading on as an anonymous service would treat them as open. From
 * then on a refused token is an error, and nothing is notified until the daemon accepts it again.
 *
 * The token answers one question: what is in the feed, and who may read a closed event. Everything notify looks
 * up to describe an open event (the names of the documents it links, parent comments, authors) goes to a reader
 * who may be anyone, so those reads are made inside `anonymously`, which leaves the token off. Otherwise an open
 * comment that links a private document would carry that document's title to people who cannot read it.
 */
export type DaemonAuth = ReturnType<typeof createDaemonAuth>

const TOKEN_RETRY_MS = 5 * 60 * 1000

export function createDaemonAuth(opts: {token: string; now?: () => number; log?: (message: string) => void}) {
  const token = opts.token.trim()
  const now = opts.now ?? Date.now
  const log = opts.log ?? ((message: string) => console.warn(message))
  let accepted = false
  let refusedAt: number | null = null
  const anonymousScope = new AsyncLocalStorage<true>()

  /** Whether the current request to the daemon carries the token. */
  function sendsToken(): boolean {
    return offersToken() && anonymousScope.getStore() !== true
  }

  // Stable between two calls of `offerAgain`, so one pass over the feed reads the daemon one way throughout.
  function offersToken(): boolean {
    return token !== '' && (accepted || refusedAt === null)
  }

  /** Records the daemon's answer to a request that carried the token. True when the request may be repeated without it. */
  function tokenRefused(): boolean {
    if (accepted) return false
    if (refusedAt === null) {
      log(
        'The daemon refused SEED_SITE_SERVICE_TOKEN (older daemon, or started without -site-service-token). ' +
          'Reading it anonymously: private spaces get no notifications until it accepts the token.',
      )
    }
    refusedAt = now()
    return true
  }

  function tokenAccepted() {
    if (!accepted) log('The daemon accepted SEED_SITE_SERVICE_TOKEN: reading as the site server.')
    accepted = true
    refusedAt = null
  }

  return {
    /**
     * After a refusal, offers the token again once the wait is over. Call it between passes over the feed, never
     * during one: the events of a pass must all be read the same way.
     */
    offerAgain() {
      if (!accepted && refusedAt !== null && now() - refusedAt >= TOKEN_RETRY_MS) refusedAt = null
    },

    /** Whether notify reads closed content from its daemon, and so has to apply the rules for it. */
    readsClosedContent: offersToken,

    /**
     * Runs `fn` with every daemon read inside it made without the token, as any reader would make it. For work
     * whose result goes to people who were not checked against the content.
     */
    anonymously<T>(fn: () => Promise<T>): Promise<T> {
      return anonymousScope.run(true, fn)
    },

    /** Headers for a request to the daemon right now. */
    headers(): Record<string, string> {
      return sendsToken() ? {Authorization: `Bearer ${token}`} : {}
    },

    /** For the gRPC-web transport. */
    interceptor: ((next) => async (req) => {
      const withToken = sendsToken()
      if (!withToken) return next(req)
      req.header.set('Authorization', `Bearer ${token}`)
      try {
        const res = await next(req)
        tokenAccepted()
        return res
      } catch (error) {
        if (ConnectError.from(error).code !== Code.Unauthenticated) {
          // Any other answer came from a handler, so the daemon let the token through.
          if (isDaemonAnswer(error)) tokenAccepted()
          throw error
        }
        if (!tokenRefused()) throw error
        req.header.delete('Authorization')
        return next(req)
      }
    }) satisfies Interceptor,

    /** For direct HTTP reads, such as `/ipfs/<cid>`. */
    async fetch(url: string, init: RequestInit = {}): Promise<Response> {
      if (!sendsToken()) return fetch(url, init)
      const response = await fetch(url, {...init, headers: {...init.headers, Authorization: `Bearer ${token}`}})
      if (response.status !== 401) {
        tokenAccepted()
        return response
      }
      if (!tokenRefused()) return response
      return fetch(url, init)
    },
  }
}

/** A gRPC status the daemon itself produced, as opposed to a network failure before it answered. */
function isDaemonAnswer(error: unknown): boolean {
  const code = ConnectError.from(error).code
  return code !== Code.Unavailable && code !== Code.Unknown && code !== Code.DeadlineExceeded && code !== Code.Canceled
}

export const daemonAuth = createDaemonAuth({token: process.env.SEED_SITE_SERVICE_TOKEN || ''})
