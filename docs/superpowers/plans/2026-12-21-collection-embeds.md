# Collection embeds and button editing implementation plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan task by task. Steps use checkbox
> (`- [ ]`) syntax for tracking. Only commit when the developer requests it.

**Goal:** Give authors one way to insert a live collection and one way to edit document embeds, collections and buttons.

**Architecture:** Store each new collection inserted into a document as an Embed with
`attributes.view === 'Collection'`. Adapt both this format and existing Query blocks to the same query renderer and
settings form. Keep buttons as Button blocks and share the popover, target picker, actions and live edits.

**Tech Stack:** React, TypeScript, BlockNote, ProseMirror, Radix, TanStack Query, Zod, Go, Vitest and Playwright.

---

## What the author sees

The reference images show the insertion menu, Collection settings and Button settings. Implement the following in the
document body on desktop and web. Keep the existing autocomplete inputs and keyboard behavior from commit `702ce320e`.

| Order in **New** | Icon     | Command    | Description                                |
| ---------------- | -------- | ---------- | ------------------------------------------ |
| 1                | Document | Document   | Create a new document here                 |
| 2                | Grid     | Collection | Documents inside, or a live view of others |
| 3                | Embed    | Embed      | Insert a Hypermedia Embed                  |

Use the same neutral 18px icons and menu-provided background as **Text blocks**.

