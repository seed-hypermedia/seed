# Per-space pins design

Date: 2026-12-17
Status: approved for implementation

## Problem

Bookmarks currently use bookmark language/icons, are global, and are only visible in a desktop right-hand panel. The product should instead present them as pins: pin controls keep the existing creation entry points, each space sidebar shows the pins relevant to that space, and the global bookmarks header button/right panel disappears.

Pins were previously implemented and then removed because they duplicated bookmarks under another name. This design intentionally evolves the existing bookmark pipeline rather than reviving that old document-only implementation unchanged.

## Goals

- Replace user-facing Bookmark/Bookmarks icons, labels, tooltips, and ARIA copy with Pin/Pinned/Unpin in the desktop app.
- Persist pins locally on desktop in a new authoritative `Pins-v002` store.
- Copy valid existing `Bookmarks-v001` records into `Pins-v002` once, preserving the old store as a backup.
- Show a collapsible Pinned section at the top of the selected space's file explorer.
- Include every supported pin type in that section: documents, document views, profiles, comments, metadata rows, and agent views.
- Preserve the exact navigation context captured by each pin, including view terms, agent-view state, attributes, memory-file parameters, and document version/latest semantics.
- Restore manual per-space ordering through drag-and-drop and Alt+Arrow keyboard movement.
- Remove the global bookmarks panel and space-header button while keeping the shared accessory panel for Activity and Agents.

## Non-goals

- No web-app pin storage or pin UI. Shared components render pin UI only when desktop provides pin data/actions.
- No legacy `Pins-v001` migration. That old data is ignored and left untouched.
- No document update tracking, `seenVersion`, updated indicators, or “Mark as up to date”.
- No unavailable/deleted pin state. Rows render normally; if opening the target fails, the normal navigation error surface handles it.
- No directory-page pinned section and no document-list-row pin buttons in this iteration.
- No block-level pins. Cross-space navigation cards pin the target document in its owning space instead.
- No inspector pins. Inspector bookmark URLs are already not reconstructable by the existing bookmark parser; the pin control is hidden on inspector routes and those legacy records are not migrated.
- No marketing/email copy audit. This scope covers desktop app controls and labels.

## Current ownership and reuse

Current bookmark behavior is owned by:

- `frontend/apps/desktop/src/app-bookmarks.ts`: desktop Electron-store persistence and tRPC mutations backed by `Bookmarks-v001`.
- `frontend/apps/desktop/src/models/bookmarks.ts`: renderer query hooks plus parsing of stored URLs into document/profile/comment/view/agent items.
- `frontend/apps/desktop/src/components/bookmarking.tsx`: the omnibar/contact-row bookmark toggle.
- `frontend/packages/ui/src/comments.tsx`: the comment bookmark toggle, using `DocumentActionsContext`.
- `frontend/apps/desktop/src/components/document-actions-provider.tsx`: desktop implementations of bookmark context actions.
- `frontend/apps/desktop/src/components/bookmarks-panel.tsx`: global right-panel rows, title/icon resolution, navigation reconstruction, and removal behavior.
- `frontend/apps/desktop/src/components/titlebar-common.tsx` and `frontend/apps/desktop/src/pages/main.tsx`: the header button and accessory-panel registration.
- `frontend/packages/ui/src/site-file-browser.tsx`: the shared space file explorer where the Pinned section and row pin buttons must appear.

The implementation extends these owners rather than adding a parallel bookmark/pin pipeline. The global panel is deleted, but its row navigation and title/icon logic are extracted for reuse by the sidebar. The old removed `site-pinned-documents.tsx` interaction pattern is used as a reference for drag/keyboard ordering and accessibility, not restored unchanged because it was document-only and included update/deleted tracking.

## Data model

`Pins-v002` is the single source of truth. `Bookmarks-v001` remains only as a migration source/backup.

Each pin record has this shape:

```ts
type PinRecord = {
  key: string          // stable versionless identity for toggle/dedupe
  url: string          // exact navigation URL captured at pin time
  spaceUid: string     // space under which the pin appears
  createdAt: string    // ISO timestamp
  order: number        // manual ordering within spaceUid
  title?: string       // fallback/display title when available
  comment?: {
    id: string
    title: string
    targetUrl: string
    authorAccountId: string
  }
}
```

Raw URL strings remain the stored source of truth because they preserve the full route-level target in one serialization. `UnpackedHypermediaId` is still used in memory after parsing, but it is not sufficient as the complete storage representation: it does not by itself represent view terms, site-profile context, metadata attribute targets, agent view/session/run/trigger/memory state, or comment target metadata.

