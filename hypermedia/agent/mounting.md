---
name: Agents are documents
summary: An agent lives in a space as a document that names the server it runs on, and that document decides the agent's name, its address, who finds it, and what happens when it is deleted. There is no agent without one.
---
An [agent](../agent.md) is found the way any other content is found: as a [document](../protocol/documents.md) in a [space](../protocol/spaces.md). The document is called the agent's **mount document**. It says which [app environment](../software/app-environment.md) runs the agent. Its name is the agent's name. Its body is the agent's instructions.

For example, a space can hold a document named "Helper" at `/helper`. Open it and you see the agent's instructions. Open its sessions view and you can chat with the agent.

This page explains what makes a document an agent, how an agent gets its document, and what follows from that. Who may use the agent is a separate matter, covered in [sharing an agent](./sharing.md).

# The mount document

A document is an agent when two things are true:

- its [metadata](../metadata.md) has `agentServerUrl`, the HTTP(S) address of the app environment that runs the agent;
- that server has an agent registered under the document's exact versionless `hm://` id.

New agents also get `type: hm://hyper.media/agent`. A document with any other type is never an agent.

The second point matters most. A document that only names a server is not an agent, and naming a server gives nobody access. When a document names a server that has no agent for it, the app shows the document and none of the agent's tabs. On Home, a notice tells anyone who can edit the document that the server has no agent for it. Each of the agent's other addresses shows the notice in place of the agent.

Three things follow from the document:

- **The id.** The document's versionless `hm://` id is the agent's id.
- **The name.** The document's `name` attribute is the agent's name.
- **The instructions.** The document's body is what the agent is told. The [blocks](../protocol/blocks.md) other than [card embeds](../block/embed-view.md) are the instructions. The card embeds list the tools, pages, [triggers](../trigger.md) and apps made under the agent.

The server reads the latest published version at the start of every turn. So any writer of the document can change what the agent is told. The server reads through its own Seed server, which is not always the gateway. So when the desktop app publishes a change to the agent's document, or to a tool, page or trigger directly under it, it pushes the change to that server too. [What an agent is told](./prompt.md) has the full list.

A document can name a local server or a hosted one. A server on localhost or a private network can be reached only from devices that can reach it. Mounting does not make a local server public, and a visitor must be able to reach the server to use the agent.

# Creating an agent

Pick **Agent** from the plus button beside Home in the file browser. This creates the agent as a child of the [home document](../protocol/spaces.md). The document toolbar's **New** menu does not offer Agent. The server refuses to create an agent that has no document, and agents are always children of the home document.

The dialog asks for a name, a model, and what the agent may write. It shows the server the agent will run on (**Runs on**) with a **Change** link. The server is chosen in this order:

1. the server the space on screen already uses;
2. the configured default server;
3. the app's own local server, only when nothing else is available.

The [reasoning level](./reasoning-levels.md) and [thoroughness](./delegation-budgets.md) start at their defaults. You change them later in the agent's Settings.

In a [private space](../protocol/privacy.md), use the space owner's key and select **The whole space**. This grants the agent's account permission to read and write every document in the space. The grant cannot be revoked. Neither **Its own document** nor **Nothing here** grants private membership. The app leaves the choice to the owner.

The app publishes the document under home, at a path made from the name. A number is added to the path when a document already exists there. The body is an embed of the [Agent Guide](./guide.md).

For a private space, the server creates the agent's [signing identity](./identity.md) first. The app includes the signed private [profile](../profile.md) and the owner's [capability](../capability.md) for that identity with the document. The hosted server signs in as the agent to verify its document and read its instructions on each turn. Access follows the agent's own account, even when its owner has other agents.

The server registers the agent under the document id with the default [grants](./grants.md). In a public space the app publishes the selected write scope after registration.