Both **+** and **/** open this list. Omit Document when the host cannot create child drafts. It still creates a child
draft in place. Remove the Card and Query commands. Keep Card in **Show as** and the paste menu. Leave the separate
**New document** action inside collection results alone.

- **Collection** opens Insert Embed with Collection selected, the current space selected and From focused. Offer the
  containing document as an explicit source for its own children. Choosing a different source shows a live view of that
  document’s children. Neither choice creates a new standalone page.
- **Embed** opens the same form on Card. Selecting Collection there produces exactly the same saved block as the
  Collection command.
- **Edit embed** opens at the three dots on the actual block. The title, selected source, view and settings reflect the
  saved values. Each valid change appears in the document immediately. Done, Escape, close and outside click keep the
  changes. One Undo restores the previous block. Search text stays local until a result is selected or a resolved Seed
  URL is confirmed with Done. Dismissing an unfinished insertion removes the temporary block and restores the cursor.
- **Remove** removes only the block, preserving its nested editor content and all source documents. Use the existing
  permission checks for document actions. Preserve normal reader navigation and temporary collection controls.

## Decisions that protect existing documents

| Current behavior                                                                                                                                                       | Implementation decision                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `frontend/packages/editor/src/embed-settings.tsx` writes a Query with List layout. The slash Query command separately defaults to Cards and updated time.              | Route both new Collection entry points through one factory. Start with **Cards**, **Last created** (newest first), direct children, three columns, banner off, no filters or limit. Keep all existing settings on edit.                                           |
| `frontend/packages/client/src/document-placement.ts` and `backend/api/documents/v3alpha/docmodel/docmodel.go` recognize a single root self-query as a Collection page. | Keep an inline collection inside the editor, even as the only block. Preserve the existing standalone page creation and layout path in this pass. Separate the question “does this list my children?” from “is this a Collection page?”                           |
| `frontend/packages/editor/src/query-block.tsx` writes each field change immediately. `frontend/packages/ui/src/query-block-content.tsx` also has controls for readers. | Apply valid changes immediately and group them for Undo. Leave reader searches and temporary filters out of the saved settings. Keep the existing table interactions and permission checks.                                                                       |
| A Query can have an implicit source, a relative path or several includes. The picker shows one source.                                                                 | Keep an existing Query as a Query on ordinary settings edits. Preserve the original includes unless the author explicitly changes the source. Never migrate documents on load. An explicit switch to a different format replaces just that block and is undoable. |
| `frontend/packages/editor/src/hm-link-preview.tsx` owns the older Button form and inline conversions.                                                                  | Use the shared popover for button blocks. Preserve the existing paragraph split for inline conversions and keep regular link and mention toolbars.                                                                                                                |

## Task 1 — Read and write Collection embeds

**Files** — `hypermedia/block/embed-view.schema.json`, `hypermedia/block/embed.schema.json` and their sibling `.md`
pages. Under `frontend/packages/client/src/` change `hm-types.ts`, `editor-types.ts`, `editorblock-to-hmblock.ts`,
`hmblock-to-editorblock.ts` and `index.ts`. Add `collection-embed.ts` and `collection-embed.test.ts` there. Update
`frontend/packages/shared/src/utils/document-changes.ts` and `document-changes.test.ts`.

- [ ] Start with a round-trip test using the real client converters. Assert that editing only the sort, table config,
      filters or limit creates one publishable change. Loading and saving an untouched Card or legacy Query must produce
      zero changes.

```ts
const original = HMBlockEmbedSchema.parse({
  id: 'assets01',
  type: 'Embed',
  link: 'hm://studio/assets',
  attributes: {
    view: 'Collection',
    collection: {
      mode: 'Children',
      style: 'Card',
      columnCount: 3,
      banner: false,
      sort: [{term: 'created', reverse: true}],
      limit: 10,
      filters: [{type: 'Author', uid: 'alice'}],
      table: {columns: [{id: 'title', visible: true}]},
    },
  },
})
const restored = editorBlockToHMBlock(hmBlockToEditorBlock(original))
expect(restored).toMatchObject(original)
expect(restored).not.toHaveProperty('attributes.collection.includes')
```

- [ ] Run `direnv exec . pnpm --filter @seed-hypermedia/client exec vitest run src/collection-embed.test.ts`. The
      existing view schema rejects Collection. Add the fifth view to the schema sources and Zod. Use `HMEmbedView` in
      `EditorEmbedBlock` so the editor, converter and parser agree. Keep the link as the single source address. Scope
      the presentation settings under `attributes.collection` so collection columns and nested grid columns can differ.
      The editor can hold those settings as one JSON prop. Only emit that prop for the Collection view.
- [ ] Define the settings schema after `HMQuerySchema`, using `z.lazy` at the earlier Embed reference if needed. Reuse
      existing sort, filter, table, style and limit validation. Derive a query from the whole document address, never
      from a block fragment. Preserve the original link for switching back to a different view. The results are always
      live.

```ts
const HMCollectionSettingsSchema = HMQuerySchema.omit({includes: true}).extend({
  mode: z.enum(['Children', 'AllDescendants']),
  style: HMQueryStyleSchema,
  columnCount: z.number().int().min(1).max(3),
  banner: z.boolean(),
  table: HMQueryTableConfigSchema.optional(),
})
type CollectionSettings = z.infer<typeof HMCollectionSettingsSchema>

function collectionQuery(id: UnpackedHypermediaId, settings: CollectionSettings): HMQuery {
  const {mode, sort, filters, limit} = settings
  return {includes: [{space: id.uid, path: (id.path ?? []).join('/'), mode}], sort, filters, limit}
}
```

- [ ] Expose one read adapter for both formats. For a Collection embed, unpack the link, validate the settings and
      project a temporary `HMBlockQuery` using `collectionQuery` with the same block ID, style, table, banner and column
      count. Pass legacy Query blocks through unchanged. An invalid target or unreadable settings should show a
      repairable error, never run a query of the containing document by accident. Use deep equality on the new
      collection field in `isBlockAttributesEqual`. Clear stale collection settings on a committed switch away from
      Collection.
- [ ] Regenerate schema artifacts locally and rerun the failing tests. These commands update local schema files only.

```sh
direnv exec . node scripts/hypermedia/publish.mjs
direnv exec . node scripts/hypermedia/gen-registry.mjs
direnv exec . node scripts/hypermedia/typegen.mjs
direnv exec . node scripts/hypermedia/check.mjs
direnv exec . pnpm --filter @seed-hypermedia/client exec vitest run src/collection-embed.test.ts
direnv exec . pnpm --filter @shm/shared exec vitest run src/utils/document-changes.test.ts
```

## Task 2 — Keep collections working through publication and reload

**Files** — `frontend/packages/client/src/document-placement.ts`, `frontend/packages/client/src/blocks-to-markdown.ts`,
`frontend/packages/shared/src/content.ts`, `frontend/packages/shared/src/models/document-machine.ts`,
`frontend/packages/shared/src/utils/document-card-cleanup.ts`, `frontend/apps/web/app/loaders.ts` and
`backend/api/documents/v3alpha/docmodel/docmodel.go`.

- [ ] Write matching fixtures for a self-target, another document in the same space, a different space, a nested view,
      an invalid link and a legacy self-query. Add them to `frontend/packages/client/src/document-placement.test.ts`,
      `frontend/packages/shared/src/__tests__/content-refs.test.ts`,
      `frontend/packages/shared/src/models/__tests__/document-machine.test.ts`,
      `frontend/packages/shared/src/utils/document-card-cleanup.test.ts` and
      `backend/api/documents/v3alpha/docmodel/docmodel_test.go`. Use the Task 1 fixture with the following expectations.

```ts
const parent = {uid: 'studio', path: ['assets']}
const source = {content: [{block: original, children: []}]}
expect(documentHasSelfQuery(source, parent)).toBe(true)
expect(documentQueryCoversChild(source, parent, {uid: 'studio', path: ['assets', 'logo']})).toBe(true)
expect(isCollectionContent(source.content, parent)).toBe(false)
```

- [ ] Run the tests below before the changes. The current reader misses the child coverage of a Collection embed. Share
      the adapter in `extractQueryBlocks`, editor self-query detection, child coverage, publication checks and Markdown
      query expansion. Keep page layout classification separate. A listed child must not acquire an extra Card or a
      deletion prompt solely because its parent uses the new format.
- [ ] Update `retargetQueryBlockIncludesForPublish` for Collection links that name the draft’s temporary address.
      Retarget self to the published address. Leave unrelated targets alone. The backend’s `NavigationCards` should
      recognize a linked collection using the existing Query navigation rules, including deduplication and self
      exclusion. Test that `IsCollection` still recognizes existing standalone pages.
- [ ] Check the web loader’s second prefetch wave. Pass the normalized query through `hmBlockToEditorBlock` and
      `getQueryBlockInput`, exactly as the editor does. Test an identical cache key and rendered rows on first load in
      `frontend/apps/web/app/ssr-document.integration.test.ts`. Avoid expanding the source document as a Content embed.

```sh
direnv exec . pnpm --filter @seed-hypermedia/client exec vitest run src/document-placement.test.ts
direnv exec . pnpm --filter @shm/shared exec vitest run src/__tests__/content-refs.test.ts src/models/__tests__/document-machine.test.ts src/utils/document-card-cleanup.test.ts
direnv exec . pnpm --dir frontend/apps/web exec vitest run app/ssr-document.integration.test.ts
direnv exec . go test ./backend/api/documents/v3alpha/docmodel -run 'TestNavigationCards|TestIsCollection'
```

**Checkpoint** — Land reader support before enabling new writes. Older clients only recognize four Embed views. Verify
that an older reader can retain an unrecognized block on a round trip before rollout. Keep legacy Query creation for
standalone pages isolated from the editor commands.

## Task 3 — Share the renderer and put the menu inside the collection

**Files** — Under `frontend/packages/editor/src/` change `query-block.tsx` and `embed-block.tsx`. Extract
`collection-view.tsx` and `embed-actions.tsx`. Reuse `frontend/packages/ui/src/query-block-content.tsx` and
`frontend/packages/shared/src/query-block-input.ts`.

- [ ] In `frontend/packages/editor/e2e/test-app/TestEditor.tsx` add a Collection embed variant of `queryAtEnd` with the
      same target, ID and query results. In `frontend/packages/editor/e2e/tests/query-view.e2e.ts` run the same
      assertions for both fixtures. The existing pencil row fails the containment check. Use a stable marker on the
      bordered root of `QueryBlockContent`.

```ts
const collection = page.getByTestId('collection-results')
const actions = collection.getByRole('button', {name: 'Collection options'})
await expect(actions).toHaveCount(1)
await expect(page.locator('button:has(svg.lucide-pencil)')).toHaveCount(0)
await expect(collection.getByText('QueryDocOne', {exact: true})).toBeVisible()
await actions.click()
await page.getByRole('menuitem', {name: 'Edit embed'}).click()
const form = page.getByRole('dialog', {name: 'Edit Embed'})
await expect(form.getByRole('radio', {name: 'Collection', exact: true})).toBeChecked()
```

- [ ] Extend the Embed block spec with `'Collection'` and a serialized `collection` prop. Route populated Collection
      embeds to the extracted collection component before the current Content fallback. Keep empty embeds in the
      insertion path. Keep the Query spec, its HTML parser and its editor registration. Both block types use the
      original block for ProseMirror selection, updates, undo and removal. Only the data passed to the renderer is
      normalized.
- [ ] Move the existing query rendering logic into `collection-view.tsx`. Accept the normalized query props and an
      update callback that writes back in the original format. Use `getQueryBlockInput`, `queryQueryBlock` and
      `QueryBlockContent`. Keep lazy mounting, immediate Table rendering, card navigation, draft creation, viewer
      controls and table column/sort persistence. Support loading, empty and failed queries. Keep the menu accessible
      when the results are empty.
- [ ] Extract the existing `SubdocumentMenu` and menu-to-popover focus handoff into `embed-actions.tsx`. Mount the
      trigger via `QueryBlockContent.toolbarActions`, at the right of the existing toolbar inside the collection border.
      This removes the separate pencil row. Keep the menu within that toolbar on narrow screens. No absolute positioning
      over a table header or the first result.
- [ ] Keep **Edit embed** first and **Remove** last. Reuse the relative order, icons and permission filtering of the
      existing document actions. Offer only applicable actions for an unresolved source or self-reference. Do not pass
      an invented relocation origin to Move. Replace the embed-only guard in `removeEmbed` with a guarded command that
      also accepts query and button blocks. Test that removing a collection never calls an operation on its source or
      its rows.
- [ ] Preserve the existing editor gate. A writer must still be able to open a trailing query from reading mode and
      enter editing through `beginEditIfNeeded`. Readers and nested read-only renders never get mutation actions. Leave
      standalone `DocumentCollection` controls in `frontend/packages/ui/src/resource-page-common.tsx` intact. Re-run the
      query tests again after Task 4 connects the form.

## Task 4 — Put Collection settings below Show as

**Files** — `frontend/packages/editor/src/embed-settings.tsx`, `frontend/packages/editor/src/embed-search.tsx`,
`frontend/packages/editor/src/query-account-filter-input.tsx` and a new
`frontend/packages/editor/src/collection-settings.tsx`. Replace `QuerySettings` and `QuerySearch` in
`frontend/packages/editor/src/query-block.tsx`.

- [ ] In `frontend/packages/editor/e2e/tests/query-view.e2e.ts` test live changes and Undo. Exercise Cards, List and
      Table for a legacy query and a Collection embed. Keep the original assertions for heading, block identity,
      adjacent content and page errors.

```ts
const before = await page.evaluate(() => window.TEST_EDITOR.getBlocks())
await form.getByRole('radiogroup', {name: 'Default view'}).getByRole('radio', {name: 'Table'}).click()
await form.getByRole('switch', {name: 'Limit the number of documents'}).click()
await form.getByRole('spinbutton', {name: 'Document limit'}).fill('5')
const live = await page.evaluate(() => window.TEST_EDITOR.getBlocks())
expect(live).not.toEqual(before)
await page.keyboard.press('Escape')
await expect(page.locator('.ProseMirror').first()).toBeFocused()
expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks())).toEqual(live)
await page.keyboard.press('ControlOrMeta+z')
expect(await page.evaluate(() => window.TEST_EDITOR.getBlocks())).toEqual(before)
```

- [ ] Pass an explicit insert/edit mode and initial target into `EmbedSettings`. The current `!!block.props.url` check
      misclassifies legacy queries. Resolve implicit and relative sources against `useContainingDocumentId` for display.
      Keep the original raw includes for saving. When a user replaces the primary source of a legacy query, replace just
      that include and preserve other entries. Make multiple sources visible before allowing a conversion that would
      drop them.
- [ ] Use the shared picker for From and document search, including typed Seed URLs. A source confirmed as a Collection
      by the existing document type policy gets a grid icon and a **Collection · 30 documents** badge with its real
      count. Other targets keep their document identity. Distinguish the kind of source from the selected display view.
      For a Collection source, show Card, Link, Mention, Button and Collection in the screenshot’s order, followed by
      the previously agreed Embed link. Keep all existing views for ordinary Seed documents. Retain any already saved
      view so it can be reopened without silently changing it.
- [ ] Keep controls mounted when switching views. Render the following under **Show as → Collection**, in this order.

| Control                       | Behavior                                                                                                                                                                                                                                     |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Default view                  | Segmented **Cards / List / Table**. Cards maps to the existing `Card` query style.                                                                                                                                                           |
| Sort order                    | One selector combines field and direction. Include newest/oldest created, updated, display time, activity and title in both directions. Use `normalizeQuerySort`. Preserve table-specific and secondary sort terms until explicitly changed. |
| Limit the number of documents | Off shows the full matching count. On reveals a positive integer input, initially 10 or the previous limit. Reject blank, zero, negative and fractional values while on. Off removes the limit.                                              |
| More options                  | Retain direct children/all descendants, author account filters, card columns and banner. Preserve table configuration when temporarily choosing another layout.                                                                              |

- [ ] Use `totalMatches` from `frontend/packages/shared/src/api-query-block.ts` for a count before limiting, with the
      selected source and saved filters, excluding temporary reader filters. Use neutral copy while loading. Never claim
      that five visible results means five total when the limit is five. Keep authors as UIDs under `query.filters` as
      specified in `docs/query-block-filters.md`.
- [ ] Apply edits to the original block in a single undo group. Reopening restores all selections. A new embed or an
      explicit switch from Card to Collection always writes an Embed. Existing Query settings edits keep the Query
      format. A deliberate switch from Query to Card creates an Embed, and undo restores the entire Query. Retire the
      separate portal, document mouse listener and pencil. Check the last callers of `query-search-context.tsx` before
      removing unused providers in `frontend/apps/desktop/src/pages/desktop-resource.tsx` and
      `frontend/apps/web/app/web-resource-page.tsx`. Update `frontend/apps/web/app/web-resource-page.test.ts` if the
      provider is removed.
- [ ] Run these checks first against the old pencil flow, then against the shared form. Expect the new interaction
      checks to turn green and existing table, draft and reader controls to stay green.

```sh
direnv exec . pnpm --filter @shm/editor exec playwright test query-view.e2e.ts
direnv exec . pnpm --filter @shm/editor exec vitest run src/query-block.test.tsx src/query-block-web-table.test.tsx
direnv exec . pnpm --filter @shm/ui exec vitest run src/__tests__/query-block-content.test.tsx src/__tests__/document-collection-sort.test.tsx
```

## Task 5 — Switch the insertion menu to Document, Collection and Embed

**Files** — Under `frontend/packages/editor/src/` change `slash-menu-items.tsx`, `slash-menu-items.test.tsx`,
`embed-insertion.ts`, `embed-settings.tsx` and the stale command name in `draft-actions-context.tsx`. Check
`document-editor.tsx`, `inline-add-block-button.tsx`, `comment-editor.tsx`, `mobile-slash-dialog.tsx` and
`blocknote/react/SlashMenu/components/SlashMenuItem.tsx`.

- [ ] Replace the old New document assertions while keeping the host permission and focus tests. In the existing draft
      creation test check the exact group, order and hints.

```ts
const items = getSlashMenuItems({docId: hmId('studio'), onCreateInlineDraft})
expect(items.filter((item) => item.group === 'New').map((item) => [item.name, item.hint])).toEqual([
  ['Document', 'Create a new document here'],
  ['Collection', 'Documents inside, or a live view of others'],
  ['Embed', 'Insert a Hypermedia Embed'],
])
expect(items.some((item) => ['Card', 'Query', 'New document'].includes(item.name))).toBe(false)
```

- [ ] Run `direnv exec . pnpm --filter @shm/editor exec vitest run src/slash-menu-items.test.tsx`. Expect the group
      assertion to fail first. Update the shared command list, preserving the child draft callback, aliases and focus
      behavior. Remove the Query insertion handler and obsolete `showQuery` flag. Keep the existing Button command.
      Preserve the comment composer’s existing Embed input and gate the new Collection action to document editing.
- [ ] Let `insertEmptyEmbed` accept an initial view of `'Card' | 'Collection'` defaulting to Card. Use the existing
      history isolation for both. Initialize the popover from this view, including when there is no URL yet. Route the
      new Collection command and Show as → Collection through the same settings form.

```ts
const defaults: CollectionSettings = {
  style: 'Card',
  mode: 'Children',
  columnCount: 3,
  banner: false,
  sort: [{term: 'created', reverse: true}],
}
function newCollectionProps(url: string, settings: CollectionSettings = defaults) {
  return {url, view: 'Collection' as const, collection: JSON.stringify(settings), defaultOpen: 'false' as const}
}
```

- [ ] In `frontend/packages/editor/e2e/tests/embed-selection.e2e.ts` replace the expectation that choosing Collection
      produces a `query`. Cover both **+ → Collection** and **/collection → Enter**, plus **Embed → Collection**. Verify
      focus, current space, source selection, cancel mid-paragraph, commit, undo and redo. Assert the following with a
      selected Projects document.

