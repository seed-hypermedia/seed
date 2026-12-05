# Persistent browser trails: local model checkpoint

Source: US-READ-13, `/i/mobile-browser-trails`. Based on published #1543 `8c111e0`.

**Integration:** `trail-source.ts` owns the session; `app.contract` binds it to the selected reader, tab picker and browser controls. Seed restores the document list’s native pixel offset, not a semantic anchor. A restored ordinary-web entry reopens its committed address in a partitioned frame; it does not replay forms or restore a web scroll snapshot. See `tools/test-tab-history.ts` (Contract) and `tools/test-trail-device.py` (standalone iOS).

**Live ordinary-web navigation:** A mounted frame owns its launch `src` independently of the persisted cursor. Redirects, settled pushes (including same-document pushes), successful Retry and confirmed native traversals do not reassign `src`. The partition stays `ordinary-web`; the app does not inject guest JavaScript. Frame events carry the mount owner and monotonically increasing native flight ID through the source queue. Navigation away, reload or tab reentry starts a new lifetime; a covered frame is fenced until reentry opens the saved address.

Back/Forward uses Exact's `traverseHistory(frameId, ±1)` when the frame reports that direction available and the adjacent trail entry was observed in that same mount. The cursor moves only after a settled native traversal to the expected adjacent URL. Failures, unmatched events or untracked history changes make native adjacency uncertain. For mixed entries, uncertain adjacency or a new mount the toolbar instead reopens the saved target; there is **no** WK history-list, draft or scroll restoration after remount. The API exposes flight IDs and directional availability, not stable WK history-entry IDs. A refused or silent native command times out without moving the cursor or fetching a fallback automatically.

**Native regression check:** With the standalone app installed on an exclusive simulator, set `EXACT_SIM` and run `TRAIL_EVIDENCE=/new/output/path python3 tools/test-live-frame-device.py`. It requires an empty trail, recents and pins. It counts real HTTP requests and checks the native authority, DOM-only draft and saved URLs across pushState, Back/Forward and a later-link Retry. It never injects a guest bridge or uninstalls the app.

The sections below describe the **original model checkpoint at `d797ecc`**, before that root integration. Statements about the future root, its grants, and missing device tests are historical, not current implementation guidance.

## Model and persistence contract

- Version 1; at most 8 open tabs, 32 entries per tab and one undo-close tab. New navigation evicts the oldest entries of
  that tab at its bound; opening a ninth tab is refused, never silently evicts another open tab. Encoded state is capped
  at 4 MiB, with URL/title/position limits. A byte-limit refusal rolls back the candidate, including cursor and intent;
  storage I/O failure instead keeps the accepted state in memory and reports `durable: false`.
- Requested and committed exact addresses are separate, with the Seed lookup origin owned by the entry. URL spelling,
  query, view, version and fragment are never reconstructed. Resolution/native read coverage remains READ-14's job.
  Ordinary web has no Seed lookup service; a web commit cannot turn itself into a Seed renderer or acquire privileges.
  Seed commits cannot substitute another lookup server. Changing service requires an explicit new navigation.
- Only `navigate` discards forward entries. Back/Forward, reload, failed load, stop, position capture and save do not.
  Redirects commit onto the provisional entry; reload uses the committed exact target where present. A target-changing
  redirect clears the old position. Same-target reload preserves it. Failed targets stay in history for Retry/Back.
- `new-tab`, `select`, `close` and one-level `undo-close` preserve independent cursors. Closing the selected tab chooses
  the previous remaining tab, otherwise next; final close creates one empty New tab. Selection/resume returns a load
  intent only for the selected entry, never eagerly loads covered tabs.
- Every callback carries session, tab, entry, intent generation and requested target. Switching/closing tabs,
  stop/failure, reload or a newer navigation invalidates old work, even for the same URL. A reopened session in the same
  runtime gets a different session identity even if its predecessor's last write failed. These runtime intents are not
  persisted and must never be replayed across process restarts or sourced from guest messages. Native frame events still
  need to be bound to the captured intent AND their live frame/navigation identity by the future root.
- Position contains offsets, optional semantic anchor and focus target as strings; null means **unknown**, not top. The
  future root must buffer live native scroll events and submit a position checkpoint for the current ready intent
  **before** navigation/selection. It must restore after the correct entry has rendered, and explain missing anchors. No
  scroll event is currently captured or restored by this checkpoint.
- `TrailSession.open(storage.fs)` accepts Exact's `ArrayBuffer` reads. Commands serialize atomic file replacement at
  `app:/data/read-trails.json`. One root owns one session/file; this is not a multi-writer locking protocol. The
  eventual root must declare `fs.read app:/data/read-trails.json` and `fs.write app:/data/read-trails.json`, expose
  notices/errors, and call `save` to retry failed writes/checkpoint backgrounding. `durable` means the atomic-write
  promise succeeded, **not** a power-loss guarantee (the Exact ABI explicitly disclaims that).