If the document is published and the server action fails, **Retry** uses the same document, signing identity and request again. The server also creates an enabled `activity` trigger for mentions, replies and [comments](../protocol/comments.md), so mentioning the agent's [account](../protocol/identity.md), replying to it, or commenting on its documents starts a [session](./session.md). See [triggers](./triggers.md).

# The name follows the document

The server copies the document's `name` onto the agent when the agent is created. Editing the agent's definition cannot change the name. To rename the agent, rename the document: edit the title and publish. The server checks every mounted agent's document when it starts and once a minute after that, and applies a changed name.

# Agents from before agents were documents

Agents used to exist without a document. Such an agent lives on its server under an id of the server's own. There is no way to make one any more, and nothing in the app lists or opens one.

Such an agent is dormant. Its owner can read it and its sessions through the [signed API](../build/signed-api-agents.md). The server refuses to start a session with it or to take a message for one (409). Its data stays on the server, untouched. Triggers of a dormant agent are not stopped.

The apps do not move these agents into documents. An owner who wants one back sends `MountAgent` with a document they published for it. The server then changes every reference in one transaction. It keeps the memory directory, the sessions and the triggers, and it keeps answering to the old id as a second name. Instructions kept as blocks become the body of the document. Instructions kept as plain text stay in the agent's definition, which the server still reads when the document has none. The server answers 409 while the agent has running work or a memory upload in progress.

An agent cannot be taken out of its document, and cannot be moved to another server.

So the Attributes panel shows `agentServerUrl` and `type` on an agent's document without letting anyone change them, in its fields and in its JSON view. Each has a line that says why.

The attributes can still be written by other means, such as the [CLI](../build/cli.md), since a document is signed data. Writing another address does not move the agent. The server that has the agent keeps it, the server now named has none, and the document is not an agent until the address is put back.

# Deleting

A mounted agent has no delete action of its own. To delete the agent, delete its document from the document's own menu. That deletes the agent on its server, with its sessions, its memory and its triggers. The dialog says so.

# What the agent can write

Two capabilities connect the agent and the space that holds its document.

**The space can write the agent's space.** Creating an agent gives the account that owns the mount location `WRITER` access to the whole space of the agent's primary [signing identity](./identity.md). The agent's key signs that capability.

**The agent can write some part of the space.** This is the agent's **write scope**. You choose it in the create dialog, and the People tab shows it under **What this agent can write**:

| Scope | Capability | Effect |
| --- | --- | --- |
| **Its own document** (public space default) | `WRITER` at the document's path | The agent can edit its document and publish its tools, pages and notes under it. |
| **The whole space** | `WRITER` at the root | The agent can publish and edit anywhere in the space, like any writer. |
| **Nothing here** | none | The agent can publish only into its own account. |

Only the owner of the space can grant the scope. The owner can widen it later. A capability cannot be taken back, so to narrow the scope you must give the agent a new account. The server tells each mounted agent its scope at the start of every turn, so the agent puts its work where its user can see it.

The agent's server reads the scope from its own Hypermedia node, and the owner usually publishes the grant through a different one (their desktop app, or another site). When the server finds no grant for the agent, it asks its node to fetch the space from the network, which brings the space's capabilities with it. A write then waits a few seconds for the grant to arrive before it is refused. A grant made moments ago, or on another server, therefore needs no extra step from the owner.

Document permissions and agent access stay separate. Publishing a mount document gives nobody access to the agent's sessions or tools. A `WRITER` of the document is not a collaborator on the agent until the owner adds them. See [sharing an agent](./sharing.md).

# How a client finds a space's agents

A space has no agent settings and no list of agents. Its agents are its mount documents.

1. The client asks for the space's documents that have the agent type (`QueryDocuments` with a `type` comparison). It does this after the page is shown, so no page waits for it. The result is cached like any document listing.
2. For each mount document, the client asks the named server for that agent by id (`GetAgent`). The server answers for the owner, an accepted collaborator, or any signed account when the agent is public.

