# Seed mobile on Exact: design

Status: v1.1, 2026-11-10 (v1 lead cc@clipper; tokens/avatars/empty states updated by pkg polish). Workers follow this;
propose changes in RESULT.md, don't diverge silently.

## The job

Someone carries their Seed spaces in their pocket. First they **read**: open a site, move between its documents, follow
a link, glance at the discussion. Second they **talk**: reply in a thread, chat with an agent. Third, now and then, they
**manage who they are**: create or import an identity, connect a vault, choose a server.

The RN app put all of that in one stack, with a custom dark theme copied from the web. The redesign makes it an iPhone
app: system tab bar, large titles, native lists and sheets, Dynamic Type, light **and** dark following the system.

## Principles

1. **Leave it unsaid.** Exact draws UIKit. Bars, lists, controls, type sizes and dark mode belong to the platform. Paint
   only content: document typography, comment bubbles, avatars.
2. **Reading first.** The document view is a calm column with excellent type (`max-width="40rem"`, body at
   `-exact-body`, headings on the platform's title scale, generous paragraph spacing). There's no chrome in the content;
   actions go in the nav bar.
3. **One tap to anywhere in the space.** The space's directory is always one tap away (the nav bar's sidebar button
   opens a sheet), and child documents are listed under each document.
4. **Honest state.** Every resource has loading (a quiet placeholder, never a blank pane), a failure line with Retry,
   and an empty state that names the next step (`EmptyState` from `exact:content`).
5. **Sentence case, no IDs.** Never show `z6Mk…` as the primary label: use the name, then the short form (`z6Mk…AvCG`)
   in secondary text only.

## Navigation map

Four tabs, each with its own stack (`routes nav` with `tab`). Sheets are routes with `navigationPresentation="modal"`.

```
Tab "Read"     (symbol: book)          /
  site-home  "/"                          the current server's home document (= doc with site uid, empty path)
  doc        "/d/:uid/*path"             any document; pushes doc, thread, author
  thread     "/c/:uid/:comment"          one comment thread + reply composer
  author     "/a/:uid"                   an account's profile (name, avatar, their home doc link)
  directory  "/dir/:uid" (modal)         the space's document tree (the old Sidebar)
  compose    "/compose/:uid/*path" (modal)  new comment on a doc

Tab "Activity" (symbol: notifications)          /activity
  activity   "/activity"                 notifications/mentions/replies for my identities; rows push doc or thread

Tab "Agents"   (symbol: sparkles)      /agents
  agents     "/agents"                   agent servers + agents; "+" opens new-agent sheet
  agent      "/agents/:id"               agent config + its sessions
  session    "/s/:id"                    chat transcript (chat-thread recipe) + composer, run cards, tools
  new-agent  "/agents/new" (modal)
  providers  "/providers" (modal)

Tab "Me"       (symbol: person) /me
  me         "/me"                       identities list (current one first), server, vault, about
  identity   "/me/id/:uid"              one identity: profile, export/backup, delete
  create     "/me/create" (modal)        create identity: name, icon → shows mnemonic → confirm
  import     "/me/import" (modal)        mnemonic / seed-key import
  vault      "/me/vault"                 vault status, sync, lock
  vault-connect "/me/vault/connect" (modal)  remote vault connect flow
  server     "/me/server"                choose/enter server (hyper.media default, dev.hyper.media, custom)
```

Deep links: `hm://uid/path` and `https://<server>/...` map to `doc` via `navigate=follow`.

## Screens

### Read: document (`doc`, also `site-home`)

- Nav bar: large title = doc name on site-home, inline (`aria-level=2`) on pushed docs. Trailing: directory
  (`symbol:list`), discussion count button (`symbol:messages` + count), share (`share()`).
- Body: `list appearance="none"` (virtualized) of blocks, padding 16-20, `max-width="40rem"` centered.
  - Paragraph: `text md markup="markdown"` (annotations converted to Markdown in the data module; hm links are `atom`s
    that push `doc`).
  - Heading: `-exact-title2` (depth 0) / `-exact-title3` (deeper), weight from platform.
  - Code: monospace on `-exact-secondary-background`, radius 10, horizontal scroll.
  - Image: full-width, radius 10, caption `-exact-footnote` secondary.
  - Embed: a card (`-exact-secondary-background`, radius 12) with the embedded doc's title and first blocks; tap pushes.
  - Query block: list of document rows (title, summary, date), like the child list below.
  - Math/video/file/button/unknown: a quiet row with symbol + label, tap opens externally if there's a URL.
  - Child list nesting: indent 16 per depth, with ordered/unordered markers for list children.
- After the content: "In this space": child documents (unreferenced children) as an inset-grouped list of rows (title,
  summary line, chevron).