```ts
const saved = await page.evaluate(() => window.TEST_EDITOR.getBlocks()[0])
expect(saved).toMatchObject({type: 'embed', props: {view: 'Collection', url: 'hm://bafy-doc-uid/Projects'}})
await expect(page.locator('[data-content-type="query"]')).toHaveCount(0)
```

## Task 6 — Edit buttons through the same popover

**Files** — Under `frontend/packages/editor/src/` change `button-view.tsx`, `button.tsx`, `embed-actions.tsx`,
`embed-settings.tsx`, `hm-link-preview.tsx` and `slash-menu-items.tsx`. Check `hm-link-form.tsx` and
`blocknote/core/extensions/HyperlinkToolbar/HyperlinkToolbarPlugin.ts` for overlapping selection UI. Test in
`button.test.tsx`, `hm-link-form.test.tsx` and `frontend/packages/editor/e2e/tests/embed-selection.e2e.ts`.

- [ ] Extend the existing card-to-button test. Reopen through the three dots, assert exactly one editor and verify the
      saved source, text, alignment and colour. Clearing the label immediately shows the document title. Check that
      closing keeps the change and Undo restores the previous label. A custom label must stay fixed.

```ts
await page.getByRole('button', {name: 'Button options'}).click()
await page.getByRole('menuitem', {name: 'Edit button'}).click()
const buttonForm = page.getByRole('dialog', {name: 'Edit Embed'})
await expect(buttonForm.getByRole('radio', {name: 'Button', exact: true})).toBeChecked()
await expect(buttonForm.getByLabel('Button text')).toHaveValue('Visit projects')
await expect(buttonForm.getByRole('radio', {name: 'Right'})).toBeChecked()
await expect(buttonForm.getByLabel('Colour')).toHaveValue('#335577')
await expect(page.getByTestId('hm-link-preview')).toHaveCount(0)
```

