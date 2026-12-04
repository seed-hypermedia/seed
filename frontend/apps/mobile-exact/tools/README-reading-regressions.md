# Reading-trail regressions

Run from `frontend/apps/mobile-exact`, with `EXACT2` pointing at the pinned SDK. Only the exclusively allocated
simulator may be used. These scripts are test infrastructure, not app code.

## Real installed-app taps

First build/install the standalone app for the exact commit being verified. Do not run a Contract driver concurrently.

```sh
EXACT_SIM=<allocated-UDID> TRAIL_EVIDENCE=/new/evidence/directory \
  python3 tools/test-reader-links-device.py
```

Requires `agent-device`, `xcrun`, macOS `sips`, Python 3, and an empty New tab with no existing trails, recents or pins. The script
refuses a nonempty baseline, creates two synthetic loopback HTTP servers, records a video, and saves PNG, accessibility,
request and trail-state evidence. It opens independent notes in tab one, opens Alpha in tab two, taps a real inline HTTP
link, goes Back, taps a Directory row, goes Back, then switches tabs in both directions. It checks exact service/URL,
selected tab, history cursor, unchanged first-tab state, exact saved scroll offset, the link paragraph marker, and
byte-identical central reader pixels (a centered full-width 60%-height crop decoded to BMP). Crop dimensions and hashes
are saved beside the PNGs. Simulator AX and XCTest can disagree about partly occluded edge rows, so equality of their
complete visible-node sets is deliberately not the return-position oracle.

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

Runs 30 cases: 13 identity, 7 signed-in/unsigned Activity, 1 Activity-thread context/reply, 4 native reader, 1 unsigned
start, 2 pin/recent, and 2 independent/mixed-tab cases. Keys and addresses are throwaway fixture data; signed writes go
to the combined loopback notify mock, which verifies signatures and timestamps. HTTPS requests from the app are faulted.
`EXACT_LOCAL_READ=1` is passed to the combined test server so it serves synthetic Resource **and Query** data for the
notify fixture's account and refuses any hosted fallback. The two origins in the Activity-thread case remain different,
so returning to the original reader cannot accidentally reuse the notify server.

The runner derives existing identity/Activity/reader cases with explicit local fixture substitutions. It drains the
deferred Activity ingress load before checking it. New pin/recent cases use New tab to reach the start page: the first
trail entry has no Back destination. Initial/reloaded trail commands are drained before pressing browser controls. The
original live-site Contract files are not claimed to pass by this run.

`READ_REGRESSION_ONLY=activity,pins-recents` selects named groups for diagnosis. Other groups are `identity`,
`activity-context`, `reader`, `unsigned`, and `tabs`; unknown groups are refused. Set `READ_REGRESSION_OUTPUT` to keep
the exact expanded test inputs. Without it they are temporary. Run
`bun test src/read tools/test-server/local-reading.test.ts` for the focused reader and fixture boundary checks.

Contract testing installs a test host. Rebuild/install the standalone app before any later installed-app evidence.
