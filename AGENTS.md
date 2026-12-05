# Agent Guidelines

Checks enforce most repository rules. This file holds only what they cannot catch.

- Run repository commands as `direnv exec . <command>`; the toolchain comes from `mise.toml`. If direnv blocks, run
  `direnv allow .` yourself.
- Before finishing, run `direnv exec . node scripts/check-changed.mjs`; it runs the checks every changed file needs.
  Report what it ran and the result. If a check cannot run or still fails, say so and do not claim the work is verified.
- Run state-changing Git commands only when asked. Never modify Git internals.
- Never create, update or delete documents in the hyper.media documentation space
  (`hm://z6MkfzKMhF9k1oPaQsShWAg8xJzbWf5kaZgn1MkeZvhcAsmB`) by any means; a local signing key is not authorization. Its
  content comes only from `hypermedia/` in a tagged release. A request to define something at `hyper.media/<path>` means
  adding its source files there for a future release.
- `AGENTS.local.md` files, if present, are local instructions and take precedence.
- A directory with its own `AGENTS.md` has rules for files under it; read it before editing there.

## Judgment

- Documentation lives in `hypermedia/`. Update relevant docs when behavior or interfaces change.
- Clean input at system boundaries only (HTTP handlers, CLI parsing, config loading, deserialization). Internal APIs
  take normalized values and compare them exactly.
- Follow nearby patterns. Add helpers or files when they improve ownership, reuse or clarity, not speculatively.
- Never fix a race with sleeps or timeouts. If there is truly no other way, ask first.
- Document exported symbols.
- Test observable behavior with real dependencies where practical. Bug fixes get a regression test.
- Commit messages explain why the change was made.
- Put scratch files in the OS temp dir and clean them up.
- Verify UI changes in the running app. A pull request that changes UI needs before and after screenshots; CI checks the
  description and explains how to host them.
- Before pushing, validate the relevant workflows locally with agent-ci (`hypermedia/contribute/local-ci.md`); avoid
  `--all` and `dev-docker-images.yml`.
- To cut a release, use the `run-release` skill.