- Reads never write. Corrupt records are salvaged with a notice, preserving valid tabs and adjusting cursors. Invalid
  JSON opens a visibly recovered New tab; only a later explicit command replaces the old file. Unsupported versions,
  oversized files and non-ENOENT read failures disable writes; reopen retries access. No speculative migrations exist.
- Unknown fields are discarded. No forms, credentials, signer, bearer-token fields or privileged bridge are stored.
  Exact addresses can themselves contain sensitive query strings: this is private on-device browsing history, not
  sanitized public data or an account-sync payload. Userinfo/executable/file addresses are refused.

## Exact `94b8671f70fe2e25b307a40e7fce66dc27c9f802`: actual APIs and limits

Paths below are in the pinned Exact checkout, not Seed. This is source inspection, **not device verification**.

**Native Seed content has real scroll APIs; it is not an Exact API blocker.**

- `contract/cli/src/vocab/concepts.md:42–51`: `scroll=moved` reports `(x, y)`, `scrollTop=y` moves on a changed value;
  virtualized lists can save `firstVisibleKey`/`firstVisibleOffset` then use
  `scrollIntoView("list-id", key, offset=within)` after remount.
- `contract/types/src/selection.rs:403–423`: `ScrollEvent` includes offsets, content/viewport dimensions and optional
  first-visible key plus offset. `docs/contract-for-agents.md:2308–2311` documents element `scrollIntoView`.
- `host/apple/Sources/ExactKit/IOS/NodeViewIOS.swift:810–826`: native scroller emits logical offset/dimension events;
  `:1122–1125` accepts `scrollLeft`/`scrollTop` writes.
- `host/apple/Sources/ExactKit/IOS/ScrollViewIOS.swift:450–471`: applies/clamps pending offsets after layout.
- Seed's current `read.contract:318` renders DocScreen as `list id=content-${eid}` but wires neither scroll capture nor
  restore props. Virtualized-key restoration must not be assumed for that existing non-virtualized document list.
  Mapping renderer IDs to semantic block anchors and restoring at the correct data/layout time remains integration work.

**Partitioned ordinary-web frames have a narrower API.**

- `host/apple/webarm/WebArm.swift:487–517`: partitioned WKWebView setup. `:1247–1251` explicitly refuses the message
  bridge on a partitioned frame. This checkpoint changes neither Exact nor that boundary.
- `host/apple/webarm/FrameBrowser.swift:189–206`: native record fields include committed URL, provisional destination,
  navigation ID/type, title, icons, Back/Forward availability and load/error status. No web scroll snapshot is emitted.
- `FrameBrowser.swift:129–133` assigns flight IDs, not durable WK history-entry IDs; `:328–343`, `:361–373`, `:420`
  inspect/traverse the live WKBackForwardList. No exported serialized-list restore operation was found. Relaunching a
  saved exact URL is not restoring WebKit forms, scroll or its session history. The event record has no target entry
  identity with which to reliably disambiguate all repeated-URL traversals in a reconstructed unified trail.
- Existing Seed `web-page.contract` invokes `traverseHistory`, `reload`, `navigate` and `stopLoading` on an ordinary-web
  partition. It owns live WK-only navigation, not the model in this checkpoint. No guest JS workaround is introduced.

A narrow root observer that just mirrors successful recents would not be an end-to-end persistent-tab consumer. Wiring
selected tabs to the current Contract route stack without reconciling its independent Back behavior and the frame's live
history would falsely suggest the mixed trail works. This checkpoint therefore stops at the tested model, with real
atomic local-file persistence coverage, rather than adding a second misleading UI history controller.

## Checks

Run on Clipper in this checkout with Bun 1.4.2:

```sh
bun test src/read/__tests__/trails.test.ts
bun run test
```

The tests exercise real temporary-file atomic replacement/reopen as well as fault-injected storage; they are **not UI or
native WebKit tests**. Targeted strict TypeScript and a structural assignment to the pinned Exact `FileSystem` ABI are
also checked. The root direnv bootstrap was attempted but refused unrelated pnpm/golangci-lint artifact attestation
verification, so checks use the already-installed mobile-pinned Bun directly. No simulator actions, Contract/native
build, screenshot, phone accessibility test, PR, push or public delivery status are part of this checkpoint.

State copies, validation and serialization are bounded, but write the full snapshot. The root must checkpoint positions
at meaningful transitions/scroll end, not write on every scroll frame. No production performance claim is made while
this module is unwired.
