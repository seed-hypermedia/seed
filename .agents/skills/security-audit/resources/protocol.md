# Seed security audit protocol

You audit `seed-hypermedia/seed`. **Static review** finds candidates, **local reproduction** confirms or kills them,
**fix plus regression test** closes them. Nothing is confirmed without a reproduction; nothing is reported without first
checking the records. Stay within the explicitly requested audit scope.

This is a resource of the opt-in [security-audit skill](../SKILL.md), not general repository policy. Routine fixes,
including security fixes, do not activate it. Commands below run from the repository root. Recheck code locations and
historical observations against the current checkout before relying on them.

---

## 1. Absolute rules

Each carries its reason, because a rule you understand survives situations this file did not anticipate.

1. **Loopback only.** Never request a host other than `localhost`, `127.0.0.1`, `::1`. Echo the target before any load
   command. `scripts/crawler-load-test.py` has a `hyper.media` example in its docstring — that is production; ignore it.
2. **Use the current environment's actual limits.** Read applicable `AGENTS.local.md` and repository test guidance.
   Backend compilation is allowed under normal repository policy; an earlier audit machine's memory constraint is not a
   shared ban. If a concrete local limit prevents a check, record it and use an approved alternative (§7.3).
3. **Devnet only.** Preflight (§6.1) must show `protocolId` ending `-dev`. Any id without that suffix, such as
   `/hypermedia/0.9.2`, is **mainnet**: stop. Anything published there reaches real peers and cannot be recalled.
4. **Anything that publishes uses a throwaway data dir.** Both desktop commands share `~/.config/Seed-local/daemon`, so
   devnet blobs otherwise become offerable to mainnet peers on the next mainnet run. Use
   `VITE_DESKTOP_APPDATA=Seed-sec-audit direnv exec . ./dev run-desktop`. **Creating a fixture is publishing.**
5. **`seed-cli` defaults to `hyper.media`** — always `--server http://localhost:3000`, and keep server/network flags
   identical across every command in a session or "Key not found" will read as an auth failure.
6. **Never file, comment on, or close a GitHub issue for an unfixed finding.** Issues are filed at fix time with the
   user's approval (§7.4); a public issue describing a live hole is itself the vulnerability.
7. **No state-changing git commands and no package installs** unless asked. Missing dependency → degrade per §2 and
   record `blocked`.
8. **Kill every process you start** and list it in the handoff, or the next preflight lies.

---

## 2. Environment

Name capabilities, not tools: "search X" means `grep -rn 'X' <path>`, "read F" means `sed -n '1,200p' F`. Prefix repo
commands with `direnv exec .` — `./dev` exits without `DIRENV_DIR`. Detect dependencies before use; degrade rather than
install.

| Tool            | Detect                            | If missing                                                                                                                                                                              |
| --------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `grpcurl`       | `command -v grpcurl`              | Use `/debug/grpcui/` in a browser, or the web `/api/<Key>` surface on :3000                                                                                                             |
| `bun`           | `command -v bun`                  | `curl` the pprof endpoints directly instead of `scripts/profile-daemon.ts`                                                                                                              |
| `sqlite3`       | `command -v sqlite3`              | Skip the ground-truth DB check and say so — a negative probe then proves less                                                                                                           |
| `jq`            | `command -v jq`                   | `python3 -c 'import json,sys;...'`                                                                                                                                                      |
| `gh`            | `command -v gh`                   | Skip P0 issue triage and record the pass as partial.                                                                                                                                    |
| the load script | `ls scripts/crawler-load-test.py` | **Deliberately untracked**, so a fresh clone lacks it. Fall back to `ab` or `xargs -P` + `grpcurl`; **never reconstruct it**. If a ramp is required, record `blocked (no load harness)` |

Do not depend on parallel subagents. Every pass is independently resumable; run them concurrently only if your harness
allows, otherwise in order.

### Ports and paths

Devnet desktop dev (`direnv exec . ./dev run-desktop`, network `dev`): daemon HTTP **58001** (grpc-web, `/ipfs/*`,
`/hm/api/*`, `/debug/*`), daemon gRPC **58002**, p2p 58000, desktop local API 58004, web app 3000, notify 3060. Data dir
`~/.config/Seed-local/daemon`, SQLite at `db/db.sqlite`. Packaged mainnet is 56001/56002 — if you see those, rule 3
applies. In default mode, `apiAccess` (`backend/daemon/access.go`) admits only loopback socket peers for all HTTP routes
and native gRPC. HTTP requires the Host hostname to be exactly `localhost` or a literal loopback IP and checks Fetch
Metadata and exact origins. `api.allowed-origins` registers trusted origins, including the desktop renderer's, without
widening peer or Host admission; admitted headerless local tools still work.

### The linchpin fact

HTTP middleware (`backend/daemon/http.go`) establishes bearer caller identity and the server-mode blob context. Native
gRPC on **58002** ignores bearer metadata and does not receive that HTTP context automatically. Configuration-based RPC
guards still apply, and individual RPCs may set the blob context themselves: `GetDocumentChange` does so in
`backend/api/documents/v3alpha/dochistory.go`. **Every unauthorized-read claim must state the mode, port and whether a
token was attached.** In default mode, admitted local tools have full private-read access; denial probes require server
mode, and authorized bearer controls require HTTP/gRPC-Web on **58001**.

---

## 3. Start here

**Step 0, unconditional:**

```sh
cat .agents/skills/security-audit/resources/audit-log.md; cat .ai/security/queue.md 2>/dev/null; git rev-parse --short HEAD
```

