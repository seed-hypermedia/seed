---
name: The Seed mobile app
summary: Seed Exact is the Seed app for iOS. Develop it in an iPhone simulator or a web browser and install internal builds through TestFlight.
---
Seed Exact is the Seed mobile app. Its Read, Activity, Agents and Me tabs let you read [documents](../protocol/documents.md) and discussions, see notifications, chat with [agents](../agent.md) and manage your [identities](../protocol/identity.md). <!-- id:aDm-H60i -->

# Where the code is <!-- id:qaYxfJDr -->

The app lives in `frontend/apps/mobile-exact`. Its layout and interactions are defined in Exact contracts. The TypeScript data modules in `src/` connect them to Seed services. Bun installs the app’s dependencies. The file `exact.rev` pins the Expo Exact runtime. [Mobile development guide](https://github.com/seed-hypermedia/seed/blob/main/frontend/apps/mobile-exact/README.md). <!-- id:XYdhlZ4S -->

# Running it <!-- id:BXoG5SJY -->

Run these commands from the Seed repository root. Install rustup first. The install command sets up the toolchain pinned by Expo Exact. Native development also requires Xcode with an iOS Simulator runtime. Set `EXACT_SIM` to the simulator UUID to select a specific iPhone.

```sh <!-- id:BE0BZAN9 -->
pnpm mobile:install
pnpm mobile             # Build and open Seed Exact in an iOS simulator
pnpm mobile:web         # Start the web development server with live reload
pnpm mobile:test        # Run the app and fixture tests
pnpm mobile:typecheck   # Check the contracts and TypeScript data module
```

# Internal TestFlight

Each push to `main` that changes the app runs the Seed Exact checks. Once they pass, Clipper signs and uploads the build to Mintter Technologies S.L.’s [Seed – Hypermedia TestFlight listing](https://appstoreconnect.apple.com/apps/6841023733/testflight) for `media.hyper.seed`. The **TestFlight / Clipper** commit status turns green when Apple makes the build available to internal testers.

# Previous React Native app

The previous Expo and React Native client (`media.hyper.seed.mobile`) is preserved with its Android, iOS and web sources, integration tests, and EAS workflows on the [React Native archive branch](https://github.com/seed-hypermedia/seed/tree/archive/mobile-react-native/frontend/apps/mobile). Its original [development and build instructions](https://github.com/seed-hypermedia/seed/blob/archive/mobile-react-native/hypermedia/software/mobile.md) describe that version. Seed Exact has a separate iOS bundle ID and TestFlight listing.
