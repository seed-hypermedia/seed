# Inline link tools implementation plan

**Goal** — Use the same link actions and form in document and comment editors.

**Architecture** — The hyperlink plugin owns the target range and mode. The shared positioner anchors one toolbar, and
React stages new links and applies valid edits to existing links immediately. ProseMirror transactions operate on the
captured range.

**Tech stack** — TypeScript, ProseMirror, React, Tippy, Radix, Playwright and Vitest.

Paths below are relative to `frontend/packages/editor/`.

- [x] In `e2e/tests/selection-toolbar.e2e.ts`, test staged insertion, live edits with grouped Undo, dismissal, both
      entry points, shortcut behavior, menu choices and exact-range conversions. Confirm the existing implementation
      fails the new cases with
      `direnv exec . pnpm -F @shm/editor test:e2e selection-toolbar --grep 'Link Toolbar' --reporter=line`.
- [x] In `src/blocknote/core/extensions/HyperlinkToolbar/`, resolve the enclosing link or selected text, track toolbar
      mode, decorate the range and hide the formatting toolbar on explicit open. Use the same command for the shortcut
      and `src/hm-toolbar-link-button.tsx`. Remove the empty-link shortcut path for desktop in
      `src/document-editor.tsx`.
- [x] In `src/blocknote/react/HyperlinkToolbar/components/HyperlinkToolbarPositioner.tsx` and `src/hm-link-preview.tsx`,
      route inline links to the shared actions and form. Stop editor event propagation, keep focus visible and use
      `useSearch` and `packReferenceUrl` to choose a destination. Save by adding the mark to the exact range and replace
      its text only if changed. Unlink with
      `tr.removeMark(from, to, schema.marks.link).setMeta('preventAutolink', true)`.
- [x] Share version choice with `src/blocknote/core/extensions/LinkMenu/defaultLinkMenuItems.tsx`. Test mention, button
      and embed conversions with sibling links and a standalone paragraph.
- [x] Run the selection toolbar browser suite, inspect rendered states and run
      `direnv exec . node scripts/check-changed.mjs`. Expect the editor interactions and applicable repository checks to
      pass.