- Then "Discussion": the first 3 threads (bubble rows) + "See all N" link + "Add a comment" button.
- Pull to refresh.

### Read: thread (`thread`)

- The root comment large, replies as a transcript (chat-thread look, but all left-aligned with avatar + name + relative
  time, since it's a group). Composer pinned at bottom (`textarea` + Send), disabled with a "Create an identity to
  reply" link when no identity.

### Read: directory (sheet)

- Search field in the header; an inset-grouped list of the space's documents as a tree (indent by depth), current doc
  checked. Tap = close + push.

### Activity

- Grouped by day (`dates-and-days`): rows with avatar, "Ana replied in _Doc title_", snippet, time. Unread dot. Empty:
  "Nothing yet. Replies and mentions for your identities show up here."

### Agents

- Agents list: inset-grouped, one section per server; row = agent name, model, last active. Empty state with "Add an
  agent server".
- Agent: grouped form of config (model, provider) + section of sessions (title, preview, time), "New conversation".
- Session: chat-thread recipe. User messages right/accent bubbles; assistant left, rendered `markup="markdown"`; tool
  calls as compact disclosure rows (symbol + tool name + status), run cards as a secondary card with status badge
  (`Badge`). Composer = chat-thread composer. Streaming: poll task while a run is active.

### Me

- Identity header row (avatar, name, short id) for the current identity; list of other identities (tap = switch, swipe =
  remove after alert). Sections: Identities, Server (current host → `server`), Vault, Agents servers, About (version,
  Exact commit).
- Create identity: grouped form (name, optional icon) → mnemonic shown as a 12-word numbered grid with Copy → Confirm.
- Import: textarea for 12/24 words with validation, or paste seed-key JSON.

## Components (shared, `ui.contract`, owned by lead)

| Component                                 | Use                                             |
| ----------------------------------------- | ----------------------------------------------- |
| `Avatar(name, url, size)`                 | Circle; initials on `-exact-fill` when no image |
| `DocRow(title, summary, date)`            | Link row for document lists                     |
| `CommentBubble(author, avatar, time, md)` | Thread and discussion rows                      |
| `StatusLine(failed, retry)`               | Inline failure with Retry                       |
| `EmptyState`                              | from `exact:content`                            |
| `Badge`                                   | from `exact:content`                            |

## Tokens (`app.tamber`)

Only the brand. Everything else is platform roles (`-exact-label`, `-exact-secondary-label`, `-exact-fill`,
`-exact-secondary-background`, `-exact-separator`). No colour literals in screens: `no-tells` and
`lower-colour-one-scheme` flag them.

| Token                   | Light                           | Dark      | Use                                                                                                                                                                                                                                                                   |
| ----------------------- | ------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AccentColor` / `brand` | `#007a70`                       | `#26a596` | the app's tint (root `accent-color="brand"` for the web): tab selection, links, symbols, plain and filled buttons. Light 5.2:1 under white; dark 3.0:1 under white (the 3:1 Exact asks of a filled button's label), 4.6:1 on the dark grouped card and 6.9:1 on black |
| `brand.fill`            | `#007a70`                       | `#147a71` | a surface under body-size white text (my chat bubbles, status badges): ≥ 4.5:1 under white in both                                                                                                                                                                    |
| `danger.fill`           | `#b42318`                       | `#c4281c` | a failed badge under white text                                                                                                                                                                                                                                       |
| `brand.subtle`          | `#e3f4f2`                       | `#0f2e2b` | selected rows, embed card edge                                                                                                                                                                                                                                        |
| `ink.on-brand`          | `#ffffff` fixed                 |           | text on brand fills                                                                                                                                                                                                                                                   |
| `type.reading`          | `-exact-body/1.4`               |           | document paragraphs (Dynamic Type, roomier leading)                                                                                                                                                                                                                   |
| `type.code`             | `-exact-footnote/1.4` monospace |           | code blocks                                                                                                                                                                                                                                                           |

Type: platform text styles only (`-exact-large-title`, `-exact-title2`, `-exact-title3`, `-exact-headline`,
`-exact-body`, `-exact-callout`, `-exact-subheadline`, `-exact-footnote`, `-exact-caption1`) and the two type tokens.
Spacing: 4 / 8 / 12 / 16 / 20 / 24. Radii: 10 (cards, images, code), 18 (bubbles), full (avatars). Avatars: 28 in rows
and inline (author stack, comments, agents, other identities), 56 in headers (current identity, profile). Empty states
inside a grouped list are a row (headline + secondary sentence) followed by the action rows; a whole-screen empty state
(nothing else on screen) is `EmptyState`.

## Screenshots

Each package saves finished screens (light + dark, web + iOS) in `~/.local/state/seed-mobile-exact/screenshots/<pkg>/`.
