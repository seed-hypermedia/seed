---
name: Tool
summary: A tool is a document typed hm://hyper.media/tool that holds one function. Its name and summary say what it does, its body is its documentation, its schemas say what goes in and what comes out, and the app or agent that uses it supplies the server, the settings and the secrets.
---
A **tool** is a small function that lives in a [document](./protocol/documents.md). For example, a `forecast` tool takes `{city: "Lisbon"}`, asks a weather service on the internet, and returns `{temperature: 21}`. A page, a trigger, an agent or any other client can call it.

The document's [metadata](./metadata.md) declares `type: hm://hyper.media/tool`. A tool can be created anywhere a document can. An [app](./app.md) or an [agent](./agent.md) uses it by listing it with a [card embed](./block/embed-view.md). That **host** supplies the server, the settings and the secrets, and the [app environment](./software/app-environment.md) that runs the host runs the function. **A tool never names a server.** A tool in no host stands on its own: only the people who can write its [space](./protocol/spaces.md) can run it.

**Call records.** The server records every call with its input and its output. Only the host's writers read a tool's call records, plus whoever made each call. The section "Who reads call records" below has the details.

# What a tool is made of

| Part | Where | What it holds |
| --- | --- | --- |
| Name | `name` | the tool's name |
| Description | `summary` | what the tool does, what it takes and gives back, and when to use it |
| Documentation | the document's body | how to use the tool |
| Input | `inputSchema` | a published HM [struct](./struct.md), by `ipfs://` [CID](./cid.md) or the [hm:// URL](./protocol/urls.md) of a type document |
| Output | `outputSchema` | optionally, a struct for what the tool returns |
| Code | `code` | `ipfs://<cid>` of a UnixFS folder whose `index.ts` default-exports the function |
| Settings | `publicConfigSchema` | optionally, a struct of the settings the tool reads from its host |
| Secrets | `privateConfigSchema` | optionally, a struct of the secrets the tool reads from its host. Names only, never values |
| Time limit | `timeoutSecs` | optionally, the longest one call may run, in seconds. 60 without it, 300 at most |

The code is one async function. `ctx.app` is the hm:// id of the host, and `ctx.callId` the id of the call:

```ts
export default async function (input: Input, ctx: {app: string; publicConfig: object; privateConfig: object; callId: string; memory: Memory; seed: Seed; agent: Agent}): Promise<Output> {
  // ...
}
```

- `ctx.publicConfig` and `ctx.privateConfig` are the settings and the secrets the host supplies (see "Settings and secrets" below). A [signing key](./signing-key.md) field of the private config holds the account the key signs as, never the key.
- `ctx.memory` reads and writes the host's memory (see "Memory" below).
- `ctx.seed` reads and publishes documents through the host's server (see "Seed access" below).
- `ctx.agent.start` wakes the host agent with a message (see "Starting the agent" below).

The server loads `index.ts` and nothing else. So the code is one self-contained file: it cannot import another file of its folder, and it must not count on a package being installed.

The schemas are [Hypermedia schemas](./schema.md), not JSON Schema:

```json
{
  "type": "hm://hyper.media/struct",
  "properties": {
    "city": {"value": {"type": "hm://hyper.media/string"}, "required": true, "description": "The city to forecast, by name."},
    "units": {"value": {"anyOf": ["metric", "imperial"]}, "description": "metric when left out."}
  }
}
```

Describe every field: a caller fills the field in from its description. A fixed set of choices is a [union](./schema/anyof.md) of words. An agent must set `inputSchema` when it publishes a tool. A tool made in the [desktop app](./software/desktop.md) starts without one, and the server then accepts any input.

# Name and description

An agent that has a tool sees the tool's name and description, and nothing else, until it decides to use the tool. These two lines decide whether the tool is picked, and whether it is picked for the right job.

- The name says what the tool is in a word or two, such as `forecast`.
- The description says, in one or two sentences, what the tool does, what it takes and gives back, and when to use it. How to use it goes in the documentation.

| | Description |
| --- | --- |
| Vague | Weather tool. |
| Precise | Returns today's temperature and rain for one city, given its name. Use it when a text needs the current weather. |

# Documentation

The body of the tool's document says how to use the tool: what to prepare before a call, and what to check and do with the result. A schema cannot say that. Write the body like any document, with links, [embeds](./block/embed.md) and media.

- People read it on the tool's page, above Run.
- An agent reads the tool's document before its first call. [What the agent is told](./agent/prompt.md) lists its tools by name and description only. One read returns the documentation with the input and output schemas.
- No call is turned away to make an agent read. A call to a tool the agent has not read runs, and the documentation comes with the result, once in a [session](./agent/session.md). See the [`call` verb](./agent/call.md).
- A [page](./page.md), a [trigger](./trigger.md) and any other caller do not read it. They call the tool directly.

# Settings and secrets

A tool declares what it needs from its host in two schemas, and reads the values from `ctx`:

| Attribute | Declares | The tool reads | Where the values are kept |
| --- | --- | --- | --- |
| `publicConfigSchema` | settings | `ctx.publicConfig` | in the host's document, as `publicConfig`. Anyone who can read the host can read them |
| `privateConfigSchema` | secrets, such as an API key | `ctx.privateConfig` | on the server that runs the host. They are never published |

**A schema holds names, never values.** It is published with the tool, so a secret in it, even as a default, is readable by everyone and travels with every copy. The same goes for the code and the documentation. Whoever uses the tool supplies their own values.

- **Values are matched by field name.** Two tools that both declare `apiKey` get the same value. Give a secret a name that says whose it is, such as `datalabApiKey`.
- **Declare every secret the tool reads.** A tool gets the secrets it declares and no others. A tool that declares none gets all of its host's secrets while it sits under that host, and none when a host only points at it.
- **A missing required value fails the call.** The error says where to set it.

An app asks for the values in its Settings. An agent's Settings tab shows them as **Tool secrets** and **Tool settings**. The secrets are not put in the agent's [memory](./agent/memory.md), because the model reads its memory. A tool on its own takes them on its own page, for its author's runs. It is its own host there, so a [signing key](./signing-key.md) field of its own private config is attached on that page too, generated for the tool or imported from a [key file](./build/keys.md).

# Files

A tool takes JSON and returns JSON, and nothing else. A file travels inside that JSON, as an object with exactly three fields:

```json
{"name": "figure.png", "mimeType": "image/png", "data": "iVBORw0KGgo…"}
```

`data` is the file's bytes as base64. `name` may carry folders, such as `assets/figure.png`. The object can sit anywhere in the input or the output, alone or in a list. A tool that works on a file declares such a field in its `inputSchema`, and a tool that makes files returns them the same way.

- The tool does not store the files it returns. The caller gets the bytes and decides where they go.
- One call takes at most 64 MiB of JSON and returns at most 128 MiB. Base64 makes a file a third larger.
- An agent cannot hold bytes. Its [`call` verb](./agent/call.md) names a file to send, and keeps the returned files beside its session.

# How a tool runs

A tool runs in a sandbox on its host's server. It has internet access, and reaches its own server only for `ctx.seed`; the rest of the server's machine and its private network stay closed. It holds no key and has no language model. It reads and publishes documents only through `ctx.seed`.

Each call does the same things in order:

1. The server finds the tool's host and checks that the host runs on it. A tool on its own has no host: any app environment runs it for a caller who can write the tool's space.
2. It checks the input against `inputSchema`. If the input does not match, the answer names the fields the tool does take.
3. It checks that the host holds the secrets the tool declares.
4. It runs the code in the sandbox: the latest version, or the version the host pins.
5. It checks the returned value against `outputSchema`.
6. It records the call, signed by its caller, whether it worked or failed.

The caller signs every call. The record holds who called, the tool's version, the input, the output or the error, how long the call took, and what the tool published (`writes`). The server records a failed call too.

A call that passes its time limit fails. So a tool that waits on a slow service returns a job before then, and the caller passes the job back in a second call. An app's tools run once a writer of its space has run the app. An agent's tools need no such step.

# Memory

A tool works in its host's memory: an [agent](./agent.md)'s own tools in the agent's [memory](./agent/memory.md), and an [app](./app.md)'s tools in the app's private memory, which the server that runs the app keeps for it. A tool on its own has a memory of its own. The memory is the sandbox's working directory, so plain file access works too.

```ts
await ctx.memory.read('receipts/42.done')        // the file's text, or null when it does not exist
await ctx.memory.write('receipts/42.done', 'sent') // a string, or a value written as JSON
await ctx.memory.list('receipts')                  // names, a directory ending in /
await ctx.memory.remove('receipts/42.done')
```

- **Every call** works in the host's memory: only those the host allows may call its tools at all (see "Who calls a tool").
- **Paths** stay inside the memory; a path that leaves it fails.
- **Write files whole, one per event.** Calls, the agent's sessions and its triggers share an agent's memory, so follow the rules on [memory](./agent/memory.md#what-not-to-keep-in-workspace): no shared file read, changed and written back by concurrent calls.
- **A tool an agent only links to** does not work in the agent's memory. It is someone else's code, so the server keeps a separate memory for it under that agent.
- An agent's Memory tab updates after a tool changes its memory.

# Starting the agent

A tool under an [agent](./agent.md) can start a session with it: cheap code checks whether there is work, and only then does the model run. A scheduled trigger that checks every 5 minutes then costs a model turn only when something changed.

```ts
const {sessionId} = await ctx.agent.start('Three new issues to triage: #12, #14, #15', {
  title: 'Triage',                   // the session's title
  systemPrompt: 'You triage issues.', // extra instructions for this run
  tools: ['read', 'write'],          // a narrower tool list for this run
})
```

- The session runs in the background, as the agent, like a trigger's session.
- Any call the tool runs may start it. A tool that allows viewers lets viewers wake the agent too, so check its input.
- A call may start the agent at most 3 times. The sessions are listed on the call record (`sessions`).
- An app has no agent to start; `ctx.agent.start` fails in an app's tool. It also fails in a tool the agent only links to.

# Seed access

`ctx.seed` sends each request to the host's server, with a token that is valid only while this call runs.

```ts
await ctx.seed.directory(collectionUrl) // the collection's public records: [{url, id, metadata, updateTime}]
await ctx.seed.resource(recordUrl)      // one public document: {url, version, metadata, content}
await ctx.seed.publish(recordUrl, {name, metadata, content}, {as}) // creates or edits it: {url, version}
```

- **Reads** return public documents only. A [private document](./protocol/privacy.md) is refused.
- **Publishing** signs with one of the host's [signing keys](./signing-key.md): the account a signing-key field of its private config names. With one key, it is used; with several, `as` names the field (`ctx.privateConfig.<field>`). An agent's own tool also signs with the agent's keys, its primary by default. A tool the host only links to signs with the keys whose fields it declares in its own `privateConfigSchema`, and no others. `content` is markdown and replaces the body; `metadata` maps are stored one entry per key.
- The key's account must be able to write the target, through a [capability](./protocol/permissions.md) granted to it, like any writer.
- **Every call may publish.** A tool that allows viewers (`callableBy: "viewers"`) lets them make the host publish, so it must check its input itself.
- Every publish is recorded on the call, with the account that signed it.

# Using someone else's tool

A host uses a tool that lives elsewhere by embedding it: a card embed of the tool's hm:// URL in the host's document. Nothing is copied. The tool stays its author's, and any number of hosts can point at it.

| Embed link | The host runs |
| --- | --- |
| `hm://<space>/<tool>?v=<version>` | that exact version, whatever the author publishes later |
| `hm://<space>/<tool>` | the tool's latest version |

**Pin a tool you do not control.** A host that follows the latest version runs whatever the author publishes next, with the host's secrets. The desktop app offers the pin first for a tool from a space you cannot write, and its **Update** moves the pin to a newer version.

- **The call names the host.** One tool can be in many hosts, so the caller says which host a call is for. An agent names itself. Called with no host, the tool runs as a tool on its own.
- **A linked tool gets less of the host.** It gets the secrets it declares and signs only with the keys it declares. Under an agent it works in a memory of its own, and it cannot start the agent.
- **A link follows a tool that moves.** A moved tool leaves a redirect at its old address. A host that links the old address at the latest version runs the tool from its new address, and the tool stays in the host's list. A call for that host can name either address. A host that pinned a version keeps running that version.
- **A copy is a different thing.** It is a new document, and it never changes when the original does. The page of a tool you cannot write offers **Copy to edit**, since a copy under one of your own apps or agents is the way to change it.
- **A tools directory is where tools are found.** It is a document whose children are tools, and any space can have one. The Seed team keeps its tools at `hm://z6Mko5npVz4Bx9Rf4vkRUf2swvb568SDbhLwStaha3HzgrLS/tools`, which is `https://seed.hyper.media/tools`. An agent lists a directory with `query` and `q: "in:<directory> type=hm://hyper.media/tool"`. The same query without `in:<directory>` lists the tools of every space.
- **The directory an agent uses is named in its instructions, not in the software.** The [Agent Guide](./agent/guide.md#the-tools-directory) names the Seed team's one. An agent whose own document names another directory uses that one. An [app environment](./software/app-environment.md) that sets `SEED_APPS_DEFAULT_PROMPT_URL` to its own guide changes it for every new agent: see [Configuration](./operate/configuration.md).
- **A tool says whether it needs secrets.** A tool with a `privateConfigSchema` needs them, and one without it runs as soon as it is added. Adding `missing:privateConfigSchema` to the query lists only the second kind.

In the desktop app, choose **Add existing tool** on an app's Tools tab or in an agent's Settings, or open the tool and choose **Use in an app or agent**. Both ask whether to link the tool at its latest version, link it at the version on screen, or copy it. Someone else's tool starts on the pinned choice, and your own on the latest. The document tree lists the tool under the host, as it lists every document the host has a card of.

# Trying code before publishing it

Someone who can write the host's space can run code that is not published yet, with the host's settings, secrets, memory and keys. No call is recorded, and nobody else sees the run. What the code publishes with `ctx.seed` is really published. The server checks neither the schemas nor the declared config, because a draft's may not be published.

In the desktop app this is **Run** on the tool's page. It runs the code on the screen, checks the schemas itself, and stays disabled while a required setting or secret is not set. On the [signed API](./build/signed-api-apps.md) it is `TestAppTool`.

# Who reads call records

A record holds the input, the output (or the error) and what the tool published. A tool can read its host's private config and memory, so its output can carry them. The server therefore checks who asks:

- A writer of the host's [space](./protocol/spaces.md) reads every call made under that host. A tool that several hosts link to has calls under each of them.
- Any other signed [account](./protocol/identity.md) reads only the calls it made. Someone else's call answers as no call at all.
- Plain HTTP, with no signature, lists only that calls happened: when, how long, and whether each worked. Never what they carried.
- An agent reading `<tool>/:calls` reads as its owner and its signing accounts.
- Each record holds the input and the output. A [file](#files) is recorded as its name, type and size, without its bytes. An input or an output over 64 KiB loses its long strings.

Still follow these rules:

- Never pass a secret, such as a password or an API key, as tool input, and never return one: the caller and the host's writers see the record.
- Declare the secrets a tool needs in its `privateConfigSchema`, and set them on the host. The tool reads them from `ctx.privateConfig`, and they appear in the call record only if the code returns them.

# Who calls a tool

**Who may call.** The host's writers, and its [triggers](./trigger.md) (which call as their author, a writer). Viewers too, but only when the tool's document sets `callableBy: "viewers"`; for a [private](./protocol/privacy.md) host that still means writers only, since the server cannot yet tell who may read it. Anyone else is refused before the tool runs, and nothing is recorded.

- A [page](./page.md) of the same host, with `seed.app.call(tool, input)`, signed as the viewer. See the [page SDK](./build/page-sdk.md).
- A [trigger](./trigger.md) of the same host. The server records the call as made by the trigger's author.
- An agent, with the `call` verb and the tool's hm:// URL, signed as the agent's account.
- Any client, through the [signed API](./build/signed-api.md) of the server that runs the host.

# The other things called "tool"

The word has three uses in these docs. They are different things.

| Name | What it is | Where it lives |
| --- | --- | --- |
| **Tool** (this page; the agent pages say **tool resource**) | a Seed document with a description, documentation, schemas and code that anyone can read and call | anywhere a document can, on the network |
| **Callable tool** | something an agent reaches through its `call` verb that is not a Seed document: a **builtin** bound in the runtime (`search`, `query`, `web_search`, `execute`…) or a tool projected from a remote [MCP server](./agent/mcp.md) | in the agent's Space, at `~/tools/` |
| **[Tool document](./agent/tool-document.md)** | the content-addressed [DAG-CBOR](./schema/dag-cbor.md) record that describes one callable tool in `~/tools/` | the app environment's database, per agent |

An agent cannot write code into `~/tools/`. When an agent makes a tool, it publishes a tool in the sense of this page. [Agent tools](./agent/tools.md) is the reference for the verbs and the callable tools.

# See also

- [App](./app.md) and [Agent](./agent.md), the two hosts of a tool.
- [Building an app](./build/building-an-app.md) for writing and publishing a tool.
- [The signed API for apps](./build/signed-api-apps.md) for the actions that call a tool and read its calls.
- [Agent tools](./agent/tools.md) and [tool document](./agent/tool-document.md) for the agent runtime's own tools.
- [The app environment](./software/app-environment.md), which runs the sandbox.
