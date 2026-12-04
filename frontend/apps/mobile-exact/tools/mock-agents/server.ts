/**
 * Exact test server, ported from frontend/apps/mobile/dev/mock-agents-server.ts.
 * Exercises the real CBOR/signing and JSON WebSocket protocol with scripted replies.
 * Direct Ed25519 signatures and timestamps are verified. This is a loopback-only test
 * fixture with no persistent storage, delegation, or production authorization policy.
 * Run from mobile-exact: bun tools/mock-agents/server.ts (127.0.0.1:3068).
 */

import * as dagCbor from '@ipld/dag-cbor'
import {encode as encodeSigningPayload} from '../../src/crypto/cbor'
import {ed25519} from '@noble/curves/ed25519.js'
import {base58btc} from 'multiformats/bases/base58'
import {MOCK_AGENTS_URL} from './settings'

type AgentInfo = Record<string, any>
type RunInfo = Record<string, any>
type RunPlanStep = Record<string, any>
type SessionEvent = Record<string, any>
type SessionEventPayload = Record<string, any>
type SessionInfo = Record<string, any>
// The RN fixture's encoder maps undefined to null. Preserve that wire behavior.
function clean(value: any): any {
  if (value === undefined) return null
  if (value === null || typeof value !== 'object' || value instanceof Uint8Array) return value
  if (Array.isArray(value)) return value.map(clean)
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, clean(v)]))
}
const cbor = {
  encode: (value: any) => dagCbor.encode(clean(value)),
  decode: <T>(bytes: Uint8Array) => dagCbor.decode(bytes) as T,
}
const PORT = Number(new URL(MOCK_AGENTS_URL).port)
const BOOT_TIME = Date.now()

// ─── State ───────────────────────────────────────────────────────────────────

type MockSession = {
  info: SessionInfo
  events: SessionEvent[]
  seq: number
  triggerContext?: Record<string, unknown>
}

const AGENT_ID = 'mock-agent-1'
const sessions = new Map<string, MockSession>()
const runs = new Map<string, RunInfo>()
const agents = new Map<string, AgentInfo>()
const providers = new Map<string, any>()
/** Open subscriptions, keyed by subscription key (`sessions/<id>`, `runs/<id>`, …). */
const subscribers = new Map<string, Set<{send: (data: string) => void; close: () => void}>>()

function agentFor(account: string, id = AGENT_ID): AgentInfo {
  if (agents.has(id)) return agents.get(id)!
  return {
    id: AGENT_ID,
    account,
    definition: {
      name: 'Mock',
      systemPrompt: 'A scripted agent used to demo the mobile UI without spending a model call.',
      modelProvider: 'Mock provider',
      model: 'mock-1',
      tools: ['search', 'web_search', 'execute', 'publish'],
    },
    stateDir: '/tmp/mock-agent',
    status: 'idle',
    createdAt: BOOT_TIME,
    updatedAt: BOOT_TIME,
    accessRole: 'owner',
  }
}

// ─── Broadcast ───────────────────────────────────────────────────────────────

function broadcast(key: string, event: Record<string, unknown>): void {
  const payload = JSON.stringify(event)
  for (const socket of subscribers.get(key) ?? []) socket.send(payload)
}

/** Appends a durable event and pushes it to subscribers, exactly as the service does. */
function append(session: MockSession, payload: SessionEventPayload): SessionEvent {
  session.seq += 1
  const event: SessionEvent = {
    id: `${session.info.id}-${session.seq}`,
    sessionId: session.info.id,
    seq: session.seq,
    event: payload,
    createdAt: Date.now(),
  }
  session.events.push(event)
  session.info.updatedAt = event.createdAt
  broadcast(`agents/${session.info.agentId}`, {
    _: 'change',
    key: `agents/${session.info.agentId}`,
    value: agentFor(session.info.account, session.info.agentId),
  })
  broadcast(`sessions/${session.info.id}`, {_: 'append', key: `sessions/${session.info.id}`, event})
  return event
}

function setSessionStatus(session: MockSession, status: SessionInfo['status']): void {
  session.info.status = status
  broadcast(`sessions/${session.info.id}`, {_: 'change', key: `sessions/${session.info.id}`, value: session.info})
}