`key` and `url` intentionally differ. `url` preserves navigation context. `key` is the canonical versionless identity: it removes only the `v` and `l` version/latest parameters while retaining the resource path, view term, profile target, attribute key, agent-view state, memory-file parameter, and other non-version URL details. Pin uniqueness is the pair `(spaceUid, key)`. This prevents a document update from making the same item look unpinned or creating duplicates while still allowing `/doc` and `/doc/:comments` to be separate pins.

## Space ownership rules

New pins use these rules:

- Documents, document views, metadata rows, agent views, and comments belong to the target document's owning account/space.
- Comments use the owning account of their target document, not the comment author.
- Profiles use the currently selected/sidebar space when pinned inside one. If no meaningful space context exists, they fall back to the profile account's own space.
- Site-profile URLs carry their context explicitly: `hm://space-a/:profile/account-b` is a pin in `space-a` that opens account `account-b` in that space context.

The visible sidebar space is determined consistently with the desktop sidebar: route space first, then the last sidebar space stored in `localStorage`, then the selected account/default sidebar fallback.

Cross-space document links therefore pin into the target document's owning space, not the space whose navigation displayed the link. When this differs from the currently selected sidebar space, pinning shows a clarification toast:

> Pinned in “Space B” because this document belongs there.

If the space name cannot be resolved, the fallback is:

> Pinned in the document’s owning space.

No toast appears for ordinary same-space pins or for unpins.

## Version and navigation semantics

When a document-like target's current version is known, its stored URL includes both the version and latest-following marker:

```text
?v=<version>&l
```

This means “remember this version as context, but open latest.” If no exact version is available, the pin stores the plain latest URL without `v`/`l`. Comments do not store versions and always open latest.

Opening a pin reconstructs the same kind of route represented by its URL:

- ordinary documents open their document route
- document views open the corresponding view route
- metadata attribute pins open the exact attribute target
- agent pins reopen the mounted agent view/session/run/trigger/memory state represented in the URL
- comments open the target document's comments route focused on the comment
- site-profile pins reopen the profile in the stored space context rather than losing that context and opening only a global profile

Version/latest parameters are part of the parsed resource id used for navigation. They are stripped only from identity/dedupe keys.

## Migration

Migration runs once when the desktop pin store initializes:

1. If a valid `Pins-v002` store already exists, use it and never migrate again.
2. Otherwise read `Bookmarks-v001`, convert valid records into pins, write `Pins-v002`, and verify the write.
3. Leave `Bookmarks-v001` untouched as a backup/migration source.
4. Ignore and do not delete legacy `Pins-v001`.

Migration inference:

- comments use `targetUrl`'s owning account as `spaceUid`
- document, document-view, metadata, site-settings, and agent-view URLs use the target document/account owner
- site-profile URLs use the embedded context space
- global profile URLs cannot recover creation context, so they fall back to the profile account
- malformed or unmappable records remain in `Bookmarks-v001` but are not copied
- inspector URLs are treated as unmappable and are not copied

Migration preserves relative order within each space. If the old global order is A1, B1, A2, the migrated order is A1, A2 in A and B1 in B. Orders are normalized as consecutive numbers per space. New pins append after the current maximum order in their space.

If migration finds duplicate versionless keys in the same space, the later bookmark wins and earlier duplicates are not copied. Migration failures are logged; because the source store is never deleted, migration can be retried without losing the original bookmarks.

## Sidebar behavior

The shared `SiteFileBrowser` renders a Pinned section only when desktop pin data/actions are available through the document-actions dependency-injection boundary. Web does not provide them, so web behavior is unchanged.

The section:

- appears before Library and Home
- is hidden while the file-explorer filter/search is active
- is hidden entirely when the current space has no pins
- is collapsible, starts expanded, and shows a count
- filters records by `spaceUid` equal to the sidebar's current `siteId.uid`
- sorts records by their per-space `order`
- shows documents, document views, profiles, comments, metadata rows, and agent views as separate rows when their pin identities differ
- uses type/view-appropriate icons and the existing bookmark panel navigation semantics
- resolves live metadata when available and otherwise falls back to stored titles, URL path slugs, or “Untitled”
- never renders outdated, deleted, unavailable, or error-state rows
- reveals Unpin on hover/focus
- supports drag reordering with a grip handle
- supports Alt+Up/Alt+Down keyboard reordering on the grip handle
- provides screen-reader instructions and polite announcements for reordering

The collapsed state is local component state and is not persisted, matching the old implementation.

## Pin controls

All existing bookmark affordances become pin affordances:

- Lucide `Pin`/`PinOff` icons replace `Bookmark` icons.
- Filled pin state means pinned.
- Tooltips, visible text, and ARIA labels use Pin/Unpin/Pinned rather than Bookmark/Bookmarks.
- Omnibar pin controls keep their existing location.
- Contact/profile row pin controls keep their existing location.
- Comment-header pin controls keep their existing location.
- Sidebar document rows regain a hover/focus pin toggle in navigation-tree rows and search results.
- Inspector routes do not show a pin control.