A server by itself does not lead a reader to agents. `ListAgents` returns only agents the caller owns or accepted an invitation to. So a visitor who asks a space's server for a list gets an empty one.

An agent the reader cannot see is left out of lists. Its document still opens, on Home, with no agent tabs. A reader who cannot edit the document sees only the document. Someone who can edit it is told why there is no agent: the notice names the server and gives the fix, which is to ask the owner to share it from the People tab, or to sign in as the owner. It also notes that an agent that was deleted, or whose document had its server address changed by hand, looks the same from outside. An account the owner has invited sees the invitation on Home, with its role and an **Accept invite** button.

Mounted agents are listed in the path order of their documents. The first one is the default of the assistant panel. So someone who arrives at a space can open the panel and start chatting without any setup. A space offers no agents when it has no mount documents, or when the reader can see none of its mounted agents. An agent's name, icon and status are read from the agent itself.

# Which servers a client talks to

**The [web app](../software/web.md)** talks only to the servers named by the mount documents of the [site](../protocol/sites.md) on screen, and only about those agents.

- Its assistant panel lists the site's mounted agents and nothing else.
- The site header shows the button that opens the panel only to a signed-in reader who can see at least one of the site's mounted agents.
- A reader who is not signed in gets no button, because every request to an app environment is signed.
- The deployment's default server (`SEED_AGENT_SERVER_URL`) is where a new agent is created. It is also the server an [app](../app.md) runs on when the app names none.

**The [desktop app](../software/desktop.md)** adds the account's own agents. It talks to the app's local server, to the servers it remembers the user putting an agent or app on, and to the servers the mount documents of the space on screen name. Nobody edits that list. A server joins it when the user creates an agent or app on it, and leaves it through the assistant panel's **Stop checking this server**. The app remembers each server under one URL. A server can answer at several, and it names the one clients should use as `publicUrl` in its [health](../operate/endpoints-and-health.md). The app switches a remembered URL to that one when the server answering there reports the same `serverId`. A space never names a local server as its own default, since only the computer running it can reach it. <!-- id:tQSjmGEz -->

The app environment needs no settings per client for any of this. It answers signed requests from any origin. It knows a caller by the signed account, never by where the page came from. [Environments](../operate/environments.md) describes the servers themselves.

# Addresses

A mounted agent's screens are views of its document. Each has an address: a `:` term after the document's path. The base URL opens **Home**, the document itself.

| Address | Opens |
| --- | --- |
| `<document>` | Home: the agent's document, which is its instructions |
| `<document>/:sessions` | the list of sessions |
| `<document>/:session/SESSION_ID` | one session |
| `<document>/:run/RUN_ID` | one [run](./runs.md) |
| `<document>/:triggers` | the triggers |
| `<document>/:triggers/TRIGGER_ID` | one trigger |
| `<document>/:memory` | the memory browser |
| `<document>/:access` | People |
| `<document>/:settings` | Settings |
| `<document>/:settings/prompt`, `/permissions`, `/identities`, `/mcp` | the pages under Settings |

`/:tools` opens the permissions page. On the root of a space, `/:settings` opens the space's settings, not an agent's. Links that share a session or a message open Seed's web UI, never the app environment.

Any session or [run](./runs.md) also has a web address under `/hm/agents/`, and so does an agent without a document that someone shared with you:

- `/hm/agents/agent/<id>?server=&tab=&trigger=&file=`
- `/hm/agents/session/<id>?server=&agent=`
- `/hm/agents/run/<id>?server=&agent=`

A copied web link opens in the desktop app.

# See also

- [Seed Agents](../agent.md)
- [Sharing an agent](./sharing.md)
- [Agent identity](./identity.md)
- [What an agent is told](./prompt.md)
- [Agents in the Seed app](./in-the-app.md)
- [Permissions](../protocol/permissions.md)
- [Environments](../operate/environments.md)
- [Signed API](../build/signed-api.md)
