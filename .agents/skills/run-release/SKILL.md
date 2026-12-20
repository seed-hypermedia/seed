---
name: run-release
description: 'Cut a production release: tag, wait for CI, write release notes, publish latest.json, post to the blog.'
---

# Run Release

Execute the release process in `hypermedia/contribute/releasing.md`. That doc is canonical for the process details; this
skill is the interactive runbook. Invoking this skill counts as explicit permission to create and push the release tag,
but confirm the version number with the user before pushing it.

## Steps

1. **Preflight**: confirm you are on `main`, the working tree is clean, and local `main` matches `origin/main`. Abort
   and report if not.
2. **Determine the version** (`YYYY.M.N`, see `hypermedia/contribute/releasing.md`): check
   `git tag --sort=-creatordate | head -5`. If the latest tag is from the current month, increment its last number;
   otherwise start at `.1` for the current month.
3. **Verify CI is green for the commit BEFORE tagging.** The release workflows gate on the same `frontend-tests` (Lint,
   unit tests, e2e), so a red commit means a doomed release run and a re-tag. Check the existing result first — a push
   to `main` already triggered `Dev - Docker Images` on this exact commit:
   `gh run list --workflow "Dev - Docker Images" --branch main --limit 5 --json headSha,status,conclusion,databaseId`
   - Green for the commit → proceed.
   - Also check the docs: the release's last job publishes `hypermedia/` to production, and a tree it refuses fails the
     release. `gh run list --workflow "Repo HM sync (hypermedia)" --branch main --limit 3` — the newest run must be
     green (it only runs on commits that touch `hypermedia/`, so it may be on an older commit). Red → fix on `main`
     first. Never tag over a red docs sync; the release workflows refuse to build in that state anyway
     (`hypermedia-check` job).
   - Red → diagnose with `gh run view <id>`; fix on `main` first, then restart at step 1.
   - Still running or missing → don't wait for it; releases are often cut in a rush. Instead run the most obvious,
     fastest checks locally and then tag. In order of cost-effectiveness:
     - `pnpm hypermedia:check` (~20 s; includes the publish's own broken-link check).
     - Root `pnpm format:check` (~1 min; the most common release-killer). The root script chains pnpm workspaces, then
       `apps/`, then `vault/` with `&&` — later groups are masked until earlier ones pass, so only the root script
       proves all of them.
     - Unit tests for packages touched since the last green CI run (e.g.
       `cd frontend/apps/desktop && pnpm exec vitest run`; `cd apps && bun test`).
     - Skip slow suites (e2e, backend, builds) — the release workflow runs full CI anyway; the local pass only exists to
       avoid tagging a commit that is dead on arrival.
4. **Validate the blog identity BEFORE tagging.** Every release is announced as a document on the Seed blog
   (`/blog/release-<version without dots>` in the Seed Hypermedia space, like
   [Release 2025.12.2](https://seedteamtalks.hyper.media/hm/z6Mko5npVz4Bx9Rf4vkRUf2swvb568SDbhLwStaha3HzgrLS/blog/release-2025122)).
   Find out now which signing key will publish it:
   `node .agents/skills/run-release/scripts/release-blog.mjs check <version>`
   - It lists the local keys that are the space's own key or a WRITER/AGENT delegate of it. One key → that is the
     identity. Several → ask the user which one.
   - Exit 1 (no usable key, the blog document is missing, or the post already exists) → stop and report. Do not tag: the
     release goes forward only once an identity that can publish the post is known. Only the user can waive the blog
     post for a release; if they do, skip step 11 and say so in the report.
5. **Confirm** the version, the commit to be tagged and the blog signing key (name and account id) with the user.
6. **Tag and push**: `git tag <version> && git push origin <version>`.
7. **Wait for the release workflows** (`Release - Desktop App`, `Release - Docker Images`) to go green:
   `gh run list --workflow release-desktop.yml`, then `gh run watch <run-id>`. Builds take tens of minutes — keep
   waiting, don't proceed early. If a workflow fails, stop and report.
8. **Draft release notes** for `<prev-tag>..<version>` following the voice, grouping, and exclusion rules in the
   `releasenotes` skill, but match the exact format of the last few published releases (`gh release view <prev-tag>`).
   Key rules from `hypermedia/contribute/releasing.md`:
   - Very short feature entries; many commits often collapse into one line.
   - No entries for regressions introduced and fixed since the previous tag — never released, users never saw them.
   - End with the `**Full Changelog**` compare link.
9. **Show the draft to the user** and apply their edits, then publish:
   `gh release edit <version> --notes-file <tmpfile> --prerelease=false --latest` (the workflow creates the release as a
   prerelease; this promotes it).
10. **Publish latest.json** so desktop auto-update sees the release: `gh workflow run "Generate latest.json (prod)"` and
    confirm the run succeeds.
11. **Post the release to the blog** with the key validated in step 4. Save the published notes
    (`gh release view <version> --json body -q .body > <notes-file>`) and write a one-sentence summary of the release
    for readers (it is the card text on the blog and the opening paragraph; `--intro` gives a longer opening):
    `node .agents/skills/run-release/scripts/release-blog.mjs publish <version> --key <name> --notes <notes-file> --summary "<sentence>"`
    Add `--dry-run` first to read the document it will publish. The script re-checks the key, publishes, and reads the
    post back from the site; the blog lists it by itself (a Query block of its children). If it fails, report the error;
    the release itself is already out.
12. **Report**: version, release URL, blog post URL and the account that signed it, and the state of each step.