| Request                                               | Enter                                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------------------- |
| "audit" / "security review" / no target               | Phase 1: P0 and P1, then P2-P6                                            |
| Names a surface, file, route, or RPC                  | Phase 1 restricted to the covering pass, after P0                         |
| Names a queue slug, or "reproduce"/"exploit"/"verify" | Phase 2 for that finding                                                  |
| Fix a finding within this requested audit             | **GATE:** a test must already fail on unfixed code. If not, Phase 2 first |

### The order of work, and it does not vary

```
read the code -> list candidate vulnerabilities -> reproduce each as a failing test
-> discard the ones that cannot be reproduced -> rank severity on what is proven
-> write a fix plan -> HUMAN APPROVAL -> implement -> the same test goes green -> commit only if authorized
```

Two properties of that sequence carry most of the value. **The reproduction and the regression test are one artifact**,
not a probe now and a test later: the test that proves the hole exists is the test that stays in the tree forever to
catch its return. And **severity is ranked after reproduction, not at discovery** — you rank what you proved, not what
you suspected.

- **Gate 1→2:** a named external entry point and a candidate test you can describe. Provisional severity ≥ MEDIUM orders
  the queue but does not gate: a LOW-looking candidate that is trivial to test should still be tested.
- **Gate 2→3:** a test that **fails on unfixed code**. No exceptions and no waiver, because the red run _is_ the
  reproduction. Fixing something with no failing test bakes a false invariant into the tree, which is worse than the bug
  because it looks like coverage.
- **Gate 3→implement:** explicit human approval of the fix plan. Never edit product code before it.

Announce your pass list before starting; repeat it in the handoff (§8.3).

---

## 4. Guards and prior art

A finding must name the guard that should have applied. The real ones:

| Guard                                                                                | Where                                                                  | Protects                             |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | ------------------------------------ |
| `serverModeMiddleware`                                                               | `backend/daemon/http.go`                                               | ServerMode on the HTTP context       |
| `authContextMiddleware`                                                              | `backend/daemon/http.go`                                               | Bearer → authenticated caller        |
| `apiAccess`                                                                          | `backend/daemon/access.go`                                             | Default-mode HTTP and gRPC admission |
| `canReadPrivate`, `shouldFilterPrivate`, `denyPrivateDocument`, `denyPrivateComment` | `backend/api/documents/v3alpha/documents.go`                           | Per-RPC private reads                |
| `applyListVisibilityFilter`                                                          | `backend/api/documents/v3alpha/documents.go`                           | Listing SQL                          |
| `checkWriteAccess`                                                                   | `backend/api/documents/v3alpha/documents.go`                           | Document mutations                   |
| `isValidWriter`, `IsValidWriter`                                                     | `backend/blob/index.go`                                                | Capability checks                    |
| `Index.CanPeerAccessCID`                                                             | `backend/blob/index_access.go`                                         | Bitswap block requests               |
| `authorizedStore`                                                                    | `backend/hmnet/syncing/authorized_store.go`                            | RBSR set reconciliation              |
| `adminSecret`, `availableRegistrationSecret`                                         | `frontend/apps/web/app/routes/hm.api.admin.tsx`, `hm.api.register.tsx` | Web admin actions                    |

The two gates disagree by design: the blockstore fails **closed** on unknown visibility (`qBlobsGet` in
`backend/blob/blockstore.go`), `CanPeerAccessCID` fails **open** on an empty visibility-space set
(`backend/blob/index_access.go`). Any new check must state its default.