- [ ] Place the trigger at the far right of the button row, vertically centered with the button. Keep the button
      centered in the full row when requested and leave room for the menu beside right-aligned or long labels. Preserve
      reader navigation and editor selection. Keep the button and menu trigger separate.
- [ ] Reuse the Button panel for insertion and editing. Initialize state from the real Button props. Preserve the
      existing colour when present, use the theme default for previously uncoloured buttons, and keep an empty label
      empty in storage. Show the live-title helper, Left / Center / Right alignment and Colour with its hex value. Card
      and Button share a Size selector with S, M and L. Existing blocks default to M.
- [ ] Route the existing Button insertion entry to the same form with Button selected. For ordinary web links keep an
      editable URL and custom label in that shell. Do not require a Seed space or offer document-only actions for
      external targets. Suppress the old floating editor only where the new one owns the block. Leave inline Link,
      Mention and comment composer behavior intact. For Seed buttons keep Show as conversion, including the distinction
      between fixed Link and live Embed link.
- [ ] Run the following tests before and after the change. The new menu assertion should fail initially. Afterward the
      browser and unit tests should pass without duplicate forms or navigation on menu click.

```sh
direnv exec . pnpm --filter @shm/editor exec vitest run src/button.test.tsx src/hm-link-form.test.tsx src/slash-menu-items.test.tsx
direnv exec . pnpm --filter @shm/editor exec playwright test embed-selection.e2e.ts query-view.e2e.ts selection-toolbar.e2e.ts mentions.e2e.ts readonly-link-selection.e2e.ts
```

## Review checklist

- [ ] Review the three reference states side by side with the working editor. Check a short window, 360 × 420,
      keyboard-only navigation, long names and 50 results. Confirm the form flips or scrolls inside the viewport and
      each three-dot button stays on its own element.
- [ ] Verify desktop and web round trips for each layout with a self-target and a different space. Save, reopen and
      compare the results, author filters, sort, limits, banner and table columns. Check the reader view and the first
      server-rendered result.
- [ ] Check an existing standalone Collection page and an unrelated document containing a legacy Query. Opening,
      cancelling and republishing unrelated edits must preserve both representations. Confirm a new child appears once,
      and removing a block never deletes its source.
- [ ] Run `direnv exec . node scripts/check-changed.mjs` and `direnv exec . git diff --check`. Record the results and
      any skipped checks. Keep implementation changes available for review.

The [standalone Collection page migration](2026-12-21-standalone-collection-pages.md) is a separate follow-up. It does
not block this work.