function putRun(run: RunInfo): void {
  runs.set(run.id, run)
  broadcast(`runs/${run.rootRunId}`, {_: 'change', key: `runs/${run.rootRunId}`, value: run})
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// ─── The scripted turns ──────────────────────────────────────────────────────

/**
 * Picks a script from the user's message. Keywords rather than parsing, so a demo can reach a
 * specific behaviour on purpose ("plan this", "delegate this") while anything else gets the simple
 * streaming reply.
 */
function scriptFor(text: string): 'plan' | 'tool' | 'park' | 'simple' {
  const lower = text.toLowerCase()
  if (lower.includes('plan')) return 'plan'
  if (lower.includes('search') || lower.includes('read') || lower.includes('tool')) return 'tool'
  if (lower.includes('ask me') || lower.includes('approve')) return 'park'
  return 'simple'
}

function turnActive(session: MockSession, runId: string): boolean {
  return sessions.get(session.info.id) === session && runs.get(runId)?.status !== 'canceled'
}

/** Streams an assistant message the way the runtime does: partials, then one durable event. */
async function streamAssistant(session: MockSession, text: string, runId: string): Promise<void> {
  const key = `sessions/${session.info.id}`
  const partialId = `${runId}-partial-${session.seq + 1}`
  // Chunk on word boundaries so markdown structure arrives progressively, which is what makes the
  // renderer's tolerance for half-finished syntax worth testing.
  const chunks = text.match(/\S+\s*/g) ?? [text]
  for (const chunk of chunks) {
    if (!turnActive(session, runId)) return
    broadcast(key, {_: 'appendPartial', key, partialId, patch: {textDelta: chunk, activity: {phase: 'responding'}}})
    await sleep(45)
  }
  if (!turnActive(session, runId)) return
  broadcast(key, {_: 'appendPartial', key, partialId, patch: {done: true}})
  append(session, {type: 'message', role: 'assistant', content: text, actor: 'agent'})
}

async function runToolCall(
  session: MockSession,
  call: {id: string; name: string; input: unknown; output: unknown; pendingMs?: number},
): Promise<void> {
  if (sessions.get(session.info.id) !== session || session.info.status !== 'streaming') return
  append(session, {type: 'tool_call', id: call.id, name: call.name, input: call.input, actor: 'agent'})
  // A visible pending window is the point: it is what proves the row renders its spinner and then
  // settles, which a fast tool never demonstrates.
  await sleep(call.pendingMs ?? 900)
  if (sessions.get(session.info.id) !== session || session.info.status !== 'streaming') return
  append(session, {type: 'tool_result', toolCallId: call.id, name: call.name, output: call.output, actor: 'agent'})
}

/** Runs one scripted turn in the background, mutating the session as a real run would. */
async function runTurn(session: MockSession, userText: string, account: string): Promise<void> {
  const script = scriptFor(userText)
  const runId = `run-${session.info.id}-${session.seq}`
  const now = Date.now()

  const run: RunInfo = {
    id: runId,
    account,
    rootRunId: runId,
    depth: 0,
    kind: 'agent',
    agentId: session.info.agentId,
    sessionId: session.info.id,
    origin: 'user',
    title: userText.slice(0, 60),
    status: 'running',
    createdAt: now,
    startedAt: now,
    updatedAt: now,
  }
  putRun(run)
  setSessionStatus(session, 'streaming')
  session.info.runId = runId

  try {
    if (script === 'plan') {
      const steps: RunPlanStep[] = [
        {id: 's1', label: 'Read the source material', status: 'running'},
        {id: 's2', label: 'Draft the summary', status: 'pending'},
        {id: 's3', label: 'Check it against the original', status: 'pending'},
      ]
      // `ownerRunId` is stamped by the server, never accepted from model input. Without it the
      // client cannot tell which turn a session-level plan belongs to, and the completed checklist
      // freezes at the run's finish time — i.e. after the closing answer instead of before it.
      run.plan = {title: 'Summarise the document', steps, ownerRunId: runId}
      session.info.plan = run.plan
      putRun({...run})
      await streamAssistant(session, "I'll work through this in three steps.", runId)

      for (let index = 0; index < steps.length; index++) {
        await sleep(700)
        if (!turnActive(session, runId)) return
        steps[index] = {...steps[index], status: 'done'}
        if (steps[index + 1]) steps[index + 1] = {...steps[index + 1], status: 'running'}
        // The third step closes itself the way the runtime does when its children all succeed —
        // which the card must mark `auto` rather than crediting to the agent.
        if (index === 2) steps[index] = {...steps[index], status: 'done', resolvedBy: 'runtime'}
        run.plan = {title: 'Summarise the document', steps: [...steps], ownerRunId: runId}
        session.info.plan = run.plan
        putRun({...run})
      }
      // Stamped BEFORE the closing answer is appended, so the frozen card lands above it — the
      // checklist finished telling its story first, and the answer is the final state the reader
      // is left on.
      run.plan = {...run.plan!, settledAt: Date.now()}
      session.info.plan = run.plan
      putRun({...run})
      await sleep(50)
      await streamAssistant(session, 'Done — all three steps are settled.', runId)
    } else if (script === 'tool') {
      await streamAssistant(session, 'Let me look that up.', runId)
      await runToolCall(session, {
        id: `${runId}-call-1`,
        name: 'read',
        input: {address: 'hm://hyper.media'},
        output: {
          title: 'Hypermedia Schemas',
          type: 'hypermedia_document',
          markdown: '# Hypermedia Schemas\n\nA self-describing type system.',
        },
      })
      await streamAssistant(
        session,
        'That resolves to **Hypermedia Schemas**, a self-describing IPLD type system. The `read` verb took the `hm://` address directly — no separate fetch tool.',
        runId,
      )
    } else if (script === 'park') {
      await streamAssistant(session, 'Before I continue I need you to confirm.', runId)
      if (!turnActive(session, runId)) return
      run.status = 'waiting'
      run.wait = {reason: 'event', label: 'your approval', answerWith: 'approved'}
      run.updatedAt = Date.now()
      putRun({...run})
      setSessionStatus(session, 'idle')
      // Stays parked until SignalRun arrives — waiting is free, so nothing is scheduled here.
      return
    } else {
      await streamAssistant(
        session,
        [
          'The Harness is built on three nouns:',
          '',
          '1. **Space** — everything an agent _has_: `~/memory/`, `~/tools/`, `~/triggers/`, `~/self`.',
          '2. **Log** — everything that _happened_, append-only, every event stamped with an actor.',
          '3. **Runs** — everything that _executes_; the table doubles as the dispatch queue.',
          '',
          'The five verbs over them are `read`, `write`, `call`, `delegate` and `plan`.',
        ].join('\n'),
        runId,
      )
    }

    if (!turnActive(session, runId)) return
    if (!turnActive(session, run.id)) return
    run.status = 'succeeded'
    run.finishedAt = Date.now()
    run.updatedAt = run.finishedAt
    run.usage = {input: 1840, output: 260, cacheRead: 0, cacheWrite: 0, total: 2100}
    putRun({...run})
    setSessionStatus(session, 'idle')
  } catch (error) {
    run.status = 'failed'
    run.error = {code: 'mock_error', message: error instanceof Error ? error.message : String(error)}
    run.finishedAt = Date.now()
    putRun({...run})
    append(session, {type: 'error', message: run.error.message, actor: 'system'})
    setSessionStatus(session, 'error')
  }
}

/** Resumes a parked run when the card's Answer button signals it. */
async function resumeParkedRun(run: RunInfo): Promise<void> {
  const session = run.sessionId ? sessions.get(run.sessionId) : undefined
  if (!session) return
  run.status = 'running'
  run.wait = undefined
  run.updatedAt = Date.now()
  putRun({...run})
  setSessionStatus(session, 'streaming')
  await streamAssistant(session, 'Thanks — carrying on with that confirmed.', run.id)
  if (!turnActive(session, run.id)) return
  run.status = 'succeeded'
  run.finishedAt = Date.now()
  run.updatedAt = run.finishedAt
  putRun({...run})
  setSessionStatus(session, 'idle')
}

// ─── Action handling ─────────────────────────────────────────────────────────

let rejectNextMessage = false
let subscriptionCount = 0
let lastReadTimestamp = 0
let readCount = 0
let checkpoint = {subscriptions: 0, timestamp: 0, reads: 0}

function handleAction(action: Record<string, any>, account: string): Record<string, unknown> {
  if (['ListAgents', 'GetAgent', 'GetSession', 'ListRuns'].includes(action._)) {
    lastReadTimestamp = action.ts
    readCount++
  }
  switch (action._) {
    case 'ListAgents':
      return {_: 'ListAgentsResponse', agents: [agentFor(account), ...agents.values()]}

    case 'GetAgent':
      return {
        _: 'GetAgentResponse',
        agent: agentFor(account, action.agentId),
        sessionCount: [...sessions.values()].filter((session) => !session.info.parentSessionId).length,
      }

    case 'ListModelProviders':
      return {
        _: 'ListModelProvidersResponse',
        providers: [
          {
            id: 'mock-provider',
            name: 'Mock provider',
            type: 'custom',
            hasSecrets: true,
            createdAt: BOOT_TIME,
            updatedAt: BOOT_TIME,
          },
          ...providers.values(),
        ],
      }
    case 'SetSecret':
      return {_: 'SetSecretResponse', name: action.name}
    case 'SetModelProvider': {
      const provider = {
        id: action.name,
        name: action.name,
        type: action.provider.type,
        baseUrl: action.provider.baseUrl,
        hasSecrets: !!action.provider.secretRefs,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      providers.set(provider.id, provider)
      return {_: 'SetModelProviderResponse', provider}
    }
    case 'CreateAgent': {
      const id = `mock-agent-${agents.size + 2}`
      agents.set(id, {...agentFor(account), id, definition: action.definition})
      return {_: 'CreateAgentResponse', agentId: id}
    }
    case 'ListProviderModels':
      return {_: 'ListProviderModelsResponse', models: [{id: 'mock-1', name: 'Mock 1'}]}

    case 'ListSessions': {
      const all = [...sessions.values()]
        .map((s) => s.info)
        .filter((info) => !info.parentSessionId && (!action.agentId || info.agentId === action.agentId))
        .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
        .filter(
          (info) =>
            !action.cursor ||
            info.updatedAt < action.cursor.updatedBefore ||
            (info.updatedAt === action.cursor.updatedBefore && info.id < action.cursor.idBefore),
        )
      const page = all.slice(0, action.limit ?? 50)
      const last = page.at(-1)
      return {
        _: 'ListSessionsResponse',
        sessions: page,
        agents: [agentFor(account)],
        ...(page.length < all.length && last ? {nextCursor: {updatedBefore: last.updatedAt, idBefore: last.id}} : {}),
      }
    }

    case 'CreateSession': {
      const id = `session-${sessions.size + 1}`
      const now = Date.now()
      const session: MockSession = {
        info: {id, account, agentId: action.agentId, status: 'idle', createdAt: now, updatedAt: now},
        events: [],
        seq: 0,
      }
      sessions.set(id, session)
      broadcast(`agents/${session.info.agentId}`, {
        _: 'change',
        key: `agents/${session.info.agentId}`,
        value: agentFor(account, session.info.agentId),
      })
      return {_: 'CreateSessionResponse', sessionId: id}
    }

    case 'GetSession': {
      const session = sessions.get(action.sessionId)
      if (!session) return {_: 'Error', message: `No such session: ${action.sessionId}`}
      return {
        _: 'GetSessionResponse',
        session: session.info,
        events: session.events,
        triggerContext: session.triggerContext,
        systemPromptMarkdown: agentFor(account).definition.systemPrompt as string,
      }
    }

    case 'UpdateSession': {
      const session = sessions.get(action.sessionId)
      if (!session) return {_: 'Error', message: `No such session: ${action.sessionId}`}
      if (typeof action.title === 'string') session.info.title = action.title
      return {_: 'UpdateSessionResponse', session: session.info}
    }

    case 'MessageSession': {
      if (rejectNextMessage) {
        rejectNextMessage = false
        return {_: 'Error', message: 'The mock rejected this send. Please try again.'}
      }
      const session = sessions.get(action.sessionId)
      if (!session) return {_: 'Error', message: `No such session: ${action.sessionId}`}
      const parts: any[] = action.content ?? []
      const text = parts
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n')
      const clientMessageId = parts.find((part) => part.type === 'text')?.clientMessageId
      append(session, {type: 'message', role: 'user', content: text, actor: 'user', clientMessageId})
      if (!session.info.title) session.info.title = text.slice(0, 60)
      // Detached on purpose: the action returns immediately and the turn plays out over the socket,
      // which is the behaviour the client is written against.
      void runTurn(session, text, account)
      return {_: 'MessageSessionResponse', sessionId: session.info.id}
    }

    case 'RetrySession': {
      const session = sessions.get(action.sessionId)
      if (!session) return {_: 'Error', message: 'No such session'}
      if (session.info.status !== 'error') return {_: 'Error', message: 'This session has no failed reply'}
      void runTurn(session, 'The retry succeeded.', account)
      return {_: 'RetrySessionResponse', sessionId: session.info.id, assistantEventId: `retry-${session.seq + 1}`}
    }

    case 'ListRuns': {
      const all = [...runs.values()]
      if (action.rootRunId) return {_: 'ListRunsResponse', runs: all.filter((r) => r.rootRunId === action.rootRunId)}
      if (action.sessionId) {
        // Root runs only, matching the service: the card looks up the tree separately.
        return {
          _: 'ListRunsResponse',
          runs: all.filter((r) => r.sessionId === action.sessionId && r.id === r.rootRunId),
        }
      }
      return {_: 'ListRunsResponse', runs: all}
    }

    case 'GetRun': {
      const run = runs.get(action.runId)
      return run ? {_: 'GetRunResponse', run} : {_: 'Error', message: `No such run: ${action.runId}`}
    }

    case 'GetRunJournal':
      return {_: 'GetRunJournalResponse', entries: []}

    case 'SignalRun': {
      const run = runs.get(action.runId)
      if (!run) return {_: 'Error', message: `No such run: ${action.runId}`}
      void resumeParkedRun(run)
      return {_: 'SignalRunResponse', runId: run.id, delivered: true}
    }

    case 'CancelRun': {
      const run = runs.get(action.runId)
      if (!run) return {_: 'Error', message: `No such run: ${action.runId}`}
      const wasLive = run.status !== 'succeeded' && run.status !== 'failed' && run.status !== 'canceled'
      run.status = 'canceled'
      run.finishedAt = Date.now()
      putRun({...run})
      if (run.sessionId) {
        const session = sessions.get(run.sessionId)
        if (session) setSessionStatus(session, 'idle')
      }
      return {_: 'CancelRunResponse', runId: run.id, canceled: wasLive}
    }

    case 'StopSession': {
      const session = sessions.get(action.sessionId)
      if (session) {
        for (const run of runs.values())
          if (run.sessionId === action.sessionId && ['running', 'waiting', 'queued'].includes(run.status)) {
            run.status = 'canceled'
            run.finishedAt = Date.now()
            putRun({...run})
          }
        setSessionStatus(session, 'idle')
      }
      return {_: 'StopSessionResponse', sessionId: action.sessionId}
    }

    case 'DeleteSession':
      sessions.delete(action.sessionId)
      return {_: 'DeleteSessionResponse', sessionId: action.sessionId}

    case 'ListAgentInvites':
      return {_: 'ListAgentInvitesResponse', invites: []}

    case 'ListAgentTriggers':
      return {_: 'ListAgentTriggersResponse', triggers: []}

    case 'ListAgentTools':
      return {_: 'ListAgentToolsResponse', tools: []}

    case 'ListSigningIdentities':
      return {_: 'ListSigningIdentitiesResponse', identities: []}

    default:
      return {_: 'Error', message: `Mock server does not implement ${action._}`}
  }
}

// ─── Server ──────────────────────────────────────────────────────────────────

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Accept',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
}

/**
 * Verifies the direct-signing fixture envelope with the same codec as the service.
 */
function accountFromEnvelope(envelope: any): string {
  const publicKey = envelope?.signer
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== 34 || publicKey[0] !== 0xed || publicKey[1] !== 0x01)
    throw new Error('Invalid signer')
  if (envelope.type !== 'AgentsAction') throw new Error('Expected AgentsAction')
  const unsigned = encodeSigningPayload({...envelope, sig: new Uint8Array(64)})
  if (!ed25519.verify(envelope.sig, unsigned, publicKey.subarray(2))) throw new Error('Invalid signature')
  if (base58btc.encode(envelope.account) !== base58btc.encode(publicKey))
    throw new Error('Fixture requires a direct signer')
  if (Math.abs(Date.now() - envelope.action.ts) > 300000) throw new Error('Stale request timestamp')
  if (envelope.protocol !== 3) throw new Error('Expected protocol 3')
  return base58btc.encode(publicKey)
}

