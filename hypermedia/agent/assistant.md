---
name: The assistant panel and window context
summary: The assistant panel is a client of the app environment like every other screen, and it tells the agent you talk to what is on your screen.
---
The assistant panel is the column of the [Seed app](../software/desktop.md) where you chat with an [agent](../agent.md) beside what you are reading. This page explains the **window context**: what is on your screen, which the panel sends with each message. The panel's layout is described in [Agents in the Seed app](./in-the-app.md).

No separate chat system stands behind the panel. It is a client of the [app environment](../software/app-environment.md) like every other screen, and it builds no system prompt of its own. It lists the agents of the space on screen and the agents you own or were given access to.

# There is no built-in Assistant

The desktop app used to create an agent called **Assistant** on its own local server, without a document. It no longer does. An agent is created from the plus button beside Home in a space's file browser, as a [document](./mounting.md), on the local server or a hosted one. An Assistant that already exists is dormant and listed nowhere, like every other [agent from before agents were documents](./mounting.md#agents-from-before-agents-were-documents). Its chats stay on the server.

# Window context

Every time you send a message from the panel, the panel adds what is on your screen at that moment: the current URL, the title, the view, the open side panel, the open [comment](../protocol/comments.md), the focused [block](../protocol/blocks.md) and text range, and whether you are in a draft. So when you write "this document", the model knows which [document](../protocol/documents.md) you mean. <!-- id:uVUDoO7J -->

- It travels as a `context` part of the message, separate from the text you typed.
- It is sent with every message you send from the panel. The full [session](./session.md) page does not send it.
- It never appears in the transcript. The model receives it inside a `<window_context>` tag added to that message; see [what an agent is told](./prompt.md).
- The user bubble shows a **Context** chip that opens the exact lines the model was given.

The panel's message box has the same `/` tool commands as the full session page, for people who may edit the agent. See [running a tool yourself](./wrench-palette.md).

# See also

- [Agents in the Seed app](./in-the-app.md)
- [What an agent is told](./prompt.md)
- [Grants](./grants.md)
- [Agents are documents](./mounting.md)
