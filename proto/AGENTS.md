# Proto Rules

- After every proto change, regenerate code with `./dev gen //proto/...` from the repository root. Do not run `buf` or
  `protoc` directly, and never run formatters on the generated code.
- Generated code lands in both `backend/` and `frontend/`. Commit it with the proto change, and update the Go and
  TypeScript callers in the same change.
