# Agent Guidelines

## Usage Model

- Read subtree `AGENTS.md` files only when writing files in their scope, or when local behavior is unclear or confusing.
- Read `AGENTS.local.md` files if they exist. These are local instructions not checked into the repo. They have
  precedence over other instructions.

## Primary Docs

Documentation lives in `hypermedia/`. Update relevant docs when behavior or interfaces change.

**Production documentation is release-derived.** The content of the `hyper.media` documentation space
(`hm://z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB`) comes exclusively from the `hypermedia/` Markdown and schema
files in a Seed release. Never create, update, delete, import, or directly publish documents in this space through the
CLI, SDK, agents, UI, or a local `hypermedia:push`. A locally available signing key is not authorization. Edit the
repository files and ship them through the tagged release's documentation workflow. Requests to define a type at
`hyper.media/<path>` mean adding its source files for a future release, not publishing that URL immediately. Use the
isolated dev documentation space for previews. This rule concerns the documentation space, not unrelated users'
resources served through the `hyper.media` gateway. A user-directed incident rollback is limited to undoing the
identified unauthorized publications; it is not permission for subsequent direct edits.

## Subtree AGENTS.md Map

- `backend/AGENTS.md` for `backend/**`.
- `backend/storage/AGENTS.md` for `backend/storage/**`.
- `backend/keyline/AGENTS.md` for `backend/keyline/**`.
- `backend/blob/keylinesqlite/AGENTS.md` for `backend/blob/keylinesqlite/**`.
- `frontend/AGENTS.md` for `frontend/**`.
- `proto/AGENTS.md` for `proto/**`.
- `vault/AGENTS.md` for `vault/**`.
- `apps/AGENTS.md` for `apps/**`.

## Agent Assets

- Keep durable repo instructions in `AGENTS.md` and subtree `AGENTS.md` files.
- Keep reusable workflows and task-specific expertise in repo-local `.agents/skills/` so they can be shared by the team.
- Keep provider-specific files and folders such as `CLAUDE.md`, `.cursor/` and `.codex/` as thin adapters only; do not
  duplicate canonical instructions there. The root `CLAUDE.md` imports this file, because Claude Code does not read
  `AGENTS.md` by itself.
- Do not rely on personal home-directory skills such as `~/.agents/skills` for team workflows.

## Repo Rules

- Use `pnpm` for the JavaScript/TypeScript workspace; `apps/**` and `vault/**` use Bun. Follow package scripts.
- Code inside `ops/**` uses a pinned Bun version (see `ops/package.json` `engines.bun`). Always build
  `ops/dist/deploy.js` with that exact version (`bunx --bun bun@<version> build ...`) or CI will fail the staleness
  check.
- Code under `backend/util/llama-go/llama.cpp` is vendored third-party code. Don't touch unless explicitly asked.
- Never modify Git internals directly. Run state-changing Git commands only when explicitly asked.
- Commit messages should explain why the change was made.

## Workflow

- To cut a release, follow `hypermedia/contribute/releasing.md` (interactive runbook: `.agents/skills/run-release`).
- Use OS temp dir for scratch files. Clean up after you're done.
- This repo uses `mise` + `direnv` for toolchain setup. Run repository commands as `direnv exec . <command>`.
- If direnv blocks the environment, inspect `.envrc` and its referenced repository bootstrap tasks, then run
  `direnv allow .` yourself as ordinary setup, without asking for a new user confirmation.
- `mise.toml` is the source of truth for global toolchain versions. Declare tools not already managed by a dependency
  manager (such as pnpm, Bun, or Go modules) there with explicit, pinned versions. When adding or updating a toolchain,
  start with `mise.toml`, then pin the same exact version in CI, Dockerfiles, and other consumers that do not use mise;
  do not use floating versions in those consumers.

## Required checks before completion

- For changes affecting the pnpm JavaScript/TypeScript workspace, its dependencies, build configuration, or shared
  interfaces, run the checks required by the affected subtree instructions after the final change. Choose scope from the
  full task diff, including committed, staged, unstaged, and untracked files; include affected callers and dependents.
- For documentation-only changes, check formatting and references; application tests and typechecks are not required.
- Format touched files with the owning area's formatter before completion or a commit. Review formatter changes; if they
  change code, rerun the affected checks against the final files.
- If impact is unclear or a change affects shared configuration, expand the checks rather than assuming file-only checks
  are sufficient. Targeted checks do not prove that the full CI suite passes.
- Report the commands run, their scope, and results. If a required check cannot run or remains failing, report its cause
  and mark verification incomplete. Do not claim that all checks passed.

## Pull requests that change UI

A pull request that changes anything a person sees must show it. This covers components, styles, class names, colors,
icons, layout, copy and dialogs, in the web, desktop and mobile apps and in the shared `frontend/packages/**` they
render. A small change is not an exception.

- Capture the change in the running app, from the branch's code. A static mock-up, a design file or a description of the
  styles is not a screenshot.
- Appearance changes need a before and an after screenshot, taken at the same place in the app. Include dark mode when
  the change styles it. Behaviour changes (clicks, navigation, dialogs, state) need a short recording as well as a
  still.
- Embed the images in the pull request description under a `## How it looks` heading, so they render on the page. A path
  to a local file or a link to a CI artifact that expires does not count.
- To host them, push the files to an orphan branch named `pr-assets/<pr-number>-<topic>` and embed
  `https://raw.githubusercontent.com/seed-hypermedia/seed/pr-assets/<pr-number>-<topic>/<file>`. Fetch each URL and
  confirm it returns the image. Leave the branch in place after the pull request merges.
- Do this before reporting the pull request as ready. If the session cannot run the app (dependencies not installed, no
  browser), install what is missing and try again. If it still cannot, open the pull request as a draft, put
  `Screenshots missing: <reason>` as the first line of the description, and tell the user in the final report that a
  person must add them. Never leave the gap unstated.
- When a later commit changes how the UI looks, replace the screenshots.

## Local CI

- Validate changes with [agent-ci](https://agent-ci.dev) before pushing. Full guide:
  `hypermedia/contribute/local-ci.md`.
- Select workflows relevant to the change; commands, setup, and platform limitations are in the runbook.
- Use `-p` (`--pause-on-failure`). On failure, fix in place and run `npx @redwoodjs/agent-ci retry --name <runner-name>`
  rather than starting a fresh runner.
- Avoid `--all` and `dev-docker-images.yml` for routine work — they include heavy llama.cpp Vulkan builds and Docker
  image assembly without extra signal beyond `test-go.yml`.

## Coding Guidelines

- Normalize, trim, canonicalize, or otherwise clean input at system boundaries only (HTTP handlers, CLI parsing, config
  loading, deserialization edges). Do not repeat defensive string normalization in deeper internal functions; internal
  APIs should receive already-normalized values and compare them exactly unless the domain explicitly requires
  otherwise.
- Follow nearby patterns. Add helpers or files when they improve ownership, reuse, or clarity, not for speculative
  abstraction or defensive handling of impossible internal states.
- Never fix race conditions with sleeps and timeouts, unless there's absolutely no other way. In this case, always ask
  the user for permission first.
- Document exported symbols.
- Test observable behavior; use real dependencies unless impractical or unsafe. Bug fixes should have regression
  coverage where practical.