Pin state uses `(spaceUid, key)`, not exact versioned URL equality. Within one space, the same versionless target/view cannot be duplicated. Profiles may independently exist in multiple spaces because their `spaceUid` is contextual; document-like targets have deterministic ownership.

## Header and accessory-panel removal

The global bookmark browsing UI is removed:

- Delete the space-header bookmarks button.
- Delete `BookmarksPanel`, its provider, and its registration in the desktop accessory-panel slot.
- Keep the accessory/right panel for Activity and Agents.
- Keep the existing internal `desktop-accessory` layout key and `bookmarks` panel-size key so users do not lose their saved Activity/Agents panel width, even though the bookmarks feature no longer uses it.
- Clean up the obsolete `bookmarks` route labels/breadcrumbs/tests where they are dead legacy surface. Do not remove unrelated uses of the word bookmarks outside this feature without checking them.

## Implementation architecture

### Desktop storage

`frontend/apps/desktop/src/app-bookmarks.ts` is replaced or renamed into a desktop pin-store module, with a strict zod schema and a tRPC router exposing:

- `get`
- `pin`, accepting `{key, url, spaceUid, title?, comment?}` and upserting that `(spaceUid, key)` while preserving order for an existing pin
- `unpin`, accepting `{spaceUid, key}`
- `reorder`, accepting `{spaceUid, fromIndex, toIndex}`

Internally the feature uses pin terminology. The store validates whole-state shape on load and writes the complete migrated/mutated state through the Electron store API.

### Renderer model

`frontend/apps/desktop/src/models/bookmarks.ts` becomes the pin model/query layer. It owns React Query access, mutations, invalidation, versionless key comparisons, and conversion between routes/resources and stored pin URLs.

Pure URL parsing/navigation helpers that do not depend on desktop tRPC are moved or extracted into an appropriate shared module so both the desktop provider and shared sidebar row rendering use one implementation. The existing parser behavior for documents, profiles, comments, view terms, metadata attributes, and agent views is preserved and extended for stored `spaceUid` context.

### Dependency injection and shared UI

`DocumentActionsContext` remains the platform boundary. Desktop provides pin data/actions; web does not. Bookmark-specific context names are renamed to pin terminology where practical.

The shared pinned section lives in UI code and consumes only injected data/actions plus shared resource/navigation hooks. It must not import desktop tRPC or Electron store modules. `SiteFileBrowser` renders it conditionally. This is necessary because on desktop document pages the file browser is portal-rendered into the application sidebar, not only rendered by the fallback sidebar path.

### Pin creation

Pin URL construction extends the existing `bookmarkUrlFromRoute` behavior rather than inventing a separate serialization. It must preserve supported view/agent/attribute context and add `?v=<version>&l` when an exact target version is known. Inspector routes return no pin URL.

Sidebar row pinning uses the row document's known published version when available. Omnibar pinning uses the current route/resource version when available. Comment pinning keeps the existing comment metadata flow.

## Error handling and edge cases

- Malformed stored records are excluded during migration; valid records still migrate.
- Strictly invalid `Pins-v002` state is logged and treated as unavailable rather than crashing the app. The legacy backup is never modified by migration.
- Failed pin mutations surface through normal mutation error handling and do not optimistic-write local storage.
- Rows whose targets no longer resolve still render with fallback titles; opening them follows normal navigation error behavior.
- Duplicate reorder operations or out-of-range indexes are rejected by the desktop router without corrupting storage.
- Multiple windows share the same Electron store through the existing app-store/tRPC ownership pattern; no additional sync service is introduced.

## Testing and verification

Add or update tests covering:

- migration of documents, views, comments, site/global profiles, metadata rows, agent URLs, malformed records, inspector exclusion, dedupe, per-space ordering, backup preservation, and no `Pins-v001` migration
- canonical pin identity: `v`/`l` removed while view terms, attributes, agent state, memory-file parameters, and distinct resources remain distinct
- URL creation: known versions serialize as `?v=<version>&l`, unknown versions omit version parameters, and comments have no version
- site-profile parsing/navigation preserving the containing-space context
- desktop router pin/unpin/reorder behavior and invalid reorder rejection
- sidebar filtering by space, ordering, row navigation, unpin, drag reorder, Alt+Arrow reorder, empty/search behavior, and no web rendering without provider actions
- omnibar/contact/comment/sidebar pin controls, pin labels/icons, cross-space toast, and inspector controls hidden
- removal of the header button/right panel while Activity and Agents still use the accessory panel

Before completion run:

```sh
direnv exec . node scripts/check-changed.mjs
```

Also verify the changed desktop interactions visually in a browser/app preview as required by the frontend rules, or explicitly report if the environment cannot run the desktop app.
