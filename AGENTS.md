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
- When discussing Keyline, use [certflow for a snapshot and rain for changes over time](backend/keyline/README.md#reading-authority-diagrams). Check [Seed's graph](backend/blob/keyline.md#graph-mapping) before applying an upstream pattern.

## Review existing behavior before implementation

Before adding, changing, or reimplementing behavior, locate and review the existing implementations, callers,
tests, and relevant design decisions across the system. Search by the behavior and related concepts, not only
the requested feature name or the file being edited. Trace the active call paths; a similarly named helper or
an outdated document is not sufficient evidence.

Before editing, tell the developer where the behavior is currently owned, which other flows depend on it, and
whether the proposed work will reuse, extend, or intentionally change it. Link the relevant code and
decisions. Explicitly flag overlapping implementations, conflicting rules, or safeguards the new path could
omit, with a concrete example of the resulting behavior. Surface this before doing the work, not only in the
final report.

Prefer reusing the existing owner or extracting the common rule into an appropriate shared layer. If a
separate implementation is necessary, explain the constraint and how the implementations will stay consistent
through a shared contract and behavioral tests. Existing behavior may itself be wrong: distinguish observed
behavior from intended behavior, and make any correction explicit. Keep affected callers, tests, and
documentation aligned with the resulting decision.
