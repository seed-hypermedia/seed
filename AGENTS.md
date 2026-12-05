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
