# Seed Exact

Seed Exact is the native iOS Seed client built with Expo's Exact framework. The app has tabs for reading Hypermedia
documents, activity, agents, and identities. The bundle ID is `com.seedhypermedia.mobile.exact`.

## Development

Use Bun 1.4.2 and clone [Expo Exact](https://github.com/expo/exact) beside the Seed repository. From this directory:

```sh
export EXACT2="$(cd ../../../../exact && pwd)"
git -C "$EXACT2" checkout --detach "$(cat exact.rev)"
(cd "$EXACT2" && bun install --frozen-lockfile)
bun install --frozen-lockfile
bun run test
bun exact.mjs ios --sim 'iPhone 18 Pro' --run
```

Xcode and an installed iOS runtime are required for native builds. Set `EXACT_SIM` to a simulator UUID for repeatable
test runs. `bun exact.mjs test ios` runs the Contract tests on that simulator. Set `EXACT2` explicitly for a different
checkout layout.

## Internal TestFlight

GitHub Actions runs the Bun tests for pull requests and pushes that touch this app or its workflow. Clipper polls for
successful `push` runs from this repository's `main`. It checks the commit against remote main and builds the newest
tested mobile tree. Changes that merge while Clipper is offline are picked up when it reconnects.

Using the signed-in Clipper account with Xcode distribution access, set `BUN` to the pinned Bun executable and run
`tools/install-clipper-ci.sh`. The installer creates private working checkouts and a login LaunchAgent. Run it again
after changing the worker or its installation settings. The Apple signing identity and App Store Connect API key stay on
the Mac.

The commit status **TestFlight / Clipper** turns green after App Store Connect reports internal beta testing. For a
failed delivery, inspect `~/Library/Logs/SeedExact/delivery.err` and the build logs in the worker checkout's
`target/testflight/<build>`. Re-run the Seed Exact GitHub Actions run to request another attempt. PRs can exercise the
simulator and the Bun suite independently. The signing job starts after merge.
