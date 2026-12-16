# PR 935: comment source identity

Captured from the production-built web app and real isolated local daemons using the same fixture database, viewport (1440×1000), and Connections panel.

- Before: PR head `036509a77f8ee561f3ec93ff81c8e73d75d5a69f` (built with a Go source overlay).
- After: the identity resolver replacing that head’s redirect walk.
- Fixture: a comment on `/source` links to `/cited`; the source document moves to `/source-moved`; a different document then reuses `/source`.
- Before shows “Unrelated replacement page”; after shows “Original discussion (moved)”.
- Recordings open Connections and expand the source document.
- No UI styles change; both captures use light mode.
