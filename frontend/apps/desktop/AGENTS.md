# Desktop App Rules

- Cold start has a budget: the first window must be visible within 1 s of launch. Do not add work that runs before the
  first window opens (module top level, before `ready`, or before `restoreWindows` in `src/app-startup.ts`); start it
  after the startup gate opens or load it lazily. Anything that needs the daemon waits for the gate.
- Measure a packaged build with `node frontend/apps/desktop/scripts/measure-startup.mjs` (marks come from
  `src/startup-trace.ts`) and check the main-process bundle with
  `node frontend/apps/desktop/scripts/check-main-bundle-size.mjs`. The `Desktop Startup Budget` workflow runs both on
  macOS, Linux and Windows.
