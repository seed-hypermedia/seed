# Reading-trail regressions

Run from `frontend/apps/mobile-exact`, with `EXACT2` pointing at the pinned SDK. Only the exclusively allocated
simulator may be used. These scripts are test infrastructure, not app code.

## Real installed-app taps

First build/install the standalone app for the exact commit being verified. Do not run a Contract driver concurrently.

```sh
EXACT_SIM=<allocated-UDID> TRAIL_EVIDENCE=/new/evidence/directory \
  python3 tools/test-reader-links-device.py
```

Requires `agent-device`, `xcrun`, macOS `sips`, Python 3, and an empty New tab with no existing trails, recents or pins.
The script refuses a nonempty baseline, creates two synthetic loopback HTTP servers, records a video, and saves PNG,
accessibility, request and trail-state evidence. It opens independent notes in tab one, opens Alpha in tab two, taps a
real inline HTTP link, goes Back, taps a Directory row, goes Back, then switches tabs in both directions. It checks
exact service/URL, selected tab, history cursor, unchanged first-tab state, exact saved scroll offset, the link
paragraph marker, and byte-identical central reader pixels (a centered full-width 60%-height crop decoded to BMP). Crop
dimensions and hashes are saved beside the PNGs. Simulator AX and XCTest can disagree about partly occluded edge rows,
so equality of their complete visible-node sets is deliberately not the return-position oracle.

AX visibility is not a pixel/layout oracle. Review the screenshots/video independently, especially status/navigation bar
clipping. This script does not certify chrome, keyboard, VoiceOver, all link block variants, or physical-device
behavior. It does not inject navigation routes or replace link taps with address-form submissions.

Cleanup terminates the app before removing only the trail created by this run, clears its synthetic recent visits via
the visible UI, checks the empty baseline and terminates again. It never uninstalls, resets the simulator or changes
identity state. `test-live-frame-device.py` provides the shared device and cleanup helpers.

## Offline iOS Contract regressions

```sh
READ_REGRESSION_OUTPUT=/new/generated-contracts \
  bun tools/test-reading-regressions.ts --sim <allocated-UDID>
```

Runs App/Address, Identity, Inbox, Inbox thread context, Discussion, Agents, Profile, Vault, local Reader, New tab,
Pins/Recents and tab history. The runner blocks app HTTPS fetches and enables `EXACT_LOCAL_READ=1` for the combined test
server, with no hosted fallback. Signed writes use throwaway keys and stay on loopback.

`READ_REGRESSION_ONLY=activity,pins-recents` selects groups. The complete group list is `app`, `identity`, `activity`,
`activity-context`, `discuss`, `agents`, `profile`, `vault`, `reader`, `unsigned`, `start`, `pins-recents`, and `tabs`.
Set `READ_REGRESSION_OUTPUT` to retain the expanded inputs; with `--generate-only` it writes them without launching
Exact. The temporary fixture origins in those files are only live during an actual runner invocation. The separate
multisite pin case can be run with the same simulator allocation using
`PINNED_SITES_ONLY=multisite bun tools/pinned-sites/test-ios.ts --sim <allocated-UDID>`. The legacy gateway and recents
templates are not part of this migration.

Contract testing installs a test host. Rebuild/install the standalone app before any later installed-app evidence.

For native detours, use an empty, unsigned standalone installation and a fresh output directory:

```sh
TRAIL_EVIDENCE=/new/detours EXACT_SIM=<allocated-UDID> \
  python3 tools/test-browser-detours-device.py --managed-agents --layout-matrix
```

The reader case compares the actual central screenshot pixels and the saved position after Inbox → Identity → Inbox →
Close. The web case re-reads a typed HTML input and checks the request count. The optional layout matrix uses the
largest accessibility text category in light and dark, then restores the previous simulator settings. AX rectangles are
logical points, not a touch hit-region map or a VoiceOver activation test.

### Native targets and VoiceOver (standalone)

On an exclusively held iPhone simulator with the unsigned guest baseline above, stop Seed and set `EXACT_SIM` to the
UDID. Run `python3 -B tools/test-browser-targets-device.py > targets.json` (or `--case dark-max`). The driver measures
visible AX rectangles in points, then dispatches coordinate taps and checks the resulting native route. Point samples
are not a continuous hit map. Disabled history controls on New tab cannot demonstrate an activation. For *enabled*
Back/Forward, use `TRAIL_EVIDENCE=/new/directory python3 -B tools/test-history-targets-device.py`: a local WebView
fixture verifies the destination heading and persisted history cursor. Both drivers restore appearance and text size.

Xcode 27+ exposes `XCUIDevice.voiceOverService`. From mobile-exact, `bash tools/voiceover-targets/build.sh` prints a
hostless `.xctestrun` path; it builds a test runner only. Stage Seed on the unsigned New tab in English, with VoiceOver
off. Run `xcodebuild test-without-building -xctestrun "$RUN" -destination "platform=iOS Simulator,id=$EXACT_SIM"
-parallel-testing-enabled NO -only-testing:VoiceOverTargets/VoiceOverTargets/testFocusTargets` (as one command).
This navigates real VoiceOver speech; taps between screens are **with VoiceOver off**, not activation. Separately run
`testKeyboardActivation` with the same command to try Control–Option–Space on the spoken Address button. Require a new
Browser controls destination with VoiceOver still on; a delivered key or a matching label alone is not a pass. The
probes skip if VoiceOver was already enabled. If a run is interrupted after enabling it, verify the original state
was off before invoking the separate `testRecoverDisableVoiceOver` method. Never run that method as part of a suite.
