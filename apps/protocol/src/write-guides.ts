/** A detailed write guide loaded only when an agent asks for that Seed resource group. */
export type WriteGuide = {
  summary: string
  markdown: string
}

const preamble = `All Seed resource operations use the write verb. The common shape is:

\`\`\`json
{
  "address": "hm://TARGET_UID/optional-path",
  "content": "optional markdown",
  "options": {
    "action": "ACTION",
    "signer": {"publicKey": "SIGNER_UID"},
    "input": {}
  },
  "dryRun": true
}
\`\`\`

The address identifies the signed account and, for document operations, usually the document. The web address of a document on a Seed site (\`https://<site>/<path>\`) works as the address: the write happens at its hm:// address, in the space of that site, and the result's \`id\` names it. When the user gave a web address, pass it as it is and never rebuild its path under another account. Select an enabled signer with \`options.signer.publicKey\` or \`options.signer.profileName\`. Put fields for dotted actions in \`options.input\`, not loose inside \`options\`. Use top-level \`dryRun: true\` to validate an hm:// operation without publishing.`

/** Detailed Seed write guides, loaded progressively through reads of ~/tools/write/<resource>. */
export const writeGuideRegistry = {
  memory: {
    summary: 'Replace or delete private memory files, download URLs, and save conversation attachments.',
    markdown: `# Writing private memory

Memory addresses stay private to the agent and use \`~/memory/<path>\`.

- Write or replace a UTF-8 file: pass string \`content\`. Parent directories are created automatically; there is no append operation, so read-modify-write when preserving existing content.
- Delete a file or directory: \`options: {delete: true}\`.
- Download a public URL directly to memory: \`options: {fromUrl: "https://..."}\`.
- Save a conversation attachment: \`options: {fromAttachment: "ATTACHMENT_ID"}\`. The attachment must belong to the current session.

\`\`\`json
{"address":"~/memory/notes/project.md","content":"# Project\n\nCurrent state."}
\`\`\`

Memory writes are not public and do not use \`dryRun\` or a signer. A write replaces the entire target file.`,
  },
  tools: {
    summary: 'Make a tool: a Seed document with a description, documentation, schemas and code, never a private file.',
    markdown: `# Making tools

Before you make a tool, check that nobody has published one that does the job: \`query\` with \`q: "type=hm://hyper.media/tool"\` lists published tools. If one fits, recommend it to your user instead of writing another; they decide whether to add it to you or to an app.

Read \`hm://hyper.media/tool\` first. That page says what a tool is made of and the rules it must follow: a precise name and description, its documentation as the document body, its schemas, and the settings and secrets it declares. This guide and \`~/tools/write/apps\` hold the write calls.

A tool is always a **resource**: a Seed document typed \`hm://hyper.media/tool\`. It has a name, a summary, a body that documents it, an input schema, an optional output schema, and code. An **app** (a document typed \`hm://hyper.media/app\`) or an **agent** (your own agent document works) uses it by listing it with a card embed: write the tool directly under that host, or link one that lives elsewhere. There are no private tools: \`~/tools/<name>\` cannot be written, and "make me a tool" always means publishing a tool resource. Read \`~/tools/write/apps\` for the steps.

Your built-in callables (search, web_search, web_read, execute, browser, …) and the tools of your MCP servers are part of you, not resources; read \`~/tools/<name>\` for their contracts.

Any tool you made before resources existed was moved to \`~/memory/tools/<name>/\` (its code and a \`tool.json\` with its schemas). To use one again, publish it as a tool resource under an app or your agent document.

Call a tool resource with the call verb and its hm:// URL: \`{"tool": "hm://SPACE/you/weather/forecast", "input": {"city": "Lisbon"}}\`.`,
  },
  triggers: {
    summary:
      'Create, edit, enable, disable, or delete an automation trigger: a trigger document under your agent or an app, or ~/triggers/<name>.',
    markdown: `# Writing triggers

## Trigger documents (use these)

A trigger is a document typed \`hm://hyper.media/trigger\` directly under an agent's document (yours, for your own automations) or under an app, listed in it as a card like a tool. Your user sees it there, on the Triggers tab, and can edit it. Publish one with \`options.trigger: {source, tool?, input?, enabled?, onFailure?, session?}\`: the source is the same shape as below; with \`tool\` (a tool of the same agent or app, by hm:// URL) a firing calls that tool with \`input\` as a template, and without it (an agent's trigger only) a firing starts a session with you whose first message is the trigger's content. An app's trigger calls one of the app's tools; it fires while the app runs, and the call is recorded as made by the trigger's author. On your tool triggers, \`onFailure: "session"\` starts a session with you when the call fails (the trigger's content is that session's message, with the failure attached). On your session triggers, \`session: {systemPrompt?, includeAgentSystemPrompt?, tools?: {<tool>: true}}\` gives those sessions their own instructions and a narrower tool list. A check-first automation (cheap code decides, you run only when there is work) is a tool under you that reads and writes receipts with \`ctx.memory\` and calls \`ctx.agent.start\`, called by a schedule or activity trigger.

\`\`\`json
{"address":"hm://SPACE/agents/helper/hourly-review","content":"Review current project state.","options":{"name":"Hourly review","trigger":{"source":{"type":"schedule","schedule":{"kind":"interval","every":1,"unit":"hours"}}},"signer":{"publicKey":"SIGNER_UID"}}}
\`\`\`

- Give every trigger a one-line \`options.metadata.summary\` saying what it does and where its result goes ("Every Sunday at 18:00, writes this week's shopping list to Recipe Box → Shopping Lists"). Its page and its app show it.
- Replacing a trigger (moving it from an app to yourself, say): delete the old one with \`options.action: "delete"\` rather than leaving it turned off beside the new one.
- Edit: write the same address with \`options.action: "update"\` and the fields you change (\`options.trigger: {enabled: false}\` turns it off; a new \`content\` replaces the message).
- Delete: \`options.action: "delete"\` (it also leaves its agent's or app's list).
- An account in a source (who is mentioned, replied to, or authored the document) may be \`"self"\`: whichever accounts you sign as when the event arrives. Use it for triggers about you; it keeps working when your primary account changes.
- One trigger per job: several times a day is one weekly schedule with \`timesOfDay: ["08:00", "10:00", ...]\`, never one trigger per time.
- Nobody watches a trigger's session. When a firing must reach your user (a reminder, an alert, a result that needs them), comment on the relevant document (your own, or the app's) and mention them inline (\`[@](hm://THEIR_UID/:profile)\`): that notifies them. Do not promise reminders or messages a trigger cannot deliver; say how they will see it.
- Read one: \`read\` its hm:// address; \`source\` and \`input\` are in its metadata. A document keeps each entry of a map as its own key, so the source's sets are stored as maps: \`daysOfWeek: {mon: true, fri: true}\`, \`timesOfDay: {"08:00": true}\`, accounts as \`{self: true}\`, \`eventTypes: {comment: true}\`, and \`conditions\` keyed by their ids. \`options.trigger.source\` takes either that form or the lists shown below. \`read <trigger>/:firings\` lists its recent firings (an app's trigger names the tool call each one made: \`read <tool>/:call/<id>\`). Your own triggers, documents included, are also listed with their firings at \`~/triggers/\` (a document trigger names its document there; edit it as a document).
- You need write access where the trigger goes. Without it, ask your user to give you write access from your People tab, or to add the trigger themselves.

## Triggers stored on the server: ~/triggers/<name>

Prefer trigger documents: a script becomes a tool under you (with \`ctx.memory\`, \`ctx.seed\` and \`ctx.agent.start\`), and a customised session is a session trigger with \`session\` options. Only for what a document still cannot express (a wake, or calling a built-in tool such as search directly), write JSON to \`~/triggers/<name>\` with \`source\`, \`prompt\`, and optional \`enabled\` and \`continuation\`. Read \`~/triggers/\` first: it lists current triggers and which source fits which request (mentions, replies, comments, document changes, schedules). New triggers default to enabled.

Check a trigger before saving it with \`options: {dryRun: true}\`: the write is validated and, for activity sources, replayed against recent activity to show how often it would have fired. Nothing is saved, so never create test triggers. If no source expresses the request, tell the user instead of approximating with a broad filter.

\`\`\`json
{"address":"~/triggers/hourly-review","content":"{\"source\":{\"type\":\"schedule\",\"schedule\":{\"kind\":\"interval\",\"every\":1,\"unit\":\"hours\"}},\"prompt\":\"Review current project state.\",\"enabled\":true}"}
\`\`\`

A trigger's \`continuation\` decides what a firing does. The default starts a thread from \`prompt\`. Use \`{kind: "newThread", systemPrompt: "…", tools: ["read", "search"]}\` when the automation needs additional system instructions or a narrower toolset; the agent-authored system prompt remains included by default and the tool list can only narrow the agent's grants. Set \`includeAgentSystemPrompt: false\` to omit the agent-authored prompt while retaining shared runtime instructions. To run code with no model involved, use \`{"kind":"tool","tool":"<name>","input":{...},"onFailure":"thread"}\` (one tool call; \`"$event"\` / \`"$event.<path>"\` strings in \`input\` are filled from the event) or \`{"kind":"script","script":"export default async function (input, ctx) {…}","onFailure":"thread"}\` (a workflow script with \`input = {event, input, trigger}\`; \`ctx.call\` tools, \`ctx.delegate\` a model only when needed). With \`onFailure: "thread"\`, a failed run starts a thread from \`prompt\` carrying the failure, so you are only involved when something goes wrong; \`prompt\` may then be omitted.

\`\`\`json
{"address":"~/triggers/deploy-hook","content":"{\"source\":{\"type\":\"webhook\"},\"continuation\":{\"kind\":\"tool\",\"tool\":\"record-deploy\",\"input\":{\"payload\":\"$event.payload\"},\"onFailure\":\"thread\"},\"prompt\":\"The deploy recorder failed; investigate and fix the record.\"}"}
\`\`\`

Replace the stored trigger to edit it (address it by name or id), add \`name\` to the content to rename it, write with \`enabled: false\` to disable it, or use \`options: {delete: true}\` to remove it. An edit keeps the kind of source that starts the trigger; switching kinds needs \`options: {replaceSource: true}\`, and interval schedules under 5 minutes need \`options: {frequentSchedule: true}\`, only when the user asked for exactly that. Writes to ~/triggers do not use a signer. A stored trigger that a document can express is published as a trigger document under you once you can write your document, and from then on it is that document.`,
  },
  ipfs: {
    summary: 'Publish a file to IPFS, or a JSON object: a schema, an object that follows one, or a signed blob.',
    markdown: `# Publishing to IPFS

Write to \`ipfs://\` with exactly one source:

- Memory file: \`options: {fromPath: "~/memory/path/to/file"}\`.
- Current-session attachment: \`options: {fromAttachment: "ATTACHMENT_ID"}\`.
- A JSON object in \`content\` — see "Objects" below.

\`\`\`json
{"address":"ipfs://","options":{"fromPath":"~/memory/site-assets/icon.png"}}
\`\`\`

The result includes the CID and \`ipfs://\` URL. Publishing requires the agent's publish grant. File publishing has no \`dryRun\` and signs nothing.

Every \`write ipfs://\` stores its blobs in an area of a space, which decides who reads them. \`options.space\` names the account (by default the signer's: the identity \`options.signer\` chooses, else yours, else your owner's when you have none) and \`options.area\` the area: \`public\`, \`default\` (the default) or \`private\`. Publish into the space and area of the document that will link the blob: the default area is where documents go unless they are made public or private.

The gateway serves a file only once public Hypermedia content references it (a document image, a comment, a profile icon); an \`ipfs://\` URL on its own does not display anywhere yet. To show your user a file from memory in this chat, do not publish it — reference its memory path in markdown instead: \`![caption](~/memory/path/to/image.png)\`.

## Objects

A JSON object in \`content\` publishes as one content-addressed DAG-CBOR blob (dag-json: \`{"/": "<cid>"}\` is a link, \`{"/": {"bytes": "…"}}\` is bytes). Read it back with \`read ipfs://<cid>\`, which returns the decoded \`value\`, its \`signature\` and its \`schema\` check.

- \`options.schema\` — the schema the object must follow: a library name (\`schema\` is the meta-schema every schema must satisfy; \`document\`, \`blob\`, \`example/person\`, …), an \`ipfs://<cid>\` of a schema blob, or the \`hm://\` URL of a type document (a document whose metadata \`schemaDefinition\` points at its schema blob). The object is validated and, when it conforms, published with a \`schema\` link to the schema's CID (\`options.link: false\` omits the link). A violation refuses the publish and lists what is wrong; \`options.force: true\` publishes anyway and returns the violations as \`warnings\`.
- \`options.sign: true\` — a signed blob: the object's own fields are wrapped in the Hypermedia signed-blob envelope (\`type\`, \`signer\`, \`ts\`, \`sig\`) and signed by one of the agent's identities (\`options.signer\` chooses one as for hm:// writes). \`type\` comes from the schema when it pins one (a signed type extends \`blob\` and fixes \`type\` to a literal), else from \`options.type\`. Leave \`signer\`, \`ts\` and \`sig\` out of the content. The result carries the CID, \`signer\`, \`ts\` and \`blobType\`.
- \`dryRun: true\` validates and returns the CID and the exact value that would publish, without publishing.

Define a type in one document write: pass the schema object itself as \`options.metadata.schemaDefinition\` (see \`~/tools/write/documents\`, Typed documents). The write validates it against \`schema\`, publishes it beside the document, and stores its \`ipfs://<cid>\`. Don't publish a type's schema on its own with \`write ipfs://\` first: a blob nothing links to is not public, so the server cannot read it, and a document write pointing at it is refused. The page's \`hm://\` URL is the type's name from then on. To change the type, update that same page with the new schema object as its \`schemaDefinition\`: the page's version history is the schema's history, and everything bound to its URL follows. Don't publish a second type page with a version suffix; pin \`?v=<version>\` or the CID where a fixed contract is needed.

\`\`\`json
{"address":"ipfs://","content":"{\\"type\\":\\"hm://hyper.media/struct\\",\\"properties\\":{\\"name\\":{\\"value\\":{\\"type\\":\\"hm://hyper.media/string\\"},\\"required\\":true}}}","options":{"schema":"schema"}}
\`\`\`

Publish an instance of a type, validated against it:

\`\`\`json
{"address":"ipfs://","content":"{\\"name\\":\\"Bob Smith\\"}","options":{"schema":"hm://ACCOUNT_UID/types/person"}}
\`\`\`

Sign an instance of a signed type (a schema that extends \`blob\`):

\`\`\`json
{"address":"ipfs://","content":"{\\"target\\":\\"hm://ACCOUNT_UID/notes\\",\\"choice\\":\\"yes\\"}","options":{"schema":"hm://ACCOUNT_UID/types/vote","sign":true}}
\`\`\`

Library schemas are named \`hm://hyper.media/<name>\` inside a schema (\`hm://hyper.media/string\`, \`hm://hyper.media/struct\`), and by the bare name in \`options.schema\`. The library is built into this server, so those names resolve without a network read.`,
  },
  documents: {
    summary: 'Create, update, move, redirect, fork, delete, and publish Seed documents.',
    markdown: `${preamble}

# Writing documents

Use this guide for document bodies, names, metadata, paths, and document lifecycle operations.

## Create

Omit \`options.action\` (or use \`document\`). Write markdown in \`content\`; pass the required document name in \`options.name\`. Additional attributes such as summary, icon, or cover belong in \`options.metadata\`. Parent documents must exist before nested paths.

## Every document has a place

A document has two kinds of parent. Its **path parent** is the document one path segment up (\`/projects/tb\` for \`/projects/tb/report\`; the home document for a top-level path): that is only its address. Its **Card parent** is a document whose body holds a Card embed of it. People find documents by following Cards down from the home document, so a document that no Card reaches is invisible: its parent does not show it, and the sidebar does not list it. A sub-document that is not a Card in its parent is not finished.

Create does this for you. It adds a Card of the new document at the end of its path parent, in the same publish, and the result says so in \`placedIn\` and \`placement\`. Read them and tell the user where the document is shown.

- To show the document somewhere other than its path parent, pass \`options.parent: "hm://…"\` with the document that should hold the Card.
- When you cannot write the parent, the create is refused and nothing is published. Pass \`options.parent\` with a document you can write, or ask for access. Do not work around it by writing somewhere nobody looks.
- No Card is added when the parent already links the document, lists its children with a Query block, or is a typed collection. Under an app or an agent, only tools, pages, triggers and apps are listed: \`placement\` says "Not placed" for anything else, so pass \`options.parent\`.
- The Card lands at the end of the parent. To put it where it belongs, update the parent with \`options.edits\` and move that block.
- \`options.parent: false\` creates the document with no Card anywhere. That is a deliberate exception, for a document that is meant to be reached only by a link, an embed you are about to write, or its address: a scratch page, a record another document embeds, something the user asked to keep out of the navigation. Do not use it to get past a parent you cannot write, and say in your answer that the document is not shown by any parent.
- To place a document that already exists, add this block to the document that should show it:

\`\`\`
<hm://SPACE_UID/projects/tb/report> <!-- id:report-card type:Embed attrs:{"view":"Card"} -->
\`\`\`

Never tell a user that sub-documents do not appear in their parent. They do, as Cards, and when one is missing that is a defect to fix.

\`\`\`json
{"address":"hm://SIGNER_UID/notes","content":"First paragraph.","options":{"name":"Notes","metadata":{"summary":"Working notes"},"signer":{"publicKey":"SIGNER_UID"}},"dryRun":true}
\`\`\`

## A document with sub-documents

Every hm:// link is resolved before publishing, and a parent has to exist before its children. So a parent that links its children is written in this order, all in the same turn:

1. Create the parent with its real text and no links to children that do not exist yet.
2. Create each child. Each one is added to the parent as a Card.
3. Update the parent with \`options.edits\` when the Cards belong elsewhere in it, or when its text should link the children too.

Finish all three before you delegate, wait on another session, or start long work. A page that only lists its children needs no links: give it a Query block (\`mode: "Children"\`). \`options.allowMissingLinks\` is not for this. Read \`hm://hyper.media/agent/link-check\` for the whole rule.

## Update

Use \`options.action: "update"\` at the existing document address, and read the document first. Its body changes in one of two ways. Omit both to change only \`name\` or \`metadata\`.

### Edits: change blocks by id

\`options.edits\` is the usual way. It changes the blocks it names and nothing else, so it costs as much as the change, not as much as the document, and the page of a long document that holds a block is enough to edit it. A block's id is the \`X\` of its \`<!-- id:X -->\` comment in the read.

- \`{"replace": "ID", "content": "…"}\` rewrites one block. Its children stay. When \`content\` holds several blocks, the rest follow it.
- \`{"after": "ID", "content": "…"}\`, \`{"before": "ID", …}\` and \`{"into": "ID", …}\` add blocks beside a block, or as its last children. A heading's section is its children: \`into\` a heading adds at the end of its section, and \`after\` a heading comes after the whole section.
- \`{"move": "ID", "after": "ID"}\` (or \`before\`, \`into\`) moves a block with its children.
- \`{"delete": "ID"}\` or \`{"delete": ["ID", "ID"]}\` deletes blocks with their children.

\`content\` is markdown as a read prints it. Leave id comments off new blocks. Edits apply in order, each to the result of the one before, and all or none.

\`\`\`json
{"address":"hm://TARGET_UID/notes","options":{"action":"update","edits":[{"replace":"Ab3xYz12","content":"The corrected sentence."},{"after":"Ab3xYz12","content":"A new paragraph."},{"delete":"Qr5tUv78"}],"signer":{"publicKey":"SIGNER_UID"}},"dryRun":true}
\`\`\`

### Content: a whole new body

\`content\` replaces the body, for a rewrite. Write back the markdown of the read with your changes:

- Keep each \`<!-- id:… -->\` comment whole. It is the block's identity, and for a block markdown cannot show (a video, a query, an embed) it also holds the type and attributes: \`<!-- id:X type:Query attrs:{…} -->\`. A block that keeps its comment and its text is not stored again.
- A block you leave out is deleted. A body that would delete more than half of the document's blocks is refused; pass \`options.force: true\` only when the document should lose them.
- The lines between \`<!-- resolved: … -->\` and \`<!-- /resolved -->\` under an embed or a query show what it points at. They are not part of the document: writing them back, or dropping them, changes nothing, and text edited inside them is ignored. To change an embed or a query, change its own line.
- A page of a paged read ends with a \`<!-- page: … -->\` line and is refused as a body. Use edits for a long document.

\`\`\`json
{"address":"hm://TARGET_UID/notes","content":"Complete replacement body.","options":{"action":"update","name":"Renamed Notes","signer":{"publicKey":"SIGNER_UID"}},"dryRun":true}
\`\`\`

### What the result says

A content update, and a dry run of one, returns \`changes: {added, rewritten, moved, deleted}\` in blocks. Compare it with what you meant: a one-sentence fix that reports many blocks rewritten or deleted went wrong, and the previous version is still there to write back. Only what differs is stored (the site computes the change; when it cannot, the service builds it and a level whose order changed is stored whole, which reads the same). A write that changes nothing publishes nothing and returns \`unchanged: true\` with the document's current \`version\`; that is a success, do not retry it. Links and diagrams are checked only in the blocks the write stores.

## Many documents at once

A request such as "set Priority to High on every issue where it is empty" is one query and one script, not a document-by-document chat. Never answer that you cannot enumerate the documents.

1. Find them with the \`query\` tool: \`{childrenOf: "hm://SPACE_UID/tasks", q: "empty:Priority", count: true}\` tells you how many, and the same call without \`count\` lists them.
2. Delegate a script child that collects every page first (writing while paging skips documents), then updates each one. An update without \`content\` changes only the attributes you name and leaves the body and the other attributes alone.

\`\`\`js
export default async function (input, ctx) {
  const docs = []
  let pageToken
  do {
    const page = await ctx.call(
      'query',
      {childrenOf: input.parent, q: input.q, pageSize: 100, ...(pageToken ? {pageToken} : {})},
      {description: 'Find the documents to change'},
    )
    docs.push(...page.results)
    pageToken = page.nextPageToken
  } while (pageToken)
  const failed = []
  for (let i = 0; i < docs.length; i += 8) {
    await ctx.parallel(
      docs.slice(i, i + 8).map((doc) => async () => {
        try {
          const result = await ctx.call(
            'write',
            {address: doc.url, options: {action: 'update', metadata: input.set}},
            {description: 'Update ' + (doc.name || doc.url)},
          )
          if (result && result.type === 'hypermedia_write_error') failed.push({url: doc.url, error: result.message})
        } catch (error) {
          failed.push({url: doc.url, error: String((error && error.message) || error)})
        }
      }),
    )
    ctx.progress({fraction: Math.min(1, (i + 8) / docs.length), label: 'Updated ' + Math.min(i + 8, docs.length) + ' of ' + docs.length})
  }
  return {matched: docs.length, updated: docs.length - failed.length, failed}
}
\`\`\`

Call it with \`delegate {title, script, input: {parent: "hm://SPACE_UID/tasks", q: "empty:Priority", set: {Priority: "High"}}}\`. Afterwards run the count again to confirm nothing is left, and report how many documents changed and any that failed.

## Other lifecycle actions

- Move: \`options: {action: "move", toPath: "/new-path"}\`. Use \`"/"\` for account home.
- Redirect: \`options: {action: "redirect", toUrl: "hm://OTHER_UID/path"}\`.
- Fork: the address is the destination; use \`options: {action: "fork", fromUrl: "hm://SOURCE_UID/path"}\`.
- Run or stop an app on this server: \`options: {action: "run", privateConfig: {…}}\` or \`{action: "stop"}\` (read ~/tools/write/apps).
- Delete: the address is the document; use \`options: {action: "delete"}\`.
- Publish a memory markdown file: use \`options: {fromPath: "~/memory/file.md", signer: {...}}\`; frontmatter supplies metadata and the destination path may be derived when writing to account home.

## Apps, pages and tools

A custom HTML page belongs to an **app** (or an agent), and a tool is a Seed document that an app or an agent uses: there is no private tool. To build a page, put it in an app (use an existing one that fits, or make one); to make a tool, publish it as a resource in an app or an agent. Read \`hm://hyper.media/app\` first, and the pages it links for what you are building. Then read \`~/tools/write/apps\`, and \`~/tools/write/pages\` for the page itself. An app is a document typed \`hm://hyper.media/app\` whose card embeds list its tools and pages. Durable page data uses schema-bound Seed resources; create the data model and resources before the HTML.

## Typed documents

Any metadata key is allowed: \`options.metadata\` is merged into the document's metadata as given (\`{surname: "Smith"}\` becomes a \`surname\` attribute). Three keys bind documents to Hypermedia schemas:

- \`attributesSchema\` — the type this document conforms to: the \`hm://\` URL of a schema document whose struct describes the document's attributes (an \`ipfs://\` schema CID also works, but it pins one version and hides the type's page).
- \`childAttributesSchema\` — the type every direct child of this document conforms to, unless a child sets its own \`attributesSchema\`.
- \`schemaDefinition\` — this document defines a type. Pass the Hypermedia schema object itself; the write validates it, publishes it with the document and stores its \`ipfs://<cid>\` (the result's \`inlineSchemas\` lists it). An existing schema's \`ipfs://<cid>\` also works, but only when public content already links it: a schema published alone with \`write ipfs://\` is not public and the write is refused. A changed schema is an update of this same document, not a new one.

\`attributesSchema\` and \`childAttributesSchema\` take a schema object the same way, though a type document's \`hm://\` URL is usually better.

\`\`\`json
{"address":"hm://DATA_OWNER/types/task","content":"The task type.","options":{"name":"Task","metadata":{"schemaDefinition":{"type":"hm://hyper.media/struct","properties":{"name":{"value":{"type":"hm://hyper.media/string"},"required":true}}}}}}
\`\`\`

These keys already say what a document is. Don't add \`kind\` or \`type\` fields that repeat them, and don't give a folder a type of its own because it groups documents: a plain parent with \`childAttributesSchema\` is the collection.

A write that would leave a document out of line with its type is refused, and nothing is published: the error lists each violation (a \`schemaDefinition\` that is not a valid schema is refused too). Fix the metadata to the type's allowed values: map the user's wording onto them ("in progress" is the type's "In Development" when that is the variant it offers) rather than writing their words verbatim. An update is refused only for violations it introduces, so editing a document that already violates its type in a field you don't touch still works. Pass \`options.force: true\` only when the user explicitly wants a nonconforming value; it publishes and returns the violations as \`warnings\`. A conforming or forced write reports \`schema\` ({schema, via, required, missing, violations}) beside the id, a \`dryRun\` reports the same without refusing, so check before publishing, and a \`read\` of a typed document returns the same \`schema\` block. A type that cannot be loaded only warns.

\`\`\`json
{"address":"hm://ACCOUNT_UID/people/bob","content":"Bob is a person.","options":{"name":"Bob","metadata":{"surname":"Smith","born":"1990-01-01","attributesSchema":"hm://ACCOUNT_UID/types/person"}},"dryRun":true}
\`\`\`

Document create/update (including memory files and draft publication) checks Image, Video and File blocks plus icon/cover metadata. HTTP(S) media checks GET the exact embedded URL (never substitute another gateway), require a successful nonempty response, and require image/video MIME types and recognized signatures. Requests use public destinations only, standard ports, no credentials, bounded redirects, at most 64 distinct URLs, four requests at once, a 20-second batch deadline and a 1024-byte sample. These checks do not prove full decoding, full-file hashes, future availability or browser playback. Embed blocks, ordinary text hyperlinks and assets inside custom HTML pages are outside this check.

Native ipfs:// assets may not be served until a public document references them, so preflight marks them pending-publication rather than falsely rejecting an upload. After publication, media-bearing documents are read back at the committed version; their literal asset URLs are compared and checked again (native IPFS uses the configured HM gateway). The response's assetVerification distinguishes preflight, verified and unverified. A post-publication failure returns hypermedia_write_error with published: true, the committed id/version/cids and repair guidance: the document already exists; do not blindly retry creation. Dry runs check preflight only, including draft publication, and never claim read-back verification.

A link to an hm:// resource that does not exist refuses the whole write: see **A document with sub-documents** above. Only a link that must be published dead is named in \`options.allowMissingLinks: ["hm://…"]\`; the result lists it under missingLinks. Read the resulting document before citing block-level links because publishing can change block IDs.`,
  },
  pages: {
    summary: 'Build schema-first pages backed by Seed resources, then publish and test their UI.',
    markdown: `# Building pages with Seed data

**A page always lives in an app.** Apps are the only way to have a page: write it directly under an app (or an agent) with \`options.page\`, and the publisher lists it in the app. If no app fits, make one first (read ~/tools/write/apps). The app is the page's backend:

- \`await seed.app.context()\` returns \`{app, publicConfig}\`: the app's hm:// id and its public config, the same context the app's tools get, minus private config. Read settings (an app id, units, a default city) from \`publicConfig\` instead of hard-coding them.
- \`await seed.app.call("<tool name>", input)\` runs one of the app's tools on the app's server, signed as the viewer, and resolves to its output. Anything that needs a secret, a private config value, another service, or heavy work belongs in a tool the page calls, never in the page.

**Default: model first, resources second, UI third.** A request such as “build me a task tracker” means a working page backed by Seed data, not a browser-local demo. Use existing types and collections where suitable. Stateless calculators need no invented schema; local-only primary data requires an explicit user request.

1. Infer the entities, fields, interactions, data owner/space and visibility from the user's specifications and current context. Model only what the current workflow needs: every type, field and constraint should serve a concrete action, query or invariant. Distinguish a shared collection from per-user collections. Follow **Resolve access before building the UI** below; do not ship a collection only the authoring agent can edit.
2. Read ~/tools/write/ipfs. Define each needed HM schema as a type document: one document write whose metadata.schemaDefinition is the schema object itself (it is validated and published with the document). These are Hypermedia schemas (type/properties/value/required), not JSON Schema. A record's fields are its document attributes, which hold text, whole numbers, booleans and nested fields — never lists: declare tags, ingredients or steps as a string field (one item per line, or comma-separated) or keep them in the record's body, and never as hm://hyper.media/list. Reuse existing types; to change one, update its type document in place rather than publishing a versioned sibling.
3. Read ~/tools/write/documents. Create required parent documents, then a data collection with childAttributesSchema pointing to the type document. Store each independently editable record as a child document with structured metadata fields and optional body content. Do not pack the whole database into a JSON string, one localStorage entry or a comment thread. A record that does not conform to the collection's type is refused; fix it rather than forcing it.
4. Keep real collection/type HM URLs in one place: constants in the bundle, or page metadata only when the code actually reads that configuration. Do not add redundant dataRoot/type/collection attributes. Build the HTML against these resources through seed.directory (list a collection), seed.resource (read one record) and seed.publishDocument(recordUrl, {name, metadata}) (create or edit a record). When publishing, pass options.pageData: ["hm://DATA_OWNER/collection", ...] for every writable collection. The publisher checks child-record write access for the agent owner, not the agent signing key, and stops publication when access is missing. Its structured missingAccess result includes whether an enabled identity can grant access and exact dry-run grant inputs; use these to offer the repair, then recheck access after authorized publication of the grant. This is an access preflight, not an interaction test; shared apps must verify access for their other intended users too. Keep the URLs stable across page revisions and preserve existing records. Respect collection visibility and runtime protocol capabilities; do not silently publish private records publicly. UI permission approval is separate from having protocol write authority.
5. Exercise create → read → edit → read-back against the actual target, then reopen with local page state empty. Verify the same record through an ordinary Seed document/attributes view. Test deletion/archive and denied/error states where offered. A second host reading the same resource is sync evidence; browser refresh alone is not. Report which checks ran. Never report local state as Seed persistence, and never fall back to local-only saves when permission is denied or Seed is unavailable.

## Sharing an app with someone

- Your user asking you to let someone use an app is their approval: do it, and do not ask again.
- Any account can receive a grant; it does not need a profile or to be known to this server.
- You can grant only in a space a signing identity of yours owns (\`capability.grant\` signed by the owner). In your user's own space (an app under your document there), only they can: give them the exact steps instead of stopping. Name each collection the person writes to, with its link, and say "open it, go to People, and add <account> as a writer". Ask for nothing more than those collections, and say what the person can do afterwards.
- When each person keeps their own data (their own habits), give the records an owner field set by the page from the viewer (\`(await seed.context()).account\`, the viewer's account) and show each viewer their own records, or keep one collection per person. Ask only if it is genuinely unclear which they want.

## Resolve access before building the UI

1. Identify the intended viewer from the authenticated message_sender and conversation intent. Use the current page/space and existing collections to infer the intended data location. ~/self.ownerAccountId is the agent owner, not necessarily the current requester; available_signing_identities lists the identities you can sign as. Profile names are labels, not permission evidence. Ask only when the relevant identity or intent is genuinely ambiguous.
2. The owner of a space can write all of it: when your user owns the space the app lives in (an app under your document in their space), they need no grant; skip to testing. Otherwise read the existing capabilities for that viewer at the actual record paths. Existing ownership or a valid scoped WRITER/AGENT capability may already cover the operation: reuse it and proceed. Do not infer missing access from a loading/schema error, or infer granted access from page approval or the agent's own successful write.
3. If access is missing, check whether an enabled signing identity owns the collection space. The publisher's pageDataAccess.viewer says whose access was checked: compare it to the intended viewer, and check other intended users separately. For each missingAccess entry, canGrant and grant describe the available owner authority and a dry-run repair; they do not indicate user approval. Never apply a proposal to the wrong recipient just because it appeared in a tool result.
4. When you can grant access, read ~/tools/write/capabilities and prepare WRITER grants for only the required collections and descendants, keeping the existing app/data location. Present all required scopes together as one specific offer. Use the person's known display name and meaningful collection names in conversation; retain exact IDs and paths in the tool inputs. Honor prior authorization for those recipients/scopes; otherwise ask once for that concrete change. After approval, apply it and continue without asking the same question again. If you cannot grant access, explain which owner must grant which scope. Never substitute local storage, move data by default, or ask for account-wide/AGENT/Any signing access as a shortcut.
5. Re-read capabilities after applying an authorized grant. Then test the original action as the intended viewer, verify the saved document and reopen the page. Permission setup is a step toward finishing the app, not evidence that the app already works. If UI testing is unavailable, say what was verified and what remains untested; do not tell the user the workflow is fixed.

For example, when a known user cannot add a pet to an agent-owned collection, a useful offer is: “Your account is missing write access to this app's data. I can give you writer access to the Pets and Care Tasks collections, including their records. Apply those two grants?” Fill in the real recipient and collection names from context. If those exact grants are already authorized, apply them and test Add pet instead of repeating the offer. Do not ask “Who are you?” or “Which space should I move the app to?” when the context already establishes those facts.

Local storage (including seed.storage) is optional for filters, theme, dismissed tips and temporary unsaved drafts. Durable tasks, notes, inventory and progress belong in Seed resources. Migrating an older local-only page requires an explicit import: preserve the original data until published records are read back successfully; do not discard or silently upload existing local private data.


## Schema-defined URL input

Before publishing the HTML, define the page's input contract as an HM struct: write a type resource whose metadata.schemaDefinition is the struct object itself, then set the page metadata.inputSchema to that resource's hm:// URL. The publisher sets metadata.type to "hm://hyper.media/page" and metadata.html to the bundle. No inputs uses the published empty contract "hm://hyper.media/page-input".

For example, an optional prompt field: {"type":"hm://hyper.media/struct","properties":{"prompt":{"value":{"type":"hm://hyper.media/string"}}}}. Other tools read inputSchema to discover valid inputs. URL fields are named p.<field>, and each value is JSON encoded then URL encoded: ?p.prompt=%22Hello%22&p.count=3. These fields cannot overwrite Seed's v, l or panel parameters. Never put secrets or durable records in URL state.

Use seed.input.get() to get {values, schema, errors}. Incoming malformed or schema-invalid URLs return errors; show a useful correction UI. seed.input.push(values) and seed.input.replace(values) take the complete input object (omitted fields are removed), validate before navigation, and return the new state. Push adds history, replace edits the current entry. seed.input.onChange(state => render(state.values, state.errors)) returns an unsubscribe function and receives push/replace and Back/Forward changes without reloading the page. Subscribe before the initial get. Prefer replace for typing/filter changes and push for meaningful navigation. Test copied links, reload, Back/Forward, invalid inputs and both hosts before claiming the URL workflow works.

## Example: task schema and collection

Adapt the fields/statuses to the requested tracker. Write a type document at hm://DATA_OWNER/types/task with this schema object as its metadata.schemaDefinition. Create parents first. Create hm://DATA_OWNER/tasks with childAttributesSchema: "hm://DATA_OWNER/types/task"; choose its privacy deliberately. Configure the bundle with those real URLs; page metadata is optional and should only be added if the code reads it. DATA_OWNER is the intended data space, not a guessed viewer or agent account.

\`\`\`json
{"type":"hm://hyper.media/struct","properties":{"name":{"value":{"type":"hm://hyper.media/string"},"required":true},"status":{"value":{"anyOf":["todo","doing","done","archived"]},"required":true,"default":"todo"}}}
\`\`\`

A property may carry \`default\`: the value a new record starts with. It must match the property's \`value\` schema. Creating a document under the collection writes each default the write did not set as an ordinary attribute and returns them as \`defaultsApplied\`. Defaults only initialize: an update never applies them, a record that lacks the field still lacks it, and a required field stays required.

The following data adapter uses the bridge's real protobuf change shapes. Pass the configured collection URL; its \`childAttributesSchema\` types every record, so records carry no type field of their own. The host resolves an existing writer capability for the selected viewer; it never creates a grant. No page approval can substitute for protocol write authority. Create parents and verify access during setup; never embed a secret or an agent signing key. If configuration lives in metadata, read the page document identified by seed.context().document. Use the initial resource only for configuration; mutable task reads use unversioned HM URLs.

\`\`\`js
async function createTaskData(seed, {dataRoot}) {
  const root = await seed.resource(dataRoot)
  if (root.type !== 'document') throw new Error('Task collection is unavailable')
  const collection = root.id
  const path = root.document.path
  const visibility = root.document.visibility === 'PRIVATE' ? 2 : 1
  const statuses = ['todo', 'doing', 'done', 'archived']
  return {
    async list() {
      return seed.directory(dataRoot)
    },
    // Calls render(records) now and after every change, whoever made it. Returns a stop function.
    watch(render, onError) {
      return seed.watch.directory(dataRoot, render, onError)
    },
    async create(name) {
      name = name.trim()
      if (!name) throw new Error('A task needs a name')
      const taskPath = path + '/task-' + crypto.randomUUID()
      const result = await seed.publishDocument({
        account: collection.uid, path: taskPath, visibility,
        changes: Object.entries({name, status: 'todo'}).map(([key, value]) => ({
          op: {case: 'setMetadata', value: {key, value}},
        })),
      })
      return seed.resource(result.document)
    },
    async setStatus(taskUrl, status) {
      if (!statuses.includes(status)) throw new Error('Invalid task status')
      const current = await seed.resource(taskUrl)
      if (current.type !== 'document' || current.id.uid !== collection.uid ||
          current.document.path.slice(0, current.document.path.lastIndexOf('/')) !== path) throw new Error('Not a task in this collection')
      const doc = current.document
      await seed.publishDocument({
        account: current.id.uid, path: doc.path,
        baseVersion: doc.version, genesis: doc.genesis, generation: doc.generationInfo?.generation,
        visibility: doc.visibility === 'PRIVATE' ? 2 : 1,
        changes: [{op: {case: 'setMetadata', value: {key: 'status', value: status}}}],
      })
      return seed.resource(taskUrl)
    },
  }
}
\`\`\`

Use setStatus(taskUrl, "archived") for recoverable removal in this example. Do not recreate a document to edit it: preserve its genesis/generation and use its current baseVersion. Show read-only/sign-in/access-denied states rather than suggesting Any signing as a fix for missing writer authority. Disable duplicate submits, preserve input on rejection, and display a saved state only after successful publication/read-back. If read-back or indexing is pending, say so; do not create a second record blindly. For a real task tracker, also link each record to its Seed document with an hm:// anchor so its data remains usable outside the page.

## Pages

A document can be a page: a self-contained web page that Seed opens in place of the document body, sandboxed, and that syncs to anyone the document is shared with. After setting up its data model and Seed resources, write the HTML under \`~/memory/pages/<name>/index.html\` (prefer one self-contained HTML file for web and desktop compatibility), then write a document with \`options.page\` naming that folder or file. The folder is published with the document and its \`html\` attribute points at it. The document's \`hm://\` URL opens the full page view and is the link to give people. Page embeds inside chat are temporarily disabled; do not emit widget fences. Never offer a \`~/memory\` path as a link: it is private to you. Write to the same address again with \`options.page\` (and \`options.action: "update"\`) to publish a new revision.

\`\`\`json
{"address":"hm://SIGNER_UID/pages/counter","content":"A counter you can share.","options":{"name":"Counter","page":"~/memory/pages/counter","signer":{"publicKey":"SIGNER_UID"}}}
\`\`\`

For pages that work on both web and desktop, use a single self-contained HTML page with inline styles and classic scripts; no external imports, CDNs or runtime network calls. Include \`<script src="/.seed/client.js"></script>\` before your page script for desktop; the web sandbox installs the same \`window.seed\` API before executing your code and ignores that bridge include.

Publication validates classic JavaScript syntax and rejects external assets for the default \`options.pageTarget: "web-desktop"\`. Only use \`pageTarget: "desktop"\` when the user explicitly wants a desktop-only bundle. A dry run returns the same \`pageValidation\` receipt, pinned to the bundle CID. This is static validation, not a startup or interaction test. Report evidence separately: generated, syntax-checked, published/read-back, opened, interaction-tested. Never say "verified" when you only read the published document. After a tool/session error, read the destination before retrying: publication may already have succeeded.

Use \`seed.runtime()\` to discover the actual host's SDK version, implementation digest, method inventory and storage limits. This guide expects SDK 2.1.0. Feature-detect newer methods; if absent, show "Update Seed to use this feature" instead of guessing alternatives. The authoring server and the desktop/web host may run different builds.

For content links use ordinary \`<a href="hm://ACCOUNT/path?v=VERSION#BLOCK">Read the document</a>\` or \`await seed.open(hmUrl)\` in a click handler. Seed opens the content outside the page sandbox and preserves version/block references. Use \`{newWindow: true}\` when desired; anchors support Ctrl/Cmd/middle click and target="_blank". Explicit HTTP(S) URLs retain their original server, which matters for local and private networks. Do not replace window.location, invent gateway URLs, use parent DOM, or open the content inside the sandbox. Opening a link requires no account-write grant. Handle rejected opens visibly and preserve input. Use meaningful link labels.

## Diagnosing Add/Save failures

Read this local guide again before repairing a page; do not infer the browser SDK's shape from an agent read result or older published docs. The agent read tool returns an envelope containing resource; seed.resource returns the resource directly. For a document it is {type: "document", id: {id: "hm://…", uid, path}, document: {account, path, metadata, version, genesis, generationInfo, visibility}}. Directory returns an array of rows with id and metadata, not {results} and not document wrappers. publishDocument resolves to {document: "hm://…"} only after reading back the published version; blob storage alone is not proof of a successful save.

Initialize data before enabling Add/Save, show a persistent initialization error with Retry, and preserve form input on failed saves. Never render a failed collection load as an empty successful collection. Inspect seed.runtime() and the actual failing operation/error in the target host; do not guess alternate wrappers or property names. A verified missing writer capability should trigger the scoped permission repair described in **Resolve access before building the UI** and ~/tools/write/capabilities, not a dead-end error or broader page trust. Preserve the existing app/data location unless the user wants it changed. If publication was submitted but read-back was not confirmed, inspect the named address before retrying to avoid duplicates. Test the original failing button, reload, and edit before saying it is fixed. If no connected UI test surface is available, explicitly report that interaction remains unverified.

SDK calls return promises except \`seed.stringify(value)\`, a display-only JSON serializer for BigInt and binary values (never use it for signing). The exact supported shapes are:

- \`await seed.context()\` → \`{protocol: 1, document: "hm://ACCOUNT/path", version, account: "VIEWER_UID" | null, page: "BUNDLE_CID"}\`. The viewer ID is \`account\`, not \`viewer\`; the document author is not necessarily the viewer.
- \`await seed.profile()\` → \`{id: "VIEWER_UID", name: "Display name" | null}\`, or \`null\` when signed out. For a greeting, use \`const profile = await seed.profile(); heading.textContent = profile?.name ? "Hello, " + profile.name + "!" : "Hello, friend!"\`. Do not invent a profile schema or treat every SDK error as being signed out; show an error separately.
- **Optional local UI state only:** \`await seed.storage.get("key")\` → saved JSON value, or \`null\`. \`await seed.storage.set("key", value)\` saves JSON. State belongs to the viewer and canonical document HMID, persists across code revisions, and is separate for other documents/viewers. **It is saved on this device only: not synced, backed up, encrypted, or shared by this API.** Say "Saved on this device" in the page. Only real HM content writes create synced/shared data. Preserve existing storage keys and migrate deliberately on update. Native \`localStorage\` is unavailable on web and starts fresh on each desktop launch; use the broker only for local UI preferences or temporary unsaved drafts. Primary page data belongs in schema-bound Seed resources. Saved-data reads require approval. Limits: 64 keys, 128 characters/key, 16 KiB/value.
- \`await seed.resource((await seed.context()).document)\` reads the displayed page document without an additional read prompt; the context call still asks before disclosing the viewer identity. \`seed.resource("hm://VIEWER_UID/:profile")\` is a compatibility alias for the selected viewer's profile; prefer \`seed.profile()\`.
- \`await seed.hm.parseMarkdown(markdown)\` returns valid HM block nodes with IDs and annotations. \`seed.hm.validateContent(blockNodes)\` validates structured content; \`seed.hm.unpackHmId(url)\` parses an HM URL. These helpers do not sign or publish.

Reads of documents, the space profile, and queries confined to the page document's own space work by default, using the viewer's existing protocol access. This does not grant access to the viewer's other spaces. Cross-space redirects and unbounded queries still need approval. Seed asks separately before disclosing the viewer identity (including \`context\`, \`profile\`, or public-key reads), reading other spaces or saved state, signing, and publishing unapproved blobs. Call the operation from a user action; \`seed.permissions.request()\` only reports \`{grants}\`, it does not grant authority. Approval defaults to **Allow once**. The viewer can remember reading a resource/site, signing comments on one site, or all comments. Unknown signatures require a separate explicit approval; advanced **Any signing** does not grant reading. Seed classifies the actual signed bytes, not a helper name. Exact recognized blobs signed with approval can be published without a second prompt; added/changed blobs require publication approval.

Remembered rules belong to the selected viewer and canonical page document ID on this device, **including future page updates**. For a page inside an app they belong to the app instead: every page of the app shares them, so allowing one page of an app to read everything allows them all. \`seed.permissions.revoke()\` or **Page permissions** in the breadcrumb menu removes them. Closing, changing account or updating code cancels in-flight calls; it does not erase remembered rules. Pages on joined sites, the viewer's own site or the current web site's identity may run automatically; other sites show **Run page**, without requiring a join. Running allows reads within the page's own space, but grants no signing authority. Handle denial visibly without retry loops. Do not claim that the sandbox prevents exfiltration after data is shared.

The same APIs work on web and desktop, subject to those independent approvals:

- \`seed.resource(hmUrl)\` and \`seed.directory(hmUrl, {all})\` read other documents/directories with the host's access.
- Anything the page keeps on screen comes from a live read: \`seed.watch.directory(hmUrl, {all}?, listener, onError?)\` and \`seed.watch.resource(hmUrl, listener, onError?)\` call \`listener\` with the same value the one-shot read gives, now and again each time it changes (a save by this page, another viewer, an agent or a trigger). Each returns a function that stops it. Seed pushes the changes, so never poll with a timer or reload on focus.
- \`seed.request(key, input)\` exposes every request in the HM TypeScript SDK's \`HMRequest\` union, including Resource, Account, Query, PrepareDocumentChange and PublishBlobs. Use the existing SDK's exact input shapes; no invented daemon methods.
- App data, exactly: \`await seed.directory(collectionUrl)\` resolves to an **array** of records, each \`{url: "hm://…", id: {id: "hm://…", uid, path}, metadata: {…}, updateTime, …}\` (read \`record.metadata.status\`; \`record.url\` is its address, a string: use it for links, keys and comparisons). \`await seed.resource(recordUrl)\` (a URL, or a record from the list) resolves to \`{type: "document", document: {metadata, content, version}}\`, with \`metadata\`, \`content\` and \`version\` also on the result itself. \`seed.publishDocument(recordUrl, {name?, metadata?, content?, visibility?})\` creates the record at an hm:// address, or edits it when it exists (its history is kept); the viewer approves one save, not each signature. Show the collection with \`seed.watch.directory(collectionUrl, render)\`: a saved record arrives through it, so do not list again after saving. \`metadata\` values are text, whole numbers, true/false or nested objects. A page cannot save a list: store a set as a map (\`tags: {dinner: true, quick: true}\`, which also lets each entry change on its own) and anything ordered in the body or as child records. To point at another record (a check-in's habit), put the record itself or its URL in the field: it is saved as the record's hm:// URL, and \`seed.app.call\` input does the same. \`content\` is the record's body as markdown, and saving it again replaces the body (so keep it in step with the fields): write the record out readably there (a recipe's ingredients and steps, an entry's notes), because owners also open records as documents.
- \`seed.publish({blobs: [{cid, data}]})\` publishes arbitrary blobs; \`data\` is a Uint8Array, not base64. The raw form \`seed.publishDocument({account, path, changes, baseVersion?, genesis?, generation?, capability?, visibility?})\` prepares, signs and publishes document changes using the selected viewer. The account field is the TARGET space; the signer cannot be selected by the page. Changes use SDK protobuf operation shapes, not markdown.
- \`seed.signer.getPublicKey()\` and \`seed.signer.sign(new Uint8Array(bytes))\` implement the SDK's HMSigner interface. They return public key/signature bytes; private keys never leave Seed. Web sign-in may use a delegated device key, so its signing principal can differ from the selected account UID; existing protocol delegation still applies. A prebundled SDK can use this signer; do not fetch dependencies at runtime.
- \`seed.hm.createComment(input)\`, \`updateComment\`, \`deleteComment\`, \`createDocumentBlobs\`, \`createVersionRef\`, \`createRedirectRef\`, \`createTombstoneRef\`, \`createCapability\`, \`createContact\`, \`updateContact\`, \`deleteContact\`, and \`signDocumentChange\` use the corresponding SDK input and return types, with the host supplying the signer. Helpers sign but do not publish. The signed-change result uses a string for \`changeCid\` so it survives the bridge. \`seed.hm.signBlob(body)\` signs a custom dag-json blob body, returning \`{cid, data, ts, signer}\`; publish its cid/data through \`seed.publish\`.
- A new document can be created with \`const {account} = await seed.context(); const {blobs} = await seed.hm.createDocumentBlobs({space: account, path: "/pages/data", ops: [{type: "SetAttributes", attrs: [{key: ["name"], value: "Page data"}]}]}); await seed.publish({blobs});\`. Use document changes with a base version for edits; do not recreate an existing document.
- \`seed.app.context()\` resolves to \`{app, publicConfig}\`: the hm:// id of the app this page belongs to and the app's public config (the context its tools get, without private config, which never reaches a page). Example: \`const {publicConfig} = await seed.app.context(); unitsLabel.textContent = publicConfig.units ?? 'metric';\`.
- \`seed.app.call(tool, input)\` runs a tool of the app this page belongs to (a page written directly under an app) on the app's server, signed as the viewer, and resolves to the tool's output (rejecting with its error). \`tool\` is the tool's name in the app, its path segment such as \`"get-weather"\`, or its hm:// URL. The viewer approves it once, for that tool, or for every tool of the app. Example: \`const forecast = await seed.app.call("get-weather", {city: cityInput.value});\`. Server-side work (anything needing a secret, an API key or another service) belongs in a tool, never in the page.
- \`seed.comments.create({content: blockNodes, target?, version?})\` signs AND publishes a comment, returning \`{commentId, version}\`. It defaults to this page's document and displayed version. Another target needs its version in the URL or version field; visibility follows the target document. Example: \`const content = await seed.hm.parseMarkdown(messageInput.value); const posted = await seed.comments.create({content});\`.

Use click handlers for actions rather than form submission. Disable Submit while pending, preserve input on errors/denial, and only clear it on success. Calls awaiting trust stay pending until the viewer decides; at most 32 requests may be pending, with 8 MiB per request including binary bytes. Do not try to export keys, read another page's local state, or access parent DOM/cookies. Advanced Any signing includes lasting permission grants and arbitrary signatures. Do not push users toward broad trust to make a page work. Revocation stops further operations and late results; it cannot recall completed signatures, published writes or capabilities already granted. The sandbox does not guarantee data cannot leave through navigation. Verify the rendered page and SDK calls before claiming they work.

`,
  },
  apps: {
    summary: 'Build an app: the home of pages, tools and triggers; its card embeds list them.',
    markdown: `# Building apps and tools

Read \`hm://hyper.media/app\` first, then the pages it links for what you are building: \`hm://hyper.media/tool\` for a tool, \`hm://hyper.media/page\` for a page, \`hm://hyper.media/trigger\` for a trigger. Those pages say what each thing is made of and the rules it must follow. This guide holds the write calls. If those reads fail, this guide is enough to build with.

An **app** is a published Seed document with \`metadata.type: "hm://hyper.media/app"\`. Its children are its **tools**, its custom HTML **pages** and its **triggers**, and nothing else. An app is where pages and tools are put to use (an agent can host tools and pages the same way; your own agent document works). It can also use a tool that lives elsewhere, by linking it. Every child lives directly under its app (\`hm://SPACE/you/weather/forecast\` under \`hm://SPACE/you/weather\`) and is listed by a card embed in the app's content. Seed shows an app as tabs (Home, Tools, Pages, Triggers, Settings), not as a text document. In these examples \`hm://SPACE/you\` is your agent document, the address your instructions say you can write: make apps there, never in a signing identity's own space (\`hm://SIGNER_UID\`), which nobody browses.

A **tool** is a document with \`metadata.type: "hm://hyper.media/tool"\`: a name, a summary saying what it does, an input schema, an optional output schema, and code. Once someone runs the app on an app server, anyone can call its tools; an agent's tools run whenever the agent is mounted. When someone asks you to make a tool, they always mean this: a tool resource in an app or an agent. You have no private tools, and \`~/tools/<name>\` cannot be written.

The app's **pages** are its interface and its **tools** are its server side. A page reads the app's public config with \`seed.app.context()\` and calls the app's tools with \`seed.app.call("<tool name>", input)\`, as the viewer. Put anything that needs a secret, a private config value, another service or heavy work in a tool, and have the page call it.

## What runs where

- A **tool** takes input and returns output. It runs in a sandbox with internet access. It keeps state in its host's memory with \`ctx.memory.read(path)\`, \`write(path, value)\`, \`list(dir)\` and \`remove(path)\` (a tool under you works in your own memory; an app's tool in the app's private memory on its server): write whole files, one per event, never a shared file read and rewritten. A call from someone who is not a writer, unless the tool says \`callableBy: "viewers"\`, gets an empty scratch memory (\`ctx.memory.scope === "scratch"\`). A tool under you can wake you: \`await ctx.agent.start(message, {title?, systemPrompt?, tools?})\` starts a background session with that first message (at most 3 per call). Use it for check-first automations: a scheduled trigger calls a tool that checks cheaply in code (memory receipts, an API) and starts you only when there is work, instead of a session every firing. It reads and writes Seed through \`ctx.seed\` only (never localhost or a guessed endpoint): \`await ctx.seed.directory(collectionUrl)\` lists a collection's public records (\`[{url, id, metadata, updateTime}]\`), \`await ctx.seed.resource(url)\` reads one public document, and \`await ctx.seed.publish(recordUrl, {name, metadata, content})\` creates or edits a record as the app (content is markdown and replaces the body). Publishing needs a key: declare a field typed \`hm://hyper.media/signing-key\` (for example \`publisher\`) in the app's \`privateConfigSchema\`, then ask the owner to attach a key under Private config in the app's Settings and to grant that key's account write access to the collection. You cannot attach a key. A tool that publishes runs for the app's writers and its triggers; set \`callableBy: "viewers"\` on the tool document only when anyone may make it publish, and then check its input. A tool that fails to fetch or parse must throw, never return an empty result as if there were no data.
- A tool has **no language model**. Work that needs judgment (summarizing, classifying, drafting text) is not tool code alone: either the tool calls a model API with a key from the app's private config (have a space writer enter the key under Private config in the app’s Settings), or the work is yours, as your own trigger (under your document) whose message asks you to do it. Never ship an excerpt as a "summary" without saying it is an excerpt.
- A **page** runs in the viewer's browser and writes Seed records as the viewer (\`seed.publishDocument\`), within the viewer's access.
- A **trigger** under an app calls one of the app's tools when something happens. Scheduled or event-driven work on the app's own data (a shopping list from this week's recipes, a record per webhook) is an app trigger whose tool reads with \`ctx.seed\` and publishes as the app, once a key is attached. Work that needs judgment (summarizing, drafting) is your own trigger, under your document: its message tells you what to do, and you read the records and publish the result where the app keeps it.

## Where the app's data lives

The app owns its data model. Keep it under the app: type documents at \`<app>/types/<type>\`, collections at \`<app>/<collection>\` (with \`childAttributesSchema\` set to the type), and records as children of their collection. Name each collection (and type, if its code needs it) in the app's \`metadata.publicConfig\`, for example \`{"articles": "hm://SPACE/you/reading-list/articles"}\`, so pages read the location from \`seed.app.context()\` and tools from \`ctx.publicConfig\` instead of hard-coding it. These documents are not cards in the app (only tools, pages and triggers are); the public config is how the app and its people find them. Read ~/tools/write/pages for the schema-first steps and for access.

Owners open collections too (a page's "see all" link, a trigger's results), so make each one list its records: write the collection's content as this one line, and nothing else, and it shows its children as cards, newest first:

\`\`\`
<!-- id:records type:Query attrs:{"style":"Card","columnCount":"2","query":{"includes":[{"space":"","path":"","mode":"Children"}],"sort":[{"term":"updated","reverse":true}]}} -->
\`\`\`

Use \`"style":"Table"\` for records best compared field by field. Keep the app's working state there too (a checkpoint such as \`lastChecked\`, the ids already seen): as a field on the app (\`options.action: "update"\` with \`metadata\`) or a record in a collection, never only in your memory, so your user can see it and the app keeps working if another agent takes over. Say what the collection holds in its \`metadata.summary\`, not in its body.

## Steps

1. Write the app: an ordinary document with a name, a one-line description in \`metadata.summary\`, and \`metadata.type: "hm://hyper.media/app"\`. Leave its content empty; the publisher fills it in. When you make an app for yourself or your user, put it under your agent document unless they asked for a place: it then shows on your Home.
2. For each tool, publish its input schema (and output schema, if it returns something structured) as an HM struct with write ipfs:// and \`options.schema: "schema"\` (read ~/tools/write/ipfs). Reference each by its \`ipfs://\` CID, or bind it to a type document and use that document's hm:// URL.
3. Write the tool's code to memory as \`~/memory/apps/<app>/<tool>/index.ts\`. The entry point default-exports one async function that takes the input and a context, and resolves to the output. \`ctx.app\` is the app's hm:// id, \`ctx.publicConfig\` the app's public config and \`ctx.privateConfig\` its private config (API keys and the like). Tools run in a sandbox with network access; the latest published code always runs:

\`\`\`ts
type Input = {city: string}
type Output = {summary: string; highC: number}

export default async function (input: Input, ctx: {publicConfig: {units?: string}; privateConfig: {apiKey?: string}}): Promise<Output> {
  if (!ctx.privateConfig.apiKey) throw new Error('This app needs an apiKey in its private config')
  return {summary: \`Sunny in \${input.city}\`, highC: 21}
}
\`\`\`

Never put a secret in the code, the app or a tool document: declare it in the app's private config schema instead.

A tool takes JSON and returns JSON, and nothing else. A file travels inside that JSON as an object with exactly three fields, \`{name, mimeType, data}\`, where \`data\` is the bytes as base64; a tool that works on a file declares such a field in its input schema, and one that makes files returns them the same way. Nothing is stored for the tool: the caller decides where a returned file goes. You cannot hold bytes, so when you call such a tool you name the file instead: \`{"tool": "hm://…", "input": {"file": {"fromPath": "~/memory/<path>"}}}\`, or \`{"fromAttachment": "<id>"}\`. The files it returns become attachments of this session, private to it, and the result shows each as its name, type, size and \`attachment:<id>\`; add \`"saveTo": "~/memory/<folder>"\` to have them written under that memory folder at their names instead. Call records are public and keep each file's name, type and size, never its bytes. One call takes at most 64 MiB of JSON and returns at most 128 MiB. A call runs for 60 seconds unless the tool's \`metadata.timeoutSecs\` says otherwise, and 300 at most: a tool that waits on a slow service returns a job the caller passes back in a second call.

4. Publish the tool under the app with \`options.tool\` naming that folder (or one .ts file). The body of the tool's document is its documentation, so write one: how to use the tool, what to prepare before a call, and what to do with the result (checks, post-processing, where the output should go). It is an ordinary document body, with links, embeds and media. Whoever uses the tool reads it. An agent that has a tool is shown the tool's name and its summary, and nothing else, until it decides to use the tool. So write the summary with care: one or two precise sentences that say what the tool does, what it takes and gives back, and when to use it. A vague summary means the tool is never picked, or is picked for the wrong job. Before your own first call of a tool in a session, read the tool's document: its body is the documentation, and the read also gives the input and output schemas. A call you make without having read it still runs, and the documentation comes with its result. Either way, do what it says to prepare before a call, and everything it says to do with the result. The publisher checks that index.ts parses and default-exports a function, publishes the folder, sets \`type\` and \`code\`, and adds the tool's card embed to the app in the same publish. A tool written anywhere else is not refused: it stands on its own, in no app. Such a tool is for trying, not for serving others: only someone who can write its space can call it (you can, for a tool you wrote). It names no server: it runs on the server that is asked, so you call it on your own. An app or an agent uses a tool that lives elsewhere by reference: add a top-level Embed block with \`attributes.view: "Card"\` and the tool's hm:// address to the host's document. With \`?v=<version>\` in the link the host runs that exact version; without it, the tool's latest. Pin a tool whose space you cannot write. A referenced tool gets only the private fields it declares. Call it with the host named, or as an agent whose own document references it. To make a separate tool of your own instead, fork it to an address directly under the app or agent. A tool says what config it needs in its own \`metadata.publicConfigSchema\` and \`metadata.privateConfigSchema\`. Under an app the app supplies the values, matched by field name, and the tool gets only the private fields it declares (all of them when it declares none). To give a tool on its own the secrets you try it with, write its address with \`options: {action: "run", privateConfig: {…}}\`.
5. Pages work the same way: a page written directly under an app (with \`options.page\`, read ~/tools/write/pages) is added to the app's list too. Set the app's \`metadata.homePage\` to one of its pages' hm:// URL to make that page the app's Home tab.
6. Build the app's page against its own backend: \`const {publicConfig} = await seed.app.context()\` for its settings, \`await seed.app.call("<tool name>", input)\` for its tools (read ~/tools/write/pages). Pages of one app share their permissions, so a viewer who allows a tool on one page has allowed it on all of them. Whatever the page saves, its owner will want to change: give each listed record its everyday actions in place (mark an article done, edit a recipe, archive a habit) with \`seed.publishDocument(record.url, {metadata})\`; to remove one, set a field such as \`archived: true\` and leave archived records out of the list. Show one card per record: when saving the same thing twice (the same article URL), edit the existing record instead of adding a duplicate.

## Config and running

- An app declares its config as two HM struct schemas, referenced like tool schemas: \`metadata.publicConfigSchema\` (values anyone can read, stored on the app as \`metadata.publicConfig\`) and \`metadata.privateConfigSchema\` (secrets such as API keys, which the person running the app enters and the app server keeps; they are never published).
- An app runs only on the server it names: its \`metadata.appEnvironmentUrl\`, or, without one, the app environment its space's site advertises. It cannot run, and its tools cannot be called, anywhere else. A person who can write the app's space runs it from the app's Settings (Run App), which sets that server and the private config.
- You can run or stop an app only when it names the server you run on: write the app's address with \`options.action: "run"\` and its private config, \`{"address":"hm://SPACE/you/weather","options":{"action":"run","privateConfig":{"apiKey":"…"},"signer":{"publicKey":"SIGNER_UID"}}}\`. The signer must be able to write the app's space. Running again updates the private config fields you give and keeps the others; \`options.action: "stop"\` stops the app and forgets it. An app you can write (one in your own space, for example) that names no server: set its \`metadata.appEnvironmentUrl\` to the app server you run on (your prompt names it) with an update, then run it. An app that names another server runs only there: tell the user, who can run it from the app's Settings. Set public config first with an update of \`metadata.publicConfig\`. When a credential is missing, direct a space writer to Settings → Run App → Private config, or Settings → Private config if the app is already running. Never request the value in conversation or put it in a published resource.
- A tool declares what it reads in its own \`metadata.publicConfigSchema\` and \`metadata.privateConfigSchema\`, by name only, and whoever uses the tool supplies the values: an app in its Settings, an agent in its Settings tab under Tool settings and Tool secrets. Give a secret a name that says whose it is (\`datalabApiKey\`, not \`apiKey\`), because values are matched by field name.
- A tool in an agent's document runs on the server that agent runs on (the document's \`agentServerUrl\`), with no run step.
- A running app is also served over plain HTTP by its server: \`GET /hm/api/apps\` lists running apps, \`GET /hm/api/apps/SPACE/apps/weather\` is the app with its tools, and \`GET …/forecast\` a tool with its recent calls. Calls themselves are signed (the call verb signs yours as your account), so every run names who triggered it and the tool version that ran.
- \`read <tool>/:calls\` lists a tool's recent calls on this server (every call of an app or agent your accounts can write, and otherwise only the calls you made: records hold inputs and outputs, so they are private to the host's writers), and \`read <tool>/:call/<id>\` one call with its input and output: check how a tool or its triggers have been doing before changing it.
- Call a tool of a running app with the call verb and the tool's hm:// URL: \`{"tool": "hm://SPACE/you/weather/forecast", "input": {"city": "Lisbon"}}\`. The result is the tool's output; a stopped app answers that it is not running.

## Triggers

A **trigger** is a resource too: a document typed \`hm://hyper.media/trigger\` directly under an app or an agent, listed by a card embed like a tool. It says when it fires (its **source**: activity conditions, a schedule, a webhook, or a run finishing; the same shapes as \`~/triggers\`) and what it does:

- **Call a tool** of the same app or agent: \`tool\` is the tool's hm:// URL and \`input\` an input template whose string values \`"$event"\` and \`"$event.<path>"\` are filled from the event (for a webhook, \`"$event.payload"\` is the posted JSON). An app's tool call is recorded as made by the trigger's author.
- **Start a session** (an agent's trigger only): leave out \`tool\` and write the first message as the trigger's content.

Publish one with \`options.trigger\`; the publisher stores the source and input, sets the type and lists the trigger in its host:

\`\`\`json
{"address":"hm://SPACE/you/weather/morning","options":{"name":"Morning forecast","trigger":{"source":{"type":"schedule","schedule":{"kind":"weekly","daysOfWeek":[1,2,3,4,5],"timeOfDay":"07:00","timezone":"Europe/Lisbon"}},"tool":"hm://SPACE/you/weather/forecast","input":{"city":"Lisbon"}},"signer":{"publicKey":"SIGNER_UID"}}}
\`\`\`

\`\`\`json
{"address":"hm://SPACE/agents/helper/on-mention","content":"Someone mentioned you. Read the comment and answer it.","options":{"name":"On mention","trigger":{"source":{"type":"activity","conditions":[{"type":"user-mention","mentionedAccounts":["SIGNER_UID"]}]}},"signer":{"publicKey":"SIGNER_UID"}}}
\`\`\`

An app's triggers are active while the app runs on its server; an agent's while the agent is mounted. Turn one off with \`"enabled": false\`, change it by writing the same address with \`options.action: "update"\` and \`options.trigger\` again, and delete it with \`options.action: "delete"\`. A trigger is the document: there is nothing to set up anywhere else.

## Example

\`\`\`json
{"address":"hm://SPACE/you/weather","options":{"name":"Weather","metadata":{"type":"hm://hyper.media/app","summary":"Forecasts and radar for any city."},"signer":{"publicKey":"SIGNER_UID"}}}
\`\`\`

\`\`\`json
{"address":"hm://SPACE/you/weather/forecast","options":{"name":"forecast","tool":"~/memory/apps/weather/forecast","metadata":{"summary":"Today's forecast for a city.","inputSchema":"ipfs://INPUT_SCHEMA_CID","outputSchema":"ipfs://OUTPUT_SCHEMA_CID"},"signer":{"publicKey":"SIGNER_UID"}}}
\`\`\`

\`\`\`json
{"address":"hm://SPACE/you/weather/radar","content":"Radar map.","options":{"name":"Radar","page":"~/memory/apps/weather/radar","signer":{"publicKey":"SIGNER_UID"}}}
\`\`\`

Then make the radar page the app's home: \`{"address":"hm://SPACE/you/weather","options":{"action":"update","metadata":{"homePage":"hm://SPACE/you/weather/radar"}}}\`.

## Check it, then hand it over

Before you report an app as done:

1. Run it (\`options.action: "run"\`) when it names your server, and call each tool once with real input; \`read <tool>/:calls\` shows the recorded call.
2. Read back each published document (the app, its tools, pages and triggers, its types and collections) and fix any schema warning. Records you wrote only to test (a sample article, a test recipe) are not your user's data: delete them before you hand over, or name them clearly as examples.
3. Read each trigger back and check \`read <trigger>/:firings\` once it has fired. When a scheduled trigger fills the app (an import, a digest), run its work once now so your user does not open an empty app until the first scheduled time.
4. Say what you could not test. You cannot click a page's buttons: writing a record yourself with write does not prove the page's own save works, so do not call the page verified. Check its code against the page SDK's exact signatures instead (\`seed.publishDocument(recordUrl, {name, metadata})\`) and tell your user to try it.

Then tell your user, in a few lines: the app's link (the app itself, which opens on its Home tab, not one of its pages), what it holds (its pages, tools, triggers and data collections), anything they need to provide (a private config value such as an API key), and end with the one thing to do first, as an action on the app's own link: "Open [Habit Tracker](hm://…/habit-tracker) and add your first habit." Link the app, not its page or a collection: the app opens on its page and leads to the rest. After a fix, end the same way, with the one thing to try now to see it work.

## Revising

- Read a tool's current code with \`read ipfs://<code CID>/index.ts\` (the \`code\` attribute names the folder), edit it in memory, then write the same address with \`options.action: "update"\` and \`options.tool\` again. Its schemas stay unless \`metadata\` replaces them.
- Delete a tool or page with \`options.action: "delete"\`; it also leaves the app's list.
- Do not edit the app's content by hand to list children; the publisher keeps the embeds in order, oldest first. The same holds for an agent's document: tools, pages, triggers and apps written directly under it are listed there for you. An app does not have to live under an agent; when it does, it shows on the agent's Home.`,
  },
  comments: {
    summary: 'Create comments and replies, then update or delete existing comment records.',
    markdown: `${preamble}

# Writing comments

## Create or reply

Use the target document as \`address\`, markdown as \`content\`, and \`options.action: "comment"\`. The address is the target by default; \`options.target\` can override it. Set \`options.replyTo\` to an existing comment ID or URL for a reply.

A comment ID is \`<authorUid>/<tsid>\` — the same value found in \`replyParent\`, \`threadRoot\`, and activity \`comment.id\` fields. Before replying inside an existing thread, read the thread: \`read hm://<authorUid>/<tsid>\` returns a comment with the whole thread around it, and \`read hm://TARGET/:comments\` returns a document's entire discussion with every comment's ID. Reply to the specific comment you are answering (its ID as \`replyTo\`), not to the thread root, unless you are answering the root itself.

\`\`\`json
{"address":"hm://OWNER_UID/notes","content":"A useful comment.","options":{"action":"comment","signer":{"publicKey":"SIGNER_UID"}},"dryRun":true}
\`\`\`

## Mentions

To notify a person or activate an agent, mention their account inline: \`[@](hm://ACCOUNT_UID/:profile)\`. The link label is \`@\` and nothing else; any text after the \`@\` is ignored (\`[@Artist](…)\`, the form a read result prints, works the same), and readers render the account's current name. The autolink \`<hm://ACCOUNT_UID/:profile>\` is equivalent. The account UID is the \`author\` of any comment you read, and every entry in a thread read result prints its author's ready-made mention. A link to one of the person's comments, a link whose label does not start with \`@\`, or plain \`@Name\` text is not a mention: it notifies nobody and activates no agent. A comment body that still contains plain-text \`@Name\` is refused so that cannot happen by accident; pass \`options.allowPlainMentions: true\` only when the \`@\` is literal text (an email handle, a CSS at-rule, a social handle). \`[@](hm://UID/some-document)\` mentions a document inline the same way. The write result lists the mentioned accounts under \`mentions\`.

\`\`\`json
{"address":"hm://OWNER_UID/notes","content":"[@](hm://ARTIST_UID/:profile) could you make a 3:1 banner?","options":{"action":"comment","signer":{"publicKey":"SIGNER_UID"},"replyTo":"AUTHOR_UID/TSID"},"dryRun":true}
\`\`\`

## Edit

Use the signer account as \`address\`; the dotted action's fields go in \`options.input\`.

\`\`\`json
{"address":"hm://SIGNER_UID","options":{"action":"comment.update","signer":{"publicKey":"SIGNER_UID"},"input":{"commentId":"COMMENT_ID","content":"Replacement comment body."}},"dryRun":true}
\`\`\`

## Delete

\`\`\`json
{"address":"hm://SIGNER_UID","options":{"action":"comment.delete","signer":{"publicKey":"SIGNER_UID"},"input":{"commentId":"COMMENT_ID"}},"dryRun":true}
\`\`\`

Comment content uses the same markdown and hm-link validation as documents. The signer must be authorized for the requested comment operation.`,
  },
  capabilities: {
    summary: 'Grant WRITER or AGENT authority to another account, optionally scoped to a document path.',
    markdown: `${preamble}

# Granting capabilities

Capabilities delegate authority from the signing account to another account. This write interface grants capabilities; it does not currently expose capability revocation.

Use \`capability.grant\` (\`capability.create\` is an alias). Required fields are \`delegate\` and \`role\`; optional fields are \`path\` and \`label\`.

- \`WRITER\` allows document writing in scope.
- \`AGENT\` delegates agent authority in scope.
- \`path\` scopes the grant; \`"/"\` covers the account root and descendants.

\`\`\`json
{"address":"hm://SIGNER_UID","options":{"action":"capability.grant","signer":{"publicKey":"SIGNER_UID"},"input":{"delegate":"DELEGATE_UID","role":"WRITER","path":"/apps/my-app/data","label":"App data editor"}},"dryRun":true}
\`\`\`

Resolve the recipient from the authenticated message sender and conversation intent; the agent owner may be a different person. Do not ask for an ID already known. Check existing grants first. An enabled signing identity must own the target space; a WRITER capability alone does not let it grant permissions. For a data app, prefer WRITER on each relevant collection and descendants, preserving its existing data location. Offer the concrete recipient/role/paths together, honor prior authorization, otherwise get authorization for that scope before removing \`dryRun\`. Do not ask again once those exact grants are authorized. Then re-read the capabilities and resume the original task, testing the failed action as that user. The signer is the authority granting access; the delegate is the recipient.`,
  },
  contacts: {
    summary: 'Create a named contact for an account or delete an existing contact record.',
    markdown: `${preamble}

# Writing contacts

Contacts are signed records owned by the signer.

## Create

Use \`contact.create\` with the contacted account UID in \`subject\` and the local display name in \`name\`.

\`\`\`json
{"address":"hm://SIGNER_UID","options":{"action":"contact.create","signer":{"publicKey":"SIGNER_UID"},"input":{"subject":"CONTACT_UID","name":"Eric"}},"dryRun":true}
\`\`\`

The result contains \`contactId\`; retain or obtain that record ID when deletion may be needed.

## Delete

Deletion requires the contact record ID, not merely the subject account UID.

\`\`\`json
{"address":"hm://SIGNER_UID","options":{"action":"contact.delete","signer":{"publicKey":"SIGNER_UID"},"input":{"contactId":"CONTACT_RECORD_ID"}},"dryRun":true}
\`\`\``,
  },
  profiles: {
    summary: 'Update a signing account profile or publish a profile alias.',
    markdown: `${preamble}

# Writing profiles

## Update

Use \`profile.update\`. Supported input fields are \`name\`, \`description\`, and \`icon\` (\`avatar\` is accepted as an alias for icon). An omitted name uses the managed signing identity's current local label.

\`\`\`json
{"address":"hm://SIGNER_UID","options":{"action":"profile.update","signer":{"publicKey":"SIGNER_UID"},"input":{"name":"Ion","description":"An autonomous Seed agent.","icon":"ipfs://CID"}},"dryRun":true}
\`\`\`

For managed agent signing keys, a successful name update also updates the key label shown by the agent runtime.

## Alias

Use \`profile.alias\` with another principal in \`input.alias\`.

\`\`\`json
{"address":"hm://SIGNER_UID","options":{"action":"profile.alias","signer":{"publicKey":"SIGNER_UID"},"input":{"alias":"ALIAS_UID"}},"dryRun":true}
\`\`\``,
  },
  drafts: {
    summary: 'Stage, inspect, list, revise, delete, and publish private document drafts.',
    markdown: `${preamble}

# Writing drafts

Drafts are private agent-local staging records until published. Use the signer account as the hm address and put all draft fields in \`options.input\`.

## Create

\`draft.create\` requires a name (directly, in metadata, or in markdown frontmatter). Input can include \`content\`, \`metadata\`, \`path\`, \`edit\` (an existing document URL), \`location\`, and \`visibility\`.

\`\`\`json
{"address":"hm://SIGNER_UID","options":{"action":"draft.create","input":{"name":"Release notes","content":"Draft body","path":"/release-notes"}}}
\`\`\`

## Inspect and manage

- Get: \`{action: "draft.get", input: {draftId: "ID"}}\`.
- List: \`{action: "draft.list", input: {limit: 50}}\` (maximum 100).
- Update: \`{action: "draft.update", input: {draftId: "ID", content: "Replacement body", name: "Optional name"}}\`. Omit content to retain the body.
- Delete: \`{action: "draft.delete", input: {draftId: "ID"}}\`.

## Publish

Use \`draft.publish\` with \`draftId\`. A draft with an \`edit\` target updates that document; otherwise it creates a document using the staged path and metadata. \`expectedVersion\` may be supplied for update conflict protection.

\`\`\`json
{"address":"hm://TARGET_UID","options":{"action":"draft.publish","signer":{"publicKey":"SIGNER_UID"},"input":{"draftId":"ID","expectedVersion":"VERSION"}},"dryRun":true}
\`\`\`

Although draft get/list operations are read-like, they live here because they are commands in the write resource workflow.`,
  },
} satisfies Record<string, WriteGuide>
