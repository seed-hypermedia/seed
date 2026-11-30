# Remote-vault regression tests

The harness lives in a top-level dot directory so Exact builds the app without compiling the Playwright browser driver
and its dependencies.

These tests run the repository's real vault server and browser UI with temporary SQLite databases, throwaway identities,
console email verification, and a local blob-service stub. They never use a real person's vault or publish profiles to a
production server. The Exact app may read public documents from its default gateway. Test browser sessions, servers, and
databases are closed afterward.

Follow the [app setup](../../README.md), export `EXACT="$EXACT2"`, select a dedicated simulator with `EXACT_SIM`, and
install the vault dependencies with `(cd ../../../vault && bun install --frozen-lockfile)`. Install Chromium with
`bunx playwright-core install chromium`. Run from `frontend/apps/mobile-exact`:

```sh
bun test src tools/test-server
REAL_VAULT=1 bun test ./.tests/real-vault/real-vault.test.ts
bun exact.mjs ios
bun .tests/real-vault/drive.ts ios
bun .tests/real-vault/race.ts
EXACT_APP_DIR="$PWD" bun "$EXACT/host/web/build.mjs" mobile-exact
bun .tests/real-vault/drive.ts web
```

Run UI drives sequentially. `drive.ts` uses the actual Exact app and browser sign-in/approval, including starting with
the browser signed out. `race.ts` runs iOS with **real platform time**: two empty mailbox polls, background/browser
sign-in/foreground, seven remote identities and a local import, an HTTP 503 on the first authenticated snapshot read
after approval, automatic recovery, identity merge, and app relaunch. It asserts that recovery never rereads the
consumed approval mailbox. Screenshots and traces are under `.exact/real-vault/`. Native UI is driven on the simulator;
the vault browser is Chromium. This does not claim physical-device Safari or passkey coverage.

The low-level web builder above uses the current backend selection. With this Exact pin, `exact.mjs web-build` can
record a temporary `.exact/backend-origin` and remove it at exit, causing an immediate scripted `open()` to reject the
build as stale. This workaround is recorded in the local Exact feedback diary. Use `bun exact.mjs verify web` and
`bun exact.mjs verify ios` for the full declarative suite, visual checks, and relaunch checks. Exact builds also
typecheck the app data module.

## 2026-11-12: interrupted connection after browser approval

The app discarded its pending token as soon as it consumed the one-time approval mailbox. A cancelled Exact fetch
(`the answer was let go before this reply; the request may already have been sent`) then became a terminal “Connection
stopped” error, and another mailbox read could not recover the approval.

The app now keeps the encrypted approval in memory until completion, cancellation, a permanent refusal, or the original
15-minute expiry. Transport errors and HTTP 408/429/5xx retry through the existing poll timer. Authentication, URL
mismatch, invalid payloads, and invalid keys still fail closed. A retry refetches the remote version, so a successful
upload whose reply was lost is not repeated blindly. Cancelled operations cannot publish a late failure or reconnect the
device.

The native HTTP-failure drive also exposed an existing error-constructor bug: Exact freezes `Error.prototype.name`.
Vault errors now define their own name property, allowing real HTTP errors and 409 conflicts to be classified instead of
throwing a read-only-property error. A synchronous unit test exercises that same prototype constraint and restores it
afterward.

The unit regression injecting the exact native `Aborted` error failed before this change and passes after it. Native E2E
covers a real HTTP interruption at the same stage; it does not claim to recreate the runtime's original reason for
abandoning the user's particular request.

Verification on Clipper: 230 unit/fixture tests and 9 real-server/browser integration tests passed; actual iOS and web
login drives passed, as did native real-time interruption recovery, eight-identity merge, and relaunch persistence.
Final native `verify ios` passed all 62 UI tests and relaunch, with 67 findings (60 at the largest accessibility text
size, plus other layout/compiler/performance and activity-error harness findings). Web `verify web` passed 62 tests with
22 findings before the final error-constructor correction; the final web build and real login drive passed after it. The
verifier's separate formal exploration is partial; Lean semantics were unavailable.

Signed local candidate: **0.1.0 (2872.10.40)**, not uploaded to TestFlight. Source and IPA hashes are saved alongside
the export in `target/testflight/2872.10.40/verification-hashes.json`; earlier candidate 2872.10.35 is superseded.