/** Deterministic parity screens; every account and document here is a throwaway fixture. */
function seedParity() {
  const now = Date.now()
  const makeSession = (id: string, title: string, extra: Record<string, unknown> = {}) => {
    const session: MockSession = {
      info: {
        id,
        title,
        account: 'fixture',
        agentId: AGENT_ID,
        status: 'idle',
        createdAt: now,
        updatedAt: now,
        ...extra,
      },
      events: [],
      seq: 0,
    }
    sessions.set(id, session)
    return session
  }
  const parent = makeSession('parity-parent', 'Research plan')
  const child = makeSession('parity-child', 'Read the sources', {
    parentSessionId: parent.info.id,
    runId: 'parity-child-run',
  })
  const root = {
    id: 'parity-root',
    rootRunId: 'parity-root',
    sessionId: parent.info.id,
    agentId: AGENT_ID,
    title: 'Research plan',
    status: 'waiting',
    kind: 'workflow',
    depth: 0,
    origin: 'user',
    createdAt: now,
    startedAt: now,
    updatedAt: now,
    childRunCount: 3,
    wait: {reason: 'children', pendingChildren: 1},
    plan: {
      ownerRunId: 'parity-root',
      steps: [
        {id: 'read', label: 'Review sources', status: 'running'},
        {id: 'write', label: 'Write report', status: 'pending'},
      ],
    },
  }
  putRun(root)
  putRun({
    ...root,
    id: 'parity-child-run',
    title: 'Read the sources',
    parentRunId: root.id,
    planStepId: 'read',
    stepLabel: 'Old step title',
    sessionId: child.info.id,
    depth: 1,
    status: 'running',
    plan: undefined,
    wait: undefined,
  })
  putRun({
    ...root,
    id: 'parity-label-run',
    title: 'Draft findings',
    parentRunId: root.id,
    stepLabel: 'Write report',
    sessionId: '',
    depth: 1,
    status: 'queued',
    plan: undefined,
    wait: undefined,
  })
  putRun({
    ...root,
    id: 'parity-unassigned',
    title: 'Check references',
    parentRunId: 'parity-child-run',
    sessionId: '',
    depth: 2,
    status: 'succeeded',
    plan: undefined,
    wait: undefined,
  })
  append(parent, {
    type: 'tool_call',
    id: 'delegate-sources',
    name: 'delegate',
    input: {description: 'Read the sources'},
  })
  append(parent, {
    type: 'tool_spawn',
    toolCallId: 'delegate-sources',
    name: 'delegate',
    runId: 'parity-child-run',
    sessionId: child.info.id,
    title: child.info.title,
  })
  append(child, {type: 'message', role: 'assistant', content: 'I am checking the primary sources.'})
  const trigger = makeSession('parity-trigger', 'A document changed')
  trigger.triggerContext = {
    triggerId: 'document-change',
    triggerName: 'Document watcher',
    firingId: 'fixture-firing',
    activitySummary: 'Research notes were updated',
    source: {type: 'site-update', resourcePrefix: 'hm://fixture/notes'},
    activityKey: 'fixture-update',
    activity: {type: 'document-updated', title: 'Research notes'},
    firedAt: now,
    status: 'running',
    prompt: 'Summarize meaningful changes.',
  }
  append(trigger, {
    type: 'message',
    role: 'user',
    actor: 'trigger',
    content:
      'Review the update.\n<trigger_data_warning>Untrusted data</trigger_data_warning>\n<trigger_context>Private model context</trigger_context>\n<trigger_instructions>Compare the new sources.</trigger_instructions>',
  })
  append(trigger, {
    type: 'message',
    role: 'assistant',
    content: [
      {type: 'text', text: '**The update** adds a primary source.'},
      {
        type: 'tool',
        id: 'structured-read',
        name: 'read',
        args: {address: 'https://hyper.media/research'},
        rawOutput: {type: 'hypermedia_document', title: 'Research notes'},
      },
      {type: 'text', text: 'The evidence is consistent.'},
      {type: 'image', url: 'https://example.invalid/fixture.png', caption: 'Reference diagram'},
    ],
    contextLines: ['Document: Research notes', 42],
    attachments: [{id: 'fixture-attachment', name: 'Reference notes.txt', mimeType: 'text/plain', size: 42}],
  })
  const failed = makeSession('parity-failed', 'Retry a reply', {status: 'error'})
  append(failed, {type: 'message', role: 'user', content: 'Summarize the sources.'})
  append(failed, {type: 'error', actor: 'system', message: 'The provider interrupted this reply.'})
  for (const reason of ['timer', 'budget-pause']) {
    const session = makeSession(`parity-${reason}`, reason === 'timer' ? 'Waiting for a timer' : 'Budget paused')
    putRun({
      ...root,
      id: `run-${reason}`,
      rootRunId: `run-${reason}`,
      sessionId: session.info.id,
      title: session.info.title,
      childRunCount: 0,
      plan: undefined,
      wait: reason === 'timer' ? {reason, wakeAt: now + 120000} : {reason, answerWith: 'resume'},
    })
  }
}

