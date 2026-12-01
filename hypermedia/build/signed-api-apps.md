---
name: "Signed API: running apps"
summary: These signed API actions run an app on an app environment, set a host's config, call its tools and read the recorded calls, which only the host's writers and each call's caller can read.
---
These actions of the [signed API](./signed-api.md) run an [app](../app.md) on an [app environment](../software/app-environment.md) and call its [tools](../tool.md). For example, a client sends `RunApp` to start an app, then `CallAppTool` to run one of its tools.

The [signed API](./signed-api.md) page has the envelope, the endpoint, errors, [access levels](./signed-api.md#access-levels) and idempotency.

A tool's call records include inputs and outputs, so only the host's writers read every call, and anyone else only the calls they made. See "Calling a tool" and "Reading without a signature" below.

# Running an app

```ts
{_: 'RunApp'; appId: string; privateConfig?: Record<string, unknown>}
{_: 'StopApp'; appId: string}
{_: 'GetAppRun'; appId: string}
  → {_: 'AppRunResponse'; run: AppRunInfo | null}

{_: 'CheckAppRun'; appId: string}
  → {_: 'AppRunCheckResponse'; allowed: boolean; reason?: string; run: AppRunInfo | null}

type AppRunInfo = {
  appId: string
  spaceUid: string
  startedBy: string
  privateConfigKeys: string[] // names only; ReadHostPrivateConfig reads the values
  createdAt: number
  updatedAt: number
}
```

- `RunApp` runs an app [document](../protocol/documents.md) on this server, or updates a running app's private config. The signer must be able to write the app's [space](../protocol/spaces.md).
  - `privateConfig` sets the fields it names and keeps the others. So one secret can change without sending the rest.
  - Omitting `privateConfig` keeps everything.
  - It is a shortcut for `SetHostPrivateConfig` (below), which can also remove a field.
  - The server keeps private config encrypted and never returns it.
  - The server checks the fields the app's own `privateConfigSchema` declares. Other fields are kept for the app's tools, each of which declares the ones it needs.
  - With the id of a tool in no app or agent, `RunApp` only stores the private config its writers run it with. Such a tool is never open to other callers.
- `StopApp` stops the app and forgets its private config. It answers `run: null`.
- `GetAppRun` answers `run: null` when the app does not run here. For an [agent](../agent.md) mounted here it always answers a run, because an agent's tools need no run step.
- `CheckAppRun` asks whether the server would accept `RunApp` from the signer, without running the app. `reason` says why not, in words.

# Host config

Every host, an app or an [agent](../agent.md), has the same two configs. Its public config is part of its document (`publicConfig`, described by `publicConfigSchema`). Its private config is held by the server that runs it (described by `privateConfigSchema`), encrypted, and only the host's own tools use it, as `ctx.privateConfig`.

```ts
{_: 'GetHostConfig'; hostId: string}
{_: 'SetHostPrivateConfig'; hostId: string; privateConfig: Record<string, unknown>}
  → {_: 'HostConfigResponse'; config: HostConfigInfo}
{_: 'ReadHostPrivateConfig'; hostId: string}
  → {_: 'HostPrivateConfigResponse'; hostId: string; privateConfig: Record<string, unknown>}
{_: 'ExportHostSigningKey'; hostId: string; account: string}
  → {_: 'ExportHostSigningKeyResponse'; account: string; seed: Uint8Array; label?: string}

type HostConfigInfo = {
  hostId: string
  privateConfigKeys: string[] // names only; ReadHostPrivateConfig reads the values
  updatedBy?: string // who last changed the private config
  updatedAt?: number
  signingKeys?: Record<string, string> // field -> the account (z6Mk…) a signing-key field names
  agentSigning?: {keys: {account: string; label?: string}[]; primary?: string} // an agent's signing field
}
```

- `SetHostPrivateConfig` changes a host's private config on this server. Each value replaces that field, a `null` removes it, and fields not named keep their values. The result must match the host's `privateConfigSchema`.
  - The host must run on this server: an app that names it, or an agent mounted here. An app does not need to be started first.
  - The signer must be able to write the host's [space](../protocol/spaces.md).
- A field typed [signing key](../signing-key.md) names a key this server holds. Setting one is accepted only when the signer's own account holds that key here (among its server accounts), so a writer cannot attach someone else's key. A key belongs to one host: one that already signs for another app, agent or tool is refused (409). Removing or replacing a key deletes the old one from the server, which only the account that holds it may do (403 otherwise); a key other hosts still sign with is kept.
- `GetHostConfig` says which fields are set, and which account each signing-key field names. Anyone may ask; it never returns other values.
- `ReadHostPrivateConfig` returns the stored values. It answers whoever could have written them: the signer must be able to write the host's space, and the host must run on this server. An agent's `signing` field comes back in the shape it is set with. A signing-key field holds the key's account, not the key.
- `ExportHostSigningKey` returns the 32-byte seed of a key the host signs with (`account` is the key's `z6Mk…`), for the same signers. A client writes it to a [key file](./keys.md), so the account can be kept safe or moved to another server. The server keeps its copy and the host goes on signing with it. A key the host does not sign with is not found (404).
- An agent's tools get its private config like an app's tools do. An agent needs no run step.
- An agent's signing keys are its built-in `signing` field: `{keys: {<account>: true}, primary: <account>}`, or `null` for none. Only the agent's owner sets it, from keys the owner holds on this server and that sign for no other host; a key left out of a new value is deleted from the server; `GetHostConfig` shows it as `agentSigning`. The agent publishes as `primary` unless a write names another key, and its tools publish through `ctx.seed` the same way.

# Calling a tool

```ts
{_: 'CallAppTool'; appId: string; toolId: string; input: unknown}
{_: 'GetAppToolCall'; callId: string}
  → {_: 'AppToolCallResponse'; call: AppToolCallInfo}

{_: 'TestAppTool'; appId?: string; toolId: string; source: string; publicConfig?: unknown; input: unknown}
  → {_: 'AppToolTestResponse'; test: {output?: unknown; error?: string; durationMs: number; logs?: string}}

{_: 'ListAppToolCalls'; toolId: string; limit?: number; before?: number} // before: ms since epoch
  → {_: 'ListAppToolCallsResponse'; calls: AppToolCallInfo[]}

type AppToolCallInfo = {
  id: string
  appId: string
  toolId: string
  caller: string // the account that triggered the run
  toolVersion?: string // the document version of the tool that ran
  input: unknown
  output?: unknown // set on success
  error?: string // set on failure
  durationMs?: number
  writes?: {id: string; version: string; as: string; at: number}[] // what the tool published with ctx.seed, and as which account
  sessions?: {sessionId: string; at: number}[] // sessions the tool started with ctx.agent.start
  createdAt: number
}
```

- `CallAppTool` calls a tool running on this server, with the tool's latest code. `appId` names the tool's host: the app or agent that lists it as its own or [references it](../tool.md#using-someone-elses-tool). A referenced tool runs at the version the host's embed pins. Writers of the host's space may call a host's tool, and any signed [account](../protocol/identity.md) when the tool's document sets `callableBy: "viewers"` (writers only for a private host). Anyone else is refused before the tool runs. For a tool in no app or agent, `appId` is the tool's own id, nothing needs to be running, the tool names no server, and only an account that can write the tool's space may call. A failed run is still a response, with `call.error` set.
- `TestAppTool` runs `source`, the text of an `index.ts` that is not published, once as the tool at `toolId` would run it. Only an account that can write the host's space may send it, because the code runs with the host's private config. The host must name this server but need not be running; a tool in no app or agent names no server and runs where it is sent. No call is recorded, though what the code publishes with `ctx.seed` is really published, and the schemas are not checked. A failed run is still a response, with `test.error` set. `logs` is what the code printed. `publicConfig` replaces the host's published one for this run. Without `appId` the server works the host out.
- `GetAppToolCall` returns one recorded call by id, to a writer of the host's space or to whoever made the call. Anyone else gets "No such run", as for a call that does not exist.
- `ListAppToolCalls` lists a tool's recorded calls, newest first, 50 at a time unless `limit` says otherwise (at most 200): the calls made under a host whose space the signer can write, and the signer's own calls.

A running tool reaches its server for [`ctx.seed`](../tool.md#seed-access) at `POST /hm/api/apps/tool-seed`, with a token that only that call holds and that stops working when the call ends. Nothing else uses that route.

Each call record holds the full `input` and `output`. So never pass secrets or private data through a tool. [Tool](../tool.md) has the rules.

# Reading without a signature

The same server answers plain JSON under the API prefix, for programs that are not Seed clients:

- `GET /hm/api/apps` lists the apps running here.
- `GET /hm/api/apps/<space>/<app path>` returns a running app with its tools.
- `GET /hm/api/apps/<space>/<app path>/<tool>` returns the tool and a summary of its recent calls: `{id, toolId, ok, durationMs, createdAt}` each. `?limit=` sets how many.

Nobody is asked to sign in here, so the summaries carry nothing a call held: no input, output, error text or writes. Read those with the signed actions.

A `POST` to a tool answers 405. Calling is always a signed `CallAppTool`, so every run names the account that started it.

# See also

- [Signed API](./signed-api.md)
- [App](../app.md)
- [Tool](../tool.md)
- [The signed API for triggers](./signed-api-triggers.md) for `ListHostTriggers` and `RunTriggerNow`
