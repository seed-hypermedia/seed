# Backend Rules

- Applies to `backend/**`, except paths with more specific local rules.
- Code under `backend/util/llama-go/llama.cpp` is vendored third-party code. Don't touch unless explicitly asked.
- Use `go mod` commands for dependency changes instead of editing `go.mod` or `go.sum` directly.
- Use `dqb.Str` for SQL queries, with explicit query variants for conditional logic.
- In Go tests, use `github.com/stretchr/testify/require`.
- For bug fixes, add a failing test first when practical.
- Before finishing backend work, run:
  - `go test ./backend/...`
  - `golangci-lint run --new-from-merge-base origin/main ./backend/...`
- Run the entire set of tests. Don't bother going bottom-up — Go caches test results efficiently.
- Use `go install ./backend/...` when you just need a compile-only check.
- Never run `go vet` on its own. `golangci-lint` already runs `govet` with the repo's settings, and plain `go vet`
  reports checks the repo has turned off. Use only `golangci-lint` for static checks.
- Follow common Go-specific naming conventions, and avoid stutter in naming.
- Write idiomatic Go code. Pay extra attention to this when working in multiple languages at the same time. Avoid
  non-idomatic patterns that might be fine in other languages like TypeScript, and others. Especially avoid Java-isms.
- For coding periodic background work — avoid using `time.Ticker`. Prefer using `time.Timer`, set initial interval to 0
  if you need it to fire immediately, and then use `Reset` to reschedule it.
- Use `t.Context()` when you need a `context.Context` inside test code.
- Never try to work around the sandboxing issues when running tests or code. No custom `GOCACHE` and alike, unless
  requested.
