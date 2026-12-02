@AGENTS.md

Claude Code loads this file, not `AGENTS.md`, so the import above is what brings the repository instructions into a
session. Keep this file a thin adapter: put rules in `AGENTS.md` or a subtree `AGENTS.md`, never here.

Subtree `AGENTS.md` files are not loaded automatically. Before writing files under a directory listed in the "Subtree
AGENTS.md Map" of `AGENTS.md`, read that subtree's `AGENTS.md`.
