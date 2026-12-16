---
name: The Seed mobile app
summary: Seed Exact is the Seed app for iOS. Develop it in an iPhone simulator or a web browser and install internal builds through TestFlight.
---
Seed Exact is the Seed mobile app. Its Read, Activity, Agents and Me tabs let you read [documents](../protocol/documents.md) and discussions, see notifications, chat with [agents](../agent.md) and manage your [identities](../protocol/identity.md). <!-- id:aDm-H60i -->

# Where the code is <!-- id:qaYxfJDr -->

The app has its own repository, [seed-hypermedia/mobile](https://github.com/seed-hypermedia/mobile). It moved there from `frontend/apps/mobile-exact` in this repository on 2026-12-06, with its history. Its layout and interactions are defined in Exact contracts. The TypeScript data modules in `src/` connect them to Seed services. Bun installs the app’s dependencies. The file `exact.rev` pins the Expo Exact runtime. [Mobile development guide](https://github.com/seed-hypermedia/mobile/blob/main/README.md). <!-- id:XYdhlZ4S -->

# Running it <!-- id:BXoG5SJY -->

Clone the mobile repository and run these commands from its root. Install rustup and mise first. The install command clones Expo Exact beside the repository at the pinned revision and sets up its toolchain. Native development also requires Xcode with an iOS Simulator runtime. Set `EXACT_SIM` to the simulator UUID to select a specific iPhone.

```sh <!-- id:BE0BZAN9 -->
git clone https://github.com/seed-hypermedia/mobile && cd mobile
./dev install
./dev exact.mjs ios --run    # Build and open Seed Exact in an iOS simulator
./dev exact.mjs web          # Start the web development server with live reload
./dev run test               # Run the app and fixture tests
./dev exact.mjs test web     # Run the Contract tests in a browser
./dev exact.mjs contract build app.contract --errors-only   # Check the contracts
```

# Internal TestFlight

Each push to the mobile repository's `main` that changes the app runs its tests. Once they pass, Clipper signs and uploads the build to Mintter Technologies S.L.’s [Seed – Hypermedia TestFlight listing](https://appstoreconnect.apple.com/apps/6841023733/testflight) for `media.hyper.seed`. The **TestFlight / Clipper** commit status turns green when Apple makes the build available to internal testers.

# Previous React Native app

The previous Expo and React Native client (`media.hyper.seed.mobile`) is preserved with its Android, iOS and web sources, integration tests, and EAS workflows on the [React Native archive branch](https://github.com/seed-hypermedia/seed/tree/archive/mobile-react-native/frontend/apps/mobile). Its original [development and build instructions](https://github.com/seed-hypermedia/seed/blob/archive/mobile-react-native/hypermedia/software/mobile.md) describe that version. Seed Exact has a separate iOS bundle ID and TestFlight listing.
