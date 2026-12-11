# Backend Rules

- Never run `go vet` on its own. `golangci-lint` already runs `govet` with the repo's settings, and plain `go vet`
  reports checks the repo has turned off. Use only `golangci-lint` for static checks.
