# Backend Rules

- Write SQL with `dqb.Str`, with an explicit query variant for each conditional case instead of building strings.
- Write idiomatic Go, especially when working in several languages at once. Avoid patterns from other languages, above
  all Java-isms.
- Don't work around sandbox limits when running tests or code (no custom `GOCACHE` and the like) unless asked.