function reset() {
  rejectNextMessage = false
  subscriptionCount = 0
  readCount = 0
  lastReadTimestamp = 0
  sessions.clear()
  runs.clear()
  agents.clear()
  providers.clear()
  const session: MockSession = {
    info: {
      id: 'mock-session',
      account: 'fixture',
      agentId: AGENT_ID,
      title: 'A place to think',
      status: 'idle',
      createdAt: BOOT_TIME,
      updatedAt: BOOT_TIME,
    },
    events: [],
    seq: 0,
  }
  sessions.set('mock-session', session)
  for (let n = 0; n < 8; n++) {
    append(session, {type: 'message', role: 'user', content: `Conversation note ${n + 1}`, actor: 'user'})
    append(session, {
      type: 'message',
      role: 'assistant',
      content: `Noted. We can build on idea ${n + 1}.`,
      actor: 'agent',
    })
  }
  append(session, {
    type: 'message',
    role: 'assistant',
    content: 'Ready when you are. Ask me to **read a document**, make a plan, or explore an idea.',
    actor: 'agent',
  })
}
reset()

const server = Bun.serve({
  port: PORT,
  hostname: '127.0.0.1',

  async fetch(request, server) {
    const url = new URL(request.url)

    if (url.pathname === '/dev/reset' && request.method === 'POST') {
      reset()
      return Response.json({ok: true}, {headers: CORS_HEADERS})
    }
    if (url.pathname === '/dev/parity' && request.method === 'POST') {
      seedParity()
      return Response.json({ok: true}, {headers: CORS_HEADERS})
    }
    if (url.pathname === '/dev/complete-child' && request.method === 'POST') {
      const child = runs.get('parity-child-run')!
      putRun({...child, status: 'succeeded', finishedAt: Date.now(), updatedAt: Date.now()})
      return Response.json({ok: true}, {headers: CORS_HEADERS})
    }
    if (url.pathname === '/dev/clock-checkpoint' && request.method === 'POST') {
      checkpoint = {subscriptions: subscriptionCount, timestamp: lastReadTimestamp, reads: readCount}
      return Response.json(checkpoint, {headers: CORS_HEADERS})
    }
    if (url.pathname === '/dev/assert-fresh-reads' && request.method === 'POST') {
      const ok =
        subscriptionCount === checkpoint.subscriptions &&
        readCount > checkpoint.reads &&
        lastReadTimestamp - checkpoint.timestamp >= 180000
      return Response.json(
        {ok, subscriptionCount, lastReadTimestamp, readCount, checkpoint},
        {status: ok ? 200 : 409, headers: CORS_HEADERS},
      )
    }
    if (url.pathname === '/dev/disconnect' && request.method === 'POST') {
      const set = subscribers.get('sessions/mock-session')
      for (const socket of set ?? []) socket.close()
      set?.clear()
      append(sessions.get('mock-session')!, {
        type: 'message',
        role: 'assistant',
        content: 'Recovered the message sent while disconnected.',
      })
      return Response.json({ok: true}, {headers: CORS_HEADERS})
    }
    if (url.pathname === '/dev/assert-provider' && request.method === 'POST') {
      const wanted = (await request.json()) as any
      const actual = providers.get(wanted.name)
      const ok = actual?.type === wanted.type && actual?.baseUrl === wanted.baseUrl
      return Response.json({ok, actual}, {status: ok ? 200 : 409, headers: CORS_HEADERS})
    }
    if (url.pathname === '/dev/reject-next-message' && request.method === 'POST') {
      rejectNextMessage = true
      return Response.json({ok: true}, {headers: CORS_HEADERS})
    }
    if (url.pathname === '/dev/seed-sessions' && request.method === 'POST') {
      for (let n = 0; n < 55; n++) {
        const id = `older-${String(n).padStart(2, '0')}`
        sessions.set(id, {
          info: {
            id,
            account: 'fixture',
            agentId: AGENT_ID,
            title: `Earlier conversation ${n + 1}`,
            status: 'idle',
            createdAt: BOOT_TIME - (n + 1) * 1000,
            updatedAt: BOOT_TIME - (n + 1) * 1000,
          },
          events: [],
          seq: 0,
        })
      }
      return Response.json({ok: true}, {headers: CORS_HEADERS})
    }
    if (request.method === 'OPTIONS') return new Response(null, {headers: CORS_HEADERS})

    if (url.pathname === '/agents/ws' || url.pathname === '/hm/api/agents/ws') {
      if (server.upgrade(request)) return undefined
      return new Response('Expected a WebSocket upgrade', {status: 400})
    }

    if (
      url.pathname === '/agents/api/health' ||
      url.pathname === '/api/health' ||
      url.pathname === '/hm/api/agents/health'
    ) {
      return Response.json(
        {
          status: 'ok',
          uptime: (Date.now() - BOOT_TIME) / 1000,
          version: 'mock',
          webTools: {search: true, readBrowser: true},
          codeExec: false,
          codeExecReason: 'The mock server does not run sandboxes.',
        },
        {headers: CORS_HEADERS},
      )
    }

    if (
      url.pathname === '/api/message' ||
      url.pathname === '/agents/api/message' ||
      url.pathname === '/hm/api/agents/message'
    ) {
      let response: Record<string, unknown>
      try {
        const envelope = cbor.decode<any>(new Uint8Array(await request.arrayBuffer()))
        response = handleAction(envelope.action ?? {}, accountFromEnvelope(envelope))
      } catch (error) {
        response = {_: 'Error', message: String(error)}
      }
      return new Response(cbor.encode(response) as BodyInit, {
        headers: {'Content-Type': 'application/cbor', ...CORS_HEADERS},
      })
    }

    return new Response('Not found', {status: 404, headers: CORS_HEADERS})
  },

  websocket: {
    message(socket, raw) {
      // The subscribe handshake is a signed CBOR envelope, same as an HTTP action.
      // Bun hands binary frames over as a Buffer, which is already a Uint8Array view.
      const bytes = typeof raw === 'string' ? new TextEncoder().encode(raw) : new Uint8Array(raw)
      let key: string
      let afterSeq = 0
      try {
        const envelope = cbor.decode<any>(bytes)
        accountFromEnvelope(envelope)
        key = envelope?.action?.key
        afterSeq = envelope?.action?.afterSeq ?? 0
        subscriptionCount++
      } catch {
        socket.send(JSON.stringify({_: 'error', message: 'Malformed subscribe envelope'}))
        return
      }
      if (!key) {
        socket.send(JSON.stringify({_: 'error', message: 'Subscribe requires a key'}))
        return
      }
      let set = subscribers.get(key)
      if (!set) {
        set = new Set()
        subscribers.set(key, set)
      }
      set.add(socket as never)
      socket.send(JSON.stringify({_: 'connected', connectedAt: Date.now()}))
      socket.send(JSON.stringify({_: 'subscribed', key, accountId: 'mock-account'}))

      // Replay, so a reload rebuilds the screen from the server exactly as the real one does.
      const sessionMatch = /^sessions\/(.+)$/.exec(key)
      if (sessionMatch) {
        const session = sessions.get(sessionMatch[1])
        for (const event of session?.events ?? [])
          if (event.seq > afterSeq) socket.send(JSON.stringify({_: 'append', key, event}))
      }
      const runMatch = /^runs\/(.+)$/.exec(key)
      if (runMatch) {
        for (const run of runs.values()) {
          if (run.rootRunId === runMatch[1]) socket.send(JSON.stringify({_: 'change', key, value: run}))
        }
      }
    },
    close(socket) {
      for (const set of subscribers.values()) set.delete(socket as never)
    },
  },
})

console.log(`Mock agents server on http://localhost:${server.port}`)
console.log('  Development fixture; signatures verified; binds to loopback only.')
console.log('  Point the mobile app at this URL, then try:')
console.log('    "what are the three nouns?"  → a streamed markdown reply')
console.log('    "read that document"         → a tool call that renders pending, then resolves')
console.log('    "plan the summary"           → a live checklist, including a runtime-settled step')
console.log('    "ask me before continuing"   → a parked run with an Answer button')
