# Seed Exact

Seed Exact is the native iOS Seed client built with Expo's Exact framework. The app has tabs for reading Hypermedia
documents, activity, agents, and identities. The bundle ID is `media.hyper.seed`.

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

GitHub Actions runs the Bun tests for pull requests that touch this app or its workflow, and for pushes to `main` that
touch this app, the vault or the workflow. Clipper polls for successful `push` runs from this repository's `main`. It
builds passing pushes in order, including pushes that arrived while Clipper was offline. Each commit must be on remote
main and have the production bundle ID. A push that leaves this directory as it was in the last build on TestFlight is
not built and gets no **TestFlight / Clipper** status.

Using Clipper with the Mintter Technologies S.L. App Store Connect key in
`~/.config/secrets/appstoreconnect-mintter-seed/key.json`, set `BUN` to the pinned Bun executable and run
`tools/install-clipper-ci.sh`. The installer creates private working checkouts and a login LaunchAgent. Run it again
after changing the worker or its installation settings. The Apple signing identity and App Store Connect API key stay on
the Mac. Xcode signs with the Mintter Apple Distribution identity in the dedicated Seed keychain and the
`Seed Clipper App Store` provisioning profile. Renew the certificate and profile together before expiry.

The commit status **TestFlight / Clipper** turns green after App Store Connect reports internal beta testing. For a
failed delivery, inspect `~/Library/Logs/SeedExact/delivery.err` and the build logs in the worker checkout's
`target/testflight/<build>`. Re-run the latest failed Seed Exact GitHub Actions run to request another attempt before a
later push is delivered. PRs can exercise the simulator and the Bun suite independently. The signing job starts after
merge.
