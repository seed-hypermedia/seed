import {PROVIDER_METADATA, PROVIDER_TYPE_ORDER, providerLabel, isModelProviderType} from './provider-registry'
import {curateProviderModels, pickDefaultProviderModel, modelLabel} from './model-utils'
import {decode} from '../crypto/cbor'
import type {Sources} from '../../app.contract.d.ts'
import {signerFor} from '../identity/index'
import {
  agentEndpoint,
  agentSignerFromSeed,
  encodeAgentEnvelope,
  normalizeAgentServerUrl,
  safeAgentSecretTarget,
  type AgentSigner,
} from './envelope'
import {chatRows, relativeTime, runRow, upsertEvent, type SessionEvent, type Wire} from './model'

/** Exact's test-server discovery reads this literal from the imported data module. */
export const MOCK_AGENTS_URL = 'http://127.0.0.1:3068'
let testSigner: AgentSigner | undefined
const sessionEvents = new Map<string, SessionEvent[]>()
const sessionTriggers = new Map<string, Wire>()
let runRevision = 0
const runSnapshots = new Map<string, Map<string, Wire>>()
const sessionPlans = new Map<string, Wire>()
const serverTimes = new Map<string, number>()
const providerTypes = new Map<string, string>()
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
const owner = (base: string, account: string) => `${base}|${account}`
function signer(store: any, base: string, account: string): AgentSigner {
  // A fixture identity is never eligible for a real endpoint, even if settings change mid-test.
  if (testSigner?.accountId === account) {
    if (base !== MOCK_AGENTS_URL) throw new Error('The test identity can only use the local mock agents server.')
    return testSigner
  }
  const value = signerFor(store, account)
  if (!value) throw new Error('Choose an identity in Me to use agents.')
  return value
}
/**
 * Reads are signed with the resource's `now`, a snapshot taken on visit that goes stale while a
 * screen stays open, so they borrow the server's own clock from live frames. That borrowed time only
 * moves forward (replayed history carries old stamps). It is not capped: a capped value made reads
 * fail on sessions open longer than the server's skew window, and a replayed read gains a hostile
 * server nothing it could not get by replaying at once (envelopes carry no audience). Commands, the
 * writes, always use the caller's fresh clock, as the RN client does with Date.now().
 */
function noteServerTime(base: string, account: string, at: unknown) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return
  const key = owner(base, account)
  serverTimes.set(key, Math.max(at, serverTimes.get(key) ?? 0))
}
function readTime(base: string, account: string, now: number): number {
  return Math.max(now, serverTimes.get(owner(base, account)) ?? 0)
}
/** Live frames are JSON; anything else is ignored rather than thrown out of the stream mapper. */
function parseFrame(data: unknown): Wire {
  try {
    const frame = typeof data === 'string' ? JSON.parse(data) : null
    return frame && typeof frame === 'object' ? frame : {}
  } catch {
    return {}
  }
}
async function request(
  store: any,
  base: string,
  account: string,
  action: Wire,
  now: number,
  kind: 'read' | 'command' = 'read',
): Promise<Wire> {
  const response = await fetch(agentEndpoint(base, 'message'), {
    method: 'POST',
    headers: {'Content-Type': 'application/cbor', Accept: 'application/cbor'},
    body: encodeAgentEnvelope(
      signer(store, base, account),
      action,
      kind === 'read' ? readTime(base, account, now) : now,
    ) as BodyInit,
  })
  let reply: Wire
  try {
    reply = decode<Wire>(new Uint8Array(await response.arrayBuffer()))
  } catch {
    // Proxies and the server's own 404 answer in text; report the status, not a CBOR error.
    throw new Error(`Agent server returned HTTP ${response.status}.`)
  }
  if (!response.ok || reply?._ === 'Error')
    throw new Error(reply?.message || `Agent server returned HTTP ${response.status}.`)
  return reply
}
function nonce(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (v) => v.toString(16).padStart(2, '0')).join('')
}
function emptyOverview(identity: string, agentId: string) {
  return {
    owner: identity,
    agentId,
    agents: [],
    providerOptions: PROVIDER_TYPE_ORDER.map((type) => ({
      type,
      label: PROVIDER_METADATA[type].label,
      defaultBaseUrl: PROVIDER_METADATA[type].defaultBaseUrl,
      showBaseUrl: PROVIDER_METADATA[type].showBaseUrlField,
      requiresKey: PROVIDER_METADATA[type].requiresApiKey,
    })),
    safeSecrets: safeAgentSecretTarget(identity.split('|')[0]),
    providers: [],
    sessions: [],
    name: '',
    model: '',
    provider: '',
    prompt: '',
    health: '',
    error: '',
    more: false,
  }
}
function emptyThread(identity: string, sessionId: string) {
  return {
    owner: identity,
    sessionId,
    agentId: '',
    title: 'Conversation',
    parentId: '',
    rows: [] as ReturnType<typeof chatRows>,
    text: '',
    phase: '',
    status: 'idle',
    connection: '',
    error: '',
    revision: 0,
  }
}
function streamOptions(map: (event: any, socket: any) => unknown): RequestInit {
  return {exactStream: map} as RequestInit
}

