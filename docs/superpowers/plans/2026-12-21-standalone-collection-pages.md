# Standalone Collection pages implementation plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan task by task. Steps use checkbox
> (`- [ ]`) syntax for tracking. Only commit when the developer requests it.

**Goal:** Allow a future standalone Collection page to use the Collection embed representation without reclassifying
ordinary documents or rewriting existing pages.

**Architecture:** Keep the existing sole-root self-query rule for legacy pages. Add an explicit page designation for
future standalone Collection embeds and check it in both TypeScript and Go before switching any page creation path.
Route both representations through the existing page renderer and document machine.

**Tech Stack:** TypeScript, Go, Zod, TanStack Query, React and Vitest.

---

**Separate follow-up.** The [document block plan](2026-12-21-collection-embeds.md) leaves standalone creation unchanged.
This proposal starts after inline Collection support ships. No automatic migration or bulk publish is planned.

## 1. Agree on the page identity rule

A single inline collection listing its own document’s children can look exactly like a standalone page to a
content-based detector. The following proposed rule reserves a page-only marker. Review the marker with the protocol
owners before making it part of the stored format.

| Single root block                                                                   | Expected layout   |
| ----------------------------------------------------------------------------------- | ----------------- |
| Legacy Query with an implicit or explicit self target                               | Collection page   |
| Collection embed showing this document, without a page designation                  | Ordinary document |
| Collection embed with `attributes.collection.page === true` targeting this document | Collection page   |
| Any external target, malformed target or multiple roots                             | Ordinary document |

- [ ] Add matching persisted and editor fixtures to `frontend/packages/client/src/document-placement.test.ts`. Mirror
      them in `backend/api/documents/v3alpha/docmodel/docmodel_test.go`, including space roots, renamed paths, mixed
      blocks and nested embeds. Start with the two distinguishing cases.

```ts
const self = {uid: 'studio', path: ['assets']}
const block = {
  id: 'assets01',
  type: 'Embed',
  link: 'hm://studio/assets',
  attributes: {
    view: 'Collection',
    collection: {
      style: 'Table',
      mode: 'Children',
      columnCount: 3,
      banner: false,
    },
  },
}
const marked = {...block, attributes: {...block.attributes, collection: {...block.attributes.collection, page: true}}}
expect(isCollectionContent([{block: HMBlockEmbedSchema.parse(block)}], self)).toBe(false)
expect(isCollectionContent([{block: HMBlockEmbedSchema.parse(marked)}], self)).toBe(true)
```

- [ ] Extend the agreed collection schema in `hypermedia/block/embed.schema.json` and
      `frontend/packages/client/src/hm-types.ts`. Apply the same rule in
      `frontend/packages/client/src/document-placement.ts` and `backend/api/documents/v3alpha/docmodel/docmodel.go`.
      Test the unmarked case first to guard the inline editor. Keep child placement checks separate from layout
      identity. A page must never appear in its own sidebar navigation.

## 2. Read, edit and publish both formats

- [ ] In `frontend/packages/shared/src/models/document-machine.ts` and `use-document-machine.ts` replace the Query-only
      lookups in `getCollectionQueryBlockFromContent` and `selectCollectionQueryBlock` with the same normalized view of
      the root. Keep the original root in machine-owned content. Apply `collection.query.change` back to that format and
      retain block identity and the page designation.
- [ ] Test `frontend/packages/ui/src/resource-page-common.tsx` and `frontend/apps/web/app/loaders.ts` together. The
      server and client must derive identical query keys. Opening a published page, changing only metadata and
      publishing must retain its body and produce zero proposed child deletions. Compare table order, columns, author
      filters, limits and draft rows before and after reload.
- [ ] Test conversion to an ordinary document and back, copying an inline block, changing a draft path and moving a page
      to another space. A page-only designation must never leak to a pasted inline collection. Resolve a new page’s self
      target at its final address before publication.

## 3. Switch creation only after readers are compatible

- [ ] Centralize the standalone factory used by `frontend/packages/shared/src/collection.ts`,
      `frontend/packages/shared/src/models/document-machine.ts`, `frontend/apps/desktop/src/utils/publish-utils.ts`,
      `frontend/apps/desktop/src/components/document-destination-dialog.tsx`, `frontend/apps/web/app/web-utils.tsx` and
      `frontend/apps/web/app/web-space-onboarding-block.tsx`. Keep the page defaults of Table and newest updated first.
      The inline Collection command retains its own defaults.
- [ ] Verify desktop and web creation, onboarding, document conversion and creation from a destination picker. Test old
      and new readers with copies of both saved formats. If any supported reader loses content, keep standalone writers
      on the legacy representation until compatibility is resolved.
- [ ] Run these checks before switching writers and again after the change. Expect the same classification for every
      TypeScript and Go fixture, passing editor and publication tests, and unchanged legacy round trips.

```sh
direnv exec . go test ./backend/api/documents/v3alpha/docmodel -run 'TestIsCollection|TestNavigationCards'
direnv exec . pnpm --filter @seed-hypermedia/client exec vitest run src/document-placement.test.ts
direnv exec . pnpm --filter @shm/shared exec vitest run src/models/__tests__/document-machine.test.ts src/models/__tests__/document-creation-machine.test.ts src/utils/document-card-cleanup.test.ts
direnv exec . pnpm --filter @shm/ui exec vitest run src/__tests__/document-collection-sort.test.tsx
direnv exec . pnpm --dir frontend/apps/web exec vitest run app/ssr-document.integration.test.ts
direnv exec . node scripts/check-changed.mjs
```
