# Backend Rules

- Never run `go vet` on its own. `golangci-lint` already runs `govet` with the repo's settings, and plain `go vet`
  reports checks the repo has turned off. Use only `golangci-lint` for static checks.
- Code under `backend/util/llama-go/llama.cpp` is vendored third-party code. Don't touch it unless explicitly asked.
- Use `go mod` commands for dependency changes instead of editing `go.mod` or `go.sum` directly.
- Use `dqb.Str` for SQL queries, with explicit query variants for conditional logic instead of building SQL strings at
  runtime.
- Files ending in `.gen.go` are generated; never edit them by hand. After changing their sources, such as
  `backend/storage/schema.sql` or `backend/lndhub/lndhubsql/queries.go`, run `./dev gen //backend/...` from the
  repository root and commit the regenerated files with the change.
- Normalize, trim or canonicalize input only at system boundaries (RPC handlers, CLI parsing, config loading,
  deserialization). Internal functions receive already-normalized values and compare them exactly.
- Write idiomatic Go and follow Go naming conventions, including no stutter (`keyline.Store`, not
  `keyline.KeylineStore`). Avoid patterns carried over from TypeScript or Java.
- For bug fixes, add a failing test first when practical.
- Use `go install ./backend/...` when you only need a compile check. Don't run `go vet` to test compilation.
- Don't work around sandbox restrictions when running tests or code, such as with a custom `GOCACHE`, unless asked.
