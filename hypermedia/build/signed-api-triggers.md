---
name: "Signed API: triggers"
summary: These signed API actions list, read and fire triggers, and this page also gives the trigger types and the webhook delivery route.
---
These actions of the [signed API](./signed-api.md) list and read the [triggers](../trigger.md) that [documents](../protocol/documents.md) define, and fire a schedule trigger on demand. The page also has the route that receives webhooks. For example, a client sends `ListAgentTriggers` to show what makes an [agent](../agent.md) act on its own.

Every trigger is a trigger document. No action creates, edits or deletes a trigger: you publish a new version of its document, or delete it. `CreateAgentTrigger`, `UpdateAgentTrigger`, `CombineAgentTriggers` and `DeleteAgentTrigger` were removed in protocol 5. A client that sends one gets the ordinary unsupported-action error.

[Trigger](../trigger.md) says what a trigger is, and the [trigger reference](../agent/triggers.md) says how it fires. The [signed API](./signed-api.md) page has the envelope, the endpoint, errors, [access levels](./signed-api.md#access-levels) and idempotency.

# Types

```ts <!-- id:SqGO3ixi -->
type AgentActivitySource =
  | {type: 'document-comment'; resource: string; author?: string}
  | {type: 'user-mention'; mentionedAccounts: string[]; resourcePrefix?: string}
  | {type: 'comment-reply'; repliedToAccounts: string[]; resourcePrefix?: string}
  | {type: 'document-author-comment'; documentAuthors: string[]; resourcePrefix?: string}
  | {type: 'site-update'; resourcePrefix: string; eventTypes?: string[]; includeOwnActivity?: boolean}

type AgentTriggerSource =
  | AgentActivitySource
  | {type: 'activity'; conditions: {id: string; source: AgentActivitySource}[]}
  | {type: 'webhook'}
  | {type: 'schedule'; schedule: AgentScheduleTrigger}
  | {
      type: 'run-completed'
      agentId?: string
      status?: 'succeeded' | 'failed' | 'canceled'
      titleMatch?: string
    }

type AgentScheduleTrigger =
  | {kind: 'interval'; every: number; unit: 'minutes' | 'hours'}
  | {kind: 'weekly'; daysOfWeek: number[]; timeOfDay: string; timesOfDay?: string[]; timezone: string}
  | {kind: 'once'; runAt: number; timezone?: string}

// What a firing does, as the server reads it from the trigger document.
type TriggerContinuation =
  | {kind: 'newThread'; systemPrompt?: string; includeAgentSystemPrompt?: boolean; tools?: string[]}
  | {kind: 'tool'; tool: string; input?: unknown; onFailure?: 'none' | 'thread'}
```

The rules the server applies to a trigger document's source and body:

- The prompt is the document's body, in the same [block](../protocol/blocks.md) format as an agent's system prompt. <!-- id:_BARyrTk -->
- A `user-mention` source watches a list of [accounts](../protocol/identity.md), and an empty list is rejected. A single `mentionedAccount` is accepted for older clients and stored as `mentionedAccounts`. A `comment-reply` source matches a [comment](../protocol/comments.md) that replies directly to a comment by one of `repliedToAccounts`, never an account's reply to itself. A `document-author-comment` source matches a comment on a document authored by one of `documentAuthors`, never an author's own comment. <!-- id:DEsKZQQU -->
- Document fields (`resource`, `resourcePrefix`) must name an account or document (`hm://<account uid>[/path]`); a bare `hm://` or a wildcard is rejected rather than treated as "everything". `site-update` `eventTypes` must be one of `doc-update`, `comment`, `citation`, `capability`, `contact`. The aliases `document-update`, `change` and `ref` are accepted for older clients. <!-- id:LOAwm0zb -->
- An `activity` source matches any of its 1–32 conditions. Condition IDs must be unique and remain stable when edited; the server assigns an ID if omitted on input. Nested groups and schedule/webhook/run-completed conditions are rejected. One comment matching both a document filter and a mention filter admits only one firing, including sibling feed events arriving in separate polls. Distinct triggers remain independent. <!-- id:6E0x_XJ4 -->
- An `activity` source needs protocol 3. An older client receives an update-required error. <!-- id:tBM-H-zG -->
- `continuation` says what a firing does. Without a `tool` in the document, it is `newThread`: a fresh session from the trigger's prompt, with the document's `session` options. With a `tool`, it is `tool`, and the document's `onFailure: session` is `onFailure: 'thread'` here. <!-- id:htPFS_iB -->
- `run-completed` lets one trigger follow another: it fires when a run of this account reaches a final status. The server stops loops. It skips a firing when the chain that led to it already contains the same trigger within 8 hops. <!-- id:yhR4cigG -->

# Actions

- `ListAgentTriggers {agentId}` returns `{_: 'ListAgentTriggersResponse'; triggers: AgentTriggerInfo[]}`. <!-- id:bXFKEmdY -->
- `GetAgentTrigger {triggerId}` returns `{_: 'GetAgentTriggerResponse'; trigger: AgentTriggerInfo; sessions: SessionInfo[]; firings: TriggerFiringInfo[]; webhookSecret?: string}` (at most 25 firings; the secret only for writers). <!-- id:zek5I_eN -->
- `ListHostTriggers {hostId}` returns `{_: 'ListHostTriggersResponse'; hostId; active: boolean; triggers: {trigger: AgentTriggerInfo; webhookSecret?: string; firings: TriggerFiringInfo[]}[]; errors: {documentId: string; error: string}[]}`. `hostId` is the versionless `hm://` URL of an app or agent. The server reads the host's [trigger documents](../trigger.md) first, then lists what they define here. `active` is false when the server does not run the host. A writer of the host's [space](../protocol/spaces.md) also gets webhook secrets.
- `RunTriggerNow {triggerId}` returns `{_: 'RunTriggerNowResponse'; firing: {id: string; sessionId?: string; runId?: string}}`. It fires a schedule trigger once, at once, the way its schedule would. It refuses a trigger that is not a schedule. For an app's trigger, `runId` is a label (`app-<firingId>`), not a run you can read.

Who may send each action:

- `ListAgentTriggers` and `GetAgentTrigger` need reader access to the agent.
- `ListHostTriggers` needs only a signed account.
- `RunTriggerNow` needs write access to the trigger's document.

# Webhook delivery

Webhook deliveries are plain HTTP requests, not signed API messages. A sender uses `POST /hm/api/agents/webhooks/<triggerId>/<secret>`, or `POST /hm/api/agents/webhooks/<triggerId>` with `Authorization: Bearer <secret>`. The body is JSON and the answer is `202 {accepted, duplicate}`. The same routes answer under `/hm/api/apps`. The server also accepts `/agents/api/webhooks/…`, for older URLs. See [webhooks](../agent/webhooks.md). <!-- id:fGfNUBu9 -->

# See also

- [Signed API](./signed-api.md)
- [Trigger](../trigger.md)
- [Trigger reference](../agent/triggers.md) <!-- id:iAepIbNB -->
- [Webhooks](../agent/webhooks.md)
- [Sessions and runs](./signed-api-sessions.md)