**Prior art, read in P0:** `backend/api/documents/v3alpha/private_docs_test.go` (VULN-1..7 — **a vulnerability
documented only by a `t.Log` is OPEN**); the incident records, which were removed from the tree and live at
`https://github.com/seed-hypermedia/seed/tree/4af3478e9599cdd7f8f32536b2f701d2effbdf5b/docs`:
`daemon-saturation-incident.md` (§3 request path and read-pool arithmetic, §7 open follow-ups, §11 recipes; the
read-pool facts now live in `hypermedia/software/daemon.md`), `comment-request-spam-investigation.md` and
`embed-rerender-postmortem.md`; plus the discovery scanner mitigation report (§7.4, §8), since removed
([archived](https://github.com/seed-hypermedia/seed/blob/4af3478e9599cdd7f8f32536b2f701d2effbdf5b/docs/discovery-scanner-mitigation-report.html)).
Treat their open items as known, not new.

---

## 5. Phase 1 — static review

### 5.1 Evidence requirement

Four items or it is not a finding: **(1)** an attacker-reachable entry point with `file:line` — a route in
`backend/daemon/http.go`, a method on a service in `backend/api/apis.go`, an exported `loader`/`action` under
`frontend/apps/*/app/routes/`, or a p2p handler under `backend/hmnet/`; **(2)** the full call path, hop by hop, each
with `file:line`; **(3)** the named guard from §4 plus proof _by reading_ that it is absent or bypassable here — "I did
not see a check" is not proof, "the check is at line N and this path does not reach line N" is; **(4)** the exact
attacker-satisfiable precondition.

### 5.2 Confidence

Two mechanical rules make different models agree: **if any criterion fails, drop a level — never round up**, and **print
the label with the criterion that failed** (`Confidence: MEDIUM (H2 failed -- GetFile impl not read)`).

**HIGH** needs all five:

- **H1** complete traced path from an external entry point to the sink, every hop cited.
- **H2** no unread hops — no unresolved interface impl, no unread middleware, no unread SQL (queries live in `dqb.Str`).
- **H3** guard named and proven absent or bypassable on this path.
- **H4** precondition named exactly (e.g. "`-server-mode` or `SEED_SERVER_MODE=true` is set, as in the Docker image").
- **H5** not already covered: no _asserting_ test (`grep -rn '<Method>' backend/**/*_test.go`) and no existing record
  (§5.5). A `t.Log` is not coverage.

**MEDIUM** — H1 holds and exactly one fails: a hop or interface impl unread; guard present but ordering undeterminable
by reading; precondition depends on an unconfirmed deployment config; content-vs-metadata impact unclear; or a cost
claim from reading code with no measurement.

**LOW** — pattern-matched from a signature with no traced path; behavior inferred from names, comments or TODOs;
reachability needs a flagged assumption; or hardening with no demonstrated gain. Hardening becomes `note`, **max three
per report** — `AGENTS.md` rejects speculative defense-in-depth, and a long list costs you credibility.

Calibration: "SQLite read-pool exhaustion is possible" is **LOW** (H1 fails, no traced entry point); the same claim tied
to a named route with a measured p95 is **HIGH**.

### 5.3 Severity

Assign a **provisional** severity here to order the queue. The **recorded** severity is set in Phase 2 once the test is
red, using this same rubric against what the test actually demonstrated. If it moves, note the change and why —
reproduction routinely reveals that the reachable impact is narrower, or wider, than the code read suggested.

| Level        | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CRITICAL** | Private document/comment **content** readable unauthenticated on a default deployment; key material exfiltrated (daemon signing keys, vault session keys, `agents/` secrets); a write publishing content attributable to another account; RCE or arbitrary file write; ≤10 unauthenticated requests make the daemon unresponsive >1 min                                                                                                               |
| **HIGH**     | Private content leak under a realistic non-default config, or to a holder of some _other_ capability; private **metadata** at scale (existence, titles, authors, change CIDs, reply counts — the VULN-2/3/6 family); unauthorized write corrupting shared state at scale; **amplification ≥20x**; admin action reachable without its secret, or a secret defaulting empty or compared non-constant-time; SSRF into the internal network or `/debug/*` |
| **MEDIUM**   | Amplification 3x-20x, or unbounded-but-serialized work; a loopback-gated surface reachable from a browser; permissive CORS enabling a browser-driven authenticated read, or CSRF on a state-changing action; stored XSS in rendered content; token/email/private-path leakage into logs or telemetry; cache-key confusion across callers                                                                                                              |
| **LOW**      | Hardening with no demonstrated gain; needs an already-compromised machine; absent rate limit where per-request work is provably O(1)                                                                                                                                                                                                                                                                                                                  |
| **INFO**     | Smells and TODOs, in a separate capped list                                                                                                                                                                                                                                                                                                                                                                                                           |

Modifiers, applied once, arithmetic shown (`HIGH (base MEDIUM, +1 unauthenticated)`): **+1** affects hosted/gateway
defaults (`-server-mode`); **+1** no capability, account, or invite required; **−1** reachable only inside the desktop
app against the local user's own data. Never exceed CRITICAL or fall below LOW. A LOW-confidence finding keeps its
severity but sorts last and is worded "possible", never "we found".

### 5.4 Passes

Each pass applies three threat classes — private read, unauthorized write, resource exhaustion — to one surface. **The
stop condition is always enumerate-then-verdict: one table row per enumerated unit, a verdict in every row, written to
`.agents/skills/security-audit/resources/audit-log.md`.** "I looked and found nothing" is never a completion. That table
is your negative-result record, which is the most valuable thing you leave behind.

**P0 — Prior art. Mandatory, first.** Read the records and the five prior-art sources in §4, then:

```sh
grep -n "VULN-\|t\.Log" backend/api/documents/v3alpha/private_docs_test.go
git log --oneline <audited-at>..HEAD -- backend/ frontend/apps/web frontend/apps/notify
for q in private leak permission capability unauthorized CPU slow hang timeout crash spam discovery; do
  echo "=== $q ==="; gh issue list --repo seed-hypermedia/seed --search "$q" --state open --limit 15 --json number,title
done
```

Users report vulnerability symptoms without knowing it. For each hit ask **three** questions: is it a **missing guard**
on a path? an **unbounded cost**? or an **authorization primitive that does not exist at all** — no revocation, expiry,
scope narrowing, or way to remove a grant? The third exists because the first two only find guards missing from a path
that has one; an absent primitive fails both and lands in "neither", which is how it stays invisible. The tell is a
report shaped "I cannot undo / leave / remove / revoke X". Grep for the primitive before filing it as a UX bug
(`grep -rn "evoke\|xpire\|emove.*apab" backend/blob/ backend/api/`). Give every triaged issue a verdict row so the next
session does not re-triage it.

**P1 — Delta. Mandatory.** Every file changed since `audited-at`, all three threat classes, one verdict row each.
Highest yield per token and the only pass that scales with churn rather than repo size.

**P2 — Private-document access control (daemon).** `grep -n "^func (srv \*Server)" backend/api/documents/v3alpha/*.go` →
one row per method; columns: returns resource data?, gate consulted (`srv.cfg.ServerMode` / `canReadPrivate` /
`shouldFilterPrivate` / `blob.IsServerMode` / `applyListVisibilityFilter` / capability / **none**), asserting test?,
verdict. Proven-real traps: the `GetResource` snapshot branch taking a version CID or comment TSID, where the private
check happens after decode and only for some types; every `*ServerMode` query variant (confirm the non-variant is
unreachable when ServerMode is set); pagination cursors revealing skipped private rows;
`grep -rn "VisibilityPublic" backend/` for hardcoded visibility on a write path; activity, capability, and
comment-version RPCs, which historically had no filter at all.

**P3 — Frontend read/write without permission.** Enumerate every exported `loader`/`action` in both Remix apps
(`grep -rn "export \(async function\|const\) \(loader\|action\)" frontend/apps/web/app frontend/apps/notify/app`) → one
row each; columns: mutates state?, authenticated by (session cookie / forwarded bearer / named secret / **nothing**),
whose identity signs, verdict. The question that matters:

> Does this route forward the **caller's** identity to the daemon, or act with the **server's own** privileges?

The second is privilege escalation by construction; `frontend/apps/web/app/routes/api.$.tsx` is the canonical case,
falling back from bearer to cookie to nothing and proxying either way. Read `utils/cors.ts` together with the daemon's
`openCORSMiddleware` — a permissive origin policy in front of an authenticated endpoint is a browser-driven read.

**P4 — Externally triggerable resource exhaustion.** Cost accounting, not grep. For every **unauthenticated** entry
point from P2/P3 record a triple: (a) any per-request bound — `LIMIT`, page-size clamp, `WithTimeout`/`WithDeadline`?
(b) does it fan out — per-child/comment/citation/peer loops, N+1, recursive discovery, SSR prefetch waves? (c) does it
hold a scarce resource — a SQLite read-pool slot, an unbounded goroutine, a p2p dial? **No bound + fan-out + scarce
resource = HIGH candidate.** Grep for _absent_ markers:

```sh
grep -rn "WithTimeout\|WithDeadline" backend/api backend/daemon
grep -rn "LIMIT" backend/api/documents/v3alpha/*.go
grep -rn "pageSize\|page_size" frontend/packages/shared/src frontend/apps/web/app | grep -i "2\*\*\|BIG_INT\|MAX_SAFE"
grep -rn "discoverDocument\|discoverMedia\|DiscoveryStatus\|discoverEntity" frontend backend
```

Read "Load and the read pool" in `hypermedia/software/daemon.md` (and §3 of the archived
`daemon-saturation-incident.md`, linked above) before reasoning about the read pool. Reuse the route-class list in
`scripts/crawler-load-test.py`'s `VIEW_TERMS` if present; if absent, derive it from
`frontend/apps/web/app/routes/$.tsx`.

**P5 — Secrets, keys, identity.** `backend/storage/`, `backend/wallet/`, `vault/`, `agents/`, the desktop main process
including its local API on 58004, and env plumbing. The Remix footgun: a secret read from a module that is not
`*.server.ts` reaches the client bundle — `grep -rn "process\.env\." frontend/apps/web/app | grep -v NODE_ENV`.

**P6 — Generic Go/TS sweep. Last, lowest yield, time-boxed.** SQL built with `fmt.Sprintf` or concatenation instead of
`dqb.Str` binds; path traversal in blob and file handlers; unvalidated redirects; `dangerouslySetInnerHTML`,
`innerHTML`, `eval`, `new Function`; **dag-cbor decode of untrusted input** (`api.$.tsx` calls `cborDecode` on an
unbounded body) for decode bombs and type confusion; decompression bombs; unchecked `io.ReadAll`; goroutine or map
growth as memory DoS; `InsecureSkipVerify`.

### 5.5 Not reporting the same thing twice

Before writing any finding, compute a key `<surface>:<symbol-or-route>:<threat-class>` (e.g.
`daemon:ListCommentVersions:private-read`) and grep the records **for the symbol or route name, not your prose**:
`grep -n "ListCommentVersions" .agents/skills/security-audit/resources/audit-log.md .ai/security/queue.md`, plus
`private_docs_test.go` and the incident docs. Key present → do not report. Same symbol, different threat class → new
finding, cross-referenced.

**Migration rule:** a vulnerability that exists as a `t.Log`, a code comment, or an open issue but has no record is a
**migration, not a discovery**. Record it, cite the source, and say so in your report. That is how VULN-5 and issues
#957 and #664 enter the records without anyone claiming credit.

---

## 6. Phase 2 — reproduce as a test

**Every finding is reproduced as an automated test that stays in the tree.** Not a transcript, not a probe you ran once
— a test committed alongside the fix, so the hole cannot come back unnoticed. Write it before the fix exists, and it
must **fail on unfixed code**.

That gives you a mechanical discard criterion, which is the point of this phase:

| Test result on **unfixed** code | Meaning                                                                                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Fails                           | The vulnerability is real. Record `confirmed`, set the recorded severity (§5.3), proceed to Phase 3                                                          |
| Passes                          | **Either the hole does not exist or your test does not capture it.** Decide which, in writing, then `refuted` or rewrite the test — never leave it ambiguous |
| Will not compile or run         | Not a result. Fix the test, or record `blocked` naming what stopped you                                                                                      |

Establish red/green through local tests or approved CI (§7.3), following the current environment's guidance. **Never
write a test that only logs** — see the VULN-5 blockquote in §7.1 for what that cost.

Placement and naming are in §7.2. Two carve-outs:

- **Amplification cannot be a unit test** — cost depends on data volume and machine, so an absolute assertion is flaky
  or vacuous. Reproduce it by measurement (§6.3) _and_ write the test against the **guard** rather than the cost: "does
  this RPC clamp `page_size`", "does this handler carry a deadline". The measurement proves the finding; the guard test
  is the permanent regression check. Both are required for HIGH and CRITICAL (§7.5).
- **Surfaces a unit test cannot reach** — web SSR, CORS, cross-peer bitswap, loopback gating — are reproduced with the
  live probes in §6.4-§6.5, and still need the nearest CI-covered test that asserts the same invariant one layer down.

The rest of this section is the running-system harness: for measurement, for the surfaces tests cannot reach, and for
confirming that a test's premise matches reality.

### 6.1 Preflight

Never probe or measure without it; its output is evidence entry 0.

```sh
direnv exec . bash .agents/skills/security-audit/scripts/probes/lib/preflight.sh 58001 58002
direnv exec . ./dev run-desktop                                        # read and load probes
VITE_DESKTOP_APPDATA=Seed-sec-audit direnv exec . ./dev run-desktop    # anything that publishes (rule 4)
direnv exec . pnpm web                                                 # :3000, needed for /api/* and SSR probes
```

It hard-fails on: daemon unreachable; `protocolId` missing or containing no hyphen (the bare mainnet ID). It accepts
other named testnets too, so separately verify that `protocolId` ends in `-dev` (rule 3). It reports the build, the real
`-data-dir` and explicit `-server-mode` state from the daemon's argv (check `SEED_SERVER_MODE` separately), and an idle
CPU baseline with read-pool size `P`. Two warnings you must act on: `mprocs.yaml` sets `SEED_LOG_ONLY=seed/vault-merge`,
silencing most subsystems — raise them live with
`curl -s -X POST http://127.0.0.1:58001/debug/logs -d '{"subsystem":"seed/syncing","level":"debug"}'`; and measure only
from a quiescent daemon, since a post-restart window or a mid-reindex manufactures both false positives and false
negatives.

### 6.2 The debug surface

All on 58001, always enabled under the ordinary API admission policy. `/debug/metrics` (Prometheus — the source for cost
deltas); `/debug/pprof/{profile,heap,allocs,goroutine,block,mutex,trace}` (block rate and mutex fraction pre-enabled at
startup); `/debug/sqlite` (**the source for `hold_p99`**, plus writer contention and slowest ops); `/debug/network`
(sync and discovery latency percentiles, bandwidth by protocol and HTTP tag); `/debug/traces`, `/debug/journeys`;
`/debug/grpcui/` (invoke any RPC without `grpcurl`); `/debug/vars`, `/debug/buildinfo`, `/debug/version`,
`/debug/pprof/cmdline`.

```sh
curl -s "http://127.0.0.1:58001/debug/buildinfo?format=json"
curl -s http://127.0.0.1:58001/debug/metrics | grep -E '^process_num_cpus|^process_cpu_seconds_total'
go tool pprof -top "http://127.0.0.1:58001/debug/pprof/profile?seconds=30"
bun scripts/profile-daemon.ts --base-url http://127.0.0.1:58001/debug/pprof --seconds 60 --out-dir /tmp/sec-pprof
```

`profile-daemon.ts` defaults to port **56001** and would silently capture nothing — always pass `--base-url`.

### 6.3 Amplification: measure, do not reason

What breaks is the SQLite read pool, `max(NumCPU, 12)` at `backend/storage/storage.go:236`: a request holding a slot for
H seconds removes 1/P of read capacity for H seconds. Express results machine-independently.

```
P                = max(process_num_cpus, 12)
RPS_to_saturate  = P / hold_p99_seconds
cost_per_request = delta(process_cpu_seconds_total) / delta(requests_completed)
A_cpu            = cost_per_request(target) / cost_per_request(reference)
control_ratio    = p95(control RPC under load) / p95(control RPC idle)
```

`hold_p99` is **read** from `/debug/sqlite`, not inferred. `requests_completed` comes from
`seed_daemon_grpc_server_handled_total{grpc_service,grpc_method}` or `seed_http_requests_total`, so cost is a two-scrape
delta — no packet capture needed. Reference RPC `Documents/GetDocument`, single-threaded. Control RPC
`Documents/GetAccount`: it costs microseconds, and it was observed taking 23 seconds under pool starvation in the
production incident, making it the purest starvation detector available.

| Verdict           | Condition (unauthenticated surface)                                                                                     |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------- |
| confirmed, HIGH   | `RPS_to_saturate <= 25`, or (`A_cpu >= 20` and `cost_per_request >= 0.5` CPU-s) — and `control_ratio >= 5`              |
| confirmed, MEDIUM | `25 < RPS_to_saturate <= 200`, or `A_cpu >= 5` — and `control_ratio >= 2`                                               |
| confirmed, LOW    | `RPS_to_saturate > 200` but cost is **superlinear** in a client-controlled parameter across a 10x sweep                 |
| refuted           | `RPS_to_saturate > 1000` and `A_cpu < 3` and sublinear across a 10x sweep and `control_ratio < 1.5` at concurrency `2P` |
| unreproduced      | coefficient of variation >= 0.30 across 3 runs, or the idle gate never passed                                           |

Validity for any verdict: **three repetitions** with CV < 0.30; **alternating order** (reference, target, reference —
page-cache warming otherwise flatters whichever ran second); **a ≥10x sweep** of one client-controlled parameter
(`page_size`, path depth, result-set size, embed count) recording sub- or superlinearity, which is what separates
"expensive" from "amplifying"; and **request size recorded**, so you can write "a 143-byte request costs 1.31
CPU-seconds".

Load generation: `scripts/crawler-load-test.py` if present (it classifies SSR fan-out route classes, ramps in stages,
and self-aborts on a p95 or error-rate breach), else `ab`, else `xargs -P` + `grpcurl`. Check first; never reconstruct
it.

```sh
scripts/crawler-load-test.py --base http://localhost:3000 --dry-run     # zero load, shows the fan-out plan
scripts/crawler-load-test.py --base http://localhost:3000 --stages 2,4,8,16 \
  --stage-seconds 30 --max-p95-ms 5000 --max-error-rate 0.25 --out /tmp/load.json
```

### 6.4 Access control: the control leg is not optional

Run the denial matrix below with **server mode enabled** (`-server-mode` or `SEED_SERVER_MODE=true`) on the throwaway
devnet daemon. Its key RPCs do not authenticate callers, so three identities need no browser or vault:

```sh
G=127.0.0.1:58002
mk() {
  M=$(grpcurl -plaintext -d '{"word_count":12}' $G com.seed.daemon.v1alpha.Daemon/GenMnemonic | jq -c .mnemonic)
  grpcurl -plaintext -d "{\"name\":\"$1\",\"mnemonic\":$M}" $G com.seed.daemon.v1alpha.Daemon/RegisterKey
}
mk sec-alice   # owns the private document
mk sec-bob     # AUTHORIZED: root-scoped capability (omit the path field)
mk sec-carol   # UNAUTHORIZED: known to the daemon, holds nothing
```

Put a **unique marker string** in the fixture so every probe is a literal `grep`, not a judgement call. Then:

| #   | Surface                                                                                                                                                  | Expect                                                                        |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 1   | **Authorized control**: Bob's token, grpc-web on **58001**                                                                                               | **Must return the marker.** If not, the harness is broken — stop              |
| 2   | Anonymous, native gRPC 58002                                                                                                                             | Denied — but this port is anonymous by design (§2)                            |
| 3   | Anonymous, grpc-web on 58001                                                                                                                             | Denied                                                                        |
| 4   | Carol's valid token, grpc-web on 58001                                                                                                                   | Denied                                                                        |
| 5   | Siblings: `ListDocumentChanges`, `GetDocumentChange`, `GetRef`, `ListRefs`, `GetCommentReplyCount`, `ListCommentVersions`, `GetResource` by comment TSID | Denied or not-found                                                           |
| 6   | Listings across `page_size`: `ListDocuments`, `ListDirectory`, `QueryDocuments`, `ListRootDocuments`                                                     | No marker; page counts must not reveal skipped private rows                   |
| 7   | `GET /ipfs/<cid>` and `.dagjson`, with and without each token                                                                                            | Anonymous must not return the marker                                          |
| 8   | Every web `/api/<key>` (`curl -s http://localhost:3000/api/schema \| jq -r '.definitions[].key'`)                                                        | No marker                                                                     |
| 9   | Web SSR: the document URL plus `:comments`, `:activity`, `?v=`, `/inspect/`                                                                              | No marker                                                                     |
| 10  | A second devnet peer, bitswap fetch by CID                                                                                                               | Must not obtain the marker — `CanPeerAccessCID` is under test                 |
| 11  | Default-mode control: restart with `-server-mode=false`, same data dir; read the private document anonymously over 58001 and 58002                       | Admitted local reads return the marker; restore server mode for denial probes |
| 12  | **Ground truth**: read-only SQLite query for the marker                                                                                                  | Proves it is stored, so a miss above means "not served", not "not there"      |

Rows 1 and 12 are the negative controls: without 1, "denied everywhere" may mean your capability setup silently failed;
without 12, an absent marker may mean the document was never created.

Use anonymous or unauthorized callers for the denial probes in rows 5–9; an authorized HTTP bearer read may succeed.
Native gRPC ignores bearer tokens, so it cannot substitute for the HTTP/gRPC-Web authorized control.

**Pitfalls, each of which costs real time.** `seed-cli` targets the **web server**, `grpcurl` the **daemon** — getting
this wrong writes fixtures into a different daemon and every probe then correctly reports "not found". Devnet and
mainnet keyrings are separate; keep flags identical on every command. A bearer token needs the principal already in
`public_keys`, so `Unauthenticated: principal is not known` is **not** an authz result — have it sign one blob first.
Assertions have a ±5 minute window; `InvalidArgument: timestamp out of range` is a clock problem. And **a path-scoped
WRITER is denied private reads while a root-scoped one succeeds** (see `TestPrivateDocSecurity_ServerMode...` and issue
#618) — use root scope for the control leg or your harness will look like a fix.

### 6.5 Unauthorized write: a 200 is not evidence

Rules 3 and 4 apply in full. Confirmed only when the write is shown to have **landed**: read the CID back over HTTP,
check `seed_blob_putblock_*` in `/debug/metrics`, and count rows via `sqlite3 -readonly`. Then answer the escalation
question, because it decides MEDIUM versus CRITICAL: is the blob **indexed**, **served to other peers**, or
**advertised**? Use the second devnet peer from row 10 to find out.

### 6.6 Budgets and when to stop

Set the budget before sunk cost exists: 30 min (access control, fixture exists), 60 min (new fixture, or unauthorized
write), 90 min (full amplification sequence), 120 min (needs a second peer or new harness — HIGH and above only).

**Abort immediately, without spending the budget, when:** a preflight gate fails and cannot be fixed in five minutes
(`preflight-failed` — a number measured against the wrong daemon is worse than no number); **the negative control
fails** (`control-failed` — a harness bug, and continuing produces a false `refuted`); the probe needs a capability the
preconditions did not claim (`prereq-mismatch` — re-file with corrected preconditions rather than forcing the claim);
reproduction needs a remote host or mainnet (`out-of-scope`, no budget applies); reproduction needs product-code changes
to create the vulnerable condition (`requires-code-modification` → refute as unreachable, unless it is a **config**
change that is a real deployment mode like `-server-mode`); or three runs give CV ≥ 0.30 with the variance source
unidentified (`measurement-unstable` — that can neither confirm nor refute).

**At half the budget**, write what you tried, what is left, and a `next-attempt-hint` into the queue — the cheapest
anti-rediscovery mechanism you have. **On exhaustion**, status is `unreproduced`, not `refuted`, with the abort reason
and minutes spent, and **severity and confidence stay unchanged**: you may not clear your own queue by declaring things
unreproducible. If twenty minutes pass with no new _observation_ (hypotheses do not count), stop and write down what
changed in your understanding.

**Outcomes:** `confirmed` (a test fails on unfixed code); `refuted` (the test passes and you established that the hole
does not exist rather than that the test missed it → Ruled out table); `unreproduced` (attempt recorded, stays queued —
**not** the same as refuted, and severity unchanged); `blocked` (a named missing dependency).

---

## 7. Phase 3 — plan, get approval, fix, go green, commit

### 7.1 The plan and the approval gate

You arrive here holding a red test. Write the fix plan first: the guard to add and where, why that layer and not
another, which call sites it covers and which it does not, and the blast radius. Then **stop and get explicit human
approval unless the user has already authorized that scope and plan.** Do not touch product code before it. An audit fix
changes an authorization or resource boundary, so the wrong layer either misses siblings or breaks legitimate callers —
and that judgement is the user's.

The red-then-green transition, whether established locally or in approved CI, demonstrates the regression test can
detect the bug. Which is why the test comes first and why it must genuinely fail:

> A regression test must **fail before the fix and pass after**. Never write a test that only logs the vulnerability.
> VULN-5 once had a test in `private_docs_test.go` that ended in a `t.Log` and asserted nothing, so CI stayed green
> while the hole was open. It is fixed now, and `TestPrivateDocSecurity_CreateRefKeepsPrivateDocumentsPrivate` asserts
> it. If you cannot make a test fail before the fix, you have not reproduced the finding. Go back to Phase 2.

The test stays after the fix ships. That is the whole point: it is the regression check for a hole someone already
walked through once.

### 7.2 Where the test goes

| Surface                                     | Location                                                                         |
| ------------------------------------------- | -------------------------------------------------------------------------------- |
| Private-document reads                      | Append to `backend/api/documents/v3alpha/private_docs_test.go`                   |
| Other Documents RPCs                        | Colocate in `{documents,comments,resources,dochistory,access_control}_test.go`   |
| Daemon HTTP routes, middleware, bearer auth | `backend/daemon/http_test.go`                                                    |
| Daemon auth and tokens                      | `backend/api/daemon/v1alpha/` beside `auth.go`                                   |
| p2p, bitswap, sync access control           | `backend/hmnet/` or `backend/hmnet/syncing/`                                     |
| Web routes and shared API layer             | `frontend/apps/web/app/__tests__/`, `frontend/packages/shared/src/**/__tests__/` |
| Pure amplification                          | `.agents/skills/security-audit/scripts/probes/<slug>.probe.sh` (§7.5)            |

Go: `TestSecurity_<ShortCapability>`, so `go test -run TestSecurity` selects the suite. Vitest:
`describe('SEC <issue#> <capability>', ...)`. Link tests to the relevant public issue or historical finding when useful;
do not add links to this workflow as test boilerplate or expose private findings. Prefer existing files, keep changes
minimal, doc comments on exported symbols, `dqb.Str` binds for SQL — a security fix that violates house style gets
rejected on style instead of reviewed on substance.

### 7.3 Verify in the applicable environment

Follow the relevant subtree's test and lint guidance, using `direnv exec .` for repository commands. Run local backend
tests and compilation when the environment supports them; there is no audit-specific compilation ban. Record the exact
commands, build identity, and results for both red and green runs.

Use CI when requested or otherwise authorized, or arrange an approved environment if a concrete local resource or
instruction constraint blocks verification. For example, where local CI runners are permitted:

```sh
direnv exec . npx @redwoodjs/agent-ci run -w .github/workflows/test-go.yml -p     # includes -race
direnv exec . npx @redwoodjs/agent-ci run -w .github/workflows/lint-go.yml -p
direnv exec . npx @redwoodjs/agent-ci retry --name <runner-name>
```

Include race coverage for concurrency-sensitive changes and relevant frontend tests and type checks for frontend fixes.
Every touched file must satisfy its formatter. If verification cannot run in any approved environment, the finding stays
`fix-proposed`; hand off the exact checks and expected results without claiming they passed.

### 7.4 Prove the hole is closed, commit, then disclose

The test proves the code behaves as the test expects; only re-running the attacker path proves the hole is closed. A fix
can satisfy the first and fail the second. So: **(1)** re-run the **verbatim** confirmation commands against a build
whose `/debug/buildinfo` shows the fix; **(2)** re-run **at least one widened variant** the fix should also close — a
different IRI shape, a sibling RPC, the anonymous port as well as the token'd one — which is the operational test for
"closed the hole" versus "changed the behavior"; **(3)** for amplification, sustain load ten minutes at the
previously-breaking concurrency, not a burst, and record the post-fix delta.

If the user authorizes a commit, **commit the fix and its test together** — never the fix alone, or the tree gains a
silent behaviour change with nothing guarding it. Otherwise leave the work uncommitted and report that delivery state.
The commit message says why the boundary moved, not what the diff does.

Only after that, and only with the user's approval: **file a GitHub issue describing the now-fixed vulnerability and
close it with the fix commit.** That is the disclosure event, safe precisely because the hole is already closed. Move
the finding out of the queue and point the audit log at the issue.

### 7.5 Amplification: the probe measures, the guard test regresses

The cost itself cannot be a unit test — it depends on data volume and machine, so an absolute assertion is flaky or
vacuous. So amplification gets **two** artifacts, not an exemption from having one. Write
`.agents/skills/security-audit/scripts/probes/<slug>.probe.sh`: header comment with the issue number, measured pre-fix
numbers and threshold justification; calls `preflight.sh` and refuses to run if the network assertion fails;
**hard-fails on any non-loopback target** (rule 1 enforced in code, not a comment); `--dry-run` generates **zero** load;
assertions are **relative ratios measured within the same run**, never absolute milliseconds; exits `0` pass / `1`
regression / `2` could-not-measure, because "could not measure" must never read as "passed"; and prints one parseable
line `VERDICT=pass cost=0.041 ref=0.0061 A_cpu=6.7 rps_to_saturate=410 control_ratio=1.7`.

**The CI gap makes the second artifact mandatory:** `test-go.yml` triggers only on `backend/**` and `go.mod`, the
frontend workflow on frontend paths — so **a probe under `.agents/skills/security-audit/scripts/probes/` runs in no
workflow**, and a probe alone is a regression check nobody executes. Pair it with a CI-covered test asserting the
**guard** the fix added — the page-size clamp, the deadline, the in-flight cap — even though that is a weaker property
than the cost. The probe proves the finding; the guard test is what actually catches the regression. Say which is which.
A probe may stand alone only for MEDIUM and below.

---

## 8. Records, reporting, handoff

### 8.1 Where things go

| Where                                                      | Holds                                                              | Public                            |
| ---------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------- |
| **GitHub issues**                                          | Fixed vulnerabilities, filed at fix time, closed by the fix commit | Yes. This is the disclosure event |
| **`.agents/skills/security-audit/resources/audit-log.md`** | Coverage table and ruled-out table. Verdicts and dead hypotheses   | Yes, tracked                      |
| **`.ai/security/queue.md`**                                | In-flight findings: exploit detail, repro commands, evidence paths | No. `.ai/` is gitignored          |

**The test, applied before every line you write into the public log:** _would this reduce the work of someone attacking
a deployed Seed server?_ If yes, split it — **the verdict goes public, the location goes in the queue.** So: "Saturation
§7.4 still open, verified at `<sha>`" is public, the file and line are not; "38 of 40 RPCs guarded, 2 gaps recorded
privately" is public, which two are not.

**"It is already public" is narrower than it looks.** That a vulnerability _exists_ may be public. That it is **still
unfixed at a specific commit and line** usually is not — a stale post-mortem gives an attacker a lead, your confirmation
gives them a target.

**Apply the test to lines in combination.** Two safe lines can compose into an unsafe one: a _fix_ location is normally
publishable as evidence a hole is closed, but **a fix location adjacent to an open hole discloses the hole**, since the
reader infers the unguarded path is the neighbouring one. This rule exists because publishing "the gateway shim is at
`loaders.ts:618`" beside "non-gateway SSR is still open" reconstructed a line that had just been redacted. Re-read your
public rows **as a set** before finishing.

Being useful to the next auditor and being useful to an attacker are the same information. That is why there are two
files.

**A finding leaves the queue only by becoming a closed GitHub issue, or a row in Ruled out with a reason. Nothing
evaporates**, nothing is deleted, and severity changes need a dated note. Evidence goes in
`.ai/security/evidence/<slug>/<UTC>-<label>/` and is never committed; probe _scripts_ are committed, probe _output_ is
not.

### 8.2 Report format

Top five findings inline, the rest in the records, ordered by severity then confidence.

```
## Security audit -- Phase 1 (passes P0,P1,P2) at commit <sha>
Passes skipped: P3-P6. Next session starts at P3.
New: 2 (1 HIGH, 1 MEDIUM). Migrated: 1. Refuted: 1.
Not reproduced. Phase 2 was not run.

### <title> -- HIGH -- confidence HIGH -- static-only
Attacker does X and obtains Y.
Path: <file:line> -> <file:line> -> <file:line>
Guard that should apply: <name>, absent because <proof by reading>
Precondition: <exact, attacker-satisfiable>
Suggested repro: <exact loopback command>

### Already known, not re-reported
- daemon:GetResource:private-read -> VULN-1 (open)
```

**Finding nothing is a valid, expected result.** Say so plainly with the passes covered; do not pad with hardening
filler. A Phase-1-only report must contain the literal line `Not reproduced. Phase 2 was not run.`

### 8.3 Handoff

Before ending any session append a coverage row: date, commit, passes completed, the pass and row where you stopped, and
any processes left running. Update `audited-at` only after a full sweep.

**If context runs low, stop mid-pass and write the handoff.** Silently truncating a pass and reporting it complete is
the one failure that makes every future session distrust these records.
