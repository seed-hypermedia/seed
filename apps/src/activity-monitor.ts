import type * as api from '@/api'
import type * as apisvc from '@/api-service'
import * as activityTriggers from '@/activity-triggers'
import * as cbor from '@/cbor'
import {log} from '@/log'
import {PollLoop} from '@/poll-loop'
import {createSeedClient, type SeedClient} from '@seed-hypermedia/client'
import type {Database} from 'bun:sqlite'
import {stmt} from '@/statements'

/** Options for the background HM activity monitor. */
export type ActivityMonitorOptions = {
  hmServerUrl: string
  pollIntervalMs: number
  pageSize: number
  maxPagesPerPoll: number
  /** Per-request timeout for ListEvents; a hung fetch is aborted so it can't wedge the loop. Default 20s. */
  requestTimeoutMs?: number
  /** Safety-net timeout for a whole poll cycle, enforced by {@link PollLoop}. Default 60s. */
  pollTimeoutMs?: number
  client?: Pick<SeedClient, 'request'>
}

const DEFAULT_REQUEST_TIMEOUT_MS = 20_000

/**
 * The event types the monitor asks the feed for: the feed's own default list plus `metadata/Link`,
 * an account or document named by a document attribute. The default leaves that one out, so a
 * document that sets `Owner` to an agent's account would never reach its mention trigger.
 */
export const ACTIVITY_EVENT_TYPES = [
  'Ref',
  'Capability',
  'Comment',
  'DagPB',
  'Profile',
  'Contact',
  'comment/Embed',
  'doc/Embed',
  'doc/Link',
  'doc/Button',
  'metadata/Link',
]
const DEFAULT_POLL_TIMEOUT_MS = 60_000

type Watermark = {seenKeys: string[]; lastSuccessAt?: number}

type EnabledTriggerRow = {account_id: string; agent_id: string | null; created_at: number; source_cbor: Uint8Array}

/** Polls HM ActivityFeed and asks the agent service to fire matching triggers. */
export class ActivityMonitor {
  readonly #db: Database
  readonly #service: apisvc.Service
  readonly #options: ActivityMonitorOptions
  readonly #loop: PollLoop