/** Agents sources own the protocol boundary; components receive shaped, presentation-ready records. */
export const sources: Partial<Sources> = {
  // Pinned Exact omits reserved facts during its build-time Markdown render. Actual hosts
  // intercept exactTime before this fallback; the build has no identity and makes no requests.
  ...{exactTime: () => ({epochAtZero: 0, utcOffset: 0})},
  // Only the unlinked /agents-test route invokes this source. It never reads or persists device keys.
  agentsUseTestKey: () => {
    testSigner = agentSignerFromSeed(crypto.getRandomValues(new Uint8Array(32)))
    return {id: testSigner.accountId, url: MOCK_AGENTS_URL, error: ''}
  },
  agentsNormalizeServer: ([input]) => {
    try {
      return {id: '', url: normalizeAgentServerUrl(input), error: ''}
    } catch (error) {
      return {id: '', url: '', error: message(error)}
    }
  },
  agentsOverview: async ([base, account, agentId, enabled, pages, now], store) => {
    const empty = emptyOverview(owner(base, account), agentId)
    if (!enabled || !account || !base) return empty
    try {
      signer(store, base, account)
      const healthResponse = await fetch(agentEndpoint(base, 'health'))
      if (!healthResponse.ok) throw new Error(`Agent server health failed: HTTP ${healthResponse.status}`)
      const [list, providers, detail, sessions] = await Promise.all([
        request(store, base, account, {_: 'ListAgents'}, now),
        request(store, base, account, {_: 'ListModelProviders'}, now),
        agentId ? request(store, base, account, {_: 'GetAgent', agentId}, now) : Promise.resolve({}),
        agentId
          ? request(store, base, account, {_: 'ListSessions', agentId, includeChildren: false, limit: 50}, now)
          : Promise.resolve({}),
      ])
      for (const provider of providers.providers)
        providerTypes.set(`${owner(base, account)}|${provider.name}`, provider.type)
      const page = sessions as Wire
      const listed: Wire[] = [...(page.sessions ?? [])]
      let cursor = page.nextCursor
      for (let n = 1; n < pages && cursor; n++) {
        const next = await request(
          store,
          base,
          account,
          {_: 'ListSessions', agentId, includeChildren: false, limit: 50, cursor},
          now,
        )
        listed.push(...next.sessions)
        cursor = next.nextCursor
      }
      const d = (detail as Wire).agent?.definition
      return {
        ...empty,
        health: 'Online',
        agents: list.agents.map((a: Wire) => ({
          id: a.id,
          name: a.definition.name || 'Untitled agent',
          model: a.definition.model || '',
          provider: a.definition.modelProvider || '',
          updated: relativeTime(a.updatedAt, now),
        })),
        providers: providers.providers.map((p: Wire) => ({
          id: p.id,
          name: p.name,
          type: providerLabel(p.type),
          subscription: p.authMode === 'subscription',
        })),
        more: !!cursor,
        sessions: listed
          .filter((s: Wire) => !s.parentSessionId)
          .map((s: Wire) => ({
            id: s.id,
            title: s.title || 'Untitled conversation',
            preview: s.description || (s.status === 'error' ? 'Error' : ''),
            updated: relativeTime(s.updatedAt ?? s.createdAt, now),
          })),
        name: d?.name || '',
        model: d?.model || '',
        provider: d?.modelProvider || '',
        prompt: typeof d?.systemPrompt === 'string' ? d.systemPrompt : '',
      }
    } catch (error) {
      return {...empty, health: 'Offline', error: message(error)}
    }
  },
  agentsAgentStream: ([base, account, agentId, enabled, now], store) => {
    let state = {revision: 0, error: ''}
    if (!enabled || !account || !agentId) return state
    const body = encodeAgentEnvelope(
      signer(store, base, account),
      {_: 'Subscribe', key: `agents/${agentId}`},
      readTime(base, account, now),
    )
    return fetch(
      agentEndpoint(base, 'ws'),
      streamOptions((event, socket) => {
        if (event.type === 'open') socket.send(body)
        if (event.type === 'message') {
          const frame = parseFrame(event.data)
          if (frame._ === 'connected') noteServerTime(base, account, frame.connectedAt)
          if (frame._ === 'change' || frame._ === 'append') state = {revision: state.revision + 1, error: ''}
          if (frame._ === 'error') state = {...state, error: frame.message}
        }
        if (event.type === 'close' || event.type === 'error')
          state = {...state, error: 'Live agent updates disconnected.'}
        return state
      }),
    ) as any
  },
  agentsModels: async ([base, account, provider, enabled, now], store) => {
    const identity = `${owner(base, account)}|${provider}`
    if (!enabled || !account || !provider) return {owner: identity, defaultId: '', models: [], error: ''}
    try {
      const reply = await request(store, base, account, {_: 'ListProviderModels', provider}, now)
      const type = providerTypes.get(identity)
      return {
        owner: identity,
        defaultId: pickDefaultProviderModel(reply.models, type)?.id || '',
        models: curateProviderModels(reply.models, type).recommended.map((m) => ({id: m.id, name: modelLabel(m)})),
        error: '',
      }
    } catch (error) {
      return {owner: identity, defaultId: '', models: [], error: message(error)}
    }
  },
  agentsSession: async ([base, account, sessionId, enabled, now], store) => {
    const state = emptyThread(owner(base, account), sessionId)
    if (!enabled || !account || !sessionId) return state
    try {
      const result = await request(store, base, account, {_: 'GetSession', sessionId}, now)
      sessionEvents.set(`${state.owner}|${sessionId}`, result.events)
      sessionTriggers.set(`${state.owner}|${sessionId}`, result.triggerContext)
      sessionPlans.set(`${state.owner}|${sessionId}`, result.session.plan)
      return {
        ...state,
        title: result.session.title || 'Conversation',
        agentId: result.session.agentId,
        parentId: result.session.parentSessionId || '',
        status: result.session.status,
        rows: chatRows(result.events, result.triggerContext),
        connection: 'Loaded',
      }
    } catch (error) {
      return {...state, error: message(error), connection: 'Disconnected'}
    }
  },
  agentsSessionStream: ([base, account, sessionId, enabled, now, initial], store) => {
    let state = {...initial}
    if (
      !enabled ||
      !account ||
      !sessionId ||
      initial.connection !== 'Loaded' ||
      initial.owner !== owner(base, account) ||
      initial.sessionId !== sessionId
    )
      return state
    let events = sessionEvents.get(`${state.owner}|${sessionId}`) ?? []
    const body = encodeAgentEnvelope(
      signer(store, base, account),
      {_: 'Subscribe', key: `sessions/${sessionId}`, afterSeq: Math.max(0, ...events.map((e) => e.seq))},
      readTime(base, account, now),
    )
    return fetch(
      agentEndpoint(base, 'ws'),
      streamOptions((event, socket) => {
        if (event.type === 'open') {
          socket.send(body)
          state = {...state, connection: 'Connecting'}
        }
        if (event.type === 'close' || event.type === 'error')
          state = {
            ...state,
            connection: 'Disconnected',
            error: 'Live connection lost. Reconnect to see the latest messages.',
          }
        if (event.type === 'message') {
          const frame = parseFrame(event.data)
          if (frame._ === 'connected') noteServerTime(base, account, frame.connectedAt)
          if (frame._ === 'append') noteServerTime(base, account, frame.event?.createdAt)
          if (frame._ === 'change') {
            noteServerTime(base, account, frame.value?.updatedAt)
            sessionPlans.set(`${state.owner}|${sessionId}`, frame.value.plan)
          }
          if (frame._ === 'subscribed') state = {...state, connection: 'Live', error: ''}
          if (frame._ === 'error') state = {...state, connection: 'Disconnected', error: frame.message}
          if (frame._ === 'append') {
            events = upsertEvent(events, frame.event)
            sessionEvents.set(`${state.owner}|${sessionId}`, events)
            state = {
              ...state,
              rows: chatRows(events, sessionTriggers.get(`${state.owner}|${sessionId}`)),
              revision: state.revision + 1,
              text: frame.event.event.role === 'assistant' ? '' : state.text,
            }
          }
          if (frame._ === 'appendPartial')
            state = {
              ...state,
              text: state.text + (frame.patch.textDelta || ''),
              phase: frame.patch.activity?.phase || state.phase,
            }
          if (frame._ === 'change')
            state = {
              ...state,
              status: frame.value.status,
              title: frame.value.title || state.title,
              revision: state.revision + 1,
            }
        }
        return state
      }),
    ) as any
  },
  agentsLoadRuns: async ([base, account, sessionId, revision, enabled, now], store) => {
    if (!enabled || !sessionId || !account)
      return {
        owner: owner(base, account),
        sessionId,
        rootId: '',
        rows: [],
        error: '',
        connected: false,
        version: ++runRevision,
      }
    try {
      const reply = await request(store, base, account, {_: 'ListRuns', sessionId}, now)
      const runs: Wire[] = reply.runs.sort((a: Wire, b: Wire) => a.createdAt - b.createdAt)
      const trees = await Promise.all(
        runs.map(async (run: Wire) => {
          const tree = await request(store, base, account, {_: 'ListRuns', rootRunId: run.rootRunId || run.id}, now)
          const records = new Map<string, Wire>(tree.runs.map((r: Wire) => [r.id, r]))
          if (!records.has(run.id)) records.set(run.id, run)
          const key = `${owner(base, account)}|${run.rootRunId || run.id}`
          // A socket frame can arrive while this HTTP read is in flight. Never let its older
          // snapshot put a completed child (or root) back into a running state.
          for (const [id, previous] of runSnapshots.get(key) ?? []) {
            const incoming = records.get(id)
            if (!incoming || previous.updatedAt >= incoming.updatedAt) records.set(id, previous)
          }
          runSnapshots.set(key, records)
          return [...records.values()]
        }),
      )
      return {
        owner: owner(base, account),
        sessionId,
        rootId: runs.at(-1)?.id || '',
        version: ++runRevision,
        connected: false,
        rows: runs.map((r: Wire, index: number) =>
          runRow(
            trees[index].find((value) => value.id === r.id) ?? r,
            sessionPlans.get(`${owner(base, account)}|${sessionId}`),
            trees[index],
          ),
        ),
        error: '',
      }
    } catch (error) {
      return {
        owner: owner(base, account),
        sessionId,
        rootId: '',
        rows: [],
        error: message(error),
        connected: false,
        version: ++runRevision,
      }
    }
  },
  agentsRunStream: ([base, account, rootId, enabled, now], store) => {
    const key = `${owner(base, account)}|${rootId}`
    let records = runSnapshots.get(key) ?? new Map<string, Wire>()
    let rows = records.has(rootId)
      ? [
          runRow(records.get(rootId)!, sessionPlans.get(`${owner(base, account)}|${records.get(rootId)!.sessionId}`), [
            ...records.values(),
          ]),
        ]
      : []
    let connected = false
    const snapshot = (error = '') => ({
      owner: owner(base, account),
      sessionId: rows[0]?.sessionId || '',
      rootId,
      version: ++runRevision,
      connected,
      rows,
      error,
    })
    if (!enabled || !rootId || !account) return snapshot()
    const body = encodeAgentEnvelope(
      signer(store, base, account),
      {_: 'Subscribe', key: `runs/${rootId}`},
      readTime(base, account, now),
    )
    return fetch(
      agentEndpoint(base, 'ws'),
      streamOptions((event, socket) => {
        if (event.type === 'open') socket.send(body)
        if (event.type === 'close' || event.type === 'error') connected = false
        if (event.type === 'message') {
          const frame = parseFrame(event.data)
          if (frame._ === 'subscribed') connected = true
          if (frame._ === 'change') {
            records = runSnapshots.get(key) ?? records
            const previous = records.get(frame.value.id)
            if (!previous || frame.value.updatedAt >= previous.updatedAt) records.set(frame.value.id, frame.value)
            runSnapshots.set(key, records)
            const root = records.get(rootId)
            if (root)
              rows = [
                runRow(root, sessionPlans.get(`${owner(base, account)}|${root.sessionId}`), [...records.values()]),
              ]
          }
          if (frame._ === 'error') return snapshot(frame.message)
        }
        return snapshot(
          event.type === 'error' || event.type === 'close' ? 'Run updates disconnected. Reconnect to refresh.' : '',
        )
      }),
    ) as any
  },
  agentsCommand: async ([base, account, command, id, text, provider, model, prompt, now], store) => {
    try {
      const clientRequestId = nonce()
      let action: Wire
      if (command === 'send') {
        if (!text.trim()) throw new Error('Write a message first.')
        action = {
          _: 'MessageSession',
          sessionId: id,
          clientMessageId: clientRequestId,
          content: [{type: 'text', text: text.trim(), clientMessageId: clientRequestId}],
        }
      } else if (command === 'create-session') action = {_: 'CreateSession', agentId: id, clientRequestId}
      else if (command === 'create-agent') {
        if (!text.trim() || !provider || !model) throw new Error('Choose a name, provider, and model.')
        action = {
          _: 'CreateAgent',
          clientRequestId,
          definition: {
            name: text.trim(),
            modelProvider: provider,
            model,
            systemPrompt: prompt.trim(),
            tools: ['search', 'web_search', 'execute', 'publish'],
          },
        }
      } else if (command === 'stop') action = {_: 'StopSession', sessionId: id}
      else if (command === 'retry') action = {_: 'RetrySession', sessionId: id}
      else if (command === 'cancel') action = {_: 'CancelRun', runId: id}
      else if (command === 'signal') action = {_: 'SignalRun', runId: id, signal: text}
      else throw new Error('Unknown agents action.')
      const reply = await request(store, base, account, action, now, 'command')
      return {id: reply.continuedToSessionId || reply.sessionId || reply.agentId || id, command, error: ''}
    } catch (error) {
      return {id, command, error: message(error)}
    }
  },
  agentsSaveProvider: async ([base, account, type, name, apiKey, baseUrl, now], store) => {
    try {
      if (!isModelProviderType(type)) throw new Error('Choose a supported provider type.')
      const metadata = PROVIDER_METADATA[type]
      if (!name.trim()) throw new Error('Enter a provider name.')
      if (metadata.requiresApiKey && !apiKey.trim()) throw new Error('Enter an API key.')
      if (apiKey && !safeAgentSecretTarget(base))
        throw new Error('Use HTTPS before sending an API key to a remote server.')
      if (type === 'custom' && !baseUrl.trim()) throw new Error('Enter a base URL.')
      const endpoint = baseUrl.trim() || metadata.defaultBaseUrl
      if (endpoint) normalizeAgentServerUrl(endpoint)
      const label = name.trim(),
        secretName = `${label}-api-key`
      if (apiKey)
        await request(
          store,
          base,
          account,
          {
            _: 'SetSecret',
            name: secretName,
            value: new TextEncoder().encode(apiKey.trim()),
            metadata: {provider: type},
          },
          now,
          'command',
        )
      await request(
        store,
        base,
        account,
        {
          _: 'SetModelProvider',
          name: label,
          provider: {
            type,
            ...(endpoint ? {baseUrl: endpoint} : {}),
            ...(apiKey ? {secretRefs: {apiKey: secretName}} : {}),
          },
        },
        now,
        'command',
      )
      return {id: label, command: 'provider', error: ''}
    } catch (error) {
      return {id: '', command: 'provider', error: message(error)}
    }
  },
}