  constructor(db: Database, service: apisvc.Service, options: ActivityMonitorOptions) {
    this.#db = db
    this.#service = service
    this.#options = options
    this.#loop = new PollLoop({
      label: 'Agents Activity',
      intervalMs: options.pollIntervalMs,
      timeoutMs: options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS,
      run: (signal) => this.pollOnce(signal),
    })
  }

  /** Starts polling until `stop()` is called. */
  start(): void {
    this.#loop.start()
  }

  /** Stops future polls. An in-flight poll is allowed to finish. */
  stop(): void {
    this.#loop.stop()
  }

  /**
   * Runs one polling cycle for all accounts that have enabled triggers.
   *
   * `signal` bounds the whole cycle (see {@link PollLoop}): when it aborts, the cycle stops fetching and
   * returns instead of grinding through the remaining accounts. Accounts are polled in a stable order, so
   * a cycle repeatedly cut short still makes progress — the next cycle starts again from the first account.
   */
  async pollOnce(signal?: AbortSignal): Promise<void> {
    const feeds = new Map<string, EnabledTriggerRow>()
    for (const row of this.#enabledActivityTriggerRows()) {
      const key = JSON.stringify([row.account_id, row.agent_id])
      const first = feeds.get(key)
      if (!first || row.created_at < first.created_at) feeds.set(key, row)
    }
    for (const {account_id: accountId, agent_id: agentId, created_at: earliest} of feeds.values()) {
      if (signal?.aborted) {
        console.warn('[Agents Activity] Poll cycle aborted, skipping remaining accounts', {
          nextAccountId: accountId,
          serverUrl: this.#options.hmServerUrl,
        })
        return
      }
      await this.#pollAccount(accountId, agentId, earliest, signal)
    }
  }

  /**
   * Per-request deadline for one ListEvents call, combined with the cycle-wide `signal` so a hung request
   * is cut off by whichever fires first. Without the cycle signal a slow upstream could keep the cycle
   * alive far past the loop's own timeout, one 20s request at a time.
   */
  #requestSignal(cycle?: AbortSignal): AbortSignal {
    const perRequest = AbortSignal.timeout(this.#options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)
    return cycle ? AbortSignal.any([perRequest, cycle]) : perRequest
  }

  async #pollAccount(accountId: string, agentId: string | null, earliest: number, signal?: AbortSignal): Promise<void> {
    const startedAt = Date.now()
    let cursorUrl = this.#options.hmServerUrl
    const fetched: activityTriggers.ActivityFeedEvent[] = []
    let pageToken: string | undefined
    try {
      // This fragment partitions the stored cursor only. No request sends it to the node.
      const reader = agentId && !this.#options.client ? this.#service.activityReader(accountId, agentId) : null
      if (agentId) cursorUrl = activityCursorUrl(cursorUrl, agentId, reader?.principal)
      const client = this.#options.client ?? reader?.client ?? createSeedClient(this.#options.hmServerUrl)
      const previous = this.#getWatermark(accountId, cursorUrl)
      log.debug('[Agents Activity] Polling feed', {
        accountId,
        serverUrl: this.#options.hmServerUrl,
        pageSize: this.#options.pageSize,
        maxPages: this.#options.maxPagesPerPoll,
        previousSeenKeys: previous?.seenKeys.length || 0,
        previousSuccessAt: previous?.lastSuccessAt,
      })
      for (let page = 0; page < this.#options.maxPagesPerPoll; page += 1) {
        if (signal?.aborted) break
        const response = await client.request(
          'ListEvents',
          {
            pageSize: this.#options.pageSize,
            pageToken,
            currentAccount: reader?.principal ?? accountId,
            filterEventType: ACTIVITY_EVENT_TYPES,
            // Order by local observation, not the event's claimed/create time, so a comment that
            // propagates late (old create time) surfaces at the TOP of the feed when it finally arrives —
            // instead of being buried at its create-time position where the page walk never reaches it.
            order: 'observed',
          },
          {signal: this.#requestSignal(signal)},
        )
        const events = Array.isArray(response.events) ? (response.events as activityTriggers.ActivityFeedEvent[]) : []
        fetched.push(...events)
        log.debug('[Agents Activity] Feed page received', {
          accountId,
          page: page + 1,
          events: events.length,
          sample: events.slice(0, 3).map((event) => activityTriggers.activityDebugInfo(event)),
          hasNextPage: !!response.nextPageToken,
        })
        pageToken = response.nextPageToken || undefined
        if (!pageToken) break
        if (
          previous &&
          events.some((event) => previous.seenKeys.includes(activityTriggers.activityEventKey(event) || ''))
        ) {
          break
        }
      }

      if (!previous) {
        // Cold start: baseline so we don't replay the account's whole history. Only events created at/after
        // the earliest enabled trigger are processed; everything fetched is recorded as already-seen.
        const seenKeys = uniqueKeys(fetched).slice(0, this.#options.pageSize)
        const firstRunEvents = fetched.filter((event) => {
          const eventAt = activityTriggers.activityEventTimeMs(event)
          return eventAt !== null && eventAt >= earliest
        })
        console.log('[Agents Activity] First poll processing events', {
          accountId,
          fetched: fetched.length,
          processing: firstRunEvents.length,
          earliestTriggerCreatedAt: earliest,
        })
        for (const event of firstRunEvents.reverse()) {
          await this.#service.processActivityEvent(accountId, event, agentId)
        }
        this.#setWatermark(accountId, cursorUrl, {seenKeys}, startedAt, Date.now())
        return
      }

      // Steady state: an event is "new" purely when we have not already observed its key (it isn't in the
      // previous watermark). We do NOT gate on the event's create time — the feed is ordered by local
      // observation (see the `order: 'observed'` request above), so a comment that propagated late surfaces
      // at the top when it arrives and is processed then, regardless of how old its timestamp is.
      const newEvents = fetched.filter((event) => {
        const key = activityTriggers.activityEventKey(event)
        return !!key && !previous.seenKeys.includes(key)
      })
      // A poll that found nothing is the overwhelmingly common case; it logs only at debug.
      ;(newEvents.length > 0 ? log.info : log.debug)('[Agents Activity] Processing feed events', {
        accountId,
        fetched: fetched.length,
        newEvents: newEvents.length,
        remainingPageToken: pageToken,
        newEventSamples: newEvents.slice(0, 5).map((event) => activityTriggers.activityDebugInfo(event)),
      })
      // Advance the watermark immediately after EACH event is handled, not once at the end of the poll, so a
      // restart resumes from the last handled event instead of re-observing the whole batch. processActivityEvent
      // durably records any firing (`trigger_firings`) before it returns, so the cursor only ever moves past
      // events whose firing is already persisted. In-flight agent runs interrupted by a restart are recovered
      // separately (planned session auto-restart), not by re-observing the triggering event.
      let cursor = previous.seenKeys
      for (const event of newEvents.reverse()) {
        // Safe to stop early: the watermark advances after each event below, so an aborted cycle resumes
        // from the last handled event rather than replaying the batch.
        if (signal?.aborted) break
        await this.#service.processActivityEvent(accountId, event, agentId)
        const key = activityTriggers.activityEventKey(event)
        if (key) cursor = [key, ...cursor.filter((seen) => seen !== key)].slice(0, this.#options.pageSize)
        this.#setWatermark(accountId, cursorUrl, {seenKeys: cursor}, startedAt, Date.now())
      }
      if (newEvents.length === 0) {
        // Nothing new this poll: still record success (refresh lastSuccessAt) and keep the cursor.
        this.#setWatermark(accountId, cursorUrl, {seenKeys: previous.seenKeys}, startedAt, Date.now())
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (signal?.aborted) {
        // The cycle was cancelled (loop timeout or shutdown), not an upstream fault. Recording it as a
        // watermark error would misreport a healthy server as failing and bury real errors in the noise.
        console.warn('[Agents Activity] Poll aborted mid-cycle', {
          accountId,
          serverUrl: this.#options.hmServerUrl,
          error: message,
        })
        return
      }
      console.error('[Agents Activity] Poll failed', {accountId, serverUrl: this.#options.hmServerUrl, error: message})
      this.#recordWatermarkError(accountId, cursorUrl, startedAt, message)
    }
  }

  #enabledActivityTriggerRows(): EnabledTriggerRow[] {
    return stmt<EnabledTriggerRow, []>(
      this.#db,
      `SELECT account_id, agent_id, created_at, source_cbor FROM agent_triggers WHERE enabled = 1`,
    )
      .all()
      .filter((row) => cbor.decode<api.AgentTriggerSource>(row.source_cbor).type !== 'schedule')
  }

  #getWatermark(accountId: string, cursorUrl: string): Watermark | null {
    const row = stmt<{cursor_cbor: Uint8Array; last_success_at: number | null}, [string, string]>(
      this.#db,
      `SELECT cursor_cbor, last_success_at FROM activity_watermarks WHERE account_id = ? AND server_url = ?`,
    ).get(accountId, cursorUrl)
    if (!row) return null
    const decoded = cbor.decode<Watermark>(row.cursor_cbor)
    return Array.isArray(decoded.seenKeys)
      ? {
          seenKeys: decoded.seenKeys.filter((key) => typeof key === 'string'),
          ...(row.last_success_at ? {lastSuccessAt: row.last_success_at} : {}),
        }
      : null
  }

  #setWatermark(
    accountId: string,
    cursorUrl: string,
    watermark: Watermark,
    lastPollAt: number,
    lastSuccessAt: number,
  ): void {
    stmt(
      this.#db,
      `INSERT INTO activity_watermarks (account_id, server_url, cursor_cbor, last_poll_at, last_success_at, last_error)
       VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT(account_id, server_url) DO UPDATE SET
         cursor_cbor = excluded.cursor_cbor,
         last_poll_at = excluded.last_poll_at,
         last_success_at = excluded.last_success_at,
         last_error = NULL`,
    ).run([accountId, cursorUrl, cbor.encode(watermark), lastPollAt, lastSuccessAt])
  }

  #recordWatermarkError(accountId: string, cursorUrl: string, lastPollAt: number, error: string): void {
    stmt(
      this.#db,
      `INSERT INTO activity_watermarks (account_id, server_url, cursor_cbor, last_poll_at, last_error)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(account_id, server_url) DO UPDATE SET
         last_poll_at = excluded.last_poll_at,
         last_error = excluded.last_error`,
    ).run([accountId, cursorUrl, cbor.encode({seenKeys: []} satisfies Watermark), lastPollAt, error])
  }
}

/** A private feed must not share its list of seen events with any other identity or agent. */
export function activityCursorUrl(server: string, agentId: string, principal?: string | null) {
  return server + '#' + encodeURIComponent(JSON.stringify([agentId, principal]))
}

function uniqueKeys(events: activityTriggers.ActivityFeedEvent[]): string[] {
  const keys: string[] = []
  const seen = new Set<string>()
  for (const event of events) {
    const key = activityTriggers.activityEventKey(event)
    if (!key || seen.has(key)) continue
    keys.push(key)
    seen.add(key)
  }
  return keys
}
